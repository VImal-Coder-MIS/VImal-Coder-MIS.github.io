/**
 * Check-in / check-out reminders (app notifications).
 *
 * A pop-up asks the employee to allow notifications (on every app open until they do; "Not now"
 * waits until the next day). If notifications are blocked on the phone, the pop-up shows how to
 * allow them. A status line at the bottom of the app always says where reminders stand.
 *
 * The server sends an empty "wake up" push; the service worker asks the server for the text
 * (see sw.ts), so it needs the server address → kept in a small cache ('aap-push-cfg').
 */
import { api } from './api';
import { isCameraOpen } from './camera';
import { APP } from './config';
import { $, $btn, show } from './dom';
import { deviceId, lsGet, lsSet } from './storage';
import { store } from './store';
import { istDate } from './time';

export const PUSH_CFG_CACHE = 'aap-push-cfg';
const LS = 'aap_attendance_push';
const LS_SNOOZE = 'aap_attendance_push_snooze';
interface Saved { emp: string; key: string; endpoint: string; day: string; }

type Status = 'unsupported' | 'noserver' | 'off' | 'blocked' | 'on' | 'error' | 'checking';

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
let lastError = '';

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
  })().then(() => { lastError = ''; }, e => { lastError = String((e as Error)?.message || e); throw e; })
    .finally(() => { syncing = null; renderStatus(); });
  renderStatus();
  return syncing;
}

function status(): Status {
  if (!pushSupported()) return 'unsupported';
  if (!store.state?.pushKey) return 'noserver';
  const p = Notification.permission;
  if (p === 'denied') return 'blocked';
  if (p === 'default') return 'off';
  if (syncing) return 'checking';
  if (lastError) return 'error';
  const saved = lsGet<Saved>(LS);
  return saved && saved.emp === store.me?.id && saved.key === store.state.pushKey ? 'on' : 'checking';
}

const STATUS_TEXT: Record<Status, string> = {
  unsupported: '🔕 Reminders: not supported on this phone',
  noserver: '🔕 Reminders: not set up on the server yet',
  off: '🔔 Reminders: off — tap to turn on',
  blocked: '🔕 Reminders: blocked on this phone — tap for help',
  on: '🔔 Reminders: on ✓',
  error: '⚠️ Reminders: could not turn on — tap to try again',
  checking: '🔔 Reminders: turning on…'
};

/** Status line at the bottom of the app (tap → pop-up when there is something to do). */
function renderStatus(): void {
  const st = status();
  const el = $('remindStatus');
  el.textContent = STATUS_TEXT[st];
  el.dataset.st = st;
  el.classList.toggle('clickable', st === 'off' || st === 'blocked' || st === 'error');
}

/* ---------- pop-up ---------- */

function openGate(mode: 'ask' | 'blocked' | 'error'): void {
  show($('remindAsk'), mode === 'ask');
  show($('remindBlocked'), mode === 'blocked');
  show($('remindErr'), mode === 'error');
  $('remindErrText').textContent = lastError ? 'Error: ' + lastError : '';
  show($('remindGate'), true);
}
const closeGate = () => show($('remindGate'), false);

/** Called whenever the main screen is drawn. Shows the pop-up when the employee still has to act. */
export function renderReminders(): void {
  renderStatus();
  const st = status();
  if (st === 'on' || st === 'checking' || st === 'error') {
    if (Notification.permission === 'granted') void syncPush().catch(() => null);
    return;
  }
  if (st !== 'off' && st !== 'blocked') return;
  if (lsGet<string>(LS_SNOOZE) === istDate()) return; // "Not now" → ask again tomorrow
  // not on top of another screen, and not while a check-in is happening
  setTimeout(() => {
    if (isCameraOpen() || store.busy || !$('remindGate').classList.contains('hidden')) return;
    if (['gate', 'faceGate', 'updGate'].some(id => !$(id).classList.contains('hidden'))) return;
    if ($('mainView').classList.contains('hidden')) return;
    const now = status();
    if (now === 'off') openGate('ask');
    else if (now === 'blocked') openGate('blocked');
  }, 1200);
}

async function allow(): Promise<void> {
  const btn = $btn('remindAllow');
  btn.disabled = true;
  try {
    const p = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (p === 'granted') {
      await syncPush(true);
      closeGate();
      show($('remindDone'), true);
      setTimeout(() => show($('remindDone'), false), 3500);
    } else if (p === 'denied') {
      openGate('blocked');
    }
  } catch {
    openGate('error');
  } finally {
    btn.disabled = false;
    renderStatus();
  }
}

export function wireReminders(): void {
  $('remindAllow').addEventListener('click', () => void allow());
  $('remindRetry').addEventListener('click', () => void allow());
  $('remindCheck').addEventListener('click', () => {
    // after the employee changed the phone setting and came back
    if (Notification.permission === 'denied') { $('remindBlockedHint').textContent = 'Still blocked. Please follow the steps above, then tap again.'; return; }
    void allow();
  });
  document.querySelectorAll<HTMLElement>('[data-remind-later]').forEach(b => b.addEventListener('click', () => {
    lsSet(LS_SNOOZE, istDate());
    closeGate();
  }));
  $('remindStatus').addEventListener('click', () => {
    const st = status();
    if (st === 'off') openGate('ask');
    else if (st === 'blocked') openGate('blocked');
    else if (st === 'error') openGate('error');
  });
  // came back from phone Settings → check again
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || $('remindGate').classList.contains('hidden')) return;
    if (Notification.permission === 'granted') void allow();
  });
}
