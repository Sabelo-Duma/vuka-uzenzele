/* ============================================================
   API client for the Vuka Uzenzele backend.
   Dev: relative '/api' (proxied by Vite to :3001).
   Prod: set VITE_API_URL to the deployed API base.
   ============================================================ */
import type { CategoryId, FormalJob, Gig, HistoryEntry, Role, TalentWorker, TierId } from '../types';
import { activeLang, tr } from '../i18n';

const BASE = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ?? '/api';
const TOKEN_KEY = 'vuka-token';

let token: string | null = null;
try { token = localStorage.getItem(TOKEN_KEY); } catch { token = null; }

export function setToken(next: string | null) {
  token = next;
  try {
    if (next) localStorage.setItem(TOKEN_KEY, next);
    else localStorage.removeItem(TOKEN_KEY);
  } catch { /* storage unavailable */ }
}
export function getToken() { return token; }

/** Error carrying the server's user-facing message. */
export class ApiError extends Error {
  status: number;
  /** Machine-readable cause, where the server offers one (e.g. 'no_account'),
   *  so the UI can act on it rather than pattern-matching on English. */
  reason?: string;
  /** The form field the server rejected, so the message can be shown against
   *  it instead of floating free of the thing that caused it. */
  field?: string;
  constructor(message: string, status: number, reason?: string, field?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.field = field;
    this.name = 'ApiError';
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(tr('common.api.unreachable'), 0);
  }
  let data: unknown = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = data as { error?: string; reason?: string; field?: string } | null;
    const msg = err?.error ?? tr('error.generic');
    throw new ApiError(msg, res.status, err?.reason, err?.field);
  }
  return data as T;
}

// ---- server response shapes ----
export interface ApiUser {
  id: string; role: Role; name: string; phone: string; email?: string | null;
  /** Switched on per account by the server. Msizi is owner-only for now. */
  features?: { msizi?: boolean; msiziVoice?: boolean; owner?: boolean };
}
export interface ApiProfile {
  age: number; location: string; education: string; bio: string;
  skills: CategoryId[]; idVerified: boolean; color: string; joined: string; tagline: string;
  languages?: string[];
}
export interface ServerTier { id: TierId; name: string; icon: string; minJobs: number; minRating: number; maxFlags: number; unlocks: string; }
export interface ServerCv {
  jobsDone: number; avg: number; totalEarned: number; flags: number; categoriesWorked: number;
  rep: number; earnedBadges: string[]; tier: ServerTier; nextTier: ServerTier | null;
  tierProgress: number; jobsToGo: number; ratingMet: boolean; flagBlocked: boolean;
}
export interface AuthResult {
  token: string; user: ApiUser;
  cv?: ServerCv; history?: HistoryEntry[]; profile?: ApiProfile | null;
}
export interface CvResult { cv: ServerCv; history: HistoryEntry[]; profile: ApiProfile | null; }
export interface PublicCvResult { name: string; cv: ServerCv; history: HistoryEntry[]; profile: ApiProfile | null; followers?: number; }
export interface Invitation { id: string; message: string | null; gig: Gig; }
export interface ChatUser { id: string; name: string; role: Role; initials: string; color: string; }
/** A person search result: what a profile already shows, never a phone number. */
export interface PersonResult extends ChatUser { location: string | null; idVerified: boolean; isFollowing: boolean; }
/** What kind of thing a message is. */
export type MessageKind = 'text' | 'voice' | 'image';
/** The message a reply is quoting — a snippet, not the whole thing. */
export interface QuotedMessage { id: string; senderId: string; body: string; kind: MessageKind; deleted: boolean; }
/** A voice note or a photo. Never carries the bytes — those are fetched by id. */
export interface Attachment {
  id: string;
  kind: 'voice' | 'image';
  mime: string;
  size: number;
  /** Voice only. */
  durationMs: number | null;
  /** Voice only: one digit 0-9 per bar, measured by the sender as they spoke. */
  waveform: string | null;
  /** Image only. */
  width: number | null;
  height: number | null;
}
export interface Message {
  id: string;
  /** The sender's own id for this message, minted before it was first sent. */
  clientId: string | null;
  senderId: string; recipientId: string;
  kind: MessageKind;
  body: string; createdAt: string;
  /** It reached a device they are signed in on. */
  delivered: boolean;
  /** They opened the conversation with it on screen. */
  read: boolean;
  /** Set once the sender has changed it; the UI must say so. */
  editedAt: string | null;
  /** Withdrawn by the sender. `body` is empty — render a tombstone, not a blank. */
  deleted: boolean;
  attachment: Attachment | null;
  replyTo: QuotedMessage | null;
}
export interface Conversation {
  user: ChatUser; lastMessage: string; lastKind: MessageKind; lastAt: string;
  lastFromMe: boolean; lastRead: boolean; lastDelivered: boolean;
  unread: number; online: boolean;
}
/** Someone this account has blocked. */
export interface BlockedUser extends ChatUser { blockedAt: string }
export interface Thread {
  other: ChatUser;
  online: boolean;
  /** You blocked them. Never true for the person who was blocked. */
  blocked: boolean;
  messages: Message[];
  /** There is older history above this page. */
  hasMore: boolean;
  /** You cleared this chat at this moment; nothing at or before it is yours to see. */
  clearedAt?: string | null;
  editWindowMinutes: number;
  voiceMaxMs: number;
  attachMaxBytes: number;
}
/** What one round of catching up returned. */
export interface SyncResult { now: string; unread: number; messages: Message[] }
export interface Social { followers: number; following: number; isFollowing: boolean; }
export interface ServerTalent {
  id: string; name: string; initials: string; age: number; location: string;
  skills: CategoryId[]; idVerified: boolean; color: string; tagline: string;
  rating: number; jobsDone: number; tier: ServerTier; badges: string[];
}

/** Engine thresholds + fair-pay reference, straight from the server. */
export interface ServerConfig {
  minWage: number;
  tiers: { id: TierId; name: string; minJobs: number; minRating: number; maxFlags: number }[];
  badges: { id: string; threshold: number | null; special: string | null }[];
  /** Public key for push subscriptions. Empty string = push is off server-side. */
  vapidPublicKey?: string;
  /** Languages the server can transcribe a spoken question in. */
  sttLangs?: string[];
}
/** Payout details as the server is willing to return them — never the full number. */
export interface BankingSummary {
  holder: string;
  bank: string;
  accountType: 'savings' | 'cheque';
  last4: string;
  updatedAt: string;
}
export interface BankingInput {
  holder: string;
  bank: string;
  accountType: 'savings' | 'cheque';
  /** Omit to keep the stored number and change only the other fields. */
  accountNumber?: string;
}
/** What may reach this person's phone. The in-app inbox gets everything regardless. */
export type NoticeKind = 'messages' | 'jobs' | 'work' | 'money' | 'account';
export interface Preferences {
  jobAlerts: boolean;
  notify: Record<NoticeKind, boolean>;
  /** false = names and message text stay off the lock screen and out of SMS. */
  previews: boolean;
  /** Hours in South African time; null = no quiet hours. */
  quietHours: { start: number; end: number } | null;
}
/** A partial change: each switch saves on its own. */
export interface PreferencesChange {
  jobAlerts?: boolean;
  notify?: Partial<Record<NoticeKind, boolean>>;
  previews?: boolean;
  quietHours?: { start: number; end: number } | null;
}
export interface Notice {
  id: string; type: string; category: NoticeKind; title: string; body: string;
  url: string | null; createdAt: string; read: boolean;
}
export interface FormalApplication {
  jobId: string;
  /** applied | shortlisted | rejected | placed — decided by whoever reviews them. */
  status: string;
  appliedAt: string;
  note?: string | null;
  decidedAt?: string | null;
}
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export interface RegisterInput {
  role: Role; name: string; phone: string; password: string;
  /** Proof the phone number passed SMS verification — required. */
  verifyToken: string;
  age?: number; location?: string; education?: string; bio?: string;
  skills?: CategoryId[];
}

/** `devCode` is only ever present in dev / an explicitly opted-in pilot. */
export interface OtpSent { ok: boolean; sent: boolean; expiresInSeconds: number; devCode?: string }
export interface OtpVerified { ok: boolean; verifyToken: string }
export interface ResetRequested { ok: boolean; message: string; devCode?: string }

/** Where a piece of work has got to. Neither side can advance it alone. */
export type WorkStatus = 'applied' | 'not_selected' | 'hired' | 'worker_done' | 'completed';

export interface MyJob {
  applicationId: string;
  status: WorkStatus;
  hiredAt: string | null;
  workerDoneAt: string | null;
  completedAt: string | null;
  employerRatingOfMe: number | null;
  employerReview: string | null;
  gig: Gig;
}
export interface Applicant {
  applicationId: string;
  status: WorkStatus;
  appliedAt: string;
  workerDoneAt: string | null;
  worker: {
    id: string; name: string; initials: string; age: number; location: string;
    tagline: string; color: string; skills: CategoryId[]; idVerified: boolean;
    rating: number; jobsDone: number; tier: ServerTier; badges: string[];
  };
}
export interface Hire {
  applicationId: string;
  status: WorkStatus;
  hiredAt: string | null;
  workerDoneAt: string | null;
  completedAt: string | null;
  worker: { id: string; name: string; initials: string };
  gig: Gig;
}
export interface IdVerification {
  id?: string;
  status: 'none' | 'draft' | 'pending' | 'verified' | 'rejected';
  last4?: string;
  fullName?: string;
  reason?: string | null;
  submittedAt?: string;
  reviewedAt?: string | null;
  /** 'scan' = card and selfies; 'manual' = number typed in. */
  method?: 'scan' | 'manual';
  /** The random instruction for the second selfie. Only on a draft. */
  challenge?: string;
  /** The Home Affairs step. 'test' mode until a verification bureau is appointed. */
  homeAffairs?: { mode: 'test' | 'live'; status: string; note?: string };
}
/** What the server made of the barcode against the ID number and name. */
export interface IdChecks {
  barcodeRead: boolean;
  idFromBarcode: boolean | null;
  dateOfBirth: boolean | null;
  sex: boolean | null;
  name: boolean | null;
  mismatches: string[];
}
export type IdDocumentKind = 'card_front' | 'card_back' | 'selfie' | 'selfie_challenge';
/** One ID check waiting for the owner to decide (Profile, ID checks). */
export interface OwnerIdCheck {
  id: string;
  userId: string;
  name: string;
  phone: string | null;
  fullName: string;
  last4: string;
  dateOfBirth: string | null;
  gender: string | null;
  submittedAt: string;
  method: string;
  scan: Record<string, string | null> | null;
  checks: IdChecks | null;
  challenge: string | null;
  documents: IdDocumentKind[];
  homeAffairs: { mode: string; status: string } | null;
}
export interface IdScanInput {
  consent: true;
  fullName: string;
  idNumber: string;
  scan: Record<string, string | undefined> & { source: 'pdf417' | 'code39' | 'typed' };
}
export interface CreateGigInput {
  title: string; category: CategoryId; hours: number; payPerHour: number;
  location: string; when: string; description: string; urgent?: boolean;
  /** Exact coordinates, when the employer chose to share them. Optional by
   *  design: without them the server places the job from its location text. */
  lat?: number; lng?: number;
  /** Secure the pay in the same step (escrow, test mode). */
  fund?: boolean;
}

/** The worker's wallet: released pay, and pay secured on jobs they are hired onto. */
export interface WalletEntry {
  id: string; kind: 'release' | 'withdrawal'; amount: number; note: string | null;
  testMode: boolean; at: string; gigTitle: string | null;
}
export interface Wallet { mode: 'test' | 'live'; balance: number; pending: number; entries: WalletEntry[] }
/** Card mode (Paystack): pay goes straight to the worker's bank; this lists it. */
export interface CardWallet {
  mode: 'card'; paid: number; waiting: number; payout: { bank: string; last4: string } | null;
  payments: Array<{ id: string; gigTitle: string | null; status: string; amount: number; pay: number; fee: number; at: string }>;
}

/* ---- Card payments (Paystack) ---- */
export interface PaymentsConfig {
  provider: 'paystack' | 'ledger'; mode: 'off' | 'test' | 'live'; feePercent: number; cardCheck: number;
  card: { last4: string; brand: string; expMonth: string; expYear: string; email: string } | null;
}
export interface JobPayment {
  status: 'success' | 'pending' | 'charging' | 'paused' | 'failed' | 'needs_card' | 'waiting_bank' | 'retried';
  amount: number; pay: number; fee: number; authUrl: string | null; paidAt: string | null; mode: string;
}
export interface PaymentState { payment: JobPayment | null; price: { pay: number; fee: number; total: number }; mode: string }

/** Viewer position, appended so the server can measure real distances. */
export type Near = { lat: number; lng: number } | null | undefined;
const nearQuery = (near: Near) => (near ? `?lat=${encodeURIComponent(near.lat)}&lng=${encodeURIComponent(near.lng)}` : '');

/** Map a server talent record to the client's TalentWorker (tier as index). */
export function toTalentWorker(t: ServerTalent): TalentWorker {
  return {
    id: t.id, name: t.name, initials: t.initials, age: t.age, location: t.location,
    skills: t.skills, rating: t.rating, jobsDone: t.jobsDone, idVerified: t.idVerified,
    tier: t.tier.id, tagline: t.tagline, badges: t.badges,
  };
}

/* ============================================================
   Attachments — the one part of the API that isn't JSON.

   Bytes go up on their own, before any message refers to them. Two round trips
   instead of one, and worth it: a voice note is a hundred times the size of the
   message that carries it, so the send itself stays small enough to retry, and
   a recording that dies halfway leaves nothing but an unreferenced row.
   ============================================================ */

export interface UploadOptions {
  kind: 'voice' | 'image';
  durationMs?: number;
  waveform?: string;
  width?: number;
  height?: number;
  /** 0-1, called as the bytes go. */
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
}

/**
 * Send the bytes.
 *
 * XMLHttpRequest rather than fetch, for one reason: upload progress. fetch
 * still cannot report it in any browser this app runs on, and a voice note on a
 * slow connection with no sign of movement is indistinguishable from a broken
 * one — which is when people press send again.
 */
export function uploadAttachment(blob: Blob, opts: UploadOptions): Promise<Attachment> {
  const q = new URLSearchParams({ kind: opts.kind });
  if (opts.durationMs != null) q.set('durationMs', String(Math.round(opts.durationMs)));
  if (opts.waveform) q.set('waveform', opts.waveform);
  if (opts.width != null) q.set('w', String(Math.round(opts.width)));
  if (opts.height != null) q.set('h', String(Math.round(opts.height)));

  return new Promise<Attachment>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${BASE}/attachments?${q}`);
    xhr.responseType = 'json';
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`); // i18n-ignore: header name
    xhr.setRequestHeader('X-Vuka-Lang', activeLang()); // i18n-ignore: header name
    // The blob's own type carries the container and codec the browser chose.
    xhr.setRequestHeader('Content-Type', blob.type || 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total);
    };
    xhr.onload = () => {
      const data = xhr.response as { error?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300) {
        opts.onProgress?.(1);
        resolve(xhr.response as Attachment);
      } else if (xhr.status === 413) {
        reject(new ApiError(tr('common.api.tooLong'), 413));
      } else {
        reject(new ApiError(data?.error ?? tr('common.api.uploadFailed'), xhr.status));
      }
    };
    xhr.onerror = () => reject(new ApiError(tr('common.api.unreachable'), 0));
    xhr.onabort = () => reject(new ApiError(tr('common.api.uploadCancelled'), 0));
    opts.signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

/**
 * Bring an attachment back as a blob URL.
 *
 * Never pointed at directly with <audio src="/api/attachments/…">. A media
 * element cannot send an Authorization header, and Safari expects a server it
 * streams from to answer byte-range requests — a blob URL sidesteps both, and
 * makes the clip play instantly the second time.
 *
 * Cached for the life of the page, keyed by id. The bytes behind an id never
 * change, so the only cost of keeping one is the memory, and the cost of not
 * keeping it is re-downloading a voice note every time the thread scrolls.
 */
const blobUrls = new Map<string, Promise<string>>();

export function attachmentUrl(id: string): Promise<string> {
  const cached = blobUrls.get(id);
  if (cached) return cached;

  const pending = (async () => {
    const res = await fetch(`${BASE}/attachments/${id}`, {
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
    });
    if (!res.ok) {
      let msg = tr('common.api.fileGone');
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* no body */ }
      throw new ApiError(msg, res.status);
    }
    return URL.createObjectURL(await res.blob());
  })();

  // A failure must not be cached, or a clip that failed once never loads again.
  pending.catch(() => blobUrls.delete(id));
  blobUrls.set(id, pending);
  return pending;
}

/** Let go of a clip's bytes — used when a message is withdrawn. */
export function forgetAttachment(id: string) {
  const held = blobUrls.get(id);
  blobUrls.delete(id);
  held?.then((url) => URL.revokeObjectURL(url)).catch(() => { /* never resolved */ });
}

/** The live channel's address, once a ticket has been bought. */
export const eventStreamUrl = (ticket: string, hidden = false) =>
  `${BASE}/events?ticket=${encodeURIComponent(ticket)}${hidden ? '&hidden=1' : ''}`;

/**
 * Say we are leaving, from a page that is already unloading.
 *
 * Closing a tab is NOT reliably visible to the server. The browser's
 * connection drops, but behind a proxy — Render's, here — the upstream
 * connection to the app can stay open well after that, so `req.on('close')`
 * does not fire when you would expect. Locally, with nothing in between, the
 * socket close alone was enough and this looked unnecessary; against
 * production the other side went on showing Online.
 *
 * An ordinary fetch is the wrong tool: requests issued while a page unloads
 * are routinely cancelled, which is exactly the moment this matters.
 * `keepalive` hands the request to the browser to finish on its own, the way
 * sendBeacon does — but unlike sendBeacon it still carries headers, so the
 * token stays in Authorization instead of moving into a request body.
 */
export function reportDeparture(): void {
  try {
    if (!token) return;
    void fetch(`${BASE}/messages/presence`, {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Vuka-Lang': activeLang() },
      body: JSON.stringify({ visible: false }),
    }).catch(() => { /* the page is going; there is nothing to retry into */ });
  } catch { /* keepalive unsupported — the stream closing is the fallback */ }
}

/** One account, as the owner's people list shows it. */
export interface OwnerPerson {
  id: string; name: string; role: Role; phone: string; email: string | null; location: string | null;
  joined: string; verified: boolean; jobsPosted: number; applications: number; jobsDone: number;
}
export interface OwnerPeople {
  totals: { all: number; workers: number; employers: number; thisWeek: number };
  people: OwnerPerson[];
}

/* Msizi's voice clips already fetched this session, most recent last. About
   40 KB each as MP3, so this is a couple of megabytes at most. */
const voiceClips = new Map<string, Blob>();
const VOICE_CLIPS_KEPT = 40;

export const api = {
  /** Everyone who has joined. Owner only; the server refuses anyone else. */
  ownerPeople: () => request<OwnerPeople>('GET', '/owner/people'),
  ownerIdChecks: () => request<OwnerIdCheck[]>('GET', '/owner/id-verifications'),
  ownerIdDecide: (id: string, approve: boolean, reason?: string) =>
    request<{ ok: true; status: string }>('POST', `/owner/id-verifications/${encodeURIComponent(id)}/decide`, { approve, reason }),
  /** A photo from an ID check, as a Blob: it needs the sign-in header, so an <img src> cannot fetch it. */
  ownerIdPhoto: async (id: string, kind: IdDocumentKind): Promise<Blob> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/owner/id-verifications/${encodeURIComponent(id)}/documents/${kind}`, {
        headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
        cache: 'no-store',
      });
    } catch {
      throw new ApiError(tr('common.api.unreachable'), 0);
    }
    if (!res.ok) throw new ApiError(tr('owner.ids.photoMissing'), res.status);
    return res.blob();
  },
  /** Owner only: use the same account as a worker or as an employer. */
  ownerSwitchRole: (role: Role) => request<AuthResult>('POST', '/owner/role', { role }),
  register: (input: RegisterInput) => request<AuthResult>('POST', '/auth/register', input),
  /** One field, either credential. The server tells a phone from an email. */
  login: (identifier: string, password: string) => request<AuthResult>('POST', '/auth/login', { identifier, password }),
  getProfile: () => request<{ user: ApiUser; profile: ApiProfile | null; languages: string[] }>('GET', '/me/profile'),
  saveProfile: (body: { name: string; location: string; education: string; bio: string; email: string; languages: string[] }) =>
    request<{ ok: true; user: ApiUser; profile: ApiProfile | null }>('PUT', '/me/profile', body),
  me: () => request<AuthResult>('GET', '/auth/me'),
  requestOtp: (phone: string) => request<OtpSent>('POST', '/auth/otp', { phone }),
  verifyOtp: (phone: string, code: string) => request<OtpVerified>('POST', '/auth/otp/verify', { phone, code }),
  requestPasswordReset: (phone: string) => request<ResetRequested>('POST', '/auth/password/request', { phone }),
  confirmPasswordReset: (phone: string, code: string, password: string) =>
    request<AuthResult>('POST', '/auth/password/confirm', { phone, code, password }),
  /** Pass the viewer's position to get measured distances, nearest first. */
  listGigs: (near?: Near) => request<Gig[]>('GET', `/gigs${nearQuery(near)}`),
  getGig: (id: string, near?: Near) => request<Gig>('GET', `/gigs/${id}${nearQuery(near)}`),
  createGig: (input: CreateGigInput) => request<Gig>('POST', '/gigs', input),
  /** Withdraw your own listing. Refuses once someone is hired for it. */
  deleteGig: (id: string) => request<{ ok: boolean; applicantsNotified: number; refunded?: number }>('DELETE', `/gigs/${id}`),
  applyGig: (id: string) => request<{ ok: boolean }>('POST', `/gigs/${id}/apply`),
  /** Worker marks the work done and rates the employer. The CV moves only on the employer's confirmation. */
  completeGig: (id: string, rating: number, safetyFlag: boolean) =>
    request<{ ok: boolean; status: WorkStatus; awaitingConfirmationFrom: string }>('POST', `/gigs/${id}/complete`, { rating, safetyFlag }),
  listMyJobs: () => request<MyJob[]>('GET', '/me/jobs'),
  listApplicants: (gigId: string) => request<{ gig: Gig; applicants: Applicant[] }>('GET', `/gigs/${gigId}/applicants`),
  /* Escrow, test mode — see vuka-server/src/escrow.mjs. */
  fundGig: (gigId: string) => request<{ ok: boolean; funding: 'held'; amount: number; mode: string }>('POST', `/gigs/${gigId}/fund`),
  unfundGig: (gigId: string) => request<{ ok: boolean; refunded: number; fee: number; mode: string }>('POST', `/gigs/${gigId}/unfund`),
  getWallet: () => request<Wallet | CardWallet>('GET', '/me/wallet'),
  paymentsConfig: () => request<PaymentsConfig>('GET', '/payments/config'),
  addCard: (email: string) => request<{ url: string; reference: string }>('POST', '/payments/card', { email }),
  verifyPayment: (reference: string) => request<{ kind: 'card_check' | 'job'; status: string }>('POST', '/payments/verify', { reference }),
  applicationPayment: (applicationId: string) => request<PaymentState>('GET', `/applications/${applicationId}/payment`),
  payApplication: (applicationId: string, method?: 'checkout') =>
    request<{ payment: JobPayment } | { url: string; reference: string }>('POST', `/applications/${applicationId}/pay`, method ? { method } : {}),
  withdrawWallet: () => request<{ ok: boolean; amount: number; to: string; mode: string }>('POST', '/me/wallet/withdraw'),
  hireWorker: (gigId: string, workerId: string) => request<{ ok: boolean; applicationId: string }>('POST', `/gigs/${gigId}/hire`, { workerId }),
  listMyHires: () => request<Hire[]>('GET', '/me/hires'),
  confirmWork: (applicationId: string, rating: number, review?: string) =>
    request<{ ok: boolean; status: WorkStatus; rating: number; review: string }>('POST', `/applications/${applicationId}/confirm`, { rating, review }),
  getIdVerification: () => request<IdVerification>('GET', '/me/id-verification'),
  submitIdVerification: (fullName: string, idNumber: string) => request<IdVerification>('POST', '/me/id-verification', { fullName, idNumber }),
  /* The scanned ID: start (checked, saved as a draft), one PUT per photo,
     then submit. See vuka-server/src/idcheck.mjs. */
  startIdScan: (input: IdScanInput) => request<IdVerification & { checks: IdChecks }>('POST', '/me/id-verification/scan', input),
  uploadIdDocument: async (verificationId: string, kind: IdDocumentKind, photo: Blob): Promise<void> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/me/id-verification/${encodeURIComponent(verificationId)}/documents/${kind}`, {
        method: 'PUT',
        headers: { 'Content-Type': photo.type || 'image/jpeg', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
        body: photo,
      });
    } catch {
      throw new ApiError(tr('common.api.unreachable'), 0);
    }
    if (!res.ok) {
      let msg = tr('common.api.photoFailed');
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new ApiError(msg, res.status);
    }
  },
  submitIdScan: (verificationId: string) => request<IdVerification>('POST', `/me/id-verification/${encodeURIComponent(verificationId)}/submit`),
  listApplications: () => request<{ gigId: string; status: string }[]>('GET', '/me/applications'),
  listFormal: (near?: Near) => request<FormalJob[]>('GET', `/formal-jobs${nearQuery(near)}`),
  getCv: () => request<CvResult>('GET', '/me/cv'),
  listTalent: () => request<ServerTalent[]>('GET', '/talent'),
  getTalent: (id: string) => request<ServerTalent>('GET', `/talent/${id}`),
  getPublicCv: (id: string) => request<PublicCvResult>('GET', `/public/cv/${id}`),
  listMyGigs: () => request<Gig[]>('GET', '/me/gigs'),
  inviteWorker: (workerId: string, gigId: string, message?: string) => request<{ ok: boolean; already?: boolean }>('POST', `/talent/${workerId}/invite`, { gigId, message }),
  listInvitations: () => request<Invitation[]>('GET', '/me/invitations'),
  respondInvitation: (id: string, accept: boolean) => request<{ ok: boolean; accepted: boolean; gigId: string }>('POST', `/invitations/${id}/respond`, { accept }),
  unreadCount: () => request<{ count: number }>('GET', '/messages/unread-count'),
  listConversations: () => request<Conversation[]>('GET', '/messages/conversations'),
  /**
   * One conversation, in one of three shapes.
   *   {}              the newest page — opening a chat
   *   { before }      the page above that — scrolling up
   *   { since }       only what changed — staying current
   * `since` is inclusive, so the caller must deduplicate by id. That is
   * deliberate on the server's side: a cursor that overlaps can never skip a
   * message, and a duplicate costs nothing to throw away.
   */
  getThread: (userId: string, opts: { since?: string; before?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.since) q.set('since', opts.since);
    if (opts.before) q.set('before', opts.before);
    if (opts.limit) q.set('limit', String(opts.limit));
    const qs = q.toString();
    return request<Thread>('GET', `/messages/thread/${userId}${qs ? `?${qs}` : ''}`);
  },
  /** Everything new across every conversation — one request, not one per thread. */
  syncMessages: (since: string) => request<SyncResult>('GET', `/messages/sync?since=${encodeURIComponent(since)}`),
  /** Say the messages were actually put in front of someone. */
  markRead: (userId: string, upTo?: string) =>
    request<{ ok: boolean; marked: number; unread: number }>('POST', '/messages/read', { userId, upTo: upTo ?? null }),
  /** A signal, not a record. Fire and forget. */
  sendTyping: (toUserId: string) => request<{ ok: boolean }>('POST', '/messages/typing', { toUserId }),
  setPresence: (visible: boolean) =>
    request<{ ok: boolean; online: boolean }>('POST', '/messages/presence', { visible }),
  /** A sixty-second pass for the live channel, since EventSource cannot send headers. */
  eventTicket: () => request<{ ticket: string; expiresIn: number }>('POST', '/events/ticket'),
  sendMessage: (toUserId: string, body: string, opts: { replyToId?: string | null; clientId?: string; attachmentId?: string | null } = {}) =>
    request<Message>('POST', '/messages', {
      toUserId,
      body,
      replyToId: opts.replyToId ?? null,
      clientId: opts.clientId ?? null,
      attachmentId: opts.attachmentId ?? null,
    }),
  editMessage: (id: string, body: string) => request<Message>('PATCH', `/messages/${id}`, { body }),
  deleteMessage: (id: string) => request<Message>('DELETE', `/messages/${id}`),
  /** Delete one message on your side only. Theirs is untouched. */
  hideMessage: (id: string) => request<{ ok: boolean; id: string; unread: number }>('POST', `/messages/${id}/hide`),
  /** Clear a chat (remove=false) or delete it from your list (remove=true), for you only. */
  clearChat: (userId: string, remove = false) =>
    request<{ ok: boolean; clearedAt: string; removed: boolean; unread: number }>('POST', '/messages/clear', { userId, remove }),
  getSocial: (userId: string) => request<Social>('GET', `/users/${userId}/social`),
  follow: (userId: string) => request<{ isFollowing: boolean; followers: number }>('POST', `/users/${userId}/follow`),
  unfollow: (userId: string) => request<{ isFollowing: boolean; followers: number }>('DELETE', `/users/${userId}/follow`),
  listFollowing: () => request<ChatUser[]>('GET', '/me/following'),
  /** Find people by name. No query = the newest members. */
  searchUsers: (q: string) => request<{ query: string; results: PersonResult[] }>('GET', `/users/search?q=${encodeURIComponent(q)}`),
  mySocial: () => request<{ followers: number; following: number }>('GET', '/me/social'),
  getConfig: () => request<ServerConfig>('GET', '/config'),
  myEmployerRating: () => request<{ rating: number | null; count: number }>('GET', '/me/employer-rating'),
  applyFormal: (id: string) => request<{ ok: boolean; already?: boolean }>('POST', `/formal-jobs/${id}/apply`),
  listFormalApplications: () => request<FormalApplication[]>('GET', '/me/formal-applications'),
  getBanking: () => request<BankingSummary | null>('GET', '/me/banking'),
  saveBanking: (input: BankingInput) => request<BankingSummary>('PUT', '/me/banking', input),
  deleteBanking: () => request<{ ok: boolean }>('DELETE', '/me/banking'),
  getPreferences: () => request<Preferences>('GET', '/me/preferences'),
  /** Tell the server's error log which list failed to load, so a list that breaks for one account is found and fixed instead of shown to them as a connection problem. Best-effort and silent. */
  reportLoadFailure: (part: string, status: number, message: string) => { void request('POST', '/client/load-failure', { part, status, message: message.slice(0, 300) }).catch(() => {}); },
  savePreferences: (change: PreferencesChange) => request<Preferences>('PUT', '/me/preferences', change),
  listNotifications: () => request<{ items: Notice[]; unread: number }>('GET', '/notifications'),
  /** One by id, or all when no id is given. */
  markNotificationsRead: (id?: string) => request<{ ok: true; unread: number }>('POST', '/notifications/read', id ? { id } : {}),
  /* Msizi's fallback when its own knowledge base has no answer. Only the
     question, recent turns and public help text are sent — see
     vuka-server/src/assistant.mjs. */
  assistantAsk: (input: {
    question: string; lang: string;
    entries: { title: string; body: string }[];
    history: { q: string; a: string }[];
  }) => request<{ answer: string; provider: string; offTopic?: boolean }>('POST', '/assistant/ask', input),
  /* One clip of Msizi's natural voice (MP3, or WAV the first time a clip is
     made). Kept in memory for the session, so replaying an answer does not
     download it again. Throws ApiError (status 429 or
     503 when the free allowance is spent or no voice is set up), and the
     caller falls back to the phone's own voice. */
  /* Can the whole answer be read in the natural voice? One voice per answer. */
  assistantVoiceCheck: async (texts: string[]): Promise<boolean> =>
    (await request<{ speakable: boolean }>('POST', '/assistant/voice/check', { texts })).speakable,
  assistantVoice: async (text: string): Promise<Blob> => {
    const kept = voiceClips.get(text);
    if (kept) { voiceClips.delete(text); voiceClips.set(text, kept); return kept; }
    let res: Response;
    try {
      res = await fetch(`${BASE}/assistant/voice`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
        body: JSON.stringify({ text }),
      });
    } catch {
      throw new ApiError('offline', 0);
    }
    if (!res.ok) {
      let reason: string | undefined;
      try { reason = ((await res.json()) as { reason?: string }).reason; } catch { /* not json */ }
      // i18n-ignore: never shown; the caller falls back to the phone's own voice
      throw new ApiError('voice unavailable', res.status, reason);
    }
    const clip = await res.blob();
    voiceClips.set(text, clip);
    while (voiceClips.size > VOICE_CLIPS_KEPT) voiceClips.delete(voiceClips.keys().next().value as string);
    return clip;
  },
  /* A spoken question, as text. Only for languages in config.sttLangs; the
     recording is not stored on the server. */
  transcribe: async (audio: Blob, lang: string): Promise<string> => {
    let res: Response;
    try {
      res = await fetch(`${BASE}/assistant/transcribe?lang=${encodeURIComponent(lang)}`, {
        method: 'POST',
        headers: { 'Content-Type': audio.type || 'audio/webm', ...(token ? { Authorization: `Bearer ${token}` } : {}), 'X-Vuka-Lang': activeLang() },
        body: audio,
      });
    } catch {
      throw new ApiError('offline', 0, 'offline');
    }
    let body: { text?: string; error?: string; reason?: string } = {};
    try { body = await res.json(); } catch { /* not json */ }
    if (!res.ok) throw new ApiError(body.error ?? 'transcribe failed', res.status, body.reason); // i18n-ignore: the caller shows its own message
    return String(body.text ?? '');
  },
  reportSafety: (concern: string, extra?: { gigId?: string; aboutUserId?: string }) =>
    request<{ ok: boolean; id: string }>('POST', '/safety/report', { concern, ...extra }),
  /* Blocking. A safety report waits for a person to read it; this takes effect
     on the next request, which is what somebody being harassed actually needs. */
  blockUser: (userId: string) => request<{ ok: boolean; blocked: boolean }>('POST', `/users/${userId}/block`),
  unblockUser: (userId: string) => request<{ ok: boolean; blocked: boolean }>('DELETE', `/users/${userId}/block`),
  listBlocks: () => request<BlockedUser[]>('GET', '/me/blocks'),
  subscribePush: (sub: PushSubscriptionInput) => request<{ ok: boolean }>('POST', '/push/subscribe', sub),
  unsubscribePush: (endpoint?: string) => request<{ ok: boolean }>('POST', '/push/unsubscribe', { endpoint }),
  /** Sends one notification to this account's devices, so the user can see it work. */
  testPush: () => request<{ ok: boolean; devices: number }>('POST', '/push/test'),
};
