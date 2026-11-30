/**
 * Check-in / check-out reminders (app notifications).
 *
 * The employee taps "Turn on reminders" once. The phone then gets a notification from the server
 * (Settings → REMIND_CHECKIN_AT if not checked in, REMIND_CHECKOUT_AT if checked in but not out).
 * The server sends an empty "wake up" push; the service worker asks the server for the text
 * (see sw.ts), so it needs the server address → kept in a small cache ('aap-push-cfg').
 */
import { api } from './api';
import { APP } from './config';
import { $, $btn, show } from './dom';
import { deviceId, lsGet, lsSet, session } from './storage';
import { store } from './store';
import { istDate } from './time';

export const PUSH_CFG_CACHE = 'aap-push-cfg';
const LS = 'aap_attendance_push';
interface Saved { emp: string; key: string; endpoint: string; day: string; }

export const pushSupported = (): boolean =>
  window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(b64url: string): Uint8Array {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

const sameKey = (a: ArrayBuffer | null | undefined, b: Uint8Array): boolean => {
  if (!a || a.byteLength !== b.length) return false;
  const x = new Uint8Array(a);
  return x.every((v, i) => v === b[i]);
};

/** The service worker reads the server address from here to fetch the notification text. */
async function shareApiUrl(): Promise<void> {
  try {
    const c = await caches.open(PUSH_CFG_CACHE);
    await c.put('push-cfg', new Response(JSON.stringify({ api: APP.API_URL || '' }), { headers: { 'Content-Type': 'application/json' } }));
  } catch { /* no Cache API */ }
}

async function subscription(key: string): Promise<PushSubscription> {
  const reg = await navigator.serviceWorker.ready;
  const want = keyBytes(key);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, want)) { // server key changed → new address
    await sub.unsubscribe().catch(() => false);
    sub = null;
  }
  return sub || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
}

let syncing: Promise<void> | null = null;

/** Keeps the server's copy of this phone's notification address fresh (once a day, or when it changes). */
export function syncPush(force = false): Promise<void> {
  const me = store.me;
  const key = store.state?.pushKey || '';
  if (!me || !key || !pushSupported() || Notification.permission !== 'granted') return Promise.resolve();
  if (syncing) return syncing;
  syncing = (async () => {
    await shareApiUrl();
    const sub = await subscription(key);
    const day = istDate();
    const saved = lsGet<Saved>(LS);
    if (!force && saved && saved.emp === me.id && saved.key === key && saved.endpoint === sub.endpoint && saved.day === day) return;
    await api('empPushSave', me.id, me.token, sub.toJSON(), deviceId());
    lsSet(LS, { emp: me.id, key, endpoint: sub.endpoint, day } as Saved);
  })().finally(() => { syncing = null; });
  return syncing;
}

/** "Turn on reminders" card — shown until the employee allows (or blocks) notifications. */
export function renderRemindCard(): void {
  const key = store.state?.pushKey || '';
  const can = !!key && pushSupported();
  const ask = can && Notification.permission === 'default' && session('aap_remind_later') !== '1';
  if (!ask && $('remindMsg').classList.contains('hidden')) show($('remindCard'), false);
  else if (ask) show($('remindCard'), true);
  if (can && Notification.permission === 'granted') void syncPush().catch(() => null);
}

function remindMsg(text: string, type: 'success' | 'error'): void {
  const el = $('remindMsg');
  el.textContent = text;
  el.className = 'msg ' + type;
}

export function wireReminders(): void {
  $('remindOn').addEventListener('click', async () => {
    const btn = $btn('remindOn');
    btn.disabled = true;
    try {
      const p = await Notification.requestPermission();
      if (p === 'granted') {
        await syncPush(true);
        remindMsg('✓ Reminders are on. You will get a notification if you forget to check in or check out.', 'success');
        setTimeout(() => { $('remindMsg').className = 'msg hidden'; show($('remindCard'), false); }, 4000);
      } else if (p === 'denied') {
        remindMsg('Notifications are blocked on this phone. To turn them on later: phone Settings → Apps → Chrome (or Attendance) → Notifications → Allow.', 'error');
      }
    } catch (e) {
      remindMsg('Could not turn on reminders: ' + String((e as Error)?.message || e) + '. Please try again.', 'error');
    } finally {
      btn.disabled = false;
    }
  });
  $('remindLater').addEventListener('click', () => {
    session('aap_remind_later', '1'); // asked again next time the app is opened
    $('remindMsg').className = 'msg hidden';
    show($('remindCard'), false);
  });
}
