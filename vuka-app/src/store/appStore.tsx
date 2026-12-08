import {
  createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, type ReactNode,
} from 'react';
import type { CvSnapshot, FormalJob, Gig, HistoryEntry, Role, TalentWorker, WorkerProfile } from '../types';
import { api, ApiError, setToken, getToken, toTalentWorker, type ApiProfile, type ApiUser, type Applicant, type AuthResult, type Conversation, type CreateGigInput, type Hire, type Invitation, type MyJob, type Preferences, type PreferencesChange, type RegisterInput } from '../lib/api';
import { onChatEvent, startChatTransport, stopChatTransport } from '../lib/chatTransport';
import { clearOutbox, flushOutbox, startOutbox, stopOutbox } from '../lib/outbox';
import { computeCv } from '../lib/engine';
import { applyServerConfig, minWagePerHour } from '../data/catalog';
import { resetBanking } from '../lib/banking';
import { cachedCoords, forgetCoords, requestCoords, type Coords } from '../lib/geo';
import { disablePush, enablePush, pushSupported } from '../lib/push';
import { setTranscribeLangs } from '../lib/recordListener';
import { tr } from '../i18n';

export type Screen =
  | 'home' | 'jobs' | 'cv' | 'me'
  | 'talent' | 'post' | 'hires' | 'applicants'
  | 'gigDetail' | 'formalDetail' | 'workerDetail'
  | 'messages' | 'chat'
  | 'msizi' | 'notifications' | 'owner';

export interface Nav { screen: Screen; id?: string; }

type Status = 'booting' | 'anon' | 'authed';
/** One list the app loads after sign-in: a name for the error log, and the fetch that lands it. */
type LoadPart = [name: string, run: () => Promise<void>];

export interface AppState {
  status: Status;
  dataLoading: boolean;       // true while gigs/talent/formal are being fetched after auth
  user: ApiUser | null;
  role: Role;
  worker: WorkerProfile;      // populated for worker sessions; placeholder otherwise
  gigs: Gig[];
  formalJobs: FormalJob[];
  appliedGigIds: string[];
  appliedFormalIds: string[]; // formal roles this worker has applied to (server-backed)
  myJobs: MyJob[];            // this worker's own work: hired / done / completed
  jobAlerts: boolean;         // account-level preference (drives push/SMS)
  /** Every notification choice, from the server. Null until loaded. */
  prefs: Preferences | null;
  /** Unread notices behind the bell (chat messages are counted in `unread`). */
  notices: number;
  /** The viewer's position, once they've chosen to share it. Null = distances
   *  fall back to each listing's own label, clearly marked as an estimate. */
  coords: Coords | null;
  locating: boolean;          // true while the device is finding a position
  /** Server's push public key ('' when push is off server-side). */
  vapidKey: string;
  /** Set when an employer confirms a job while the worker is in the app, so the
   *  CV growth is celebrated at the moment it actually becomes real. */
  celebrate: { before: CvSnapshot; after: CvSnapshot; jobTitle: string } | null;
  talent: TalentWorker[];
  invitations: Invitation[]; // pending job invitations for the signed-in worker
  unread: number;            // unread direct-message count (nav badge)
  /** Employer: jobs a worker has marked done that still need confirming. */
  pendingConfirmations: number;
  /** Fair-pay reference in force (server value once /api/config lands). */
  minWage: number;
  feed: 'gigs' | 'formal';
  categoryFilter: string | null; // active category filter on the jobs feed (null = All)
  nav: Nav;
  /* Where you came from, most recent last. Navigation used to be a single
     screen with no memory, so every back button had to name a fixed
     destination — which is how reviewing applicants and tapping a worker left
     you on Browse talent instead of back in your queue. */
  history: Nav[];
  toast: { msg: string; n: number } | null;
  error: string | null;
}

const initialsOf = (name: string) =>
  name.trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase() || 'ME';

function blankWorker(): WorkerProfile {
  return { name: '', age: 18, initials: '', location: '', education: '', bio: '', languages: [], skills: [], idVerified: false, joined: '', history: [] };
}

function buildWorker(name: string, profile: ApiProfile | null | undefined, history: HistoryEntry[] | undefined): WorkerProfile {
  return {
    name,
    age: profile?.age ?? 18,
    initials: initialsOf(name),
    location: profile?.location ?? '',
    education: profile?.education ?? '',
    languages: profile?.languages ?? [],
    bio: profile?.bio ?? '',
    skills: profile?.skills ?? [],
    idVerified: profile?.idVerified ?? false,
    joined: profile?.joined ?? '',
    history: history ?? [],
  };
}

type Action =
  | { type: 'STATUS'; status: Status }
  | { type: 'DATA_LOADING'; loading: boolean }
  | { type: 'SESSION'; user: ApiUser; worker: WorkerProfile }
  | { type: 'WORKER'; worker: WorkerProfile }
  | { type: 'GIGS'; gigs: Gig[] }
  | { type: 'FORMAL'; formalJobs: FormalJob[] }
  | { type: 'APPLIED'; ids: string[] }
  | { type: 'APPLIED_FORMAL'; ids: string[] }
  | { type: 'MY_JOBS'; jobs: MyJob[] }
  | { type: 'CELEBRATE'; payload: AppState['celebrate'] }
  | { type: 'JOB_ALERTS'; on: boolean }
  | { type: 'CONFIG'; minWage: number; vapidKey: string }
  | { type: 'COORDS'; coords: Coords | null }
  | { type: 'LOCATING'; locating: boolean }
  | { type: 'TALENT'; talent: TalentWorker[] }
  | { type: 'INVITATIONS'; invitations: Invitation[] }
  | { type: 'UNREAD'; count: number }
  | { type: 'PREFS'; prefs: Preferences }
  | { type: 'NOTICES'; count: number }
  | { type: 'PENDING_CONFIRMATIONS'; count: number }
  | { type: 'REMOVE_GIG'; id: string }
  | { type: 'LOGOUT' }
  | { type: 'NAVIGATE'; nav: Nav }
  | { type: 'BACK' }
  | { type: 'SET_FEED'; feed: 'gigs' | 'formal' }
  | { type: 'SET_CATEGORY'; category: string | null }
  | { type: 'TOAST'; msg: string }
  | { type: 'ERROR'; error: string | null };

/** Where a notification link points. @returns true if it named a screen. */
function routeTo(params: URLSearchParams, dispatch: (a: Action) => void): boolean {
  const chat = params.get('chat');
  const gig = params.get('gig');
  const tab = params.get('tab');
  if (chat) dispatch({ type: 'NAVIGATE', nav: { screen: 'chat', id: chat } });
  else if (gig) dispatch({ type: 'NAVIGATE', nav: { screen: 'gigDetail', id: gig } });
  else if (tab === 'formal') { dispatch({ type: 'SET_FEED', feed: 'formal' }); dispatch({ type: 'NAVIGATE', nav: { screen: 'jobs' } }); }
  else if (tab === 'messages' || tab === 'cv' || tab === 'hires' || tab === 'jobs' || tab === 'me' || tab === 'home') {
    dispatch({ type: 'NAVIGATE', nav: { screen: tab } });
  } else return false;
  return true;
}

function init(): AppState {
  return {
    status: 'booting', dataLoading: false, user: null, role: 'worker', worker: blankWorker(),
    gigs: [], formalJobs: [], appliedGigIds: [], appliedFormalIds: [], myJobs: [], celebrate: null, jobAlerts: true, prefs: null, notices: 0,
    // A position saved in the last 20 minutes is good enough to reuse, so a
    // returning user gets real distances without being asked again.
    coords: cachedCoords(), locating: false, vapidKey: '',
    talent: [], invitations: [], unread: 0, pendingConfirmations: 0, minWage: minWagePerHour(),
    feed: 'gigs', categoryFilter: null, nav: { screen: 'home' }, history: [], toast: null, error: null,
  };
}

function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case 'STATUS': return { ...state, status: action.status };
    case 'DATA_LOADING': return { ...state, dataLoading: action.loading };
    case 'SESSION': return { ...state, user: action.user, role: action.user.role, worker: action.worker, status: 'authed', dataLoading: true, nav: { screen: 'home' }, history: [], error: null };
    case 'WORKER': return { ...state, worker: action.worker };
    case 'GIGS': return { ...state, gigs: action.gigs };
    case 'FORMAL': return { ...state, formalJobs: action.formalJobs };
    case 'APPLIED': return { ...state, appliedGigIds: action.ids };
    case 'APPLIED_FORMAL': return { ...state, appliedFormalIds: action.ids };
    case 'MY_JOBS': return { ...state, myJobs: action.jobs };
    case 'CELEBRATE': return { ...state, celebrate: action.payload };
    case 'JOB_ALERTS': return { ...state, jobAlerts: action.on };
    case 'PREFS': return { ...state, prefs: action.prefs, jobAlerts: action.prefs.jobAlerts };
    case 'NOTICES': return { ...state, notices: action.count };
    // Re-render on the server's config so anything reading the thresholds
    // (fair-pay chips, lock states) picks up the authoritative values.
    case 'CONFIG': return { ...state, minWage: action.minWage, vapidKey: action.vapidKey };
    case 'COORDS': return { ...state, coords: action.coords };
    case 'LOCATING': return { ...state, locating: action.locating };
    case 'TALENT': return { ...state, talent: action.talent };
    case 'INVITATIONS': return { ...state, invitations: action.invitations };
    case 'UNREAD': return { ...state, unread: action.count };
    case 'PENDING_CONFIRMATIONS': return { ...state, pendingConfirmations: action.count };
    case 'REMOVE_GIG': return { ...state, gigs: state.gigs.filter((g) => g.id !== action.id), appliedGigIds: state.appliedGigIds.filter((id) => id !== action.id) };
    // Signing out on a shared phone must not leave the next person with this
    // one's position. The server config is kept — it isn't personal.
    case 'LOGOUT': return { ...init(), status: 'anon', coords: null, vapidKey: state.vapidKey };
    case 'NAVIGATE': {
      const same = state.nav.screen === action.nav.screen && state.nav.id === action.nav.id;
      if (same) return state;
      /* Capped: a long session should not accumulate an unbounded stack, and
         nobody presses back twenty times. */
      const history = [...state.history, state.nav].slice(-20);
      return { ...state, nav: action.nav, history };
    }
    case 'BACK': {
      if (state.history.length === 0) return state;
      const history = state.history.slice(0, -1);
      return { ...state, nav: state.history[state.history.length - 1], history };
    }
    case 'SET_FEED': return { ...state, feed: action.feed };
    case 'SET_CATEGORY': return { ...state, categoryFilter: action.category };
    case 'TOAST': return { ...state, toast: { msg: action.msg, n: (state.toast?.n ?? 0) + 1 } };
    case 'ERROR': return { ...state, error: action.error };
    default: return state;
  }
}

interface Store {
  state: AppState;
  navigate: (screen: Screen, id?: string) => void;
  /** Return to wherever you actually came from. Falls back to the given
   *  screen the first time, when there is no history yet. */
  goBack: (fallback?: Screen) => void;
  canGoBack: boolean;
  setFeed: (feed: 'gigs' | 'formal') => void;
  setCategory: (category: string | null) => void;
  toast: (msg: string) => void;
  register: (input: RegisterInput) => Promise<void>;
  login: (phone: string, password: string) => Promise<void>;
  demoLogin: (role: Role) => Promise<void>;
  logout: () => void;
  applyGig: (id: string) => Promise<void>;
  applyFormal: (id: string) => Promise<void>;
  setJobAlerts: (on: boolean) => Promise<void>;
  /** Change notification choices; saves at once and rolls back on failure. */
  savePrefs: (change: PreferencesChange) => Promise<void>;
  /** Re-read the bell's unread count. */
  refreshNotices: () => Promise<void>;
  /** Open what a notification points at (/?chat=…, /?tab=…, /?gig=…). */
  openLink: (url: string | null | undefined) => void;
  /** Ask the device for a position, then reload listings with real distances. */
  useMyLocation: () => Promise<void>;
  /** Stop using the position and forget it. */
  clearMyLocation: () => void;
  /** Worker marks work done + rates the employer. Returns who must confirm it. */
  completeGig: (gigId: string, rating: number, safetyFlag: boolean) => Promise<{ awaitingConfirmationFrom: string }>;
  /** Employer: hire an applicant, then later confirm + rate their work. */
  hireWorker: (gigId: string, workerId: string) => Promise<void>;
  confirmWork: (applicationId: string, rating: number, review?: string) => Promise<void>;
  loadApplicants: (gigId: string) => Promise<{ gig: Gig; applicants: Applicant[] }>;
  loadMyHires: () => Promise<Hire[]>;
  dismissCelebration: () => void;
  postGig: (input: CreateGigInput) => Promise<void>;
  reloadTalent: () => Promise<void>;
  listMyGigs: () => Promise<Gig[]>;
  inviteWorker: (workerId: string, gigId: string, message?: string) => Promise<{ ok: boolean; already?: boolean }>;
  respondInvitation: (id: string, accept: boolean) => Promise<{ accepted: boolean; gigId: string }>;
  refreshUnread: () => Promise<void>;
  loadConversations: () => Promise<Conversation[]>;
  reloadData: () => Promise<void>;
  clearError: () => void;
}

const AppContext = createContext<Store | undefined>(undefined);

const DEMO = {
  worker: { phone: '0710000000', password: 'demo1234' },
  employer: { phone: '0720000000', password: 'demo1234' },
} as const;

export function AppProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(reducer, undefined, init);
  const stateRef = useRef(state);
  stateRef.current = state;

  /* Each list loads and lands on its own. They used to go through one
     Promise.all, so a single list the server refused (every time, for that
     account) threw away the six that loaded and put up "We couldn't load your
     latest data. Check your connection" on every sign-in — with a working
     connection, and a Retry that could never succeed (reported 2026-12-02). */
  const workerParts = useCallback((): LoadPart[] => {
    const near = stateRef.current.coords;
    return [
      ['gigs', async () => dispatch({ type: 'GIGS', gigs: await api.listGigs(near) })],
      ['formal', async () => dispatch({ type: 'FORMAL', formalJobs: await api.listFormal(near) })],
      ['applications', async () => dispatch({ type: 'APPLIED', ids: (await api.listApplications()).map((a) => a.gigId) })],
      ['formalApplications', async () => dispatch({ type: 'APPLIED_FORMAL', ids: (await api.listFormalApplications()).map((a) => a.jobId) })],
      ['myJobs', async () => dispatch({ type: 'MY_JOBS', jobs: await api.listMyJobs() })],
      ['invitations', async () => dispatch({ type: 'INVITATIONS', invitations: await api.listInvitations() })],
      ['prefs', async () => dispatch({ type: 'PREFS', prefs: await api.getPreferences() })],
    ];
  }, []);

  const employerParts = useCallback((): LoadPart[] => [
    ['talent', async () => dispatch({ type: 'TALENT', talent: (await api.listTalent()).map(toTalentWorker) })],
    ['formal', async () => dispatch({ type: 'FORMAL', formalJobs: await api.listFormal(stateRef.current.coords) })],
    ['prefs', async () => dispatch({ type: 'PREFS', prefs: await api.getPreferences() })],
  ], []);

  // Load the signed-in user's data. A failure here is a DATA problem (flaky
  // network, a single 500) — NOT an auth problem — so it never throws, so
  // callers can't mistake it for a bad session. The banner is for when the
  // app really has nothing new to show: every list failed, which is what a
  // dropped connection or a server that is down looks like. One list failing
  // is reported to the server's error log for us to fix, not to the person,
  // who can do nothing about it.
  const loadFor = useCallback(async (role: Role) => {
    dispatch({ type: 'DATA_LOADING', loading: true });
    const parts = role === 'worker' ? workerParts() : employerParts();
    const results = await Promise.allSettled(parts.map(([, run]) => run()));
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [{ part: parts[i][0], err: r.reason }] : []));
    dispatch({ type: 'ERROR', error: failed.length === parts.length ? tr('common.store.loadFailed') : null });
    if (failed.length && failed.length < parts.length) {
      for (const { part, err } of failed) {
        console.warn(`Couldn't load ${part}`, err);
        api.reportLoadFailure(part, err instanceof ApiError ? err.status : -1, err instanceof Error ? err.message : String(err));
      }
    }
    dispatch({ type: 'DATA_LOADING', loading: false });
  }, [workerParts, employerParts]);

  const establish = useCallback(async (result: AuthResult) => {
    const user = result.user;
    const worker = user.role === 'worker' ? buildWorker(user.name, result.profile, result.history) : blankWorker();
    dispatch({ type: 'SESSION', user, worker });
    await loadFor(user.role);
  }, [loadFor]);

  /** Retry loading data after a failure (used by the error banner). */
  const reloadData = useCallback(() => loadFor(stateRef.current.role), [loadFor]);

  // Adopt the server's engine config (fair-pay reference + tier/badge
  // thresholds). Public and cheap, so it runs before any sign-in. If it fails
  // we keep the bundled fallback — the app still works offline.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cfg = await api.getConfig();
        if (cancelled) return;
        applyServerConfig(cfg);
        dispatch({ type: 'CONFIG', minWage: minWagePerHour(), vapidKey: cfg.vapidPublicKey ?? '' });
        setTranscribeLangs(cfg.sttLangs);
      } catch { /* bundled defaults stand in */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Boot: resume a saved session if a token exists.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!getToken()) { dispatch({ type: 'STATUS', status: 'anon' }); return; }
      try {
        const me = await api.me();
        if (cancelled) return;
        await establish(me);
      } catch (e) {
        if (cancelled) return;
        // Only a real auth failure (401) ends the session. A network error must
        // NOT delete the token — the user stays logged in and retries on reconnect.
        if (e instanceof ApiError && e.status === 401) setToken(null);
        dispatch({ type: 'STATUS', status: 'anon' });
      }
    })();
    return () => { cancelled = true; };
  }, [establish]);

  /* Keep the badges fresh while signed in. Only while the app is on screen:
     a worker's check fetches the CV and jobs too, and an app left open in the
     background used to repeat that every 20 s all day, for nobody. On
     2026-11-30 Render suspended the site for using its free 5 GB of monthly
     bandwidth. Coming back to the app checks straight away instead. */
  useEffect(() => {
    if (state.status !== 'authed') return;
    let cancelled = false;
    const tick = async () => {
      try { const { count } = await api.unreadCount(); if (!cancelled) dispatch({ type: 'UNREAD', count }); } catch { /* offline */ }

      if (stateRef.current.role === 'employer') {
        // Work a worker has finished is money and a reference held up on the
        // employer's action — surface it as a badge, don't wait to be found.
        try {
          const hires = await api.listMyHires();
          if (!cancelled) dispatch({ type: 'PENDING_CONFIRMATIONS', count: hires.filter((h) => h.status === 'worker_done').length });
        } catch { /* offline */ }
        return;
      }
      // Keep a worker's pending invitations fresh without a full reload.
      try { const invitations = await api.listInvitations(); if (!cancelled) dispatch({ type: 'INVITATIONS', invitations }); } catch { /* offline */ }

      // A job is only really finished when the employer confirms it — which
      // happens on their phone, not this one. Watch for the CV growing so the
      // tier-up is celebrated at the moment it becomes true.
      try {
        const [cv, jobs] = await Promise.all([api.getCv(), api.listMyJobs()]);
        if (cancelled) return;
        const current = stateRef.current;
        const before = computeCv(current.worker);
        const justConfirmed = current.myJobs.find(
          (j) => j.status === 'worker_done' && jobs.find((n) => n.applicationId === j.applicationId)?.status === 'completed',
        );
        dispatch({ type: 'MY_JOBS', jobs });
        if (cv.history.length > current.worker.history.length) {
          const worker = buildWorker(current.user?.name ?? current.worker.name, cv.profile, cv.history);
          dispatch({ type: 'WORKER', worker });
          // Only celebrate a job this session was actually waiting on, so a
          // reload never replays an old one.
          if (justConfirmed) {
            dispatch({ type: 'CELEBRATE', payload: { before, after: computeCv(worker), jobTitle: justConfirmed.gig.title } });
          }
        }
      } catch { /* offline — try again on the next tick */ }
    };
    let last = 0;
    const tickIfSeen = () => {
      if (document.hidden) return;
      last = Date.now();
      void tick();
    };
    const onVisible = () => { if (!document.hidden && Date.now() - last > 10_000) tickIfSeen(); };
    tickIfSeen();
    const iv = setInterval(tickIfSeen, 30_000);
    document.addEventListener('visibilitychange', onVisible);
    return () => { cancelled = true; clearInterval(iv); document.removeEventListener('visibilitychange', onVisible); };
  }, [state.status]);

  const register = useCallback(async (input: RegisterInput) => {
    const res = await api.register(input);
    setToken(res.token);
    await establish(res);
  }, [establish]);

  const login = useCallback(async (phone: string, password: string) => {
    const res = await api.login(phone, password);
    setToken(res.token);
    await establish(res);
  }, [establish]);

  const demoLogin = useCallback(async (role: Role) => {
    const creds = DEMO[role];
    await login(creds.phone, creds.password);
  }, [login]);

  const logout = useCallback(() => {
    // Drop this device's push subscription first, while the token still works:
    // otherwise the previous account keeps getting notifications on a phone
    // that now belongs to someone else. Best-effort, and never blocking.
    if (pushSupported()) void disablePush().catch(() => { /* signing out matters more */ });
    setToken(null);
    resetBanking(); // never let the next account see the previous one's payout row
    forgetCoords();
    /* Unsent messages belong to the account that wrote them. Leaving them
       queued would mean the next person to sign in on this phone sends them. */
    clearOutbox();
    dispatch({ type: 'LOGOUT' });
  }, []);

  const applyGig = useCallback(async (id: string) => {
    await api.applyGig(id);
    const cur = stateRef.current.appliedGigIds;
    if (!cur.includes(id)) dispatch({ type: 'APPLIED', ids: [...cur, id] });
  }, []);

  const applyFormal = useCallback(async (id: string) => {
    await api.applyFormal(id);
    const cur = stateRef.current.appliedFormalIds;
    if (!cur.includes(id)) dispatch({ type: 'APPLIED_FORMAL', ids: [...cur, id] });
  }, []);

  /**
   * Optimistic, but rolled back if the server rejects it — a toggle that lies
   * about being saved is worse than one that flicks back.
   *
   * Turning alerts ON also subscribes this device to push, which is what makes
   * the promise real: free notifications, no SMS contract. The subscription is
   * best-effort on purpose — if the browser can't do push, or the user declines
   * the prompt, the account preference still saves, so nothing is lost when
   * they open Vuka on a device that can.
   */
  const setJobAlerts = useCallback(async (on: boolean) => {
    const previous = stateRef.current.jobAlerts;
    dispatch({ type: 'JOB_ALERTS', on });
    try {
      const prefs = await api.savePreferences({ jobAlerts: on });
      dispatch({ type: 'PREFS', prefs });
    } catch (e) {
      dispatch({ type: 'JOB_ALERTS', on: previous });
      throw e;
    }
    if (!pushSupported()) return;
    try {
      if (on) await enablePush(stateRef.current.vapidKey);
      else await disablePush();
    } catch (e) {
      // Say what happened — "allow notifications" is actionable, and silently
      // leaving the toggle on while nothing arrives is not.
      dispatch({ type: 'TOAST', msg: (e as Error).message });
    }
  }, []);

  const savePrefs = useCallback(async (change: PreferencesChange) => {
    const before = stateRef.current.prefs;
    if (before) {
      dispatch({ type: 'PREFS', prefs: { ...before, ...change, notify: { ...before.notify, ...(change.notify ?? {}) },
        jobAlerts: change.jobAlerts ?? change.notify?.jobs ?? before.jobAlerts } as Preferences });
    }
    try {
      dispatch({ type: 'PREFS', prefs: await api.savePreferences(change) });
    } catch (e) {
      if (before) dispatch({ type: 'PREFS', prefs: before });
      throw e;
    }
  }, []);

  const refreshNotices = useCallback(async () => {
    try { dispatch({ type: 'NOTICES', count: (await api.listNotifications()).unread }); } catch { /* the bell can wait */ }
  }, []);

  /**
   * Ask the device where it is, then reload the listings so the distances are
   * measured rather than estimated. A refusal is a normal answer: we say so and
   * leave everything working on the listings' own labels.
   */
  const useMyLocation = useCallback(async () => {
    dispatch({ type: 'LOCATING', locating: true });
    try {
      const coords = await requestCoords();
      dispatch({ type: 'COORDS', coords });
      await loadFor(stateRef.current.role);
      dispatch({ type: 'TOAST', msg: tr('common.store.locationOn') });
    } catch (e) {
      dispatch({ type: 'TOAST', msg: (e as Error).message });
    } finally {
      dispatch({ type: 'LOCATING', locating: false });
    }
  }, [loadFor]);

  const clearMyLocation = useCallback(() => {
    forgetCoords();
    dispatch({ type: 'COORDS', coords: null });
    void loadFor(stateRef.current.role);
    dispatch({ type: 'TOAST', msg: tr('common.store.locationOff') });
  }, [loadFor]);

  /**
   * The worker's half of finishing a job: mark it done and rate the employer.
   * The CV deliberately does NOT move here — the employer's confirmation writes
   * the reference, and `watchForConfirmations` below celebrates it when it lands.
   */
  const completeGig = useCallback(async (gigId: string, rating: number, safetyFlag: boolean) => {
    const result = await api.completeGig(gigId, rating, safetyFlag);
    dispatch({ type: 'REMOVE_GIG', id: gigId });
    try { dispatch({ type: 'MY_JOBS', jobs: await api.listMyJobs() }); } catch { /* refreshed on next poll */ }
    return { awaitingConfirmationFrom: result.awaitingConfirmationFrom };
  }, []);

  const hireWorker = useCallback(async (gigId: string, workerId: string) => {
    await api.hireWorker(gigId, workerId);
  }, []);

  const confirmWork = useCallback(async (applicationId: string, rating: number, review?: string) => {
    await api.confirmWork(applicationId, rating, review);
  }, []);

  const loadApplicants = useCallback((gigId: string) => api.listApplicants(gigId), []);
  const loadMyHires = useCallback(() => api.listMyHires(), []);

  const postGig = useCallback(async (input: CreateGigInput) => {
    await api.createGig(input);
  }, []);

  const reloadTalent = useCallback(async () => {
    const talent = await api.listTalent();
    dispatch({ type: 'TALENT', talent: talent.map(toTalentWorker) });
  }, []);

  const listMyGigs = useCallback(() => api.listMyGigs(), []);

  const inviteWorker = useCallback((workerId: string, gigId: string, message?: string) => api.inviteWorker(workerId, gigId, message), []);

  const respondInvitation = useCallback(async (id: string, accept: boolean) => {
    const res = await api.respondInvitation(id, accept);
    const cur = stateRef.current;
    dispatch({ type: 'INVITATIONS', invitations: cur.invitations.filter((i) => i.id !== id) });
    if (accept && !cur.appliedGigIds.includes(res.gigId)) dispatch({ type: 'APPLIED', ids: [...cur.appliedGigIds, res.gigId] });
    return { accepted: res.accepted, gigId: res.gigId };
  }, []);

  const refreshUnread = useCallback(async () => {
    try { const { count } = await api.unreadCount(); dispatch({ type: 'UNREAD', count }); } catch { /* offline — keep last */ }
  }, []);

  const loadConversations = useCallback(() => api.listConversations(), []);

  /* One live connection and one outbox for the whole session, started when
     there is somebody to be signed in as and stopped when there isn't.

     They live here rather than in the chat screen for the same reason the
     unread badge does: a message can arrive while you are looking at a job
     listing, and a message written in a lift has to keep trying after you have
     navigated away from the conversation you wrote it in. */
  /* Open what the notification was about.
     A push notice for a message carries ?chat=<their id>, and until now the
     app read none of that — tapping "Sipho: I'm at the gate" opened the home
     screen and left you to find the conversation yourself, which for a
     notification about somebody waiting outside is most of the value gone.
     Consumed once and cleared from the address bar, so a refresh an hour later
     doesn't drag you back into the same thread. */
  useEffect(() => {
    if (state.status !== 'authed') return;
    let params: URLSearchParams;
    try { params = new URLSearchParams(window.location.search); } catch { return; }
    if (!routeTo(params, dispatch)) return;
    try {
      params.delete('chat'); params.delete('tab'); params.delete('gig');
      const rest = params.toString();
      window.history.replaceState({}, '', window.location.pathname + (rest ? '?' + rest : ''));
    } catch { /* not worth failing over */ }
  }, [state.status]);

  useEffect(() => {
    if (state.status !== 'authed') return;
    startChatTransport();
    startOutbox();
    const off = onChatEvent((e) => {
      if (e.type === 'unread') dispatch({ type: 'UNREAD', count: e.count });
      if (e.type === 'notification') dispatch({ type: 'NOTICES', count: e.unread });
      /* A message arriving means the tally moved, but only the server knows
         where to — one you sent yourself changes nothing. Ask rather than
         guess. */
      if (e.type === 'message') void refreshUnread();
      // The connection coming back is the moment queued messages can go —
      // and the moment to catch up on anything the bell missed.
      if (e.type === 'status' && e.live) { void flushOutbox(); void refreshNotices(); }
    });
    void refreshNotices();
    return () => { off(); stopChatTransport(); stopOutbox(); };
  }, [state.status, refreshUnread, refreshNotices]);

  const value = useMemo<Store>(() => ({
    state,
    navigate: (screen, id) => dispatch({ type: 'NAVIGATE', nav: { screen, id } }),
    goBack: (fallback) => {
      if (stateRef.current.history.length > 0) dispatch({ type: 'BACK' });
      else if (fallback) dispatch({ type: 'NAVIGATE', nav: { screen: fallback } });
    },
    canGoBack: state.history.length > 0,
    setFeed: (feed) => dispatch({ type: 'SET_FEED', feed }),
    setCategory: (category) => dispatch({ type: 'SET_CATEGORY', category }),
    toast: (msg) => dispatch({ type: 'TOAST', msg }),
    savePrefs, refreshNotices,
    openLink: (url) => {
      if (!url) return;
      try { routeTo(new URL(url, window.location.origin).searchParams, dispatch); } catch { /* a bad link opens nothing */ }
    },
    register, login, demoLogin, logout, applyGig, applyFormal, setJobAlerts, useMyLocation, clearMyLocation, completeGig, postGig, reloadTalent, listMyGigs, inviteWorker, respondInvitation,
    hireWorker, confirmWork, loadApplicants, loadMyHires,
    dismissCelebration: () => dispatch({ type: 'CELEBRATE', payload: null }),
    refreshUnread, loadConversations, reloadData,
    clearError: () => dispatch({ type: 'ERROR', error: null }),
  }), [state, savePrefs, refreshNotices, register, login, demoLogin, logout, applyGig, applyFormal, setJobAlerts, useMyLocation, clearMyLocation, completeGig, postGig, reloadTalent, listMyGigs, inviteWorker, respondInvitation, hireWorker, confirmWork, loadApplicants, loadMyHires, refreshUnread, loadConversations, reloadData]);

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useApp(): Store {
  const ctx = useContext(AppContext);
  // i18n-ignore: developer error, never reaches a user
  if (!ctx) throw new Error('useApp must be used within <AppProvider>');
  return ctx;
}
