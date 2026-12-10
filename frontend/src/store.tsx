import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Platform, useColorScheme } from 'react-native';
import { clearStoredInvite } from './invite';
import { api, User, tokenStore, Subscription, resetOfflineState, setUnauthorizedHandler, warmupBackend, isTeenModeError, isTokenUnreadable, kidMode, noteSignOut, reportLastSignOut, userForToken, forgetHouseholdOnDevice } from './api';

// How long startup goes on asking a locked phone for the saved sign-in before
// it stops asking on a timer (it still asks again when the app is opened).
const TOKEN_WAIT_TRIES = 20;
const TOKEN_WAIT_MS = 1000;
import { clearSnapshots } from './offline';
import { Lang, SUPPORTED_LANGS, translate, detectDeviceLang } from './i18n';
import { useClientValue } from './hooks/useClientValue';
import { AppearanceMode, AppTheme, getTheme, resolveAppearance, ResolvedAppearance } from './theme';
import { logger } from './logger';
import { saveLoginHint, clearLoginHint } from './loginHint';
import {
  deactivatePushOnLogout,
  scheduleSignedOutReminder,
  cancelSignedOutReminder,
} from './notifications';
import { setupWebPush, teardownWebPush } from './webpush';

export type { Lang } from './i18n';
export type { AppearanceMode, ResolvedAppearance, AppTheme } from './theme';

interface StoreState {
  user: User | null;
  loading: boolean;
  lang: Lang;
  subscription: Subscription | null;
  appearanceMode: AppearanceMode;
  resolvedAppearance: ResolvedAppearance;
  theme: AppTheme;
  t: (key: string, params?: Record<string, string | number>) => string;
  setLang: (l: Lang) => Promise<void>;
  setAppearance: (mode: AppearanceMode) => Promise<void>;
  refreshUser: () => Promise<void>;
  /** Started while handed to a child: open the child's screen, once. */
  kidResume: boolean;
  clearKidResume: () => void;
  refreshSubscription: () => Promise<void>;
  logout: () => Promise<void>;
  deleteAccount: (data: { password?: string; confirm?: boolean }) => Promise<void>;
  setUserFromAuth: (user: User, token: string, method?: 'google' | 'email' | 'apple') => Promise<void>;
  upgradePrompt: { feature: string; message: string } | null;
  showUpgradePrompt: (feature: string, message: string) => void;
  dismissUpgradePrompt: () => void;
  quickAddOpen: boolean;
  openQuickAdd: () => void;
  closeQuickAdd: () => void;
  inviteRequested: boolean;
  requestInvite: () => void;
  clearInviteRequest: () => void;
  /** Raised by the Family screen's Members button so Settings opens straight
   *  onto the member list instead of its collapsed top level. */
  membersRequested: boolean;
  requestMembers: () => void;
  clearMembersRequest: () => void;
  /** Raised by the Custody weeks row in Settings: the Calendar opens its
   *  custody sheet on arrival instead of its month. */
  custodyRequested: boolean;
  requestCustody: () => void;
  clearCustodyRequest: () => void;
  // Bumped whenever something is captured from the global "+" so any visible
  // tab can refresh its data without a navigation.
  dataVersion: number;
  /** Unread family messages, so the Family tab can say so. Messaging lives
   *  inside the Hub now; without this a message arrives silently. */
  unreadChats: number;
  refreshUnreadChats: () => void;
  bumpData: () => void;
}

const StoreContext = createContext<StoreState | null>(null);

// v5 forces a fresh light/minimal default for existing local installs that cached premium-dark mode.
const APPEARANCE_STORAGE_KEY = 'coo_appearance_mode_minimal_light_v5';
// Set once an account has ever signed in on this device; survives sign-out so
// the auth screen can open on Log In for a returning user. See setUserFromAuth.
export const RETURNING_USER_KEY = 'coo_has_account';

export function StoreProvider({ children }: { children: React.ReactNode }) {
  // RN 0.86 widened ColorSchemeName to include 'unspecified'; the theme helpers
  // only understand light/dark/null, so normalize the new value to null (which
  // they already treat as "no preference").
  const rawScheme = useColorScheme();
  // On the web the first client render must match the static export, which
  // was rendered light. If the OS is dark, useColorScheme() says so from the
  // very first render, React hydrates a light DOM against a dark tree, and
  // React does not repair mismatched class names — so every element that
  // never re-rendered afterwards stayed light while everything that did went
  // dark: white task titles on white cards, for anyone on a dark phone
  // opening ahenora.com. Reading the scheme only after mount makes the first
  // render agree with the export and the second one paint the whole tree.
  const [schemeReady, setSchemeReady] = useState(Platform.OS !== 'web');
  useEffect(() => { setSchemeReady(true); }, []);
  const systemScheme = schemeReady && (rawScheme === 'light' || rawScheme === 'dark') ? rawScheme : null;
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  // On the web, quietly re-subscribe this browser to push once a user is signed
  // in — only if they'd already granted permission (no prompt on load; the
  // prompt lives on the Settings toggle, which is a real tap).
  useEffect(() => {
    if (user?.user_id) setupWebPush().catch(() => undefined);
  }, [user?.user_id]);
  // First-open default follows the device / browser language; a signed-in
  // account's own saved language overrides it in refreshUser.
  //
  // On the web the page is prerendered in English and then hydrated. A
  // French browser used to read its language on the very first render, so
  // the hydrated tree differed from the static one and React threw it away
  // and rendered every tab again from scratch (error #418, on every screen,
  // for every French-locale visitor). The device language is now applied
  // once the page is hydrated — the prerender's own English until then — and
  // at once on the phones, where nothing is prerendered.
  const deviceLang = useClientValue(detectDeviceLang(), 'en' as Lang);
  const [chosenLang, setLangState] = useState<Lang | null>(null);
  const lang: Lang = chosenLang ?? deviceLang;
  // The 401 handler is registered once, with no deps, so it cannot close over
  // `lang` directly — it would forever schedule the reminder in whatever
  // language the app started in. A ref keeps it on the current one.
  const langRef = useRef(lang);
  useEffect(() => {
    langRef.current = lang;
  }, [lang]);

  /**
   * A signed-out device gets no server pushes — by design, so a shared or
   * resold phone stops receiving a household's business. That leaves silence
   * as the only symptom of an expired session, which reads as "the app is
   * broken". So on the way out we leave one LOCAL, content-free notification
   * behind: no names, no agenda, just "you're signed out". It needs no session,
   * which is exactly why it still works.
   */
  const leaveSignedOutReminder = useCallback(() => {
    scheduleSignedOutReminder({
      title: translate(langRef.current, 'notif_signed_out_title'),
      body: translate(langRef.current, 'notif_signed_out_body'),
    }).catch(() => undefined);
  }, []);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  // Follow the phone unless the parent has said otherwise. Defaulting to light
  // meant someone on a dark phone opening this at bedtime — which is when a
  // family app actually gets opened — got a white screen in the face, and had
  // to go find a setting to stop it. Anyone who has explicitly chosen light or
  // dark still keeps that choice: this is only the value before one is stored.
  const [appearanceMode, setAppearanceMode] = useState<AppearanceMode>('system');
  const [upgradePrompt, setUpgradePrompt] = useState<{
    feature: string;
    message: string;
  } | null>(null);
  // The More drawer holds what is not a place — settings, your account, the
  // hand-over. It is opened from the bar on a phone and from the sidebar on a
  // wide screen, so its open state lives here rather than in either of them.
  // The quick-add picker used to hang off a raised ＋ in the tab bar. The bar
  // holds the five destinations and nothing else, so the ＋ moved into each
  // screen's own header — but it is still one sheet, mounted once, opened
  // from here.
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const openQuickAdd = useCallback(() => setQuickAddOpen(true), []);
  const closeQuickAdd = useCallback(() => setQuickAddOpen(false), []);
  // The Feed's "invite your co-parent" nudge lives on a different screen from the
  // invite sheet (Settings), so it raises this flag and navigates; Settings sees
  // it, opens the invite sheet, and clears it.
  const [inviteRequested, setInviteRequested] = useState(false);
  const requestInvite = useCallback(() => setInviteRequested(true), []);
  const clearInviteRequest = useCallback(() => setInviteRequested(false), []);
  const [membersRequested, setMembersRequested] = useState(false);
  const requestMembers = useCallback(() => setMembersRequested(true), []);
  const clearMembersRequest = useCallback(() => setMembersRequested(false), []);
  const [custodyRequested, setCustodyRequested] = useState(false);
  const requestCustody = useCallback(() => setCustodyRequested(true), []);
  const clearCustodyRequest = useCallback(() => setCustodyRequested(false), []);
  // A monotonic counter the global "+" bumps after a successful capture; tabs
  // depend on it to reload the surface the user is looking at.
  const [dataVersion, setDataVersion] = useState(0);
  const [unreadChats, setUnreadChats] = useState(0);
  const bumpData = useCallback(() => setDataVersion((v) => v + 1), []);

  const resolvedAppearance = resolveAppearance(appearanceMode, systemScheme);
  const theme = useMemo(() => getTheme(appearanceMode, systemScheme), [appearanceMode, systemScheme]);

  const t = useCallback(
    (key: string, params?: Record<string, string | number>) =>
      translate(lang, key, params),
    [lang]
  );

  const refreshSubscription = useCallback(async () => {
    try {
      const token = await tokenStore.get();

      if (!token) {
        setSubscription(null);
        return;
      }

      const s = await api.getSubscription();
      setSubscription(s);
    } catch (error) {
      logger.warn('refreshSubscription failed:', error);
      setSubscription(null);
    }
  }, []);

  // How many times in a row the saved sign-in could not be read (a locked
  // iPhone). Counted so the wait is bounded; reset by any read that answers.
  // True once at startup when the app was closed in a child's hands: the
  // first screen then is the child's, not the parent's Home.
  const [kidResume, setKidResume] = useState(false);
  const clearKidResume = useCallback(() => setKidResume(false), []);
  const tokenWaits = useRef(0);
  const tokenRetry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // refreshUser, reachable from its own retry timer and from the app-opened
  // listener without either of them going stale.
  const refreshUserRef = useRef<() => void>(() => undefined);

  const refreshUser = useCallback(async () => {
    // Whether this run is still waiting on the keychain: then `loading` stays
    // up, so a signed-in family is not shown the landing page meanwhile.
    let waiting = false;
    try {
      const token = await tokenStore.get();
      tokenWaits.current = 0;

      if (!token) {
        setUser(null);
        setSubscription(null);
        return;
      }

      // Started while the phone is handed to a child: the saved token is the
      // child's, which /auth/me refuses, and the parent's waits beside it.
      // That used to end on the sign-in page with the parent's session
      // stranded. The household is still the parent's; the screen to open is
      // the child's, and stays the child's until the PIN hands it back.
      const parentToken = await kidMode.storedParentToken();
      if (parentToken) {
        try {
          const parent = await userForToken(parentToken);
          setUser(parent);
          if (SUPPORTED_LANGS.includes(parent.language as Lang)) setLangState(parent.language as Lang);
          setKidResume(true);
          return;
        } catch (e: any) {
          if (e?.status !== 401) throw e;
          // The parent's own session is gone. Nothing to hand back to.
          noteSignOut('parent_session_gone', '/auth/me');
          await kidMode.abandon();
          await tokenStore.clear();
          // This path does not go through request(), so its 401 cleanup does
          // not run: do it here. The next account on this phone must not be
          // shown this household's lists when it loses signal.
          await forgetHouseholdOnDevice();
          setUser(null);
          setSubscription(null);
          return;
        }
      }

      let u: User;
      try {
        u = await api.me();
      } catch (e: any) {
        // A teen token is refused by /auth/me (require_user). Recognise that
        // and hydrate from the teen endpoint instead, flagged is_teen so the
        // app routes to the restricted teen view.
        if (isTeenModeError(e)) {
          const t = await api.teenMe();
          u = { ...t, is_teen: true, onboarding_completed: true } as User;
          setUser(u);
          if (SUPPORTED_LANGS.includes(u.language as Lang)) setLangState(u.language as Lang);
          return; // teens have no subscription surface to load
        }
        throw e;
      }
      setUser(u);

      if (SUPPORTED_LANGS.includes(u.language as Lang)) {
        setLangState(u.language as Lang);
      }

      api.getSubscription().then(setSubscription).catch((error) => {
        logger.warn('refresh subscription after user failed:', error);
        setSubscription(null);
      });
    } catch (error: any) {
      logger.warn('refreshUser failed:', error);
      // The keychain would not answer: the phone is locked, or still
      // unlocking. That is not "signed out". Nothing is cleared and nobody is
      // shown the door; ask again shortly, and again when the app is opened.
      if (isTokenUnreadable(error)) {
        tokenWaits.current += 1;
        if (tokenWaits.current <= TOKEN_WAIT_TRIES) {
          waiting = true;
          if (tokenRetry.current) clearTimeout(tokenRetry.current);
          tokenRetry.current = setTimeout(() => { refreshUserRef.current(); }, TOKEN_WAIT_MS);
        }
        return;
      }
      // Only sign out on a real 401 (invalid/expired session). A transient
      // network failure or a cold backend must NOT wipe the token — otherwise
      // a returning user gets logged out by a momentary blip and has to sign
      // in again. Keeping the token lets the next launch/retry recover.
      if (error?.status === 401) {
        await tokenStore.clear();
        setUser(null);
        setSubscription(null);
      }
    } finally {
      if (!waiting) setLoading(false);
    }
  }, []);
  useEffect(() => { refreshUserRef.current = refreshUser; }, [refreshUser]);

  // Opening the app is the moment the phone is unlocked: if the sign-in could
  // not be read before, read it now.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && tokenWaits.current > 0) {
        tokenWaits.current = 0;
        // One ask, not two: the timer's turn is taken.
        if (tokenRetry.current) { clearTimeout(tokenRetry.current); tokenRetry.current = null; }
        refreshUserRef.current();
      }
    });
    return () => {
      sub.remove();
      if (tokenRetry.current) clearTimeout(tokenRetry.current);
    };
  }, []);

  const setLang = useCallback(
    async (l: Lang) => {
      setLangState(l);

      if (!user) return;

      try {
        await api.setLanguage(l);
      } catch (error) {
        logger.warn('setLanguage failed:', error);
      }
    },
    [user]
  );

  const setAppearance = useCallback(async (mode: AppearanceMode) => {
    setAppearanceMode(mode);
    try {
      await AsyncStorage.setItem(APPEARANCE_STORAGE_KEY, mode);
    } catch (error) {
      logger.warn('setAppearance failed:', error);
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      const token = await tokenStore.get();

      if (token) {
        // While still authenticated: retire this device's push token and cancel
        // scheduled local notifications, so a shared/resold phone stops getting
        // the last household's pushes and digests.
        await deactivatePushOnLogout().catch(() => undefined);
        // Web: drop this browser's push subscription too, so a shared computer
        // stops getting the last household's notifications.
        await teardownWebPush().catch(() => undefined);
        await api.logout();
      }
    } catch (error) {
      logger.warn('logout failed:', error);
    }

    await tokenStore.clear();
    // A pending invitation belongs to whoever opened its link; the next person
    // to sign in on this device must not be offered it.
    await clearStoredInvite().catch(() => undefined);
    // A shared or resold phone must not keep the last household's lists.
    await clearSnapshots().catch(() => undefined);
    resetOfflineState();
    setUser(null);
    setSubscription(null);
    setLoading(false);
    // Last, deliberately: deactivatePushOnLogout above cancels every scheduled
    // notification, so anything queued before it would be wiped.
    leaveSignedOutReminder();
  }, [leaveSignedOutReminder]);

  // Delete the account server-side, then tear the local session down exactly
  // as logout does — a deleted account must leave nothing behind on the device.
  const deleteAccount = useCallback(async (data: { password?: string; confirm?: boolean }) => {
    await api.deleteAccount(data);
    await tokenStore.clear();
    await clearStoredInvite().catch(() => undefined);
    // A deleted account is not a paused one — no "you're signed out" nudge.
    await cancelSignedOutReminder().catch(() => undefined);
    // A deleted account leaves nothing behind — including the welcome-back hint.
    await clearLoginHint().catch(() => undefined);
    await clearSnapshots().catch(() => undefined);
    resetOfflineState();
    setUser(null);
    setSubscription(null);
    setLoading(false);
  }, []);

  const refreshUnreadChats = useCallback(() => {
    // In kid mode the saved token is the child's, which the chat list refuses
    // by design (kids read their notes elsewhere); skip the call, not the badge.
    kidMode.isActive().catch(() => false).then((inKidMode) => {
    if (inKidMode) return;
    api.chatThreads()
      .then((r) => setUnreadChats(r.threads.reduce((n, th) => n + (th.unread || 0), 0)))
      // Teens, helpers and signed-out users are refused this route by design;
      // a badge is a convenience and must never surface an error.
      // A teen, a helper or a signed-out user is refused this route by design —
      // zero is the right answer there. A dropped request is NOT: blanking the
      // badge on a flaky connection would quietly hide real messages, so the
      // last known count stands until a request actually succeeds.
      .catch((e: any) => { if (e?.status === 401 || e?.status === 403) setUnreadChats(0); });
    });
  }, []);

  // On sign-in, and every time the app comes back to the foreground — the two
  // moments a parent would expect the count to be right.
  useEffect(() => {
    if (!user || user.is_teen) { setUnreadChats(0); return; }
    refreshUnreadChats();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') refreshUnreadChats();
    });
    return () => sub.remove();
  }, [user, refreshUnreadChats]);

  const setUserFromAuth = useCallback(async (u: User, token: string, method?: 'google' | 'email' | 'apple') => {
    const saved = await tokenStore.set(token);
    logger.info('Session token saved:', saved ? 'yes' : 'no');
    // Why the last session ended, if it was not this person's choice.
    reportLastSignOut().catch(() => undefined);

    // Remember who signed in (email + method, never the token) so the next
    // visit greets them with "Welcome back" instead of a cold account screen.
    if (method && u.email) {
      saveLoginHint({ email: u.email, method }).catch(() => undefined);
    }

    // Remember that this device has an account, so the next visit after a
    // sign-out opens on Log In rather than Sign Up. Deliberately durable —
    // NOT cleared on sign-out or a 401 — because "have you ever had an account
    // here" is exactly the question the auth screen needs to answer.
    AsyncStorage.setItem(RETURNING_USER_KEY, '1').catch(() => undefined);

    // Signed in again — the reminder has done its job, or never needed to.
    cancelSignedOutReminder().catch(() => undefined);

    setUser(u);

    if (SUPPORTED_LANGS.includes(u.language as Lang)) {
      setLangState(u.language as Lang);
    }

    setLoading(false);

    api.getSubscription().then(setSubscription).catch((error) => {
      logger.warn('subscription after auth failed:', error);
      setSubscription(null);
    });
  }, []);

  const showUpgradePrompt = useCallback((feature: string, message: string) => {
    setUpgradePrompt({ feature, message });
  }, []);

  const dismissUpgradePrompt = useCallback(() => {
    setUpgradePrompt(null);
  }, []);

  useEffect(() => {
    warmupBackend();
    refreshUser();
  }, [refreshUser]);

  // Clear auth state if any request reports the session expired (401). The
  // (tabs) layout redirects to the landing screen when user becomes null.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setSubscription(null);
      setLoading(false);
      // The expiry path, which is the one nobody notices: there is no valid
      // session left to deactivate the push token with, so the only thing that
      // can still reach this phone is something scheduled on it.
      leaveSignedOutReminder();
    });
    return () => setUnauthorizedHandler(null);
  }, [leaveSignedOutReminder]);

  useEffect(() => {
    AsyncStorage.getItem(APPEARANCE_STORAGE_KEY)
      .then((value) => {
        if (value === 'system' || value === 'dark' || value === 'light') {
          setAppearanceMode(value);
        }
      })
      .catch(() => undefined);
  }, []);

  return (
    <StoreContext.Provider
      value={{
        user,
        loading,
        lang,
        subscription,
        appearanceMode,
        resolvedAppearance,
        theme,
        t,
        setLang,
        setAppearance,
        refreshUser,
        kidResume,
        clearKidResume,
        refreshSubscription,
        logout,
        deleteAccount,
        setUserFromAuth,
        upgradePrompt,
        showUpgradePrompt,
        dismissUpgradePrompt,
        quickAddOpen,
        openQuickAdd,
        closeQuickAdd,
        inviteRequested,
        requestInvite,
        clearInviteRequest,
        membersRequested,
        requestMembers,
        clearMembersRequest,
        custodyRequested,
        requestCustody,
        clearCustodyRequest,
        dataVersion,
        unreadChats,
        refreshUnreadChats,
        bumpData,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
}

export function useStore() {
  const ctx = useContext(StoreContext);

  if (!ctx) {
    throw new Error('useStore must be inside StoreProvider');
  }

  return ctx;
}
