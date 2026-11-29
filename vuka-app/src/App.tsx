import { lazy, Suspense, useEffect, useState } from 'react';
import { useApp } from './store/appStore';
import { Splash } from './components/Splash';
import { dismissBootSplash, splashReady } from './lib/boot';
import { AppShell } from './components/AppShell';
import { ErrorBoundary } from './components/ErrorBoundary';
import { loadScreen, takeResumeScreen } from './lib/lazyScreen';
import { Toast } from './components/Toast';
import { Onboarding } from './features/onboarding/Onboarding';
import { WorkerHome } from './features/worker/WorkerHome';
import { JobsFeed } from './features/worker/JobsFeed';
import { GigDetail } from './features/worker/GigDetail';
import { FormalDetail } from './features/worker/FormalDetail';
import { CvLadder } from './features/worker/CvLadder';
import { WorkerProfile } from './features/worker/WorkerProfile';
import { CelebrationSheet } from './features/worker/CelebrationSheet';
import { EmployerHome } from './features/employer/EmployerHome';
import { Talent } from './features/employer/Talent';
import { WorkerDetail } from './features/employer/WorkerDetail';
import { PostJob } from './features/employer/PostJob';
import { MyJobs } from './features/employer/MyJobs';
import { Applicants } from './features/employer/Applicants';
import { EmployerProfile } from './features/employer/EmployerProfile';
import { Messages, ChatThread } from './features/chat/Chat';
/* Msizi's five-language knowledge base and voice code are a file of their
   own, kept out of the first download (the launch screen waits for that one).
   It is fetched quietly a few seconds after the app opens (see App below), and
   loadScreen recovers if a deploy removed it. See lib/lazyScreen.ts. */
const importMsizi = () => import('./features/msizi/Msizi');
const Msizi = lazy(loadScreen(() => importMsizi().then((m) => ({ default: m.Msizi })), 'msizi'));
import { PublicCv } from './features/public/PublicCv';
import { OwnerPeoplePage } from './features/owner/People';
import { PaystackReturn } from './components/CardPayments';
import { Icon } from './components/Icon';
import { Notifications } from './features/notifications/Notifications';
import { useT } from './providers/LanguageProvider';

/** Public share route: /cv/:id renders a read-only CV without auth. */
function publicCvId(): string | null {
  if (typeof window === 'undefined') return null;
  const m = window.location.pathname.match(/^\/cv\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * Holds the launch screen until it has earned its keep.
 *
 * Returns false while the splash should stay up. The HTML splash is torn down
 * at the same moment React stops rendering its own copy, so there is exactly
 * one handover and the user never sees a seam.
 */
function useSplash(): boolean {
  const [done, setDone] = useState(false);
  useEffect(() => {
    let live = true;
    splashReady().then(() => {
      if (live) setDone(true);
    });
    return () => { live = false; };
  }, []);
  return done;
}

function ErrorBanner({ msg, onRetry, onDismiss }: { msg: string; onRetry: () => void; onDismiss: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="mb-3 flex items-center gap-3 rounded-2xl border border-danger bg-danger-soft px-3.5 py-2.5">
      <span className="text-danger shrink-0" aria-hidden="true"><Icon name="alert" size={20} /></span>
      <span className="flex-1 text-small text-ink leading-snug">{msg}</span>
      <button onClick={onRetry} className="shrink-0 rounded-pill bg-ink text-canvas text-small font-bold px-3 py-1.5 active:scale-95">{t('common.retry')}</button>
      <button onClick={onDismiss} aria-label={t('action.dismiss')} className="shrink-0 text-faint hover:text-ink px-1">✕</button>
    </div>
  );
}

export function App() {
  const { state, navigate, reloadData, clearError } = useApp();
  /* Read so that choosing a language re-renders the whole tree: the catalogue
     (categories, tiers, badges) resolves its words on every read, and a
     re-render is what makes every screen read them again. */
  const t = useT();
  const splashDone = useSplash();
  const booting = state.status === 'booting' || !splashDone;

  /* Drop the HTML splash only once React is ready to show the app itself.
     Removing it on mount instead would expose whatever is underneath for the
     rest of the boot — which is the white flash this was built to end. */
  useEffect(() => {
    if (!booting) dismissBootSplash();
  }, [booting]);

  /* Fetch Msizi's file while this build is still the live one, so opening it
     later works even if a deploy has happened since. */
  const msiziOn = !!state.user?.features?.msizi;
  useEffect(() => {
    if (booting || !msiziOn) return undefined;
    const id = window.setTimeout(() => { importMsizi().catch(() => { /* loadScreen handles it on open */ }); }, 3000);
    return () => window.clearTimeout(id);
  }, [booting, msiziOn]);

  /* Opening Msizi reloaded the app onto a new build: open it again, so the
     person lands where they tapped rather than back at home. */
  useEffect(() => {
    if (booting || state.status === 'anon') return;
    if (takeResumeScreen() === 'msizi' && msiziOn) navigate('msizi');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booting]);

  const cvId = publicCvId();
  if (cvId) return <PublicCv id={cvId} />;

  if (booting) return <Splash />;
  if (state.status === 'anon') return <Onboarding />;

  const id = state.nav.id ?? '';
  const screen = state.nav.screen;

  let content: React.ReactNode;
  if (screen === 'msizi' && state.user?.features?.msizi) {
    /* Before the role switch: Msizi answers for both roles, and asking it a
       question should never depend on which kind of account you have. */
    content = <Suspense fallback={<div className="grid place-items-center py-20" role="status" aria-label={t('action.loading')}><span className="inline-block w-9 h-9 rounded-full border-4 border-surface-3 border-t-brand-solid animate-spin" aria-hidden="true" /></div>}><Msizi /></Suspense>;
  } else if (screen === 'owner' && state.user?.features?.owner) {
    content = <OwnerPeoplePage />;
  } else if (screen === 'notifications') {
    content = <Notifications />;
  } else if (screen === 'messages') {
    content = <Messages />;
  } else if (screen === 'chat') {
    content = <ChatThread id={id} />;
  } else if (state.role === 'worker') {
    switch (screen) {
      case 'jobs': content = <JobsFeed />; break;
      case 'cv': content = <CvLadder />; break;
      case 'me': content = <WorkerProfile />; break;
      case 'gigDetail': content = <GigDetail id={id} />; break;
      case 'formalDetail': content = <FormalDetail id={id} />; break;
      default: content = <WorkerHome />;
    }
  } else {
    switch (screen) {
      case 'talent': content = <Talent />; break;
      case 'post': content = <PostJob />; break;
      case 'me': content = <EmployerProfile />; break;
      case 'workerDetail': content = <WorkerDetail id={id} />; break;
      case 'hires': content = <MyJobs />; break;
      case 'applicants': content = <Applicants id={id} />; break;
      default: content = <EmployerHome />;
    }
  }

  return (
    <>
      <AppShell>
        {state.error && <ErrorBanner msg={state.error} onRetry={reloadData} onDismiss={clearError} />}
        <ErrorBoundary key={`${state.role}:${screen}:${id}`} onReset={() => navigate('home')}>
          {content}
        </ErrorBoundary>
      </AppShell>
      {/* Fires the moment an employer's confirmation lands, wherever the worker is. */}
      <CelebrationSheet />
      {/* Back from Paystack's page: check the payment, go back to the job. */}
      <PaystackReturn />
      <Toast />
    </>
  );
}
