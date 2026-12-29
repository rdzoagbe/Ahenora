import React, { useEffect, useRef, useState } from 'react';
import { reportColdStart } from '../src/perf';
import { Stack, useGlobalSearchParams, usePathname, useRootNavigationState, useRouter } from 'expo-router';
import { InviteJoinPrompt } from '../src/components/InviteJoinPrompt';
import { ConfirmEmailPrompt } from '../src/components/ConfirmEmailPrompt';
// Side effect: maps Alert.alert onto browser dialogs on web, where the RN
// implementation is a no-op and every confirm button silently did nothing.
import '../src/webAlert';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import { useFonts } from 'expo-font';
import {
  Figtree_400Regular,
  Figtree_500Medium,
  Figtree_500Medium_Italic,
  Figtree_600SemiBold,
  Figtree_700Bold,
  Figtree_800ExtraBold,
} from '@expo-google-fonts/figtree';
import {
  PlayfairDisplay_400Regular_Italic,
  PlayfairDisplay_700Bold,
} from '@expo-google-fonts/playfair-display';
import { Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { StoreProvider, useStore } from '../src/store';
import { RootErrorBoundary } from '../src/components/RootErrorBoundary';
import { UpgradeModal } from '../src/components/UpgradeModal';
import { WebUpdateBanner } from '../src/components/WebUpdateBanner';
import { UpdateNotice } from '../src/components/UpdateNotice';
import { ensurePushRegistered, attachNotificationRouting, targetForNotification } from '../src/notifications';
import { paramsMatchTarget, routeMatchesTarget } from '../src/notificationRouting';
import { clearTarget, rememberTarget, takeStoredTarget } from '../src/pendingNotificationTarget';

SplashScreen.preventAutoHideAsync().catch(() => undefined);

function RootNavigator() {
  const { resolvedAppearance, theme, user } = useStore();
  const router = useRouter();

  // Register this device for push as soon as someone is signed in — and again on
  // every launch, so a rotated Expo token is refreshed. Without this the token
  // was only ever sent when a user manually flipped a Settings toggle, so most
  // families had no registered device and no server push could reach them.
  useEffect(() => {
    if (user) ensurePushRegistered(!!user.is_teen);
  }, [user]);

  // Route a tapped notification to where it belongs — the conversation for a
  // message, the Feed for a task, the Family hub for a star or a join — instead
  // of dropping the person on whatever screen they last saw.
  //
  // Reported as "no notification I click on takes me to the place where it's
  // located", and a single router.push is not enough to fix it, for two
  // reasons that both only bite at startup.
  //
  // READINESS. Tapping the 07:30 digest after a night with the app closed is a
  // cold start every time. `user` hydrates from a cached session, and it can do
  // so before the root navigator has mounted its screens — a push issued in
  // that window is dropped on the floor. Because the cold-start response is
  // consumed exactly once (and latched so a later refreshUser cannot re-route
  // to it), that dropped push is the tap gone for good: the person lands on
  // the default tab and the notification looks like it did nothing at all.
  // Waiting for the navigation state to carry a key is what "there is a
  // navigator to push onto" means.
  //
  // ARRIVAL. Startup runs redirects of its own — index.tsx sends a signed-in
  // person to the Feed, the tabs layout can divert to onboarding — so a push
  // that lands correctly can still be replaced a tick later by a redirect that
  // was already in flight. Holding the target and checking where we ended up
  // turns a stomped navigation into one that is simply re-issued.
  const navigationState = useRootNavigationState();
  const navigatorReady = !!navigationState?.key;
  const pathname = usePathname();
  // The params actually on screen. A pathname is not arrival on its own: a
  // startup redirect to /feed matches a digest tap aimed at the Feed WITH a
  // card id, so checking the path alone would call it arrived and drop the
  // card. Found in review, and it is the original complaint reintroduced by
  // the check meant to confirm the fix.
  const currentParams = useGlobalSearchParams();
  // The tap waiting to be honoured, with how many times we have tried. A ref
  // rather than state so the applier below never sets state from an effect
  // body; `targetTick` is what actually re-runs it.
  const heldTarget = useRef<{ target: { pathname: string; params?: Record<string, string> }; attempts: number; seen?: boolean } | null>(null);
  // Where we are right now, readable without making the applier below re-run.
  //
  // This ref is the fix for a regression I shipped. The applier listed
  // `pathname` and `currentParams` as dependencies, and useGlobalSearchParams
  // hands back a FRESH OBJECT on every render. Navigating renders several
  // times, so the effect re-entered on each one — and every entry that had not
  // yet seen the settled params pushed again. The 500ms timer never got to
  // space them out either, because each re-entry cleared the pending one.
  //
  // Reported as "it opens the card but then it reloads twice after the card is
  // opened", which is precisely that: the card arrives on the first push and
  // the retry keeps firing behind it.
  const routeNow = useRef<{ pathname: string; params: Record<string, unknown> }>({
    pathname, params: currentParams,
  });
  useEffect(() => {
    routeNow.current = { pathname, params: currentParams };
    // Seen arriving counts as arrived. A screen may read its parameter and
    // clear it at once (the Feed's `open`, the Kitchen's `mealId`, the
    // Coffre's `docId`), so by the applier's next check it can be gone, and
    // the tap was pushed again, up to four times: the "À traiter" list
    // reopening, a recipe generated twice. Found in review, 2026-11-11.
    const held = heldTarget.current;
    if (held && held.attempts > 0
        && routeMatchesTarget(pathname, held.target.pathname)
        && paramsMatchTarget(currentParams, held.target.params)) {
      held.seen = true;
    }
  });
  const [targetTick, setTargetTick] = useState(0);

  useEffect(() => {
    if (!user || !navigatorReady) return;
    let cleanup = () => undefined as void;
    let active = true;

    const hold = (t: { pathname: string; params?: Record<string, string> }) => {
      heldTarget.current = { target: t, attempts: 0 };
      // Written down BEFORE anything tries to navigate, so a reload that
      // interrupts the navigation cannot take the destination with it.
      rememberTarget(t).catch(() => undefined);
      setTargetTick((n) => n + 1);
    };

    // A target left behind by a previous run of this JavaScript. The app
    // applies a downloaded update by throwing the JS context away and
    // starting again, and it does that only when nobody has interacted yet —
    // which a notification tap never counts as. So the launches most likely
    // to be interrupted are exactly the ones that had somewhere to go.
    // Reported three times as "it doesn't take me where it's located", the
    // third time with the detail that named the cause: "it blipped and
    // reloaded".
    takeStoredTarget()
      .then((t) => { if (active && t) hold(t); })
      .catch(() => undefined);

    attachNotificationRouting(hold)
      .then((fn) => { if (active) cleanup = fn; else fn(); });
    return () => { active = false; cleanup(); };
  }, [user, navigatorReady]);

  // Push the held target, then keep checking we got there. Bounded on purpose:
  // four attempts over about two seconds covers a startup redirect landing
  // after us, and then it stops. A notification must never be able to fight
  // somebody who has decided to go somewhere else.
  useEffect(() => {
    const held = heldTarget.current;
    if (!held) return;
    // `attempts > 0`, not just a matching pathname: the target must be pushed
    // at least once before we are willing to call it reached.
    //
    // A tap on "Roland handed you the school run" aims at /(tabs)/feed WITH the
    // card's id, and startup's own redirect to the Feed arrives first. That
    // redirect satisfies the pathname and nothing else — accepting it would
    // drop the id, and the Feed would open with no card to show. Which is the
    // original complaint exactly: the tap appears to do nothing.
    // Read, never depended on: the retry clock is the tick below and nothing
    // else. A render is not a reason to navigate again.
    const { pathname: arrivedAt, params: arrivedWith } = routeNow.current;
    if (held.seen || (held.attempts > 0
        && routeMatchesTarget(arrivedAt, held.target.pathname)
        && paramsMatchTarget(arrivedWith, held.target.params))) {
      heldTarget.current = null;
      // Honoured, so the durable copy is spent too. Leaving it would re-route
      // on the next launch, long after the notification stopped mattering.
      clearTarget().catch(() => undefined);
      return;
    }
    if (held.attempts >= 4) {
      heldTarget.current = null;
      clearTarget().catch(() => undefined);
      return;
    }
    held.attempts += 1;
    router.push(held.target as never);
    const timer = setTimeout(() => setTargetTick((n) => n + 1), 500);
    return () => clearTimeout(timer);
  }, [targetTick, router]);

  // The web twin of the tap routing above. The service worker posts the payload
  // of a tapped browser notification to the focused tab; without a listener the
  // tap just focused whatever screen was already open, so a "Roland handed you
  // the school run" notification never actually opened the task.
  useEffect(() => {
    if (Platform.OS !== 'web' || !user) return;
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      const payload = (event as MessageEvent<{ type?: string; data?: Record<string, unknown> }>).data;
      if (!payload || payload.type !== 'push-notification-tap') return;
      const target = targetForNotification(payload.data || {});
      // Held and verified like the native tap above, not pushed and forgotten:
      // a browser tab that was reloaded by the click runs its own startup
      // redirects too, and they land after this.
      if (target) {
        heldTarget.current = { target, attempts: 0 };
        rememberTarget(target).catch(() => undefined);
        setTargetTick((n) => n + 1);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [user, router]);

  return (
    <>
      {/* SDK 57 removed `translucent`/`backgroundColor`: Android is always
          edge-to-edge now, so the status bar is inherently transparent. */}
      <StatusBar style={resolvedAppearance === 'light' ? 'dark' : 'light'} />
      <UpgradeModal />
      {/* Web only. A browser tab runs the JavaScript it loaded until someone
          reloads it, so iOS/web users can sit on a days-old build with no
          way to know — the native apps restart into updates, the web app
          cannot. This tells them, and reloads on request. */}
      <WebUpdateBanner />
      {/* Native. One notice at a time: relaunch into a staged update, go to
          the store when this build can no longer be updated at all, or read
          what changed after a version lands. */}
      <UpdateNotice />
      {/* An invite waiting for this email must be offered BEFORE the app
          walks the person into building a household of their own. Mounted
          here rather than inside (tabs) — where it used to live — because
          registration lands on onboarding first, and by the time the tabs
          rendered the new household already existed. Six of nine invitees
          signed up on the invited address and ended up alone because of
          exactly that ordering. It renders nothing without a session. */}
      <InviteJoinPrompt />
      {/* An address nobody has proven is not yet theirs: until the mailed code
          is entered the server holds back invitations addressed to it. */}
      <ConfirmEmailPrompt />
      <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: theme.colors.bg } }}>
        <Stack.Screen name="index" />
        <Stack.Screen name="oauthredirect" />
        <Stack.Screen name="oauth2redirect/google" />
        <Stack.Screen name="onboarding" />
        <Stack.Screen name="pricing" />
        <Stack.Screen name="metrics" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="teen" />
        <Stack.Screen name="member" />
        <Stack.Screen name="conversation" />
        <Stack.Screen name="gift-pot" />
        <Stack.Screen name="goals" />
        <Stack.Screen name="history" />
        <Stack.Screen name="trash" />
        <Stack.Screen name="pot/[token]" />
        <Stack.Screen name="santa" />
        <Stack.Screen name="santa-match/[token]" />
        <Stack.Screen name="+not-found" />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    Figtree_400Regular,
    Figtree_500Medium,
    // Example text in an empty health field (member.tsx recExample). A
    // fontStyle alone does nothing on iOS without the italic face loaded.
    Figtree_500Medium_Italic,
    Figtree_600SemiBold,
    Figtree_700Bold,
    Figtree_800ExtraBold,
    PlayfairDisplay_400Regular_Italic,
    PlayfairDisplay_700Bold,
  });

  useEffect(() => {
    if (fontsLoaded) {
      SplashScreen.hideAsync().catch(() => undefined);
      // Cold start ends when the splash comes down, because that is the first
      // moment a person can see and touch anything. Measuring to "the bundle
      // finished evaluating" would report a number nobody experiences, and
      // measuring to a screen's data arriving would blame the network for a
      // launch that felt fine.
      reportColdStart();
    }
  }, [fontsLoaded]);

  if (!fontsLoaded) return null;

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      {/* OUTSIDE StoreProvider on purpose. A boundary inside it cannot render
          when the store is what threw, and the store is where a bad update is
          most likely to land. Everything below this line — router, providers,
          every modal — now fails into a panel instead of into a phone that
          will not open the app. */}
      <RootErrorBoundary>
        <StoreProvider>
          <RootNavigator />
        </StoreProvider>
      </RootErrorBoundary>
    </GestureHandlerRootView>
  );
}