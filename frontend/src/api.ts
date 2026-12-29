import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { cache } from './cache';
import { notifyVaultChanged } from './vaultChanged';
import { detectDeviceLang } from './i18n';
import {
  clearSnapshots, enqueueWrite, flushQueue, isQueueablePath, isSnapshotPath, loadSnapshot,
  queuedCount, saveSnapshot,
} from './offline';

const CACHE_TTL_MS = 30_000;

const PROD_BACKEND = "https://household-coo-production.up.railway.app";
const RAW_BACKEND = process.env.EXPO_PUBLIC_BACKEND_URL;
// Guard against a stale/wrong env value baked in at bundle time (CI secrets or
// EAS environment variables carrying the retired "-backend-" Railway subdomain,
// which 404s "Application not found" and breaks every sign-in). Any value that
// doesn't resolve to a usable backend falls back to the known-good URL.
//
// Loopback is allowed over plain http, and that is not a loosening. Requiring
// https meant a developer pointing at their own machine —
// EXPO_PUBLIC_BACKEND_URL=http://localhost:8000 — was silently ignored and the
// app talked to PRODUCTION instead: reading, and writing, real families' data
// while they believed they were local. A test build did exactly that here for
// months. Everything not loopback still has to be https.
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const trimmedBackend = typeof RAW_BACKEND === "string"
  ? RAW_BACKEND.trim().replace(/\/+$/, "")
  : "";
const backendUsable =
  (trimmedBackend.startsWith("https://") || LOOPBACK.test(trimmedBackend)) &&
  !trimmedBackend.includes("household-coo-backend-production");
export const BASE = backendUsable ? trimmedBackend : PROD_BACKEND;
if (!backendUsable && RAW_BACKEND !== PROD_BACKEND) {
  console.warn(
    `EXPO_PUBLIC_BACKEND_URL ${RAW_BACKEND ? `(${RAW_BACKEND}) is not usable` : "is missing"}`
    + " — falling back to production",
  );
}

const TOKEN_KEY = 'coo_session_token';

/**
 * The keychain would not answer. NOT the same as "nobody is signed in".
 *
 * An iPhone refuses to hand over a keychain item while it is locked (the
 * default protection, which this app keeps). The app can be running then: woken
 * by a notification, or opened from one before the phone has finished
 * unlocking. Reading the token at that moment fails.
 *
 * That failure used to be reported as "no token". The app then sent its next
 * request without one, the server answered 401, and a 401 deletes the stored
 * token: a family was signed out for good because their phone was locked for
 * a second. iPhone users reported being logged out often (2026-11-28).
 */
export class TokenUnreadableError extends Error {
  constructor() {
    super('The saved sign-in could not be read yet');
    this.name = 'TokenUnreadableError';
  }
}

export function isTokenUnreadable(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'TokenUnreadableError';
}

// Why the app last signed somebody out against their will, kept on the phone
// (a reason and a path, never a token or a name) and sent with the next
// sign-in. A forced sign-out cannot report itself: by definition it has no
// valid session left to report with. Without this, "people get logged out"
// is a guess about which path did it.
const SIGNOUT_NOTE_KEY = 'coo_last_signout';
export type SignOutReason = 'session_refused' | 'parent_session_gone' | 'token_not_saved';

export function noteSignOut(reason: SignOutReason, path: string): void {
  AsyncStorage.setItem(SIGNOUT_NOTE_KEY, JSON.stringify({
    reason, path: path.split('?')[0], at: new Date().toISOString(), platform: Platform.OS,
  })).catch(() => undefined);
}

/** After a sign-in: say why the last session ended, once, then forget it. */
export async function reportLastSignOut(): Promise<void> {
  try {
    const raw = await AsyncStorage.getItem(SIGNOUT_NOTE_KEY);
    if (!raw) return;
    await AsyncStorage.removeItem(SIGNOUT_NOTE_KEY);
    const note = JSON.parse(raw) as { reason?: string; path?: string; at?: string };
    reportClientError('/session/ended', 'GET', undefined,
      `signed out: ${note.reason || 'unknown'} on ${note.path || '-'} at ${note.at || '-'}`);
  } catch { /* telemetry must never cost a sign-in */ }
}

const TOKEN_READ_TRIES = 3;
const TOKEN_READ_WAIT_MS = 150;
// The token as last read or written, kept for the life of the process. Once
// it has been read, a locked phone cannot make the app forget who is signed
// in. `undefined` is "not read yet"; `null` is "read, and there is none".
let memoryToken: string | null | undefined;

/** Tests only: forget the in-memory copy, as a freshly started app has. */
export function forgetTokenInMemory(): void {
  memoryToken = undefined;
}

export const tokenStore = {
  async get(): Promise<string | null> {
    // Remembered on a phone only. Browser tabs share one storage: a tab
    // holding an old token in memory would get a 401 and delete the token
    // another tab had just signed in with. The web has no keychain to lock.
    if (Platform.OS !== 'web' && memoryToken !== undefined) return memoryToken;
    let failure: unknown;
    for (let attempt = 0; attempt < TOKEN_READ_TRIES; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, TOKEN_READ_WAIT_MS));
      try {
        const secureToken = await SecureStore.getItemAsync(TOKEN_KEY);
        if (secureToken) {
          memoryToken = secureToken;
          return secureToken;
        }

        // One-time migration for users who signed in before SecureStore was enabled.
        const legacyToken = await AsyncStorage.getItem(TOKEN_KEY);
        if (legacyToken) {
          // The token was read; moving it is a bonus. A move that fails
          // leaves it where it was, for the next launch to try again.
          try {
            await SecureStore.setItemAsync(TOKEN_KEY, legacyToken);
            await AsyncStorage.removeItem(TOKEN_KEY).catch(() => undefined);
          } catch { /* still signed in, from the old place */ }
          memoryToken = legacyToken;
          return legacyToken;
        }
        memoryToken = null;
        return null;
      } catch (error) {
        failure = error;
        // The web has no keychain: its token lives in AsyncStorage, and a
        // failure here is simply "use that".
        if (Platform.OS === 'web') break;
      }
    }
    if (Platform.OS === 'web') {
      try {
        memoryToken = await AsyncStorage.getItem(TOKEN_KEY);
        return memoryToken;
      } catch {
        return null;
      }
    }
    // A phone or tablet whose keychain did not answer. Say so; never "none".
    void failure;
    throw new TokenUnreadableError();
  },
  /** Resolves to whether the token was really written. On a phone a failed
   *  write still leaves this run signed in (from memory), but the next
   *  launch will not be: the caller is told, so it can be recorded. */
  async set(token: string): Promise<boolean> {
    memoryToken = token;
    try {
      await SecureStore.setItemAsync(TOKEN_KEY, token);
      await AsyncStorage.removeItem(TOKEN_KEY).catch(() => undefined);
      return true;
    } catch {
      if (Platform.OS === 'web') {
        await AsyncStorage.setItem(TOKEN_KEY, token);
        return true;
      }
      // On native, SecureStore failure is unrecoverable — do not fall back to plaintext storage.
      noteSignOut('token_not_saved', '');
      return false;
    }
  },
  async clear() {
    memoryToken = null;
    await SecureStore.deleteItemAsync(TOKEN_KEY).catch(() => undefined);
    await AsyncStorage.removeItem(TOKEN_KEY).catch(() => undefined);
  },
};

/**
 * Kid mode swaps which token this device is using. The parent's token is set
 * aside rather than thrown away, so coming back out is a PIN rather than a
 * fresh sign-in — and it lives in SecureStore alongside the real one, not in
 * memory, so it survives the app being closed while a child is using it.
 */
const PARENT_TOKEN_KEY = 'coo_parent_token';

export const kidMode = {
  async enter(childToken: string): Promise<void> {
    const parent = await tokenStore.get();
    if (parent) {
      try {
        await SecureStore.setItemAsync(PARENT_TOKEN_KEY, parent);
      } catch {
        if (Platform.OS === 'web') await AsyncStorage.setItem(PARENT_TOKEN_KEY, parent);
      }
    }
    await tokenStore.set(childToken);
    cache.clear();
  },
  async storedParentToken(): Promise<string | null> {
    try {
      const t = await SecureStore.getItemAsync(PARENT_TOKEN_KEY);
      if (t) return t;
    } catch { /* fall through to the web path */ }
    try { return await AsyncStorage.getItem(PARENT_TOKEN_KEY); } catch { return null; }
  },
  async isActive(): Promise<boolean> {
    return (await kidMode.storedParentToken()) !== null;
  },
  /** The parent's own session is gone: there is nobody to hand back to. */
  async abandon(): Promise<void> {
    await SecureStore.deleteItemAsync(PARENT_TOKEN_KEY).catch(() => undefined);
    await AsyncStorage.removeItem(PARENT_TOKEN_KEY).catch(() => undefined);
  },
  /** Hand the device back. The PIN check has already happened on the server. */
  async leave(): Promise<boolean> {
    const parent = await kidMode.storedParentToken();
    if (!parent) return false;
    await tokenStore.set(parent);
    await SecureStore.deleteItemAsync(PARENT_TOKEN_KEY).catch(() => undefined);
    await AsyncStorage.removeItem(PARENT_TOKEN_KEY).catch(() => undefined);
    cache.clear();
    return true;
  },
};

const REQUEST_TIMEOUT_MS = 30_000;
// Every call that uploads a PHOTOGRAPH and then waits for a model to read it.
// The default budget is for fetching a list; applied to these it turned an
// ordinary slow scan into an abort, which the app reported as being offline.
const VISION_TIMEOUT_MS = 90_000;

const RETRY_MAX = 3;
const RETRY_BASE_MS = 1_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Fire-and-forget ping to wake a cold (idle) backend while the user is still
// on the landing screen, so the first real request — usually sign-in — doesn't
// absorb the full cold-start delay and time out.
export function warmupBackend(): void {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20_000);
  fetch(BASE, { method: 'GET', signal: controller.signal }).catch(() => undefined);
}

// Screens show a quiet "showing your last saved copy" line when reads are
// being served from disk, and a "will sync" note while writes are waiting.
export interface OfflineState {
  /** The last read this app served came off the disk, not the server. */
  fromCache: boolean;
  /** Writes made with no signal, still waiting to reach the server. */
  pending: number;
}

let offlineState: OfflineState = { fromCache: false, pending: 0 };
const offlineListeners = new Set<(state: OfflineState) => void>();

export function getOfflineState(): OfflineState {
  return offlineState;
}
export function isServingFromCache(): boolean {
  return offlineState.fromCache;
}
export function onOfflineStateChange(fn: (state: OfflineState) => void): () => void {
  offlineListeners.add(fn);
  return () => offlineListeners.delete(fn);
}
function patchOfflineState(next: Partial<OfflineState>) {
  const merged = { ...offlineState, ...next };
  if (merged.fromCache === offlineState.fromCache && merged.pending === offlineState.pending) return;
  offlineState = merged;
  offlineListeners.forEach((fn) => {
    try { fn(merged); } catch { /* a listener must not break a request */ }
  });
}
function setServingFromCache(value: boolean) {
  patchOfflineState({ fromCache: value });
}
/**
 * Re-read what is waiting and tell anyone listening. Asynchronous on purpose:
 * a screen can call this on mount without changing what it renders first.
 */
export function refreshOfflineState(): void {
  queuedCount()
    .then((pending) => {
      // Force a notification even when nothing moved, so a component that
      // mounted with neutral state learns the truth.
      offlineState = { ...offlineState, pending };
      offlineListeners.forEach((fn) => {
        try { fn(offlineState); } catch { /* a listener must not break a request */ }
      });
    })
    .catch(() => undefined);
}
// At launch the queue may already hold work from a previous, offline session.
refreshOfflineState();
/** Sign-out wipes the disk copies, so the banner must not keep describing them. */
export function resetOfflineState(): void {
  patchOfflineState({ fromCache: false, pending: 0 });
}

/**
 * Leave no readable copy of the household on the phone: the in-memory cache,
 * the offline snapshots (which a later account could otherwise be served
 * with no signal) and the queued writes. What every forced sign-out does.
 */
export async function forgetHouseholdOnDevice(): Promise<void> {
  cache.clear();
  await clearSnapshots().catch(() => undefined);
  resetOfflineState();
}

/**
 * Who a given token belongs to, asked without touching the saved sign-in.
 * For starting up while the phone is handed to a child: the saved token is
 * the child's, and the parent's waits beside it.
 */
export async function userForToken(token: string): Promise<User> {
  const res = await fetch(`${BASE}/api/auth/me`, {
    headers: { 'Content-Type': 'application/json', 'X-Client-Platform': Platform.OS, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const error = new Error(`auth/me ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return (await res.json()) as User;
}

// The store registers a handler so an expired session (401) mid-session can
// clear auth state and route back to the landing screen, instead of leaving
// screens silently blank until the app is restarted.
let unauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null) {
  unauthorizedHandler = fn;
}

// Failed requests phone home (network failures and 5xx only) so breakage on
// a family device is visible to the admin without a screenshot relay. Plain
// fetch — going through request() could recurse; throttled; never throws.
let errorReportTimes: number[] = [];

/**
 * A render crash, reported to the same place failed requests already go.
 *
 * The root error boundary catches a throw and shows a person "Something went
 * wrong" — and until now that was the END of the information. componentDidCatch
 * wrote to the console, which nobody on the other end of a phone can read. The
 * first real one (the calendar throwing on iOS, 2026-09-07) had to be diagnosed
 * from source alone, with the message that would have named the cause in one
 * line deliberately withheld from the screen and accidentally withheld from
 * the admin panel too.
 *
 * Same throttle and same never-throw guarantee as request failures: a crash
 * report must not become a second crash.
 */
export function reportCrash(message: string, componentStack?: string | null) {
  const where = (componentStack || '').split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
  reportClientError('render', 'CRASH', undefined,
    `${String(message || 'unknown').slice(0, 200)}${where ? ` @ ${where.slice(0, 90)}` : ''}`);
}

/**
 * A picture that could not be got (the picker failing on a phone, no data
 * coming back) or that the server would not read (a 4xx, which it does not
 * log as an error), to the admin panel under the route it was for. Without
 * it a scan that "does nothing" on one person's phone leaves no trace.
 */
export function reportPictureProblem(where: string, message: string) {
  reportClientError(where, 'PICTURE', undefined, String(message || 'unknown').slice(0, 240));
}

/**
 * A phone that could not get a push token says why, to the admin panel.
 *
 * On 2026-09-08 every Android install had been failing this call since
 * launch (no Firebase config in the build) and the only trace was a
 * logger.warn on the phone. Reported under a path of its own so it stands
 * out from API errors.
 */
export function reportPushFailure(message: string) {
  reportClientError('/push-register', 'PUSH', undefined, String(message || 'unknown').slice(0, 240));
}

/**
 * Which build is speaking.
 *
 * Read here rather than through notifications.ts's appVersionInfo, which
 * imports from this file — the cycle would be worse than the duplication.
 * The app version is available synchronously; the runtime needs a lazy
 * import of expo-updates (a no-op on web), so it is fetched once and kept.
 *
 * Without this the error log cannot tell a phone on an OLD build from a
 * fault on current code, and the two need opposite responses. Three Android
 * push failures on 2026-09-14 read as a live outage; the fix had shipped on
 * 09-08 and reached the Play Store on 09-12, and all three phones were
 * simply running an older APK.
 */
export type BuildStamp = {
  app_version: string;
  runtime_version: string;
  native_build: string;
  native_version: string;
};

let cachedStamp: BuildStamp | null = null;

async function buildStamp(): Promise<BuildStamp> {
  if (cachedStamp) return cachedStamp;
  // ALL imported lazily, expo-constants included. A static import of it at
  // the top of this file is fine in the app and breaks the `unit` jest
  // project, which runs under node without the React Native transforms — two
  // suites stopped LOADING, and jest still printed "787 passed" because a
  // suite that never loads contributes no failing tests, only a smaller
  // total. Keeping them behind await means this file's top level stays
  // node-safe.
  let app_version = '';
  let runtime_version = '';
  let native_build = '';
  let native_version = '';
  try {
    const Constants = (await import('expo-constants')).default;
    app_version = Constants?.expoConfig?.version || '';
  } catch { /* no config to read */ }
  try {
    const Updates = await import('expo-updates');
    runtime_version = (Updates.runtimeVersion as string) || '';
  } catch { /* web, or a build without expo-updates */ }
  // THE FIELDS THAT ACTUALLY IDENTIFY A BUILD, and the reason this function
  // was rewritten a day after it was written.
  //
  // app_version is Constants.expoConfig.version, which is wrong here twice
  // over. It reads 1.1.0 on every build ever made, because that string has
  // never been bumped — so an APK from August and one from last week are
  // indistinguishable. And expoConfig describes the OTA BUNDLE, not the
  // installed app: after an update every phone reports the newest app.json's
  // version whatever binary it is running.
  //
  // So the field said 1.1.0 while a native Firebase failure was being
  // diagnosed, and the diagnosis it was built for — "stale build, or live
  // breakage?" — could not be made. expo-application reads the INSTALLED
  // app: nativeBuildVersion is the Android versionCode (EAS increments it
  // per build, appVersionSource: remote), nativeApplicationVersion the real
  // installed version string.
  try {
    const Application = await import('expo-application');
    native_build = Application.nativeBuildVersion || '';
    native_version = Application.nativeApplicationVersion || '';
  } catch { /* web, or a build without expo-application */ }
  cachedStamp = { app_version, runtime_version, native_build, native_version };
  return cachedStamp;
}

function reportClientError(path: string, method: string, status: number | undefined, message: string) {
  try {
    if (path.startsWith('/telemetry')) return;
    const now = Date.now();
    errorReportTimes = errorReportTimes.filter((t) => now - t < 60_000);
    if (errorReportTimes.length >= 5) return;
    errorReportTimes.push(now);
    tokenStore
      .get()
      .then(async (token) => {
        if (!token) return;
        // Never let the stamp cost the report: a build that cannot answer
        // still sends the error, unversioned, which the admin list shows as
        // an unknown build rather than as a current one.
        let stamp: BuildStamp = {
          app_version: '', runtime_version: '', native_build: '', native_version: '',
        };
        try { stamp = await buildStamp(); } catch { /* report anyway */ }
        return fetch(`${BASE}/api/telemetry/client-error`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            endpoint: path.split('?')[0],
            method,
            status: status ?? null,
            message: String(message || '').slice(0, 300),
            platform: Platform.OS,
            ...stamp,
          }),
        });
      })
      .catch(() => undefined);
  } catch {
    // Telemetry must never interfere with the request it describes.
  }
}

// Replaying uses a bare fetch: going back through request() would re-queue a
// failure and loop.
let draining = false;
function drainQueue(): void {
  if (draining) return;
  draining = true;
  flushQueue(async (path, method, body) => {
    const token = await tokenStore.get();
    const res = await fetch(`${BASE}/api${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      // Carry the status so flushQueue can tell a permanent 4xx refusal (drop)
      // from a transient 5xx/429 (keep queued) without parsing the message.
      throw Object.assign(new Error(`${res.status}: ${await res.text()}`), { status: res.status });
    }
    return res.json().catch(() => ({}));
  })
    .then(({ sent, left }) => {
      if (sent > 0) cache.clear();
      patchOfflineState({ pending: left });
    })
    .catch(() => undefined)
    .finally(() => { draining = false; });
}

async function request<T = unknown>(
  path: string,
  opts: {
    method?: string; body?: unknown; headers?: Record<string, string>;
    /** Override the default budget. A call that uploads a photograph AND
     *  waits for a model to read it is not the same shape of request as
     *  fetching a list, and 30s was being applied to both. */
    timeoutMs?: number;
  } = {}
): Promise<T> {
  const token = await tokenStore.get();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    // Which platform this request comes from — the backend counts distinct
    // daily-active users per platform from it, so "web vs app" is answerable
    // (web users can't buy through the store, so the split explains conversion).
    'X-Client-Platform': Platform.OS,
    ...(opts.headers || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let lastError: unknown;

  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    if (attempt > 0) {
      await sleep(RETRY_BASE_MS * Math.pow(2, attempt - 1));
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(),
                                 opts.timeoutMs ?? REQUEST_TIMEOUT_MS);

    let res: Response;
    try {
      res = await fetch(`${BASE}/api${path}`, {
        method: opts.method || 'GET',
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timeoutId);
      // Check the error name directly — `DOMException` is not a defined global
      // on Hermes (release builds), so referencing it here would itself throw.
      const isAbort = (err as { name?: string })?.name === 'AbortError';
      const isGet = !opts.method || opts.method.toUpperCase() === 'GET';
      // A timeout (AbortError) on a GET is safe to retry — this rides out a
      // cold backend start (Railway wake-up). Never retry a non-GET on timeout:
      // the write may have landed, and a retry could duplicate it.
      if (isAbort && !isGet) {
        reportClientError(path, opts.method || 'GET', undefined, `timeout: ${(err as Error)?.message || err}`);
        throw err;
      }
      // Network error or GET timeout — retry if we have attempts left.
      lastError = err;
      if (attempt < RETRY_MAX) continue;
      reportClientError(path, opts.method || 'GET', undefined, `network: ${(err as Error)?.message || err}`);

      // Out of attempts. A shopping list you cannot read in the shop is the
      // one failure a household app cannot afford: serve the last copy.
      if (isGet && isSnapshotPath(path)) {
        const snap = await loadSnapshot<T>(path);
        if (snap) {
          setServingFromCache(true);
          return snap.data;
        }
      }
      // Ticking something off with no signal is remembered, not lost. Only
      // writes that state a final value are queued (see offline.ts).
      if (!isGet && isQueueablePath(path, opts.method || 'GET')) {
        await enqueueWrite(path, opts.method || 'PATCH', opts.body);
        patchOfflineState({ fromCache: true, pending: await queuedCount() });
        return ({ ...(opts.body as object), queued: true } as unknown) as T;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    // Retry on 5xx — but only GETs. A non-GET may have committed server-side
    // before the error surfaced, so retrying it risks a duplicate write (a
    // second card, a second allowance payment). This is the same rule the
    // timeout path above applies; it was missing here.
    if (res.status >= 500 && res.status < 600) {
      const is5xxGet = !opts.method || opts.method.toUpperCase() === 'GET';
      if (is5xxGet && attempt < RETRY_MAX) {
        lastError = Object.assign(new Error(`${res.status}`), { status: res.status });
        continue;
      }
      // Out of retries, or a write we won't retry. A reachable-but-erroring
      // backend is still an outage from where the user stands, so serve the
      // last good copy of a readable list rather than an error screen — the
      // same fallback the network-error path already gives, previously denied
      // whenever the outage happened to be a 5xx instead of a dropped socket.
      if (is5xxGet && isSnapshotPath(path)) {
        const snap = await loadSnapshot<T>(path);
        if (snap) {
          setServingFromCache(true);
          return snap.data;
        }
      }
    }

    if (!res.ok) {
      const text = await res.text();
      // A 401 on a non-auth endpoint means the session expired or was revoked.
      // Clear the token and let the app return to the landing screen. Auth
      // endpoints (login/register/session) use 401 for bad credentials, so
      // they must not trigger a global sign-out.
      // 401 means two different things. On most endpoints it means the
      // session died and the app should return to the landing screen. On
      // these it means "wrong credentials" — a mistyped password, or a child
      // fumbling their PIN — and signing the household out over a typo would
      // be absurd. A wrong kid PIN used to log the parent out entirely.
      // All /kid/ routes ride the short-lived kid session, and the kid screen
      // owns its lifecycle: on a 401 it calls kidMode.leave() to restore the
      // parent token and returns to the picker. If the GLOBAL handler fired
      // here it would first clear the token, wipe the parent's snapshots, and
      // null the store user — dumping a still-signed-in parent on the landing
      // screen just because an overnight kid session lapsed. So exclude /kid/.
      const CREDENTIAL_PATHS = ['/auth/', '/kid/'];
      // ...except the ones under /auth/ where a 401 is not "wrong password" but
      // "this session is gone". /auth/me is the app's own session probe: a 401
      // there is the single clearest statement the server can make that the
      // token is dead. Sweeping it under the credential rule left the app
      // half-signed-in — the cached name and email still on screen while every
      // request failed — and the only way out was finding Log out by hand.
      //
      // Rare until today: sessions mostly ended by logging out. Now that
      // /auth/logout-everywhere exists, a session revoked from another device
      // is a normal thing to happen while the app is open.
      const SESSION_IS_GONE_PATHS = ['/auth/me'];
      const isCredentialCheck =
        CREDENTIAL_PATHS.some((p) => path.startsWith(p)) &&
        !SESSION_IS_GONE_PATHS.some((p) => path.startsWith(p));
      // Only a request that CARRIED a token can be told that token is dead.
      // A 401 to a request sent without one says nothing about the saved
      // sign-in, and must not delete it.
      // And not while the phone is handed to a child. The token then is the
      // child's, which every parent-only door refuses with a 401 (the chat
      // count asked on returning to the app, for one). That refusal is about
      // the child's pass, not the parent's session: signing the household out
      // over it dropped the parent on the sign-in page when they took the
      // phone back. The kid screen owns that session's end (kidMode.leave).
      const handedToChild = res.status === 401 && !isCredentialCheck && Boolean(token)
        && await kidMode.isActive().catch(() => false);
      if (res.status === 401 && !isCredentialCheck && token && !handedToChild) {
        noteSignOut('session_refused', path);
        await tokenStore.clear().catch(() => undefined);
        cache.clear();
        // A revoked session must not leave a readable copy of the household
        // behind — including the remembered identity that would let a cold
        // offline launch walk straight back in.
        await clearSnapshots().catch(() => undefined);
        resetOfflineState();
        if (unauthorizedHandler) unauthorizedHandler();
      }
      if (res.status === 402) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          const detail = (parsed.detail ?? parsed) as Record<string, unknown>;
          const err = Object.assign(
            new Error((detail?.message as string) || 'Plan limit reached'),
            { status: 402, planLimit: detail }
          );
          throw err;
        } catch (e) {
          if ((e as { planLimit?: unknown }).planLimit) throw e;
        }
      }
      throw Object.assign(new Error(`${res.status}: ${text}`), { status: res.status });
    }
    if (res.status === 204) return {} as T;
    const payload = (await res.json()) as T;
    // A good answer means the connection is back: keep the copy, tell the UI,
    // and push out anything that was ticked off while offline.
    setServingFromCache(false);
    if ((!opts.method || opts.method === 'GET') && isSnapshotPath(path)) {
      saveSnapshot(path, payload).catch(() => undefined);
    }
    drainQueue();
    return payload;
  }

  // 5xx retries exhausted.
  reportClientError(
    path,
    opts.method || 'GET',
    (lastError as { status?: number })?.status,
    `server: ${(lastError as Error)?.message || lastError}`,
  );
  throw lastError;
}

export type CardType = 'SIGN_SLIP' | 'RSVP' | 'TASK' | 'BIRTHDAY' | 'SCHOOL' | 'APPOINTMENT' | 'VACATION';
export type CardStatus = 'OPEN' | 'DONE';
export type Recurrence = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';
/**
 * Where in the house a card belongs. Mirrors ROOM_VALUES on the server, and
 * '' — not a member of this union — is how the app says "no room", which is
 * most cards: a dentist appointment is not in the bathroom.
 */
export type Room =
  | 'kitchen' | 'living' | 'dining' | 'bathroom' | 'bedroom'
  | 'kids' | 'utility' | 'hallway' | 'garden' | 'garage';

/**
 * A proposed event that has not been accepted yet. Produced by a calendar
 * sync today, and by a scanned document or a forwarded email later — the
 * review list does not care which, which is the point of the shape.
 */
export interface EventCandidate {
  candidate_id: string;
  type: CardType;
  title: string;
  description: string;
  due_date?: string | null;
  location: string;
  recurrence: Recurrence;
  source_kind: string;
  created_at: string;
}

export interface Card {
  card_id: string;
  /** What it is about, as a key from cardIcons.ts; null when nothing was
   *  sure. Guessed by the server from the title unless somebody chose. */
  icon?: string | null;
  /**
   * Only ever set on the reply to completing a RECURRING card: when the next
   * occurrence was spawned, and for when. The app says so — a chore that
   * reappears with a new date is otherwise indistinguishable from a tick that
   * did not save.
   */
  next_occurrence?: string;
  /**
   * Only on the reply to completing a TASK assigned to a child: who just
   * finished it. Nothing has been awarded — this used to pay them 5 stars
   * silently, which is how a parent came to find points on her daughter's page
   * that she had never given. The app offers; the parent decides.
   */
  child_finished?: { member_id: string; name: string };
  family_id: string;
  type: CardType;
  title: string;
  description?: string;
  assignee?: string;
  due_date?: string | null;
  /** Whether that date's clock time was chosen rather than defaulted.
   *  Only a chosen time takes part in the clash warning. */
  time_set?: boolean;
  status: CardStatus;
  source: 'AI' | 'MANUAL' | 'VOICE' | 'CAMERA' | 'CALENDAR';
  image_base64?: string | null;
  recurrence: Recurrence;
  reminder_minutes: number;
  /** Where it happens. Always a string from the server, "" when unset. */
  location?: string;
  /** Which room, if any. Always a string from the server, "" when unset. */
  room?: Room | '';
  created_at: string;
  completed_at?: string | null;
  completed_by_name?: string | null;
  google_event_id?: string | null;
  google_ical_uid?: string | null;
  external_source?: string | null;
  shared?: boolean;
  /** Narrower than the household: the assignee scope, the chosen people, or
   *  both (user ids). Absent means the ordinary shared/private rule. */
  visible_to?: string[] | null;
  /** The people explicitly picked, kept apart from the assignee scope so an
   *  edit can show the same chips it was saved with. */
  chosen_visible_to?: string[] | null;
  /** Write-only: member ids to share with. */
  visible_to_members?: string[];
  created_by_user_id?: string | null;
  /** Who created/assigned the card — so an assigned task can say "by Roland". */
  created_by_name?: string | null;
  // Set only by the shared-visibility view: who shared this item. Used to
  // name the person in the "what you see of them" direction.
  shared_by_name?: string;
}

export interface HandoffNote {
  note_id: string;
  family_id: string;
  member_id?: string;
  member_name?: string;
  text: string;
  author_name: string;
  author_user_id?: string;
  created_at: string;
  /** Whose handover this is. Null means it was left for the household, which
   *  is how every note behaved before addressing existed. */
  for_user_id?: string | null;
  /** Whether it is addressed to the person reading it — decided server-side,
   *  because a client matching on names puts the acknowledge button in front
   *  of the wrong person the moment a household has two Amas. */
  for_me?: boolean;
  i_wrote_it?: boolean;
  /** When someone said they had it. Not the same as having read it. */
  acked_at?: string | null;
  acked_by_name?: string | null;
}

export interface ShoppingItem {
  item_id: string;
  family_id: string;
  name: string;
  category: string;
  checked: boolean;
  added_by: string;
  created_at: string;
  /** The shop whose receipt ticked it, when a receipt did. */
  ticked_from?: string | null;
}

export interface Expense {
  expense_id: string;
  family_id: string;
  description: string;
  amount: number;
  category: string;
  child_member_id?: string;
  child_name?: string;
  paid_by_name: string;
  paid_by_user_id?: string;
  /** The tidied shop name — "Carrefour", not "CARREFOUR CITY 14EME". */
  merchant?: string | null;
  /** The date on the receipt (YYYY-MM-DD), which is not always the day it was added. */
  spent_on: string;
  created_at: string;
  /** Split 50/50 with the co-parent — counts toward the settle-up balance. */
  split?: boolean;
}

/** Shared-expense balance between the two parents, from the caller's view.
 *  `balance` > 0 means the other parent owes you; < 0 means you owe them. */
export interface SettlementInfo {
  enabled: boolean;
  balance: number;
  other_name?: string;
  other_user_id?: string;
  shared_count?: number;
}

export interface MerchantRow {
  merchant: string;
  total: number;
  visits: number;
  average: number;
}

export interface ExpenseMonth {
  month: string;            // YYYY-MM
  total: number;
  /** How many receipts this total is built from. A total without its coverage misleads. */
  count: number;
  /** False for the month still running — which is never compared to a finished one. */
  complete: boolean;
  by_merchant: MerchantRow[];
  /** Who paid, for co-parents settling up — the job this screen has always done. */
  by_person: Record<string, number>;
}

export interface ExpenseOverview {
  category: string | null;
  months: ExpenseMonth[];
  current: ExpenseMonth;
  days_into_month: number;
  /** Null until three finished months exist to average. */
  comparison: {
    month: string;
    total: number;
    usual: number;
    difference: number;
    basis_months: string[];
  } | null;
  range: { months: number; total: number; count: number; by_merchant: MerchantRow[] };
}

export interface ExpenseSummary {
  total: number;
  by_person: Record<string, number>;
  by_category: Record<string, number>;
  days: number;
}

export interface RoutineStep {
  label: string;
  duration_seconds: number;
}

export interface Routine {
  routine_id: string;
  family_id: string;
  name: string;
  icon?: string | null;
  steps: RoutineStep[];
  member_id?: string;
  /** Stars the child earns for completing it. */
  star_reward?: number;
  created_at: string;
}

/**
 * A "whose turn?" rotation: front seat, choosing the film. The people in
 * order, whose turn it is now and next, and the last few turns taken.
 */
export interface Turn {
  turn_id: string;
  name: string;
  icon?: string | null;
  member_ids: string[];
  current_member_id: string | null;
  next_member_id: string | null;
  history: { member_id: string; at: string; by: string }[];
  created_at: string;
  updated_at: string;
}

export interface ShoppingHistoryEntry {
  history_id: string;
  items: string[];
  created_at: string;
}

export interface FrequentItem {
  name: string;
  count: number;
}

export interface SavedMealPlan {
  plan_id: string;
  name: string;
  meals: { day: string; title: string; ingredients: string[] }[];
  created_at: string;
}

export interface MealPlan {
  meal_id: string;
  family_id: string;
  day: string;
  meal_type: string;
  title: string;
  ingredients: string[];
  notes?: string;
  /** Set when the meal came from the suggestion library, so its title can be
   *  re-rendered in the current language instead of frozen at creation time. */
  recipe_id?: string | null;
  /** Generated cooking methods, cached per language. */
  ai_recipe?: Record<string, AiRecipe>;
  /** Vegetarian rewrites, cached per language in their own slot so they never
   *  clash with the omnivore version above. */
  ai_recipe_vegetarian?: Record<string, AiRecipe>;
  created_at: string;
}

export interface AiRecipe {
  minutes: number;
  steps: string[];
  servings?: number;
  ingredients?: { name: string; qty: number | null; unit: string }[];
  title?: string;
  /** What to put on the plate beside the dish — a side, a sauce, a salad.
   *  Optional because recipes cached before this existed have none, and
   *  because the model is occasionally asked and gives nothing back. Short
   *  phrases, deliberately without amounts: the moment they carry quantities
   *  they are a second recipe the shopping list knows nothing about. */
  serve_with?: string[];
  /** Spices, herbs and aromatics that would LIFT the dish beyond what it
   *  strictly needs. Deliberately separate from `ingredients`: taste in a
   *  household is not one person's, and somebody who cannot stand coriander
   *  or cannot eat chilli has to be able to see what was suggested and leave
   *  it out. Everything here is optional by construction. */
  seasoning?: { name: string; note: string; optional?: boolean }[];
}

export type Diet = '' | 'vegetarian';

export interface Carpool {
  carpool_id: string;
  family_id: string;
  title: string;
  day_of_week: string;
  time: string;
  driver_name: string;
  pickup_kids: string[];
  notes?: string;
  created_at: string;
}

export interface AllowanceConfig {
  allowance_id: string;
  family_id: string;
  member_id: string;
  amount: number;
  frequency: string;
  created_at: string;
  /** Null until the first payment is recorded. */
  last_paid_at?: string | null;
  /** When the next payment is payable. A new allowance is due immediately. */
  next_due_at: string;
  is_due: boolean;
}

export interface AllowanceTxn {
  txn_id: string;
  family_id: string;
  member_id: string;
  amount: number;
  description: string;
  txn_type: string;
  created_at: string;
}

export interface Announcement {
  announcement_id: string;
  family_id: string;
  text: string;
  author_name: string;
  priority: string;
  created_at: string;
}

export interface ExpiryAlert {
  doc_id: string;
  title: string;
  category: string;
  expiry_date: string;
  days_left: number;
  status: string;
}

export interface WeeklyReport {
  period_start: string;
  period_end: string;
  tasks_completed: number;
  tasks_created: number;
  tasks_overdue: number;
  stars_earned: number;
  total_spent: number;
  expense_by_category: Record<string, number>;
  routines_completed: number;
  upcoming_deadlines: { title: string; due_date: string; type: string; assignee?: string }[];
}

export interface Chore {
  chore_id: string;
  family_id: string;
  title: string;
  icon?: string | null;
  frequency: string;
  assigned_members: string[];
  current_assignee?: string;
  rotate: boolean;
  /** Stars the assignee earns for finishing it. */
  star_reward?: number;
  last_rotated?: string;
  created_at: string;
}

export interface User {
  user_id: string;
  email: string;
  name: string;
  picture?: string;
  family_id: string;
  language: string;
  is_admin?: boolean;
  onboarding_completed?: boolean;
  /** Password account (asks for the password to delete) vs Google (asks for a
   *  typed confirmation instead). */
  has_password?: boolean;
  /** The address on the account is proven to be theirs (sign-up code, Google
   *  or Apple). Absent on an older server, which means "do not ask". */
  email_confirmed?: boolean;
  /** A restricted 13-17 account — routed to the teen view, not the full app. */
  is_teen?: boolean;
  is_helper?: boolean;
  /** When this account began (ISO). Tells a new install from a family meeting an update. */
  member_since?: string | null;
  /** Ask the one week-in question (answered or dismissed once, on any device). */
  day7_feedback_due?: boolean;
}

export interface TeenCard {
  card_id: string;
  title: string;
  due_date: string | null;
  status?: string | null;
  assignee?: string | null;
}

export interface TeenHome {
  name: string;
  tasks: TeenCard[];
  agenda: TeenCard[];
  /** Handovers with this teen's name on them, and only those — the server
   *  scopes it, so the device is never sent one it would have to filter out. */
  notes: HandoffNote[];
  stars: number;
  week_earned: number;
}

export interface ChatMessage {
  message_id: string;
  thread: string;
  sender_kind: 'parent' | 'teen';
  sender_name: string;
  text: string;
  created_at: string;
  /** The last moment anything about this message changed — sent, read, or
   *  edited. What `since` is advanced to; created_at cannot serve, because a
   *  message that has just been read has changed without becoming newer. */
  changed_at?: string;
  mine: boolean;
  /** The VIEWER has read this one. Drives the unread badge. */
  read: boolean;
  /** How many of the other people in this conversation have opened it. */
  seen_by?: number;
  /** How many other people are in this conversation at all. */
  audience?: number;
  /** Everyone else has read it. Absent on threads the server did not price. */
  seen?: boolean;
  /** The message this one answers, if any. */
  reply_to?: string;
  /** Who wrote the quoted message, and enough of it to recognise which one.
   *  A snapshot taken when the reply was sent, not a live join — so the quote
   *  still renders when the original has scrolled off the page. */
  reply_to_name?: string;
  reply_to_text?: string;
  /** Tallied per emoji, in palette order so the row does not reshuffle. */
  reactions?: { emoji: string; count: number; mine: boolean }[];
  /** Corrected after sending. Permanent — nothing ever clears it. */
  edited?: boolean;
}

/** How long you may correct what you sent. Must match CHAT_EDIT_WINDOW_MINUTES
 *  in backend/server.py — the server enforces it and a test holds the two
 *  together, so the app cannot offer an Edit button the server will refuse. */
export const CHAT_EDIT_WINDOW_MINUTES = 15;

/** Whether this message can still be corrected. The server decides for real;
 *  this is only so the app does not offer a button that would be refused. */
export function chatCanEdit(m: ChatMessage, now: number = Date.now()): boolean {
  if (!m.mine || !m.created_at) return false;
  const sent = Date.parse(m.created_at);
  if (Number.isNaN(sent)) return false;
  return now - sent <= CHAT_EDIT_WINDOW_MINUTES * 60 * 1000;
}

/** What you may react with. Must match CHAT_REACTIONS in backend/server.py —
 *  the server refuses anything else, and a test holds the two lists together. */
export const CHAT_REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🙏'];

export interface ChatThreadSummary {
  thread: string;
  title: string | null;
  is_adults: boolean;
  /** The whole-household room. */
  is_household?: boolean;
  /** A teen's single conversation with their parents. */
  is_parents?: boolean;
  /** parent | co-parent | teen | helper | child — what the other side is. */
  role?: string;
  /** Which roster row this conversation belongs to, so the app matches a person
   *  to their thread instead of rebuilding thread ids and hoping they agree. */
  member_id?: string;
  unread: number;
  last_text: string;
  last_at: string | null;
}

/** True when a normal endpoint refused a teen token (require_user's 403). The
 *  signal to switch the app into the restricted teen view. */
export function isTeenModeError(e: any): boolean {
  return e?.status === 403 && String(e?.message || '').includes('teen_mode');
}

export interface FamilyMember {
  member_id: string;
  family_id: string;
  name: string;
  role: string;
  avatar?: string | null;
  stars: number;
  /** Stars earned since Monday — the meter that gates weekend treats and drives
   *  the weekly ring. The `stars` field above is the untouched saved bank. */
  week_earned?: number;
  /** The target this week is measured against, and whether it has already been
   *  cashed in. Both come from the server so the app never keeps its own copy
   *  of a rule the server enforces. */
  weekly_target?: number;
  week_claimed?: boolean;
  has_pin?: boolean;
  has_account?: boolean;
  /** Set by GET /family/members: whether this row is the signed-in user, and
   *  whether they are the household founder (the only parent nobody can remove). */
  is_me?: boolean;
  is_founder?: boolean;
  /** What this member IS to the household, in one word, decided server-side:
   *  'owner' | 'parent' | 'helper' | 'teen' | 'child' | 'member'. The rule that
   *  separates a parent from a grandmother lives in the backend beside the
   *  permission checks that depend on it; a copy here would be a copy to get
   *  out of step. 'member' means an adult invited by relationship — show their
   *  `role` ("Grandma"), which is the family's own word for them. */
  standing?: string;
  /** A teen's own user_id — the key of their private chat thread. Null for a
   *  managed child (no account). Lets the app open the right thread by id. */
  user_id?: string | null;
  /** A child's age, 1-17. Null when nobody has set one — children added before
   *  this existed have no age, and a guess would be worse than none. */
  age?: number | null;
}

/**
 * A child's key facts — what a family IS, as opposed to what it is doing.
 *
 * Two tiers, decided server-side. Care facts (allergies, medicines, the
 * doctor, the school) reach every adult trusted with the child, because a
 * nanny who cannot see the allergy cannot do the job. The identifiers
 * (`medical_number`, `insurance_policy`) are full members only and are simply
 * ABSENT for a helper — `private_hidden` says so, because silence would send
 * them asking a parent for a number that is already recorded.
 */
/** One line per person who cannot eat something, and nothing else from their
 *  record — the meal planner has no business holding a health number. */
export interface FamilyAllergy {
  member_id: string;
  name: string;
  allergies: string;
}

/** One shot. `given_on` and `next_due` are ISO days ("2024-03-11") or '' —
 *  never a half-parsed guess, because a date that reads as an answer and is
 *  wrong is worse than an absent one. The server refuses anything else. */
export interface Vaccination {
  vax_id: string;
  name: string;
  given_on: string;
  next_due: string;
  note: string;
}

/** One medicine somebody is taking.
 *
 *  `times` are explicit clock times ("08:00"), never a frequency. Turning
 *  "three times a day" into moments is a decision a person makes looking at
 *  the label; storing the result means nothing downstream has to guess. */
export interface Medicine {
  med_id: string;
  name: string;
  dose: string;
  /** "HH:MM", sorted, at most six. */
  times: string[];
  starts_on: string;
  ends_on: string;
  note: string;
  /** The day it stopped ("Arrêté"), or '' while it is taken. */
  stopped_on: string;
}

export interface MemberRecord {
  allergies: string;
  conditions: string;
  medications: string;
  blood_group: string;
  doctor_name: string;
  doctor_phone: string;
  dentist_name: string;
  dentist_phone: string;
  emergency_name: string;
  emergency_phone: string;
  school_name: string;
  teacher_name: string;
  clothes_size: string;
  shoe_size: string;
  /** Full members only — absent, not empty, for a helper. */
  medical_number?: string;
  insurance_policy?: string;
  /** Newest first, undated last — the order "when was the last one?" is
   *  asked in. Sorted by the server so the app and the web app agree. */
  vaccinations: Vaccination[];
  medicines: Medicine[];
  private_hidden: boolean;
  can_edit: boolean;
}

export interface Reward {
  reward_id: string;
  family_id: string;
  title: string;
  cost_stars: number;
  icon?: string | null;
  /** A weekend treat is paid from this week's earnings, not just the bank. */
  weekend?: boolean;
  created_at: string;
}

export interface Redemption {
  redemption_id: string;
  family_id: string;
  member_id: string;
  reward_id?: string | null;
  /** Copied at redeem time, so renaming or deleting a reward never rewrites
   *  what a child was promised. */
  reward_title: string;
  reward_icon?: string | null;
  cost_stars: number;
  /** Claimed with a full week rather than paid for out of the saved balance. */
  weekly?: boolean;
  status: 'pending' | 'fulfilled' | 'cancelled';
  created_at: string;
  fulfilled_at?: string | null;
  cancelled_at?: string | null;
}

export interface StarTransaction {
  transaction_id: string;
  family_id: string;
  member_id: string;
  delta: number;
  reason?: string | null;
  created_by_user_id?: string | null;
  created_by_name?: string | null;
  created_at?: string | null;
  /** The day the star was for — set when a parent fills in a missed day. */
  awarded_for?: string | null;
  /** What the entry is: 'starting' | 'earn' | 'adjust' | 'spend' | 'refund'.
   *  Only 'earn' and 'adjust' move the weekly meter — a redeemed reward comes
   *  out of the saved bank and leaves the week alone. Null on entries written
   *  before the field existed. */
  kind?: string | null;
}

export interface MetricRow {
  date: string;
  name: string;
  count: number;
}

/** One upgrade wall, and what happened to the households that reached it. */
export interface PaywallRow {
  feature: string;
  hits: number;
  households: number;
  households_now_paying: number;
}

export interface PaywallReport {
  days: number;
  /** False means no gate can fire at all — an empty table then means the walls
   *  are switched off, not that nobody wants to pay. Read this first. */
  paywall_live: boolean;
  walls: PaywallRow[];
  households_hitting_any_wall: number;
  households_total: number;
  households_paying: number;
}

export interface FunnelSummary {
  window_days: number;
  total_users: number;
  signups: number;
  onboarded: number;
  invites_sent: number;
  invites_accepted: number;
  /** Households with a second ADULT. Member rows include children, so a count
   *  of those answered a different question — and disagreed with retention. */
  two_plus_adult_households: number;
  sharing_households: number;
  active_1d: number;
  active_7d: number;
}

/**
 * The kids' wedge as a funnel: of the households created in the window, how
 * many named a child, gave a first star, saw a chore finished, were still
 * there in week two, and pay. Each step is a subset of the one before; week
 * two carries its own denominator because a household under seven days old
 * cannot have had one yet.
 */
export interface KidsFunnel {
  window_days: number;
  new_households: number;
  with_children: number;
  first_star: number;
  chore_done: number;
  week_two_eligible: number;
  week_two_active: number;
  paying: number;
}

/**
 * Retention, counted in ADULTS rather than members: a child profile is a
 * family_members row but not an account, so a household is shared here only
 * when a second person actually holds one. The funnel counts it the same way
 * now — it used to count member rows, which made a lone parent with two kids
 * look shared and made the two halves of one screen disagree.
 */
export interface RetentionSummary {
  generated_at: string | null;
  window_weeks: number;
  accounts: { total: number; active_1d: number; active_7d: number; active_30d: number };
  households: {
    total: number;
    solo_adult: number;
    two_plus_adults: number;
    two_plus_adults_active_7d: number;
  };
  /** Null, not zero, when a population is empty — nothing to divide. */
  weekly_return_rate: { solo_adult_pct: number | null; two_plus_adults_pct: number | null };
  cohorts: { week: string; signups: number; still_active: number; retained_pct: number | null }[];
}

/**
 * Why invitations do not become co-parents. The outcome split is the point:
 * "never signed up" is a delivery/wording problem, "signed up but not joined"
 * is a broken join — opposite fixes, and the funnel's single acceptance
 * percentage cannot tell them apart.
 */
export interface InviteBreakdown {
  generated_at: string | null;
  window_days: number;
  status: {
    sent: number; accepted: number; pending: number; expired: number;
    oldest_pending_days: number | null;
  };
  outcome: {
    in_the_household: number;
    signed_up_but_not_joined: number;
    never_signed_up: number;
    /** A shared link nobody has accepted yet. No address was ever attached, so
     *  there is no account to look for — deliberately NOT counted as "never
     *  signed up", which is a claim about a person we cannot identify. */
    outcome_not_known: number;
    joined_while_invite_still_pending: number;
  };
  /** For every accepted invite in the window: did the inviter hear it landed? */
  inviter_told?: {
    reached: number;
    unreachable: number;
    not_recorded: number;
  };
}

/** /api/metrics/timings — admin only. What the app FELT like, per timing.
 *  Buckets, not averages: an average hides the launches that felt broken. */
export interface TimingsReport {
  days: number;
  timings: {
    name: string;
    samples: number;
    mean_ms: number | null;
    median_bucket: string | null;
    labels: string[];
    buckets: number[];
    pct_in_slowest: number | null;
  }[];
}

/** /api/health/push — admin only. Answers the question a silent morning
 *  raises: was there nothing to say, or is the sender broken? */
export interface PushHealth {
  scheduler: {
    state: 'alive' | 'stalled' | 'never_ran' | 'disabled' | string;
    enabled: boolean;
    interval_seconds: number;
    booted_at: string | null;
    last_tick_at: string | null;
    seconds_since_tick: number | null;
    ticks: number;
    last_error: string | null;
  };
  reach: {
    people_reachable: number;
    active_phone_tokens: number;
    active_web_subscriptions: number;
    /** Active phone tokens per platform, e.g. { android: 0, ios: 1 }. */
    by_platform?: Record<string, number>;
  };
  jobs: {
    key: string;
    at: string;
    grace_minutes: number;
    served_today: number;
    waiting_now: number;
  }[];
  /** What Google and Apple said about sent pushes, from Expo's receipts. */
  delivery?: {
    receipts_last_checked_at: string | null;
    receipts_checked: number;
    tickets_pending: number;
    recent_errors: {
      at: string | null; stage: string; platform: string;
      error: string; message: string; token_tail: string;
    }[];
  };
  you: {
    reachable: boolean;
    timezone: string | null;
    local_time: string | null;
    reminders_enabled: boolean;
    claims: Record<string, string | null>;
  };
}

export interface AiHealth {
  key_configured: boolean;
  library_loaded: boolean;
  client_ready: boolean;
  sdk: string;
  model_env: string | null;
  model_resolved: string | null;
  model_candidates: string[];
  last_error: string | null;
  model_errors: Record<string, string>;
  features: string[];
}

export interface VersionAdoption {
  current_runtime: string;
  store_version: string;
  users_on_current_runtime: number;
  total_users_with_a_device: number;
  pct_on_current_runtime: number;
  by_runtime: Record<string, number>;
  by_app_version: Record<string, number>;
  devices_seen: number;
  devices_reporting_version: number;
}

export interface PlanAdoption {
  billing_live: boolean;
  total_families: number;
  by_stored_plan: Record<string, number>;
  paying_families: number;
  tester_households: number;
  free_premium_families: number;
  // Renamed server-side: it counts households that OPENED THE APP, which is
  // not the same as households that once registered a device. The screen kept
  // reading the old name and rendered a blank cell — a dashboard silently
  // showing nothing where a number belongs is worse than one showing zero.
  active_families: number;
  families_with_a_device: number;
  active_paying_families: number;
  pct_active_paying: number;
  active_free_premium_families: number;
}

/**
 * One thing a payment provider told us. The unmatched rows are the point: a
 * webhook we answered 200 to but could not place is a purchase that reached
 * nobody, and the provider will never send it again.
 */
export interface BillingEvent {
  source: 'revenuecat' | 'stripe' | 'sweep' | string;
  event_type: string;
  matched: boolean;
  family_id: string | null;
  app_user_id: string | null;
  product_id: string | null;
  plan: string | null;
  detail: string | null;
  received_at: string | null;
  /** What the twice-daily replay found last time it tried an unmatched row.
   *  Null until it has run once — which itself tells you something.
   *  'no_account' is the one that means real money is waiting for a person to
   *  match a store receipt to a buyer; 'not_entitled' means the subscription
   *  has since lapsed and there is nothing left to recover. Decided
   *  server-side (REPLAY_STATES) so the words below stay the only copy. */
  replay_state: string | null;
  replay_attempts: number;
  last_replay_at: string | null;
  /** Which store the money came through — APP_STORE, PLAY_STORE, STRIPE.
   *  Empty on rows written before it was recorded; the screen says so rather
   *  than guessing a platform. */
  store: string;
  /** A store's "is this endpoint alive?" ping — RevenueCat's dashboard test
   *  button. It matches no household, truthfully, and is not a lost payment.
   *  Decided server-side (is_test_billing_event) and computed on read, so the
   *  row already in production reclassifies itself. */
  is_test: boolean;
  /** "SANDBOX", "PRODUCTION", or "" when the store did not say. A sandbox
   *  event is a licence-test purchase: a real flow against test money, which
   *  is a different thing from a dashboard ping and worth telling apart when
   *  you are hunting for why a payment never arrived. */
  environment: string;
}

export interface BillingEventLog {
  revenuecat_configured: boolean;
  stripe_configured: boolean;
  sweep_enabled: boolean;
  /** False means nothing has EVER arrived — the webhook is not pointed at us. */
  ever_received: boolean;
  last_event_at: string | null;
  /** When the store last reached us on purpose. "Nothing has ever arrived"
   *  and "the only thing that arrived was a test" are different situations:
   *  the second means the endpoint is wired and has simply sold nothing yet. */
  last_test_at: string | null;
  total: number;
  /** Purchases that reached no household. Excludes test pings — see is_test. */
  unmatched: number;
  by_source: Record<string, number>;
  /** Real purchases by store, test events excluded. A missing APP_STORE key
   *  means no iPhone has ever bought anything — a finding, not missing data. */
  purchases_by_store: Record<string, number>;
  events: BillingEvent[];
}

/** One line read off a till receipt, before anyone has confirmed it. */
/** Something in Recently deleted, as the bin lists it. */
export interface TrashEntry {
  trash_id: string;
  kind: 'shopping_item' | 'card' | 'vault_doc' | 'expense' | 'meal' | 'saved_plan' | string;
  label: string;
  deleted_by_name: string;
  deleted_at: string;
  expires_at: string;
  /** Set when one delete removed several things (a cleared list). */
  batch_id: string | null;
}

export interface ScannedReceiptItem {
  name: string;
  /** null when the amount could not be read — then there is no unit price. */
  qty: number | null;
  unit: 'kg' | 'g' | 'l' | 'ml' | 'piece' | string;
  line_total: number;
  /** Only ever set when qty is real. A price with no amount cannot be compared. */
  unit_price: number | null;
  unsure: boolean;
}

/** A receipt read by the Home camera: always with its printed total. */
export type CameraReceipt = ScannedReceipt & { total: number; reconciles: boolean };

export interface ScannedReceipt {
  shop: string;
  /** Empty when the date could not be read — the app asks rather than guessing. */
  date: string;
  /** The date as read off the paper, when the reader corrected it (a swapped
   *  day and month, a misread year). Empty or absent when it changed nothing. */
  date_read?: string;
  /** null when no total could be read (the top of a long receipt). */
  total: number | null;
  lines_total: number;
  /** False means the lines disagree with the printed total: show both, fix
   *  neither. null when there is no printed total to compare with. */
  reconciles: boolean | null;
  items: ScannedReceiptItem[];
  /** Lines the reader could not make into an item, left out and counted. */
  skipped?: number;
  /** Lines past the reader's limit, counted. */
  left_out?: number;
  /** How many photos the receipt was read from. */
  parts?: number;
  /** How many it may be read from (the server's limit). */
  max_parts?: number;
  /** Sent with the next part so it is not charged as another scan. */
  read_token?: string;
  /** Money off printed against the basket, counted in lines_total. */
  discounts?: number;
}

/** The last price this household paid for one thing, for the shopping list. */
export interface ShopPrice {
  name: string;
  name_key: string;
  unit: string;
  /** Per `unit` when `per_unit`, otherwise what one line cost. */
  price: number;
  per_unit: boolean;
  /** What the receipt printed for that line, and the amount it was for. */
  line_total: number | null;
  qty: number | null;
  shop: string;
  last_seen: string;
  /** How many receipts inside the window: 1 is shown as "seen once". */
  seen: number;
  /** Only when the price comparison itself is sure; null otherwise. */
  cheapest: {
    shop: string;
    saving: number;
    against: string;
    shops: { shop: string; unit_price: number; visits: number }[];
  } | null;
}

/** A regular purchase that is due again, from the family's receipts. */
export interface ShopDue {
  name: string;
  name_key: string;
  /** The usual gap between purchases, in days (the median). */
  every_days: number;
  /** Days since the last receipt with it. */
  last_days: number;
  purchases: number;
}

export interface ShopPrices {
  window_days: number;
  items: ShopPrice[];
}

export interface Subscriber {
  family_id: string;
  plan: string;
  paying: boolean;
  billing_source: 'stripe' | 'google_play' | null;
  /** Paid plan with no rail behind it — a testing-window leftover or an
   *  admin grant, not a subscriber. */
  unpaid_premium?: boolean;
  /** Getting premium without paying by ANY route, including the two that
   *  `unpaid_premium` cannot see: a household containing an admin/tester
   *  account, and the launch preview while no paid rail is configured. */
  premium_without_paying?: boolean;
  /** Why — 'preview' | 'admin_or_tester' | 'grandfathered' |
   *  'paid_plan_no_receipt'. A tester and a thanked early adopter are not
   *  freeloaders, and this is what tells them apart. */
  unpaid_reason?: string | null;
  billing_cycle: string | null;
  owner_name: string;
  owner_email: string;
  member_accounts: number;
  /** Has a live push token — reachable by notification. NOT "uses the app". */
  has_active_device: boolean;
  /**
   * When anyone in the household last used the app. Null only when nothing was
   * ever recorded — which is not the same as never having opened it, since
   * registering is opening it.
   */
  last_active: string | null;
  created_at: string | null;
  subscribed_at: string | null;
}

/** /api/admin/support-tickets — admin only. The support form's inbox. */
export interface SupportTicket {
  ticket_id: string;
  /** 'support' needs a reply; 'feedback' and 'day7' are opinions. */
  kind?: 'support' | 'feedback' | 'day7';
  family_id: string | null;
  user_id: string | null;
  user_email: string;
  user_name: string;
  subject: string;
  message: string;
  status: 'open' | 'closed' | string;
  created_at: string | null;
  closed_at: string | null;
  /** null: sent before delivery was tracked — nobody was ever told. */
  emailed: boolean | null;
  email_error?: string | null;
  pushed_devices: number;
  /** Answers sent from the admin screen, oldest first. Only replies that were
   *  actually emailed are ever listed. Absent on servers from before replies. */
  replies?: SupportReply[];
}

export interface SupportReply {
  reply_id: string;
  message: string;
  by_name: string;
  at: string | null;
}

export interface SupportInbox {
  generated_at: string | null;
  window_days: number;
  open: number;
  total: number;
  email_configured: boolean;
  inbox: string;
  never_delivered: number;
  tickets: SupportTicket[];
}

export interface SubscriberList {
  total: number;
  paying: number;
  /** Of `paying`, how many have a real payment rail behind them. A gap between
   *  the two means somebody is on a paid plan nobody charged for. */
  paying_verified: number;
  /** False means NO paid rail is configured, so every household is on the
   *  launch preview by design. Check this before reading anything below as a
   *  list of people to chase. */
  billing_live?: boolean;
  /** How many households get premium without paying, by any route. */
  premium_without_paying?: number;
  subscribers: Subscriber[];
}

export interface FamilyInvite {
  invite_id: string;
  family_id: string;
  email?: string | null;
  relationship?: string | null;
  label?: string | null;
  status: 'pending' | 'accepted' | 'expired';
  token?: string;
  invite_url?: string;
  created_at?: string | null;
  expires_at?: string | null;
  accepted_at?: string | null;
  accepted_by_email?: string | null;
  created_by_name?: string | null;
  /** The card promised to whoever accepts, and when they collected it. */
  handover_card_id?: string | null;
  handover_done_at?: string | null;
}

/** Something the inviter can hand to the person they are inviting. */
export interface HandoverCandidate {
  card_id: string;
  title: string;
  icon?: string;
  type?: string;
  due_date?: string | null;
  recurrence?: string;
}

/** What somebody sees before deciding whether to join a household. */
export interface InvitedHousehold {
  things_this_week: number;
  children: number;
  shopping_items: number;
}

export interface CalendarContact {
  email: string;
  name?: string | null;
  event_count: number;
  first_seen_at?: string | null;
  last_seen_at?: string | null;
  last_event_title?: string | null;
}

export interface NotificationSettings {
  card_reminders: boolean;
  /** Passports and vaccinations falling due. Its own switch: see the server. */
  deadline_alerts: boolean;
  new_card_alerts: boolean;
  chat_messages: boolean;
  updated_at?: string | null;
}
export interface CalendarImportResult {
  ok: boolean;
  imported: number;
  // A rescheduled meeting moves its card; a cancelled one removes it.
  updated?: number;
  removed?: number;
  skipped: number;
  // Cancelled in the calendar but kept here because the card is shared.
  cancelled_kept?: number;
  events_seen: number;
  contacts_found: number;
  contacts: CalendarContact[];
  days: number;
}

export type VaultVisibility = 'private' | 'shared' | 'selected';

export interface FamilyProfile {
  member_id: string;
  name: string;
  role: string;
  is_child: boolean;
  has_pin: boolean;
  /** The row belonging to whoever is holding the phone. */
  is_me: boolean;
}

export interface KidChore { card_id: string; title: string; due_date: string | null; icon?: string | null }

/** One of a child's jobs today, from GET /family/members/{id}/jobs. */
export interface MemberJob {
  chore_id: string;
  title: string;
  icon?: string | null;
  /** What finishing it pays. */
  star_reward: number;
  done: boolean;
  /** What it did pay, once done. */
  stars_awarded: number;
}

export interface MemberJobsToday {
  jobs: MemberJob[];
  done: number;
  total: number;
}

/** One of a child's chore-wheel jobs today, as their own screen reads it. */
export interface KidJob extends MemberJob {
  /** Ticked by the child and waiting for a grown-up to approve it. */
  waiting: boolean;
}

export interface KidHome {
  name: string;
  stars: number;
  week_earned?: number;
  chores: KidChore[];
  /** Absent from a server older than the jobs on the kid screen. */
  jobs?: KidJob[];
  rewards: Reward[];
  owed: Redemption[];
}

export type SearchKind = 'task' | 'event' | 'note' | 'document' | 'shopping' | 'meal';

export interface SearchHit {
  kind: SearchKind;
  id: string;
  title: string;
  subtitle: string;
  when: string;
  status: string;
}

export interface SearchResponse {
  query: string;
  results: SearchHit[];
  truncated: boolean;
}

export interface ActivityEntry {
  activity_id: string;
  actor_name: string;
  actor_user_id?: string | null;
  kind: 'task_created' | 'task_done' | 'task_assigned' | 'stars_awarded'
      | 'member_joined' | 'week_planned' | 'list_cleared' | 'doc_shared'
      | 'pot_pledge' | 'santa_opened';
  subject: string;
  /** Who the event landed on, for the ones that are about a person too. */
  target?: string;
  amount?: number | null;
  /** False for a private line only you see; true for a shared household one. */
  shared?: boolean;
  created_at: string;
}

export interface VaultDoc {
  doc_id: string;
  family_id: string;
  title: string;
  category: string;
  image_base64: string;
  mime_type?: string;
  file_name?: string | null;
  visibility?: VaultVisibility;
  /** Set when visibility is 'selected': the user ids who may see it. */
  visible_to?: string[] | null;
  owner_user_id?: string | null;
  owner_name?: string | null;
  /** When it runs out, or null. The server has always sent this; the type
   *  never declared it, so no screen could show or correct one. */
  expiry_date?: string | null;
  created_at: string;
}

export interface CapturedRecipe {
  title: string;
  minutes: number;
  servings: number;
  ingredients: { name: string; qty: number | null; unit: string }[];
  steps: string[];
}

/**
 * What one photograph turned out to be.
 *
 * `understood` is the honest field: false means the scan ran and produced
 * nothing usable, so the app should ask rather than present a guess. An
 * empty `vault_category` means the same thing about the drawer — the old
 * endpoint defaulted to "School", which is how a gas bill ended up filed
 * with the permission slips.
 */
export interface ScanResult {
  kind: 'document' | 'recipe' | 'shopping' | 'receipt';
  /** A till receipt, read line by line — on its way to the expenses. */
  // The Home camera's receipt pass only ever returns a receipt with a printed
  // total (backend validate_receipt_scan), since it files the expense at it.
  receipt?: CameraReceipt;
  /** A photographed shopping list, read item by item. Unsure reads come unticked. */
  shopping_items?: { name: string; unsure?: boolean }[];
  type: CardType;
  title: string;
  description: string;
  assignee: string;
  due_date?: string | null;
  vault_category?: string;
  amount?: string | null;
  save_to_vault?: boolean;
  understood?: boolean;
  /**
   * The photograph cropped to the document, when the server was confident
   * enough to crop it. Absent means it was left alone — the scan still
   * worked, there was simply nothing it would commit to.
   *
   * Use it in place of what the camera produced, so the card and the vault
   * keep the DOCUMENT rather than the table it was lying on.
   */
  cropped_image_base64?: string;
  /**
   * The server's judgement that this belongs on the calendar: an event type
   * AND a date. Decided there rather than here so the rule is written once and
   * tested — a date alone is a deadline, and an event with no date is not
   * something anyone can be reminded of.
   */
  is_event?: boolean;
  /** When the DOCUMENT stops being valid — a passport, a policy, a permit. */
  expires_on?: string | null;
  /** Where it happens, when the document says. */
  location?: string | null;
  recipe?: CapturedRecipe;
}

// 'duo' is the plan for two (a couple). Its stored id is its name.
export type Plan = 'village' | 'duo' | 'executive' | 'household' | 'family_office';
export type PaidTier = 'duo' | 'family' | 'household';
export type HouseholdLiving = 'solo' | 'couple' | 'family' | 'two_homes';
export type BillingCycle = 'monthly' | 'yearly';

/** A Free household's monthly taste of a paid feature (comes back on the 1st). */
export interface FreeTaste {
  limit: number;
  used: number;
  left: number;
  /** ISO date the taste comes back. */
  resets_on: string;
  /** Weekly report only: the week this month's report was opened for, and this week. */
  week?: string | null;
  this_week?: string;
}

/** What a household used during its trial, for the thank-you card. */
export interface TrialRecap {
  started_at: string | null;
  ends_at: string | null;
  ended: boolean;
  items: { key: 'chores' | 'stars' | 'meals' | 'pocket_money' | 'carpools' | 'gift_pots' | 'santa' | 'documents'; count: number }[];
  /** Each child's own trial, busiest first; empty for a household without children. */
  kids?: { member_id: string; name: string; chores: number; stars: number }[];
  /** The plan that fits this household, as the trial card recommends it. */
  recommended_plan?: Plan;
}

export interface Subscription {
  plan: Plan;
  billing_cycle: BillingCycle;
  /** A card subscription (Stripe) — managed and cancelled on Stripe's page. */
  billed_by_card?: boolean;
  /** Where the paid plan is billed; a switch has to happen there. */
  billed_through?: 'card' | 'app_store' | 'play_store' | null;
  /** Who bought a store subscription; only their store account can change it. */
  billing_owner_user_id?: string | null;
  billing_owner_name?: string | null;
  grandfathered: boolean;
  testing_window?: boolean;
  // Announced billing cutover date (ISO). When set and in the future, the app
  // shows a countdown instead of the plain free-preview notice.
  billing_starts_at?: string | null;
  children_count?: number;
  young_people_count?: number;
  updated_at: string;
  ai_scans_used: number;
  ai_scans_period_start: string;
  vault_bytes_used: number;
  members_count: number;
  limits: {
    max_members: number;
    ai_scans_per_month: number;
    vault_bytes: number;
    weekly_brief: boolean;
    multi_property: boolean;
    meal_planner: boolean;
    allowance: boolean;
    carpool: boolean;
    weekly_report: boolean;
    gift_pot: boolean;
    secret_santa: boolean;
  };
  price_monthly: number;
  price_yearly: number;
  admin_unlocked?: boolean;
  /** Duo is for two people with a login; false when the household has more. */
  duo_eligible?: boolean;
  duo_people_count?: number;
  /** A downgrade waiting for the renewal date, and when it lands. */
  pending_plan?: Plan | null;
  pending_plan_at?: string | null;
  /** The children's sections are put away (always on Duo, or by choice). */
  kids_sections_hidden?: boolean;
  /** The household's own choice, whatever the plan. */
  kids_sections_choice?: boolean;
  /** Free with children, past the notice period: children kept, hidden until Family. */
  children_locked?: boolean;
  /** Free with children, inside the notice period: the date it ends (ISO). */
  free_children_until?: string | null;
  /** A free trial in force (no card; nothing charged when it ends). */
  trial?: { plan: Plan; ends_at: string; days_left: number; recommended_plan?: Plan } | null;
  trial_used?: boolean;
  /** Set for 30 days after a trial ended on a household still on Free: the
   *  thank-you card reads it. */
  trial_ended_at?: string | null;
  /** Free only: what is left of this month's taste of each paid feature. */
  tastes?: Partial<Record<'meal_planner' | 'weekly_report', FreeTaste>>;
  /** A brand-new household is asked who lives in it, once, at setup. */
  household_setup_due?: boolean;
  household_living?: HouseholdLiving | null;
  // Alternating custody (garde alternée). Absent on older servers; off by
  // default. our_weeks is the ISO-week parity the children are in this home.
  custody?: CustodyConfig;
}

export interface CustodyConfig {
  enabled: boolean;
  our_weeks: 'even' | 'odd';
  away_label: string;
}

export interface Entitlements {
  plan: Plan;
  admin_unlocked?: boolean;
  members_count: number;
  pending_invites: number;
  member_slots_used: number;
  max_members: number;
  can_invite: boolean;
  ai_scans_used: number;
  ai_scans_limit: number;
  vault_bytes_used: number;
  vault_bytes_limit: number;
  weekly_brief: boolean;
  multi_property: boolean;
  features?: {
    meal_planner: boolean;
    allowance: boolean;
    carpool: boolean;
    weekly_report: boolean;
    gift_pot: boolean;
    secret_santa: boolean;
  };
}

export type GiftMethod = 'cash' | 'transfer' | 'gift' | 'other';

export interface GiftContribution {
  contrib_id: string;
  /** null for an outsider who joined via the share link (no account). */
  user_id: string | null;
  name: string;
  amount: number;
  method: GiftMethod | null;
  paid: boolean;
  source: 'member' | 'link';
  at: string | null;
}

/** A goal for the year: the family's, or one person's. */
export interface YearGoalStep {
  step_id: string;
  text: string;
  done: boolean;
  done_at: string | null;
}

export interface YearGoal {
  goal_id: string;
  year: number;
  /** Whose goal it is. Null is "together": the whole family's. */
  owner_member_id: string | null;
  title: string;
  steps: YearGoalStep[];
  steps_done: number;
  /** 1 to 12, or null when no month was named. */
  target_month: number | null;
  status: 'open' | 'achieved';
  achieved_at: string | null;
  created_at: string | null;
}

export interface YearGoalsBoard {
  /** False until the feature opens; the app then shows nothing of it. */
  available: boolean;
  year: number;
  goals: YearGoal[];
  max_per_owner: number;
  max_steps: number;
}

export interface GiftPot {
  pot_id: string;
  family_id: string;
  card_id: string | null;
  for_member_id: string | null;
  title: string;
  occasion: string;
  per_head: number;
  target_total: number | null;
  status: 'open' | 'closed';
  note: string | null;
  contributions: GiftContribution[];
  total_pledged: number;
  paid_total: number;
  contributor_count: number;
  /** What THIS viewer has already pledged (null if they haven't). */
  your_amount: number | null;
  /** The share token, once the organiser has turned on the link (else null). */
  share_token: string | null;
  shared: boolean;
  created_by_user_id: string;
  created_by_name: string;
  created_at: string | null;
  updated_at: string | null;
}

/** The minimal, safe view an invited outsider sees from the share link — no
 *  household data, no per-person amounts. Mirrors the backend allow-list. */
export interface PublicPot {
  title: string;
  occasion: string;
  per_head: number;
  target_total: number | null;
  total_pledged: number;
  contributor_count: number;
  status: 'open' | 'closed';
  note: string | null;
  organiser_name: string;
  contributors: { name: string; paid: boolean }[];
}

// ── Secret Santa ────────────────────────────────────────────────────────────

export type SantaStatus = 'draft' | 'matched' | 'sent' | 'closed';

export interface SantaParticipant {
  pid: string;
  name: string;
  source: 'member' | 'link';
  member_id: string | null;
  is_member: boolean;
  /** Optional phone OR email for an outsider, so the organiser can send their
   *  link from their own device. */
  contact: string | null;
  opened: boolean;
  /** The private one-match link token — outsiders only, and only once sent. */
  token: string | null;
}

export interface SantaDraw {
  draw_id: string;
  /** Set on the response to send: household members pushed. */
  members_notified?: number;
  family_id: string;
  title: string;
  budget: number | null;
  draw_by: string | null;
  status: SantaStatus;
  participants: SantaParticipant[];
  /** "Keep apart" pairs, as pairs of names (for display). */
  exclusions: [string, string][];
  participant_count: number;
  opened_count: number;
  viewer_is_participant: boolean;
  viewer_can_reveal: boolean;
  created_by_user_id: string;
  created_by_name: string;
  created_at: string | null;
  updated_at: string | null;
  sent_at: string | null;
}

/** The single match one person sees — nothing else about the draw. */
export interface SantaMatch {
  draw_title: string;
  budget: number | null;
  draw_by: string | null;
  organiser_name: string;
  giver_name: string;
  giftee_name: string;
}

export interface SantaParticipantInput {
  name: string;
  member_id?: string;
  contact?: string;
}

export interface PlanLimitError {
  error: 'plan_limit';
  feature: string;
  current_plan?: Plan;
  limit?: number;
  used?: number;
  message: string;
}

// Invalidate the cached plan-usage snapshots so counters (member slots,
// vault storage, AI scans, pending invites) refresh after a mutation that
// changes them, instead of showing stale values for the cache TTL.
/**
 * After a vault write has committed. The same rule createCard already follows
 * ("invalidate again after the write commits so a read that raced the
 * round-trip can't leave a pre-write snapshot cached for the TTL window"),
 * plus a signal to any vault screen already on screen, which otherwise sits
 * on the list it loaded mid-flight until the next focus or a restart.
 */
function settleVault<T>(result: T): T {
  cache.invalidate('listVault');
  invalidateUsageCaches();
  notifyVaultChanged();
  return result;
}

function invalidateUsageCaches() {
  cache.invalidate('getEntitlements');
  cache.invalidate('getSubscription');
}

// Force the next getSubscription() to hit the network. Used when polling for a
// plan change that just happened elsewhere (a Stripe webhook after checkout),
// where the cached copy would otherwise mask the update.
export function bustSubscriptionCache() {
  invalidateUsageCaches();
}

// Fire-and-forget first-party usage counter (count-only, no payloads). Never
// throws and never retries — losing an event is fine, bothering the user isn't.
export function logEvent(name: string): void {
  tokenStore.get().then((token) => {
    if (!token) return;
    fetch(`${BASE}/api/metrics/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name }),
    }).catch(() => undefined);
  }).catch(() => undefined);
}

/**
 * Fire-and-forget duration, in milliseconds. Same contract as logEvent: never
 * throws, never retries, and an unknown name is quietly dropped by the server
 * rather than surfaced here — an app build ahead of the server must not show a
 * person an error about telemetry.
 */
export function logTiming(name: string, ms: number): void {
  // Guard here as well as on the server: a NaN from a clock that misbehaved
  // would be sent as null and counted as zero, which reads as "instant".
  if (!Number.isFinite(ms) || ms < 0) return;
  const rounded = Math.round(ms);
  tokenStore.get().then((token) => {
    if (!token) return;
    fetch(`${BASE}/api/metrics/timing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ name, ms: rounded }),
    }).catch(() => undefined);
  }).catch(() => undefined);
}

/**
 * The device's IANA zone, e.g. "Europe/Paris". Sent with the push token because
 * the server needs it to fire a 07:30 digest at 07:30 where the person is —
 * nothing else in the app ever had to know. Empty if the platform will not say,
 * and the server falls back rather than guessing wrong.
 */
function deviceTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export const api = {
  // Auth
  // Sign in with Apple — required by the App Store in any app that also offers
  // Google sign-in. Apple hands over the name only on the FIRST authorisation,
  // so it rides along when present and is never sent blank afterwards.
  exchangeAppleSession: (identity_token: string, full_name?: string, invite_token?: string) =>
    request<{ user: User; session_token: string }>('/auth/apple', {
      method: 'POST',
      body: {
        identity_token,
        ...(full_name ? { full_name } : {}),
        ...(invite_token ? { invite_token } : {}),
        language: detectDeviceLang(),
      },
    }),
  exchangeSession: (session_id: string, invite_token?: string) =>
    request<{ user: User; session_token: string }>('/auth/session', {
      method: 'POST',
      body: { session_id, ...(invite_token ? { invite_token } : {}), language: detectDeviceLang() },
    }),
  registerWithEmail: (data: { name: string; email: string; password: string; invite_token?: string; language?: string }) =>
    request<{ user: User; session_token: string }>('/auth/register', { method: 'POST', body: data }),
  loginWithEmail: (data: { email: string; password: string; invite_token?: string }) =>
    request<{ user: User; session_token: string }>('/auth/login', { method: 'POST', body: data }),
  me: () => request<User>('/auth/me'),
  changePassword: (data: { current_password: string; new_password: string }) =>
    request<{ ok: boolean }>('/auth/change-password', { method: 'POST', body: data }),
  /** `email_configured` is a fact about the SERVER, not the account, so it
   *  gives nothing away — and it is the difference between "check your inbox"
   *  and waiting for a code that was never going to arrive. */
  requestPasswordReset: (email: string) =>
    request<{ ok: boolean; email_configured?: boolean }>(
      '/auth/request-password-reset', { method: 'POST', body: { email } }),
  resetPassword: (data: { email: string; code: string; new_password: string }) =>
    request<{ user: User; session_token: string }>('/auth/reset-password', { method: 'POST', body: data }),
  // auto: the app's own send when the card first shows; the server then keeps
  // a code that is still valid instead of replacing the one in the inbox.
  sendEmailCode: (auto = false) =>
    request<{ ok: boolean; already_confirmed?: boolean; sent?: boolean; kept?: boolean; email_configured?: boolean }>(
      '/auth/email/send-code', auto ? { method: 'POST', body: { auto: true } } : { method: 'POST' }),
  confirmEmailCode: (code: string) =>
    request<{ ok: boolean; user: User }>('/auth/email/confirm', { method: 'POST', body: { code } }),
  logout: () => {
    cache.clear();
    return request('/auth/logout', { method: 'POST' });
  },
  deleteAccount: (data: { password?: string; confirm?: boolean }) => {
    cache.clear();
    return request<{ ok: boolean; deleted_household: boolean }>(
      '/auth/delete-account', { method: 'POST', body: data });
  },
  setLanguage: (language: string) =>
    request('/auth/language', { method: 'PATCH', body: { language } }),
  /** A copy of everything this person can see, as one JSON document. Images
   *  and files stay out unless asked for: a household's scans run to
   *  megabytes and a copy of one's data should not need a good connection. */
  exportMyData: (includeFiles = false) =>
    request<Record<string, unknown>>(`/auth/export${includeFiles ? '?include_files=true' : ''}`),
  completeOnboarding: () =>
    request<User>('/auth/complete-onboarding', { method: 'POST' }),
  /** The things this household could hand to somebody it invites. */
  getHandoverCandidates: () =>
    request<{ candidates: HandoverCandidate[] }>('/family/invite/handover-candidates'),
  invite: (email: string, relationship?: string, opts?: { is_teen?: boolean; age?: number; is_helper?: boolean; member_id?: string; handover_card_id?: string }) => {
    invalidateUsageCaches();
    const body: Record<string, unknown> = { email };
    if (relationship) body.relationship = relationship;
    // The one thing being handed over. The screens require a choice before
    // they let an adult invitation be sent; the server accepts one without,
    // so an older build can still invite somebody.
    if (opts?.handover_card_id) body.handover_card_id = opts.handover_card_id;
    if (opts?.is_teen) {
      body.is_teen = true;
      if (opts.age != null) body.age = opts.age;
      // Names the child, so the server can check the age claimed here against
      // the age already on record instead of trusting the form.
      if (opts.member_id) body.member_id = opts.member_id;
    }
    if (opts?.is_helper) body.is_helper = true;
    return request<{
      ok: boolean;
      sent: boolean;
      status: string;
      message: string;
      invite: FamilyInvite;
      invite_url?: string;
      error?: string;
      email_provider?: string;
      email_error?: string;
    }>('/family/invite', {
      method: 'POST',
      body,
    });
  },
  createInviteLink: (opts?: { relationship?: string; label?: string; is_helper?: boolean; handover_card_id?: string }) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; invite: FamilyInvite; invite_url: string }>('/family/invite/link', {
      method: 'POST',
      body: opts && (opts.relationship || opts.label || opts.is_helper || opts.handover_card_id) ? opts : {},
    });
  },
  getMetricsSummary: (days = 14) =>
    request<{ days: number; rows: MetricRow[] }>(`/metrics/summary?days=${days}`),
  getMetricsFunnel: (days = 30) =>
    request<FunnelSummary>(`/metrics/funnel?days=${days}`),
  getKidsFunnel: (days = 30) =>
    request<KidsFunnel>(`/metrics/kids_funnel?days=${days}`),
  /** Which upgrade walls households actually reach — the pricing read-out. */
  getMetricsPaywall: (days = 30) =>
    request<PaywallReport>(`/metrics/paywall?days=${days}`),
  getMetricsRetention: (weeks = 8) =>
    request<RetentionSummary>(`/metrics/retention?weeks=${weeks}`),
  /** People this household invited who never made it in — feeds the re-send nudge. */
  strandedInvites: () =>
    request<{
      /** Null for a SHARED LINK: it never carried an address. */
      email: string | null;
      /** What the inviter called them when they made the link, if anything. */
      label: string | null;
      relationship: string | null;
      /** waiting = still pending, in date, and old enough that silence is the
       *  answer. It used to take the full 60-day window to hear anything. */
      reason: 'signed_up' | 'expired' | 'waiting';
      days_ago: number | null;
      invited_at: string | null;
    }[]>('/family/invites/stranded'),
  getInviteBreakdown: (days = 30) =>
    request<InviteBreakdown>(`/metrics/invites?days=${days}`),
  // AI reliability probe (admin). probe=0 is free (reports configured state);
  // probe=1 does one tiny real generation. The Metrics screen uses probe=0.
  getAiHealth: () =>
    request<AiHealth>('/health/ai'),
  getPushHealth: () =>
    request<PushHealth>('/health/push'),
  getVersionAdoption: () =>
    request<VersionAdoption>('/admin/version-adoption'),
  getPlanAdoption: () =>
    request<PlanAdoption>('/admin/plan-adoption'),
  getTimings: (days = 14) =>
    request<TimingsReport>(`/metrics/timings?days=${days}`),
  getSubscribers: () =>
    request<SubscriberList>('/admin/subscribers'),
  /** Every message sent through the in-app support form, open first. */
  getSupportTickets: (days = 365) =>
    request<SupportInbox>(`/admin/support-tickets?days=${days}`),
  closeSupportTicket: (ticketId: string) =>
    request<{ ok: boolean; ticket_id: string; status: string }>(
      `/admin/support-tickets/${encodeURIComponent(ticketId)}/close`, { method: 'POST' }),
  /** Email an answer to the person who wrote in; `close` also marks it handled.
   *  A 502 means the email did not go and nothing was saved. */
  replySupportTicket: (ticketId: string, message: string, close = false) =>
    request<{ ok: boolean; ticket: SupportTicket }>(
      `/admin/support-tickets/${encodeURIComponent(ticketId)}/reply`,
      { method: 'POST', body: { message, close } }),
  getBillingEvents: (limit = 40) =>
    request<BillingEventLog>(`/admin/billing-events?limit=${limit}`),
  listInvites: () => request<FamilyInvite[]>('/family/invites'),
  completeInvite: (inviteId: string) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; joined: boolean; member_email: string }>(
      `/family/invites/${inviteId}/complete`,
      { method: 'POST' },
    );
  },
  deleteInvite: (inviteId: string) => {
    invalidateUsageCaches();
    return request<{ ok: boolean }>(`/family/invites/${inviteId}`, { method: 'DELETE' });
  },
  getInvite: (token: string) =>
    request<{
      invite_id: string;
      status: string;
      inviter_name: string;
      relationship?: string | null;
      email?: string;
      expires_at?: string | null;
      /** The one thing put aside for whoever accepts. Null when none was chosen,
       *  or when it was finished before they looked. */
      handover?: HandoverCandidate | null;
      /** How big the household is. Counts only — never its contents. */
      household?: InvitedHousehold;
    }>(`/family/invite/${encodeURIComponent(token)}`),
  listClientErrors: () =>
    request<{
      error_id: string;
      name?: string | null;
      endpoint: string;
      method?: string;
      status?: number | null;
      message?: string;
      platform?: string;
      /** Which build reported it. "" for a row written before this existed,
       *  or an install too old to send it — which is itself the answer. */
      app_version?: string;
      runtime_version?: string;
      /** The INSTALLED binary, which is what a native failure belongs to.
       *  app_version describes the OTA bundle and reads 1.1.0 on every build
       *  ever made; native_build is the Android versionCode, incremented per
       *  build by EAS. Prefer it when deciding whether a row needs a user to
       *  update or an engineer to look. */
      native_build?: string;
      native_version?: string;
      created_at?: string | null;
    }[]>('/telemetry/client-errors'),
  // Deliberately bland URL: one family device blocks every path containing
  // "invite" or "membership" (keyword filter lists) — discovery and
  // acceptance both live at a name no list targets.
  // `seenToken` names the ONE invitation the card actually showed (header, like
  // the redeem path, so the URL stays the one that device lets through).
  invitesForMe: (seenToken?: string) =>
    request<{ token: string; inviter_name: string; relationship?: string | null }[]>(
      '/family/updates',
      seenToken ? { headers: { 'X-Seen': seenToken } } : {},
    ),
  // Deliberately bland path: ad-block filter lists kill URLs containing
  // words like "accept" ("Load failed" on the invitee's iPhone on both
  // Wi-Fi and 5G). "membership" appears on no blocklist.
  acceptInvite: (token: string) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; joined: boolean; user: User }>('/family/membership', {
      method: 'POST',
      body: { token },
    });
  },
  // GET twin used when the POST dies in the network layer (some networks
  // and blockers drop cross-origin POSTs while identical GETs sail through).
  acceptInviteViaGet: (token: string) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; joined: boolean; user: User }>(
      `/family/membership?token=${encodeURIComponent(token)}`,
    );
  },
  // Last-resort accept over the discovery URL itself. The join card only
  // exists because THIS exact request succeeded moments earlier, so this
  // request shape provably passes whatever the device blocks — anyone who
  // can see the offer can take it. The token rides a HEADER, not the query:
  // one field blocker matched query strings too, and content-blocker rules
  // match URLs but cannot see headers — this request is byte-identical in
  // URL and method to the one that populated the card.
  acceptInviteViaDiscovery: (token: string) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; joined: boolean; user: User }>(
      '/family/updates',
      { headers: { 'X-Confirm': token } },
    );
  },
  // `review` stages the events instead of writing them straight into the
  // calendar; the app then shows what was found and the person keeps or drops
  // each one. Passed explicitly rather than defaulted server-side so an older
  // build, which cannot show the review list, keeps its old behaviour instead
  // of importing into a queue nobody can open.
  importGoogleCalendar: (access_token: string, days = 30, review = false) =>
    request<CalendarImportResult>('/calendar/import', {
      method: 'POST',
      body: { access_token, days, review },
    }),
  importMicrosoftCalendar: (access_token: string, days = 30, review = false) =>
    request<CalendarImportResult>('/calendar/import-microsoft', {
      method: 'POST',
      body: { access_token, days, review },
    }),
  // A scanned document the model read as an appointment. Staged, not created:
  // it joins the same review list a calendar sync fills, so the keep-or-share
  // decision is made in one place.
  stageScannedEvent: (body: {
    title: string;
    description?: string;
    due_date: string;
    type?: string;
    location?: string | null;
    reminder_minutes?: number;
  }) =>
    request<{ ok: boolean; staged: boolean; candidate_id?: string; reason?: string }>(
      '/calendar/candidates/from-scan', { method: 'POST', body }),
  listEventCandidates: () =>
    request<{ candidates: EventCandidate[]; count: number }>('/calendar/candidates'),
  decideEventCandidates: (body: {
    keep: string[];
    drop: string[];
    shared: boolean;
    assignee?: string | null;
  }) =>
    request<{ ok: boolean; created: number; dropped: number; remaining: number }>(
      '/calendar/candidates/decide', { method: 'POST', body }),
  listCalendarContacts: () => request<CalendarContact[]>('/calendar/contacts'),
  // Family
  familyMembers: () => {
    const cacheKey = 'familyMembers';
    const cached = cache.get<FamilyMember[]>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<FamilyMember[]>('/family/members').then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  createFamilyMember: (data: { name: string; starting_stars?: number; pin?: string }) => {
    cache.invalidate('familyMembers');
    invalidateUsageCaches();
    return request<FamilyMember>('/family/members', {
      method: 'POST',
      body: data,
    });
  },
  deleteFamilyMember: (member_id: string) => {
    cache.invalidate('familyMembers');
    invalidateUsageCaches();
    return request(`/family/members/${member_id}`, { method: 'DELETE' });
  },
  /** Claim the week's treat. Costs no stars — the week already paid for it. */
  claimWeeklyTreat: (member_id: string, title: string) => {
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; redemption: Redemption }>(
      `/family/members/${member_id}/weekly-claim`,
      { method: 'POST', body: { title } },
    );
  },
  /** `awarded_for` credits an earlier day of THIS week, for a parent catching
   *  up — without it, Tuesday's job lands on Sunday. The device's zone goes
   *  with it so "today" is the parent's today, not Greenwich's. */
  adjustMemberStars: (member_id: string, data: { delta: number; reason?: string; awarded_for?: string }) => {
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; member: FamilyMember; transaction: StarTransaction }>(
      `/family/members/${member_id}/stars`,
      {
        method: 'POST',
        body: { ...data, timezone: deviceTimeZone() },
      }
    );
  },
  memberStarHistory: (member_id: string) =>
    request<StarTransaction[]>(`/family/members/${member_id}/star-history`),
  /** A child's jobs today: the chore wheel as it sits with them, and what is
   *  already done. "Today" is this device's today, so a job ticked at 23:30
   *  does not move to tomorrow because Greenwich has turned over. */
  /** How the household's chore wheel is going this week: done so far, and
   *  what the wheel asks for in a week. The Family tab's "This week" card. */
  familyJobsWeek: () => request<{ done: number; total: number }>('/family/jobs/week'),
  memberJobs: (member_id: string) =>
    request<MemberJobsToday>(
      `/family/members/${member_id}/jobs?timezone=${encodeURIComponent(deviceTimeZone() || '')}`),
  updateFamilyMember: (
    member_id: string,
    // weekly_target: how many stars this child's week is measured against.
    // Send 0 to go back to the household default.
    data: { name?: string; avatar?: string; age?: number; weekly_target?: number },
  ) => {
    cache.invalidate('familyMembers');
    return request<FamilyMember>(`/family/members/${member_id}`, { method: 'PATCH', body: data });
  },
  setMemberPin: (member_id: string, pin: string) => {
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; has_pin: boolean }>(`/family/members/${member_id}/pin`, {
      method: 'PUT',
      body: { pin },
    });
  },
  verifyMemberPin: (member_id: string, pin: string) =>
    request<{ ok: boolean; has_pin: boolean }>(`/family/members/${member_id}/verify-pin`, {
      method: 'POST',
      body: { pin },
    }),
  removeMemberPin: (member_id: string) => {
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; has_pin: boolean }>(`/family/members/${member_id}/pin`, {
      method: 'DELETE',
    });
  },
  aiAssign: (title: string, description?: string, type?: string) =>
    request<{ assignee: string }>('/ai/assign', {
      method: 'POST',
      body: { title, description: description || '', type: type || 'TASK' },
    }),
  // Cards
  listCards: (status?: string) => {
    const cacheKey = `listCards:${status ?? ''}`;
    const cached = cache.get<Card[]>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<Card[]>(`/cards${status ? `?status=${status}` : ''}`).then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  /** The icon a title would get, shown beside the field as a person types.
   *  The server's guesser, not a copy of it: one keyword table, no drift. */
  guessCardIcon: (title: string, type?: string | null) =>
    request<{ icon: string | null }>(
      `/cards/icon-guess?title=${encodeURIComponent(title)}${type ? `&type=${encodeURIComponent(type)}` : ''}`),
  createCard: (data: Partial<Card>) => {
    cache.invalidatePrefix('listCards');
    // Invalidate again after the write commits so a read that raced the
    // round-trip can't leave a pre-write snapshot cached for the TTL window.
    return request<Card>('/cards', { method: 'POST', body: data }).then((r) => {
      cache.invalidatePrefix('listCards');
      return r;
    });
  },
  /** Completing a TASK assigned to a child returns `child_finished`. It does
   *  NOT award anything — the app offers the stars and the parent decides. */
  updateCard: (id: string, data: Partial<Pick<Card, 'type' | 'title' | 'description' | 'assignee' | 'due_date' | 'status' | 'recurrence' | 'reminder_minutes' | 'room' | 'shared' | 'visible_to_members' | 'icon'>>) => {
    cache.invalidatePrefix('listCards');
    return request<Card>(`/cards/${id}`, { method: 'PATCH', body: data }).then((r) => {
      cache.invalidatePrefix('listCards');
      return r;
    });
  },
  // Everything you've shared — exactly what your co-parent can see from you.
  /** Revoke sharing. A POST, not a queueable PATCH: a privacy revoke must
   *  never resolve optimistically while the item is still visible. */
  unshareCard: (id: string) =>
    request<Card>(`/cards/${id}/unshare`, { method: 'POST' }),

  // ---- The Gift Pot (pool for a birthday/occasion; a Family feature) -------
  // Goals for the year. Never cached: two parents edit the same board.
  yearGoals: (year: number) => request<YearGoalsBoard>(`/year-goals?year=${year}`),
  createYearGoal: (data: {
    year: number; owner_member_id: string | null; title: string;
    steps: { text: string }[]; target_month: number | null;
  }) => request<YearGoal>('/year-goals', { method: 'POST', body: data }),
  editYearGoal: (id: string, data: {
    title: string; steps: { step_id?: string; text: string }[];
    target_month: number | null;
  }) => request<YearGoal>(`/year-goals/${id}`, {
    method: 'PATCH',
    body: {
      title: data.title, steps: data.steps,
      ...(data.target_month ? { target_month: data.target_month } : { clear_target_month: true }),
    },
  }),
  tickYearGoalStep: (id: string, stepId: string, done: boolean) =>
    request<YearGoal>(`/year-goals/${id}/steps/${stepId}`, { method: 'POST', body: { done } }),
  setYearGoalAchieved: (id: string, achieved: boolean) =>
    request<YearGoal>(`/year-goals/${id}/achieved`, { method: 'POST', body: { achieved } }),
  deleteYearGoal: (id: string) => request<{ ok: boolean }>(`/year-goals/${id}`, { method: 'DELETE' }),
  listGiftPots: () => request<GiftPot[]>('/gift-pots'),
  getGiftPot: (id: string) => request<GiftPot>(`/gift-pots/${id}`),
  createGiftPot: (data: {
    card_id?: string; for_member_id?: string; title?: string;
    occasion?: string; per_head?: number; target_total?: number; note?: string;
  }) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>('/gift-pots', { method: 'POST', body: data }).then((r) => {
      cache.invalidatePrefix('listGiftPots');
      return r;
    });
  },
  // Edit a pot's details (organiser only). Only sent fields change; pass
  // clear_target to wipe the target rather than raise it.
  editGiftPot: (id: string, data: {
    title?: string; per_head?: number; target_total?: number; note?: string; clear_target?: boolean;
  }) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${id}`, { method: 'PATCH', body: data }).then((r) => {
      cache.invalidatePrefix('listGiftPots');
      return r;
    });
  },
  chipInGiftPot: (id: string, amount: number, method?: GiftMethod) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${id}/chip-in`, { method: 'POST', body: { amount, ...(method ? { method } : {}) } }).then((r) => {
      cache.invalidatePrefix('listGiftPots');
      return r;
    });
  },
  // Turn the share link on/off (invite the outer circle). Returns the pot with
  // its share_token.
  shareGiftPot: (id: string) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${id}/share`, { method: 'POST' });
  },
  unshareGiftPot: (id: string) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${id}/unshare`, { method: 'POST' });
  },
  // Organiser-only money controls.
  setContributionPaid: (potId: string, contribId: string, paid: boolean) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${potId}/contributions/${contribId}/paid`, { method: 'POST', body: { paid } });
  },
  removeContribution: (potId: string, contribId: string) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${potId}/contributions/${contribId}`, { method: 'DELETE' });
  },
  // The PUBLIC share link — no auth. Anyone with the token can view and join.
  getPublicPot: (token: string) => request<PublicPot>(`/pot/${encodeURIComponent(token)}`),
  joinPublicPot: (token: string, data: { name: string; amount: number; method?: GiftMethod }) =>
    request<PublicPot>(`/pot/${encodeURIComponent(token)}/join`, { method: 'POST', body: data }),
  closeGiftPot: (id: string) => {
    cache.invalidatePrefix('listGiftPots');
    return request<GiftPot>(`/gift-pots/${id}/close`, { method: 'POST' }).then((r) => {
      cache.invalidatePrefix('listGiftPots');
      return r;
    });
  },
  deleteGiftPot: (id: string) => {
    cache.invalidatePrefix('listGiftPots');
    return request<{ ok: boolean }>(`/gift-pots/${id}`, { method: 'DELETE' });
  },

  // ── Secret Santa ──────────────────────────────────────────────────────────
  listSantaDraws: () => request<SantaDraw[]>('/santa'),
  getSantaDraw: (id: string) => request<SantaDraw>(`/santa/${id}`),
  createSantaDraw: (data: {
    title?: string; budget?: number | null; draw_by?: string | null;
    participants: SantaParticipantInput[]; exclusions?: [string, string][];
  }) => {
    cache.invalidatePrefix('listSantaDraws');
    return request<SantaDraw>('/santa', { method: 'POST', body: data });
  },
  editSantaDraw: (id: string, data: {
    title?: string; budget?: number | null; draw_by?: string | null;
    participants?: SantaParticipantInput[]; exclusions?: [string, string][]; clear_budget?: boolean;
  }) => {
    cache.invalidatePrefix('listSantaDraws');
    return request<SantaDraw>(`/santa/${id}`, { method: 'PATCH', body: data });
  },
  shuffleSantaDraw: (id: string) => {
    cache.invalidatePrefix('listSantaDraws');
    return request<SantaDraw>(`/santa/${id}/shuffle`, { method: 'POST' });
  },
  sendSantaDraw: (id: string) => {
    cache.invalidatePrefix('listSantaDraws');
    return request<SantaDraw>(`/santa/${id}/send`, { method: 'POST' });
  },
  deleteSantaDraw: (id: string) => {
    cache.invalidatePrefix('listSantaDraws');
    return request<{ ok: boolean }>(`/santa/${id}`, { method: 'DELETE' });
  },
  /** The calling member's own match (once sent). */
  getMySantaMatch: (id: string) => request<SantaMatch>(`/santa/${id}/my-match`),
  /** The PUBLIC one-match reveal for an outsider's link token — no auth. */
  getPublicSantaMatch: (token: string) =>
    request<SantaMatch>(`/santa/match/${encodeURIComponent(token)}`),
  /** What this build should compare itself against. Unauthenticated: a client
   *  too old to be updated may also be too old to sign in cleanly. */
  appVersionInfo: () =>
    request<{ min_runtime: string; store_version: string; android_store_url?: string; ios_store_url?: string }>('/app/version-info'),
  /** The three counts the sharing panel states, from one source. */
  sharingSummary: () =>
    request<{ shared_out: number; shared_in: number; private: number }>('/cards/sharing-summary'),
  sharedWithCoparent: (direction: 'out' | 'in' = 'out') =>
    request<Card[]>(`/cards/shared?direction=${direction}`),
  // Share a private item with the co-parent (notifies them). Returns the updated card.
  shareCard: (id: string) => {
    cache.invalidatePrefix('listCards');
    return request<Card>(`/cards/${id}/share`, { method: 'POST' }).then((r) => {
      cache.invalidatePrefix('listCards');
      return r;
    });
  },
  deleteCard: (id: string) => {
    cache.invalidatePrefix('listCards');
    return request<{ ok: boolean; trash_id?: string | null }>(`/cards/${id}`, { method: 'DELETE' }).then((r) => {
      cache.invalidatePrefix('listCards');
      return r;
    });
  },
  // Vault
  listActivity: (limit = 12) =>
    request<ActivityEntry[]>(`/activity?limit=${limit}`),
  // Clear one line from the feed. A private line is deleted; a shared one is
  // hidden from your view only (the server decides which). Either way it
  // leaves your feed.
  deleteActivity: (id: string) =>
    request(`/activity/${id}`, { method: 'DELETE' }),
  // The lines this person cleared from Home, so what left the feed can be
  // found again (the completed-history screen) and put back.
  listHiddenActivity: () =>
    request<ActivityEntry[]>('/activity/hidden'),
  unhideActivity: (id: string) =>
    request(`/activity/${id}/unhide`, { method: 'POST' }),
  search: (q: string) =>
    request<SearchResponse>(`/search?q=${encodeURIComponent(q)}`),
  listAssignedToMe: () => request<Card[]>('/cards/mine'),

  // Kid mode. The session a child holds is refused by every other endpoint
  // on the server, so these are the only doors it opens.
  listProfiles: () =>
    request<{ profiles: FamilyProfile[]; kid_mode_ready: boolean }>('/family/profiles'),
  startKidSession: (member_id: string, pin: string) =>
    request<{ session_token: string; member: FamilyMember }>('/kid/session', {
      method: 'POST', body: { member_id, pin },
    }),
  exitKidSession: (pin: string) =>
    request<{ ok: boolean }>('/kid/exit', { method: 'POST', body: { pin } }),
  // Way out when the parent PIN is forgotten: a parent's account credentials,
  // which a child does not have. Clears the forgotten PIN on success.
  exitKidForgotPin: (email: string, password: string) =>
    request<{ ok: boolean }>('/kid/exit-forgot-pin', { method: 'POST', body: { email, password } }),
  // Parent side: teen tasks awaiting a star, and approving/dismissing them.
  getTeenApprovals: () =>
    request<{ approvals: {
      card_id: string; title: string;
      /** The name older builds read. `who` is the same value, under a name that
       *  is true of a young child as well — kid-mode chores queue here too. */
      teen_name: string; who?: string;
      /** What a kid-mode job is worth; absent for a finished task. */
      stars?: number;
      completed_at: string | null;
    }[] }>('/family/teen-approvals'),
  resolveTeenApproval: (cardId: string, approve: boolean, stars = 1) => {
    // Approving pays stars, so the cached member list (the Stars tile) is stale.
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; status: string }>(`/family/teen-approvals/${cardId}`, {
      method: 'POST', body: { approve, stars },
    }).finally(() => cache.invalidate('familyMembers'));
  },

  // Teen mode — the only endpoints a teen account can reach.
  teenMe: () => request<{ user_id: string; name: string; email?: string; family_id: string; language: string; is_teen: true }>('/teen/me'),
  teenHome: () => request<TeenHome>('/teen/home'),
  /** A teen taking on a handover, through their own gate. Same rule as the
   *  parent route, and the same push back to whoever wrote it. */
  teenAckHandoffNote: (noteId: string) =>
    request<HandoffNote>(`/teen/handoff-notes/${noteId}/ack`, { method: 'POST' }),
  teenFinishTask: (cardId: string) =>
    request<{ ok: boolean }>(`/teen/tasks/${cardId}/done`, { method: 'POST' }),

  // Family chat. Parents reach the adults thread + one per teen; a teen reaches
  // only their own thread (the server forces it).
  chatThreads: () => request<{ threads: ChatThreadSummary[] }>('/family/chat/threads'),
  /** `since` fetches only what has arrived after that moment, so a screen can
   *  poll a quiet thread for nothing. Omit it for the whole recent history. */
  chatGet: (thread: string, since?: string, before?: string) =>
    request<{ messages: ChatMessage[]; has_more?: boolean }>(
      `/family/chat/${encodeURIComponent(thread)}${chatPageQuery(since, before)}`),
  chatSend: (thread: string, text: string, replyTo?: string) =>
    request<{ ok: boolean; message: ChatMessage }>(`/family/chat/${encodeURIComponent(thread)}`, {
      method: 'POST', body: { text, reply_to: replyTo },
    }),
  signOutEverywhere: () => request<{ ok: boolean; ended: number }>('/auth/sign-out-everywhere', { method: 'POST' }),
  chatRead: (thread: string) =>
    request<{ ok: boolean }>(`/family/chat/${encodeURIComponent(thread)}/read`, { method: 'POST' }),
  teenChatGet: (since?: string, before?: string) =>
    request<{ messages: ChatMessage[]; has_more?: boolean }>(`/teen/chat${chatPageQuery(since, before)}`),
  chatReact: (thread: string, messageId: string, emoji: string) =>
    request<{ ok: boolean; message: ChatMessage }>(
      `/family/chat/${encodeURIComponent(thread)}/${encodeURIComponent(messageId)}/react`,
      { method: 'POST', body: { emoji } }),
  chatEdit: (thread: string, messageId: string, text: string) =>
    request<{ ok: boolean; message: ChatMessage }>(
      `/family/chat/${encodeURIComponent(thread)}/${encodeURIComponent(messageId)}`,
      { method: 'PATCH', body: { text } }),
  teenChatReact: (messageId: string, emoji: string) =>
    request<{ ok: boolean; message: ChatMessage }>(
      `/teen/chat/${encodeURIComponent(messageId)}/react`, { method: 'POST', body: { emoji } }),
  teenChatEdit: (messageId: string, text: string) =>
    request<{ ok: boolean; message: ChatMessage }>(
      `/teen/chat/${encodeURIComponent(messageId)}`, { method: 'PATCH', body: { text } }),
  teenChatSend: (text: string, replyTo?: string) =>
    request<{ ok: boolean; message: ChatMessage }>(
      '/teen/chat', { method: 'POST', body: { text, reply_to: replyTo } }),
  teenChatRead: () => request<{ ok: boolean }>('/teen/chat/read', { method: 'POST' }),

  kidHome: () => request<KidHome>(`/kid/home?timezone=${encodeURIComponent(deviceTimeZone() || '')}`),
  /** Notes a parent has written to this child, read in kid mode. */
  kidNotes: () => request<{ messages: ChatMessage[] }>('/kid/notes'),
  kidFinishChore: (cardId: string) =>
    request<{ ok: boolean }>(`/kid/chores/${cardId}/done`, { method: 'POST' }),
  /** A child ticks a chore-wheel job: it waits for a grown-up, paying nothing yet. */
  kidFinishJob: (choreId: string) =>
    request<{ ok: boolean; awaiting_approval: boolean }>(`/kid/jobs/${choreId}/done`, { method: 'POST' }),
  kidRequestReward: (rewardId: string) =>
    request<{ ok: boolean; stars: number; redemption: Redemption }>(
      `/kid/rewards/${rewardId}/request`, { method: 'POST' }),
  listVault: () => {
    const cacheKey = 'listVault';
    const cached = cache.get<VaultDoc[]>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<VaultDoc[]>('/vault').then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  setVaultVisibility: (docId: string, visibility: VaultVisibility, visibleToMembers?: string[]) => {
    cache.invalidate('listVault');
    return request<VaultDoc>(`/vault/${docId}/visibility`, {
      method: 'PATCH',
      body: { visibility, visible_to_members: visibleToMembers },
    }).then(settleVault);
  },
  createVaultDoc: (data: { title: string; category: string; image_base64: string; mime_type?: string; file_name?: string; visibility?: VaultVisibility; visible_to_members?: string[]; expiry_date?: string | null }) => {
    cache.invalidate('listVault');
    invalidateUsageCaches();
    // And again once the write has COMMITTED — see settleVault. Invalidating
    // only before the request is how a scanned letter showed up in the vault
    // only after the app was restarted.
    return request<VaultDoc>('/vault', { method: 'POST', body: data }).then(settleVault);
  },
  renderVaultDoc: (docId: string) =>
    request<{ kind: 'image' | 'pdf' | 'html' | 'unsupported'; html?: string }>(`/vault/${docId}/render`),
  deleteVaultDoc: (id: string) => {
    cache.invalidate('listVault');
    invalidateUsageCaches();
    return request<{ ok: boolean; trash_id?: string | null }>(`/vault/${id}`, { method: 'DELETE' }).then(settleVault);
  },
  // Rewards
  listRewards: () => {
    const cacheKey = 'listRewards';
    const cached = cache.get<Reward[]>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<Reward[]>('/rewards').then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  createReward: (data: { title: string; cost_stars: number; icon?: string; weekend?: boolean }) => {
    cache.invalidate('listRewards');
    return request<Reward>('/rewards', { method: 'POST', body: data });
  },
  updateReward: (id: string, data: { title?: string; cost_stars?: number; icon?: string; weekend?: boolean }) => {
    cache.invalidate('listRewards');
    return request<Reward>(`/rewards/${id}`, { method: 'PATCH', body: data });
  },
  deleteReward: (id: string) => {
    cache.invalidate('listRewards');
    return request(`/rewards/${id}`, { method: 'DELETE' });
  },
  redeemReward: (id: string, member_id: string) => {
    cache.invalidate('listRewards');
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; member: FamilyMember; redemption?: Redemption }>(
      `/rewards/${id}/redeem`,
      { method: 'POST', body: { member_id } }
    );
  },
  // Redemptions — rewards paid for but not yet handed over
  listRedemptions: (status?: Redemption['status']) =>
    request<Redemption[]>(`/redemptions${status ? `?status=${status}` : ''}`),
  fulfilRedemption: (id: string) => {
    cache.invalidate('familyMembers');
    return request<Redemption>(`/redemptions/${id}/fulfil`, { method: 'POST' })
      .finally(() => cache.invalidate('familyMembers'));
  },
  cancelRedemption: (id: string) => {
    cache.invalidate('familyMembers');
    // `transaction` is null when there was nobody left to credit — the server
    // declines to write a refund to the ledger that no balance received.
    return request<{
      ok: boolean;
      redemption: Redemption;
      member: FamilyMember | null;
      transaction: StarTransaction | null;
    }>(`/redemptions/${id}/cancel`, { method: 'POST' });
  },
  // Conflicts
  /**
   * What else is already happening around then.
   *
   * `time_set` is required to get anything back: both sides of the comparison
   * have to be a time somebody chose, or every card sitting on a default hour
   * looks like a clash with every other one.
   */
  conflicts: (due_date: string, time_set: boolean, exclude_id?: string) =>
    request<Card[]>(
      `/cards/conflicts?due_date=${encodeURIComponent(due_date)}&time_set=${time_set ? 'true' : 'false'}${
        exclude_id ? `&exclude_id=${exclude_id}` : ''
      }`
    ),
  // Vision
  visionExtract: (image_base64: string) => {
    invalidateUsageCaches();
    // The budget that started this: thirty seconds was being applied to a
    // call that uploads a photograph over mobile data and then waits for a
    // model to read it. An ordinary slow scan aborted, and the app reported
    // the abort as being offline — on wifi AND 4G.
    return request<ScanResult>('/vision/extract',
      { method: 'POST', body: { image_base64 }, timeoutMs: VISION_TIMEOUT_MS });
  },
  // Brief
  weeklyBrief: () =>
    request<{
      brief: string;
      generated_at: string;
      /** False when the model could not answer and this is the plain list of
       *  what is due instead. Shown as such rather than passed off as the
       *  week's brief. */
      written_by_ai?: boolean;
    }>('/brief/weekly', { method: 'POST' }),
  // Notifications
  getNotificationSettings: () =>
    request<NotificationSettings>('/notifications/settings'),
  updateNotificationSettings: (data: Partial<NotificationSettings>) =>
    request<NotificationSettings>('/notifications/settings', {
      method: 'PUT',
      body: data,
    }),
  // app_version / runtime_version ride along so the backend can report OTA
  // adoption — which build and runtime each device is actually on — without a
  // separate telemetry call. Both optional; a client that omits them still
  // registers fine.
  registerNotificationToken: (token: string, platform?: string, appVersion?: string, runtimeVersion?: string) =>
    request<{ ok: boolean }>('/notifications/register', {
      method: 'POST',
      body: { token, platform, app_version: appVersion, runtime_version: runtimeVersion,
              timezone: deviceTimeZone() },
    }),
  // Teens live on the /teen/* allowlist; the parent register route 403s them,
  // so they register here or they never receive a single push.
  registerTeenNotificationToken: (token: string, platform?: string, appVersion?: string, runtimeVersion?: string) =>
    request<{ ok: boolean }>('/teen/notifications/register', {
      method: 'POST',
      body: { token, platform, app_version: appVersion, runtime_version: runtimeVersion,
              timezone: deviceTimeZone() },
    }),
  // Deactivate this device's token on logout so a shared/resold phone stops
  // receiving the last household's pushes.
  unregisterNotificationToken: (token: string) =>
    request<{ ok: boolean }>('/notifications/unregister', {
      method: 'POST',
      body: { token },
    }),
  // Web Push (browser notifications when the tab is closed).
  getWebPushConfig: () =>
    request<{ enabled: boolean; vapid_public_key: string }>('/notifications/web-config'),
  webPushSubscribe: (subscription: unknown) =>
    request<{ ok: boolean }>('/notifications/web-subscribe', {
      method: 'POST',
      // The zone matters here too: browser subscribers get the same daily
      // reminders, at the same local hours.
      body: { subscription, timezone: deviceTimeZone() },
    }),
  webPushUnsubscribe: (endpoint?: string) =>
    request<{ ok: boolean }>('/notifications/web-unsubscribe', {
      method: 'POST',
      body: { endpoint },
    }),
  testNotification: () =>
    request<{
      ok: boolean;
      /** Expo push tokens — phones. Zero on the web app, which is normal. */
      tokens: number;
      /** Subscribed browsers. The rail the first version of this forgot. */
      browsers: number;
      devices: number;
      reminders_enabled: boolean;
      result: unknown;
    }>('/notifications/test', {
      method: 'POST',
    }),
  // Subscription
  getSubscription: () => {
    const cacheKey = 'getSubscription';
    const cached = cache.get<Subscription>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<Subscription>('/subscription').then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  getEntitlements: () => {
    const cacheKey = 'getEntitlements';
    const cached = cache.get<Entitlements>(cacheKey);
    if (cached) return Promise.resolve(cached);
    return request<Entitlements>('/subscription/entitlements').then((data) => {
      cache.set(cacheKey, data, CACHE_TTL_MS);
      return data;
    });
  },
  // Server asks RevenueCat directly and corrects the stored plan — the
  // self-healing path for a missed webhook. Quiet by design.
  reconcileBilling: () => {
    invalidateUsageCaches();
    return request<Subscription>('/billing/reconcile', { method: 'POST' });
  },
  // Card checkout — the way in for web/iPhone, where store billing does not
  // exist. `enabled` is false until the server has its Stripe keys.
  getStripeConfig: () =>
    request<{
      enabled: boolean; currency: string; price_monthly: number; price_yearly: number;
      tiers?: Record<string, { plan: string; price_monthly: number; price_yearly: number; buyable: boolean }>;
    }>('/billing/stripe/config'),
  /** Stripe's hosted billing page, where a card subscriber cancels. */
  openStripePortal: () =>
    request<{ url: string }>('/billing/stripe/portal', { method: 'POST' }),
  /** Move a card subscription to another plan: up now, down at renewal. */
  changeCardPlan: (tier: PaidTier, cycle: BillingCycle) => {
    invalidateUsageCaches();
    return request<{ ok: boolean; plan: Plan; effective: 'now' | 'renewal' | 'none'; at?: string | null }>(
      '/billing/stripe/change', { method: 'POST', body: { tier, cycle } });
  },
  createStripeCheckout: (tier: PaidTier, cycle: BillingCycle) =>
    request<{ url: string; session_id?: string }>('/billing/stripe/checkout', {
      method: 'POST',
      body: { tier, cycle },
    }),
  changeSubscription: (plan: Plan, billing_cycle: BillingCycle) => {
    invalidateUsageCaches();
    return request<Subscription>('/subscription/change', {
      method: 'POST',
      body: { plan, billing_cycle },
    });
  },
  /** Answer "who lives with you?" once, optionally starting the free trial. */
  householdSetup: (living: HouseholdLiving, children: number, start_trial: boolean) => {
    cache.invalidate('getSubscription');
    invalidateUsageCaches();
    return request<Subscription & { recommended_plan: Plan }>('/household/setup', {
      method: 'POST', body: { living, children, start_trial } });
  },
  /** Show or hide the children's sections for the whole household. */
  setKidsSectionsHidden: (hidden: boolean) => {
    cache.invalidate('getSubscription');
    return request<Subscription>('/family/kids-sections', { method: 'PUT', body: { hidden } });
  },
  setCustody: (config: CustodyConfig) => {
    // The subscription payload carries custody, so drop its cache to force the
    // fresh copy the server returns to take effect on the next read.
    cache.invalidate('getSubscription');
    return request<Subscription>('/family/custody', {
      method: 'PUT',
      body: config,
    });
  },
  // Voice transcribe
  /** Who in the household cannot eat what. Readable by a carer, because the
   *  person cooking is often not the parent who planned the week. */
  familyAllergies: () => request<FamilyAllergy[]>('/family/allergies'),
  getMemberRecord: (memberId: string) =>
    request<MemberRecord>(`/family/members/${memberId}/record`),
  /** Only the fields sent are changed, so two parents editing different halves
   *  from two phones do not overwrite each other. '' clears a field. */
  updateMemberRecord: (memberId: string, data: Partial<MemberRecord>) =>
    request<MemberRecord>(`/family/members/${memberId}/record`,
      { method: 'PATCH', body: data }),
  /** Per ENTRY, never by replacing the list: two parents adding two different
   *  shots from two phones must both survive. Each returns the whole record
   *  back, so the screen redraws from the server rather than from a guess. */
  addVaccination: (memberId: string,
                   data: { name: string; given_on?: string; next_due?: string; note?: string }) =>
    request<MemberRecord>(`/family/members/${memberId}/vaccinations`,
      { method: 'POST', body: data }),
  updateVaccination: (memberId: string, vaxId: string,
                      data: Partial<Omit<Vaccination, 'vax_id'>>) =>
    request<MemberRecord>(`/family/members/${memberId}/vaccinations/${vaxId}`,
      { method: 'PATCH', body: data }),
  /** Erased on the server at once; `erased` is the row as it was stored,
   *  handed back only to this phone so "Annuler" can put it back exactly. */
  deleteVaccination: (memberId: string, vaxId: string) =>
    request<MemberRecord & { erased?: Record<string, unknown> }>(
      `/family/members/${memberId}/vaccinations/${vaxId}`, { method: 'DELETE' }),
  putBackVaccination: (memberId: string, row: Record<string, unknown>) =>
    request<MemberRecord>(`/family/members/${memberId}/vaccinations/put-back`,
      { method: 'POST', body: { row } }),
  addMedicine: (memberId: string,
                data: { name: string; dose?: string; times?: string[];
                        starts_on?: string; ends_on?: string; note?: string; stopped_on?: string }) =>
    request<MemberRecord>(`/family/members/${memberId}/medicines`,
      { method: 'POST', body: data }),
  updateMedicine: (memberId: string, medId: string,
                   data: Partial<Omit<Medicine, 'med_id'>>) =>
    request<MemberRecord>(`/family/members/${memberId}/medicines/${medId}`,
      { method: 'PATCH', body: data }),
  deleteMedicine: (memberId: string, medId: string) =>
    request<MemberRecord & { erased?: Record<string, unknown> }>(
      `/family/members/${memberId}/medicines/${medId}`, { method: 'DELETE' }),
  putBackMedicine: (memberId: string, row: Record<string, unknown>) =>
    request<MemberRecord>(`/family/members/${memberId}/medicines/put-back`,
      { method: 'POST', body: { row } }),
  listHandoffNotes: () => request<HandoffNote[]>('/handoff-notes'),
  createHandoffNote: (data: { member_id?: string; text: string }) =>
    request<HandoffNote>('/handoff-notes', { method: 'POST', body: data }),
  deleteHandoffNote: (noteId: string) =>
    request<{ ok: boolean }>(`/handoff-notes/${noteId}`, { method: 'DELETE' }),
  /** "I have this." Only the person the note names may call it; the server
   *  refuses anyone else, and a second call is a silent no-op. */
  ackHandoffNote: (noteId: string) =>
    request<HandoffNote>(`/handoff-notes/${noteId}/ack`, { method: 'POST' }),

  // Shopping List
  listShopping: () => request<ShoppingItem[]>('/shopping'),
  addShoppingItem: (data: { name: string; category?: string }) =>
    request<ShoppingItem>('/shopping', { method: 'POST', body: data }),
  updateShoppingItem: (itemId: string, data: { checked?: boolean; name?: string; category?: string; ticked_from?: string }) =>
    request<ShoppingItem>(`/shopping/${itemId}`, { method: 'PATCH', body: data }),
  // Each delete goes to Recently deleted and says where (trash_id, or the
  // batch_id of a cleared list), so the app can offer "Annuler".
  deleteShoppingItem: (itemId: string) =>
    request<{ ok: boolean; trash_id?: string }>(`/shopping/${itemId}`, { method: 'DELETE' }),
  clearCheckedShopping: () =>
    request<{ deleted: number; batch_id?: string | null }>('/shopping', { method: 'DELETE' }),
  // left_out: items read past the server's limit (MAX_SCAN_ITEMS), counted
  // so the review can say so rather than drop them in silence.
  scanShoppingList: (imageBase64: string) =>
    request<{ items: { name: string; unsure: boolean }[]; left_out?: number }>('/shopping/scan', {
      method: 'POST',
      body: { image_base64: imageBase64 },
      timeoutMs: VISION_TIMEOUT_MS,
    }),
  // A PDF of a shopping list, read like a photo of one: candidates only.
  scanShoppingPdf: (pdfBase64: string) =>
    request<{ items: { name: string; unsure: boolean }[]; left_out?: number }>('/shopping/scan', {
      method: 'POST',
      body: { pdf_base64: pdfBase64 },
      timeoutMs: VISION_TIMEOUT_MS,
    }),
  bulkAddShopping: (names: string[], categories?: (string | undefined)[]) =>
    request<{ ok: boolean; added: number; items?: { name: string; category: string }[] }>('/shopping/bulk', {
      method: 'POST',
      body: { names, categories: categories?.map((c) => c || 'Other') || [] },
    }),
  // Wipes the whole list (it's archived to history first, so it's recoverable).
  clearAllShopping: () => request<{ deleted: number; batch_id?: string | null }>('/shopping/all', { method: 'DELETE' }),
  /** `before` (an ISO moment) reaches the trips older than the page shown. */
  listShoppingHistory: (before?: string) =>
    request<ShoppingHistoryEntry[]>(`/shopping/history${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  // The household's regulars — items bought on several past trips and not on the
  // list right now. Powers the "Your regulars" quick-add row.
  listFrequentShopping: () => request<{ items: FrequentItem[] }>('/shopping/frequent'),
  reuseShoppingHistory: (id: string) =>
    request<{ ok: boolean; added: number }>(`/shopping/history/${id}/reuse`, { method: 'POST' }),
  deleteShoppingHistory: (id: string) =>
    request<{ ok: boolean }>(`/shopping/history/${id}`, { method: 'DELETE' }),
  clearShoppingHistory: () =>
    request<{ ok: boolean; deleted: number }>('/shopping/history', { method: 'DELETE' }),

  // Expenses
  // One photo, or a long receipt in up to three photos top to bottom, read
  // as ONE receipt in one request (the server joins the overlap).
  // readToken: from the read of the earlier parts, so the rest is not charged
  // as a second scan.
  scanReceipt: (imagesBase64: string[], readToken?: string) =>
    request<ScannedReceipt>('/expenses/scan-receipt', {
      method: 'POST',
      body: imagesBase64.length === 1
        ? { image_base64: imagesBase64[0] }
        : { images_base64: imagesBase64, ...(readToken ? { read_token: readToken } : {}) },
      timeoutMs: VISION_TIMEOUT_MS,
    }),
  // A digital receipt: a PDF from an email or the shop's app.
  scanReceiptPdf: (pdfBase64: string) =>
    request<ScannedReceipt>('/expenses/scan-receipt', {
      method: 'POST',
      body: { pdf_base64: pdfBase64 },
      timeoutMs: VISION_TIMEOUT_MS,
    }),
  getShopPrices: () => request<ShopPrices>('/shopping/prices'),
  getShopDue: () => request<{ window_days: number; items: ShopDue[] }>(
    `/shopping/due?timezone=${encodeURIComponent(deviceTimeZone() || '')}`),
  listExpenses: (days = 30) => request<Expense[]>(`/expenses?days=${days}`),
  getExpenseSummary: (days = 30) => request<ExpenseSummary>(`/expenses/summary?days=${days}`),
  getExpenseOverview: (months = 6, category?: string) =>
    request<ExpenseOverview>(
      `/expenses/overview?months=${months}` + (category ? `&category=${encodeURIComponent(category)}` : '')),
  addExpense: (data: {
    description?: string; amount: number; category?: string; child_member_id?: string;
    merchant?: string; spent_on?: string; split?: boolean;
    /** Receipt lines, when a receipt was read. A typed expense has none. */
    items?: { name: string; qty: number | null; unit: string; line_total: number }[];
  }) =>
    request<Expense>('/expenses', { method: 'POST', body: data }),
  /** Correct the day a receipt is from (YYYY-MM-DD). Its lines move with it. */
  setExpenseDate: (expenseId: string, spentOn: string) =>
    request<Expense>(`/expenses/${expenseId}/date?spent_on=${encodeURIComponent(spentOn)}`, { method: 'PATCH' }),
  deleteExpense: (expenseId: string) =>
    request<{ ok: boolean; trash_id?: string }>(`/expenses/${expenseId}`, { method: 'DELETE' }),
  // Shared-expense settle-up between the two parents.
  getSettlement: () => request<SettlementInfo>('/expenses/settlement'),
  settleUp: () => request<SettlementInfo>('/expenses/settlement/settle', { method: 'POST' }),


  // Morning Routines
  listRoutines: () => request<Routine[]>('/routines'),
  createRoutine: (data: {
    name: string; steps: { label: string; duration_seconds: number }[]; member_id?: string;
    /** Stars for finishing the whole routine. The server defaults it to 2. */
    star_reward?: number;
  }) =>
    request<Routine>('/routines', { method: 'POST', body: data }),
  /**
   * Correct a routine in place.
   *
   * The endpoint has existed all along and nothing ever called it, so a
   * routine could be run and deleted but never fixed: a typo in its name, a
   * step in the wrong order, the wrong child, meant deleting it and building
   * it again — which takes its completion history with it.
   */
  updateRoutine: (id: string, data: Partial<Pick<Routine, 'name' | 'steps' | 'member_id' | 'star_reward'>>) =>
    request<Routine>(`/routines/${id}`, { method: 'PATCH', body: data }),
  deleteRoutine: (id: string) => request<{ ok: boolean }>(`/routines/${id}`, { method: 'DELETE' }),
  logRoutineCompletion: (id: string) =>
    request<{ ok: boolean; stars_awarded: number; member_id?: string }>(
      `/routines/${id}/log`, { method: 'POST' },
    ),

  // Whose turn?
  listTurns: () => request<Turn[]>('/turns'),
  createTurn: (data: { name: string; member_ids: string[] }) =>
    request<Turn>('/turns', { method: 'POST', body: data }),
  /** `seen_current_member_id`: whose turn the sheet showed. With
   *  `current_member_id`, the server refuses (409) if it has moved since. */
  updateTurn: (id: string, data: { name?: string; member_ids?: string[]; current_member_id?: string; seen_current_member_id?: string }) =>
    request<Turn>(`/turns/${id}`, { method: 'PATCH', body: data }),
  deleteTurn: (id: string) => request<{ ok: boolean }>(`/turns/${id}`, { method: 'DELETE' }),
  /**
   * Their turn is done. `fromMemberId` is whose turn the screen SHOWED: if it
   * has already moved on (a double tap, or the other parent), the server
   * answers 409 and nothing moves twice.
   */
  nextTurn: (id: string, fromMemberId: string) =>
    request<Turn>(`/turns/${id}/next`, { method: 'POST', body: { from_member_id: fromMemberId } }),

  // Meal Planner
  listMeals: () => request<MealPlan[]>('/meals'),
  createMeal: (data: { day: string; meal_type?: string; title: string; ingredients?: string[]; notes?: string; recipe_id?: string }) =>
    // On Free this spends one of the month's meals: the next subscription read
    // has to show the new count, not the cached one.
    request<MealPlan>('/meals', { method: 'POST', body: data }).finally(invalidateUsageCaches),
  deleteMeal: (id: string) => request<{ ok: boolean; trash_id?: string }>(`/meals/${id}`, { method: 'DELETE' }),
  clearAllMeals: () => request<{ deleted: number; batch_id?: string | null }>('/meals/all', { method: 'DELETE' }),
  suggestMealsAI: (lang: string, variant = 0) =>
    request<{ meals: { day: string; title: string; uses: string[]; need: string[]; minutes: number }[] }>(
      `/meals/suggest-ai?lang=${encodeURIComponent(lang)}&variant=${variant}`,
      { method: 'POST' },
    ),
  generateMealRecipe: (mealId: string, lang: string, diet: Diet = '', variant = 0) =>
    request<{ recipe: AiRecipe; cached: boolean; diet: Diet }>(
      `/meals/${mealId}/recipe?lang=${encodeURIComponent(lang)}`
        + `&diet=${encodeURIComponent(diet)}&variant=${variant}`,
      { method: 'POST' },
    ),
  generateRecipe: (title: string, lang: string, diet: Diet = '', variant = 0) =>
    request<{ recipe: AiRecipe; diet: Diet }>(
      `/recipes/generate?lang=${encodeURIComponent(lang)}`,
      { method: 'POST', body: { title, diet, variant } },
    ),
  getMealDiet: () => request<{ diet: Diet }>('/meals/diet'),
  setMealDiet: (diet: Diet) =>
    request<{ diet: Diet }>('/meals/diet', { method: 'PUT', body: { diet } }),
  askChef: (title: string, question: string, lang: string) =>
    request<{ answer: string }>(`/recipes/chef?lang=${encodeURIComponent(lang)}`, {
      method: 'POST',
      body: { title, question },
    }),
  captureRecipe: (imageBase64: string) =>
    request<{
      captured: {
        title: string;
        minutes: number;
        servings: number;
        ingredients: { name: string; qty: number | null; unit: string }[];
        steps: string[];
      };
    }>('/recipes/capture',
      { method: 'POST', body: { image_base64: imageBase64 }, timeoutMs: VISION_TIMEOUT_MS }),
  addMealFromCapture: (day: string, recipe: object, lang: string) =>
    request<MealPlan>(`/meals/from-capture?lang=${encodeURIComponent(lang)}`, {
      method: 'POST',
      body: { day, recipe },
    }),
  syncMealsToShopping: () => request<{ ok: boolean; added: number }>('/meals/sync-shopping', { method: 'POST' }),
  saveMealPlan: (name: string) => request<SavedMealPlan>('/meals/save', { method: 'POST', body: { name } }),
  listSavedPlans: (before?: string) =>
    request<SavedMealPlan[]>(`/meals/saved${before ? `?before=${encodeURIComponent(before)}` : ''}`),
  reuseSavedPlan: (id: string) => request<{ ok: boolean; added: number }>(`/meals/saved/${id}/reuse`, { method: 'POST' }),
  deleteSavedPlan: (id: string) => request<{ ok: boolean; trash_id?: string | null }>(`/meals/saved/${id}`, { method: 'DELETE' }),

  // Recently deleted: 30 days to bring something back.
  listTrash: () => request<TrashEntry[]>('/trash'),
  restoreTrash: (trashId: string) => {
    // A restored card or document is new to the lists that hold them.
    // Before and after: a list read while the request is in flight would
    // otherwise be cached without it (see settleVault).
    cache.invalidatePrefix('listCards');
    return request<{ kind: string; ref: string; label: string }>(`/trash/${trashId}/restore`, { method: 'POST' })
      .then((r) => { cache.invalidatePrefix('listCards'); return settleVault(r); });
  },
  restoreTrashBatch: (batchId: string) =>
    request<{ restored: number }>('/trash/restore-batch', { method: 'POST', body: { batch_id: batchId } }),
  purgeTrash: (trashId: string) => request<{ ok: boolean }>(`/trash/${trashId}`, { method: 'DELETE' }),
  emptyTrash: () => request<{ deleted: number }>('/trash', { method: 'DELETE' }),

  // Carpool
  listCarpools: () => request<Carpool[]>('/carpools'),
  createCarpool: (data: { title: string; day_of_week: string; time: string; driver_name: string; pickup_kids?: string[]; notes?: string }) =>
    request<Carpool>('/carpools', { method: 'POST', body: data }),
  deleteCarpool: (id: string) => request<{ ok: boolean }>(`/carpools/${id}`, { method: 'DELETE' }),

  // Allowance
  listAllowances: () => request<AllowanceConfig[]>('/allowances'),
  payAllowance: (member_id: string) =>
    request<{ ok: boolean; transaction: AllowanceTxn; allowance: AllowanceConfig }>(
      `/allowances/${member_id}/pay`, { method: 'POST' }),
  setAllowance: (data: { member_id: string; amount: number; frequency?: string }) =>
    request<AllowanceConfig>('/allowances', { method: 'POST', body: data }),
  deleteAllowance: (memberId: string) => request<{ ok: boolean }>(`/allowances/${memberId}`, { method: 'DELETE' }),
  allowanceTransactions: (memberId: string) => request<AllowanceTxn[]>(`/allowances/${memberId}/transactions`),
  addAllowanceTxn: (data: { member_id: string; amount: number; description: string; txn_type?: string }) =>
    request<AllowanceTxn>('/allowances/transaction', { method: 'POST', body: data }),
  allowanceBalance: (memberId: string) => request<{ member_id: string; balance: number }>(`/allowances/${memberId}/balance`),

  // Announcements
  listAnnouncements: () => request<Announcement[]>('/announcements'),
  createAnnouncement: (data: { text: string; priority?: string }) =>
    request<Announcement>('/announcements', { method: 'POST', body: data }),
  deleteAnnouncement: (id: string) => request<{ ok: boolean }>(`/announcements/${id}`, { method: 'DELETE' }),

  // Document Expiry
  vaultExpiryAlerts: () => request<ExpiryAlert[]>('/vault/expiry-alerts'),
  /** `null` clears the expiry — a scan can read a date that is wrong, or read
   *  one on a document that has none at all. */
  setVaultExpiry: (docId: string, expiryDate: string | null) =>
    request<{ ok: boolean; expiry_date: string | null }>(
      `/vault/${docId}/expiry?expiry_date=${encodeURIComponent(expiryDate || '')}`,
      { method: 'PATCH' }),

  // Weekly Report
  weeklyReport: () => request<WeeklyReport>('/report/weekly').finally(invalidateUsageCaches),   // may spend Free's monthly one
  trialRecap: () => request<TrialRecap>('/trial/recap'),
  reportLite: () => request<{ tasks_done: number; stars_earned: number }>('/report/lite'),

  // Support
  submitSupportRequest: (data: { subject: string; message: string; kind?: 'support' | 'feedback' | 'day7' }) =>
    request<{ ok: boolean; ticket_id: string }>('/support/contact', { method: 'POST', body: data }),
  dismissDay7Feedback: () => request<{ ok: boolean }>('/feedback/day7/dismiss', { method: 'POST' }),
  /** Admin: make a household a founding family (the top plan, free) — or undo it. */
  adminSetFoundingFamily: (email: string, grandfathered: boolean) =>
    request<{ ok: boolean; family_id: string; grandfathered: boolean }>('/admin/grandfather', {
      method: 'POST', body: { email, grandfathered },
    }),

  // Chore Wheel
  listChores: () => request<Chore[]>('/chores'),
  createChore: (data: {
    title: string; frequency?: string; assigned_members?: string[]; rotate?: boolean;
    /** Stars the assignee earns for finishing it. Per chore, so the bins can be
     *  worth more than feeding the cat. The server defaults it to 3. */
    star_reward?: number;
    icon?: string;
  }) =>
    request<Chore>('/chores', { method: 'POST', body: data }),
  rotateChore: (id: string) => request<Chore>(`/chores/${id}/rotate`, { method: 'POST' }),
  // "Done": pays the current assignee, then hands the chore on.
  completeChore: (id: string) => {
    // It pays the assignee, so the cached roster's star counts are stale.
    cache.invalidate('familyMembers');
    return request<{ ok: boolean; chore: Chore; stars_awarded: number; member_id?: string }>(
      `/chores/${id}/complete`, { method: 'POST' },
    );
  },
  deleteChore: (id: string) => request<{ ok: boolean }>(`/chores/${id}`, { method: 'DELETE' }),
};

/** `since` polls for what changed; `before` pages back into history. */
function chatPageQuery(since?: string, before?: string): string {
  const parts: string[] = [];
  if (since) parts.push(`since=${encodeURIComponent(since)}`);
  if (before) parts.push(`before=${encodeURIComponent(before)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}
