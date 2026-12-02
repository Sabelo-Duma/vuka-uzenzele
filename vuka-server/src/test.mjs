/**
 * End-to-end API smoke test (no framework).
 * Uses a throwaway DB, starts the real server, and drives the full
 * multi-user flow with fetch. Run: `npm test`.
 */
import { unlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const TEST_DB = join(here, '..', 'test.db');
for (const suffix of ['', '-wal', '-shm']) { const f = TEST_DB + suffix; if (existsSync(f)) unlinkSync(f); }

process.env.VUKA_DB = TEST_DB;
process.env.PORT = '3999';
/* The whole suite runs from one address in well under a minute, which is
   exactly the shape the per-IP limiter exists to stop. Lifted here only; the
   limiter itself is still exercised, by the auth-specific one at the end. */
process.env.VUKA_RATE_MAX = '100000';
process.env.VUKA_AUTH_RATE_MAX = '40';
// Storage figures are cached for a quarter of an hour in production. A test
// that asserts a count it just created needs the real one.
process.env.VUKA_STORAGE_TTL_MS = '0';
// Msizi's model fallback must never reach a real provider from a test run.
delete process.env.VUKA_GROQ_API_KEY;
delete process.env.VUKA_GEMINI_API_KEY;
// Msizi is owner-only. The test worker (0829990001) is the owner here, typed
// the way someone would paste it into the dashboard, to prove it still matches.
process.env.VUKA_MSIZI_ACCOUNTS = '+27 82 999 0001';
// A throwaway VAPID keypair so the push routes are switched on for the run.
// Generated here with node:crypto rather than via push.mjs, because that module
// reads its keys at import time — importing it first would freeze them as empty.
// Nothing leaves the machine: the only endpoint we post to is an unresolvable
// .invalid host.
{
  const { generateKeyPairSync } = await import('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  process.env.VUKA_VAPID_PUBLIC_KEY = point.toString('base64url');
  process.env.VUKA_VAPID_PRIVATE_KEY = jwk.d;
  process.env.VUKA_VAPID_SUBJECT = 'mailto:test@vuka.invalid';
  void publicKey;
}
const BASE = 'http://localhost:3999/api';

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.log('  ✗ FAIL: ' + msg); } };

async function api(method, path, { token, body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null; try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}

/** POST raw bytes (an attachment) — the JSON helper cannot carry them. */
async function upload(token, bytes, contentType, query = {}) {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])).toString();
  const res = await fetch(BASE + '/attachments?' + qs, {
    method: 'POST',
    headers: { 'Content-Type': contentType, Authorization: 'Bearer ' + token },
    body: bytes,
  });
  let json = null; try { json = await res.json(); } catch { /* no body */ }
  return { status: res.status, json };
}

async function run() {
  // Seed a fresh DB, then start the server.
  const { seed } = await import('./seed.mjs');
  await seed();
  await import('./server.mjs');
  await new Promise((r) => setTimeout(r, 400)); // let it bind

  // 1) health
  {
    const h = (await api('GET', '/health')).json;
    ok(h?.ok === true, 'health ok');
    /* The health check runs a real query now. That is not decoration: the
       uptime cron hits this route every ten minutes, and on a free managed
       Postgres it is what stops the project being paused for inactivity —
       which is every conversation and every CV unreachable, and eventually
       deleted. It used to answer entirely from constants. */
    ok(h?.database?.ok === true, 'health reports the database actually answered');
    ok(typeof h?.database?.latencyMs === 'number', 'and how long it took');
    ok(typeof h?.storage?.dbBytes === 'number' && h.storage.dbBytes > 0, 'health measures how big the database is');
    ok(typeof h?.storage?.percentUsed === 'number', 'and how much of the free tier that is');
    ok(h?.storage?.limitBytes === 500 * 1024 * 1024, 'against the free plan ceiling');
  }

  /** Run the OTP dance and return the proof-of-phone token registration needs. */
  async function verifyPhone(phone) {
    const sent = await api('POST', '/auth/otp', { body: { phone } });
    if (!sent.json?.devCode) throw new Error('devCode not returned — OTP echo should be on in dev');
    const v = await api('POST', '/auth/otp/verify', { body: { phone, code: sent.json.devCode } });
    return v.json.verifyToken;
  }

  // 10x) Demo accounts are refused on the live site (their password is public).
  {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const refused = await api('POST', '/auth/login', { body: { identifier: '0710000000', password: 'demo1234' } });
      ok(refused.status === 403 && refused.json?.reason === 'demo_disabled', 'on the live site, the demo worker cannot log in');
      ok((await api('POST', '/auth/login', { body: { identifier: '0731000001', password: 'demo1234' } })).json?.reason === 'demo_disabled',
        'nor any other seeded account');
      ok((await api('POST', '/auth/login', { body: { identifier: '0710000000', password: 'wrong-one' } })).json?.reason === 'wrong_password',
        'a wrong password is still just a wrong password — the check reveals nothing');
      process.env.VUKA_ALLOW_DEMO = '1';
      ok((await api('POST', '/auth/login', { body: { identifier: '0710000000', password: 'demo1234' } })).status === 200,
        'VUKA_ALLOW_DEMO=1 lets them in again, for a demonstration');
    } finally {
      delete process.env.VUKA_ALLOW_DEMO;
      process.env.NODE_ENV = was;
    }
    ok((await api('POST', '/auth/login', { body: { identifier: '0710000000', password: 'demo1234' } })).status === 200,
      'in development the demo accounts work as before');
  }

  // 2) phone verification gates registration
  ok((await api('POST', '/auth/register', { body: { role: 'worker', name: 'No OTP', phone: '0829990007', password: 'test1234' } })).status === 400, 'registration without a verified phone is refused');
  const otp1 = await api('POST', '/auth/otp', { body: { phone: '0829990001' } });
  ok(otp1.status === 200 && otp1.json?.devCode?.length === 4, 'OTP requested');
  ok((await api('POST', '/auth/otp/verify', { body: { phone: '0829990001', code: '0000' === otp1.json.devCode ? '1111' : '0000' } })).status === 400, 'wrong OTP rejected');
  const v1 = await api('POST', '/auth/otp/verify', { body: { phone: '0829990001', code: otp1.json.devCode } });
  ok(v1.status === 200 && v1.json?.verifyToken, 'correct OTP returns a proof token');
  ok((await api('POST', '/auth/otp/verify', { body: { phone: '0829990001', code: otp1.json.devCode } })).status === 400, 'a used OTP cannot be replayed');

  // a proof token for one number cannot register another
  ok((await api('POST', '/auth/register', { body: { role: 'worker', name: 'Wrong Phone', phone: '0829990008', password: 'test1234', verifyToken: v1.json.verifyToken } })).status === 400, 'proof token is bound to its phone number');

  // 2b) register worker + employer (with verified phones)
  const wReg = await api('POST', '/auth/register', { body: { role: 'worker', name: 'Lwazi Khumalo', phone: '0829990001', password: 'test1234', age: 22, location: 'Katlehong', skills: ['carwash', 'moving'], idVerified: true, verifyToken: v1.json.verifyToken } });
  ok(wReg.status === 201 && wReg.json?.token, 'worker registers');
  const wTok = wReg.json.token;
  ok(wReg.json?.cv?.tier?.name === 'Starter' && wReg.json?.cv?.jobsDone === 0, 'new worker is Starter with 0 jobs');
  ok(wReg.json?.profile?.idVerified === false, 'a client cannot self-assert ID verification');

  const eReg = await api('POST', '/auth/register', { body: { role: 'employer', name: 'Grace Mthembu', phone: '0829990002', password: 'test1234', verifyToken: await verifyPhone('0829990002') } });
  ok(eReg.status === 201 && eReg.json?.token, 'employer registers');
  const eTok = eReg.json.token;

  // 3) duplicate phone rejected — at the OTP step, before the form is filled in
  ok((await api('POST', '/auth/otp', { body: { phone: '0829990001' } })).status === 409, 'already-registered number is rejected up front');

  // 3a) a number that already has an account is turned away at the OTP step,
  // and says so in a way the app can act on rather than a dead end.
  {
    const dup = await api('POST', '/auth/otp', { body: { phone: '0829990001' } });
    ok(dup.status === 409 && dup.json?.reason === 'already_registered',
      'an already-registered number is flagged so the app can offer sign-in');
    ok(/sign/i.test(dup.json?.error ?? ''), 'and the message points at signing in');
  }

  // 3b) weak password rejected (min 8 chars)
  ok((await api('POST', '/auth/register', { body: { role: 'worker', name: 'Weak Pass', phone: '0829990009', password: 'short', verifyToken: await verifyPhone('0829990009') } })).status === 400, 'password under 8 chars rejected');

  // 4) auth guard
  ok((await api('GET', '/me/cv')).status === 401, 'cv requires auth');

  // 5) seeded gigs visible
  const gigs = await api('GET', '/gigs');
  ok(Array.isArray(gigs.json) && gigs.json.length === 6, 'six seeded gigs, got ' + gigs.json?.length);

  // 6) employer posts a gig -> visible to everyone (multi-user)
  const posted = await api('POST', '/gigs', { token: eTok, body: { fund: true, title: 'Paint my fence', category: 'garden', hours: 4, payPerHour: 60, location: 'Katlehong', when: 'Sat 09:00', description: 'Two coats.' } });
  ok(posted.status === 201 && posted.json?.id, 'employer posts a gig');
  const postedId = posted.json.id;
  const gigs2 = await api('GET', '/gigs');
  ok(gigs2.json.some((g) => g.id === postedId), 'posted gig visible in public feed (multi-user)');
  ok((await api('POST', '/gigs', { token: wTok, body: { title: 'x' } })).status === 403, 'worker cannot post a gig');

  // 6b) posting a job is validated at the boundary, not just in the form, and
  // every rejection names the field so the app can show it in the right place.
  {
    const bad = async (body) => api('POST', '/gigs', { token: eTok, body: { title: 'Test job', category: 'garden', hours: 2, payPerHour: 60, location: 'Soweto', ...body } });

    const noTitle = await bad({ title: '  ' });
    ok(noTitle.status === 400 && noTitle.json?.field === 'title', 'a job needs a title');

    const belowWage = await bad({ payPerHour: 25 });
    ok(belowWage.status === 400 && belowWage.json?.field === 'payPerHour', 'a rate below minimum wage is refused');
    ok(/minimum wage/i.test(belowWage.json?.error ?? ''), 'and the refusal says why, with the legal figure');

    ok((await bad({ payPerHour: 0 })).status === 400, 'a zero rate is refused');
    ok((await bad({ payPerHour: -50 })).status === 400, 'a negative rate is refused');
    ok((await bad({ payPerHour: 'free' })).status === 400, 'a non-numeric rate is refused');

    ok((await bad({ hours: 0 })).status === 400, 'zero hours is refused');
    ok((await bad({ hours: 100 })).status === 400, 'an implausible number of hours is refused');

    const badCat = await bad({ category: 'rocket-science' });
    ok(badCat.status === 400 && badCat.json?.field === 'category', 'an unknown category is refused rather than silently mislabelled');

    ok((await bad({ location: '   ' })).status === 400, 'a job needs a location');

    // Exactly at the floor is lawful, so it must post.
    const atFloor = await bad({ payPerHour: 30.23, title: 'Exactly minimum wage' });
    ok(atFloor.status === 201, 'a rate exactly at minimum wage is accepted');
  }

  // 7) the two-sided work loop: apply → employer hires → worker marks done →
  //    employer confirms & rates → only then does the CV grow.
  const wId = wReg.json.user.id;
  const loginAs = async (phone) => (await api('POST', '/auth/login', { body: { phone, password: 'demo1234' } })).json.token;
  const GIG_OWNER = { j1: '0720000000', j2: '0721000002', j3: '0721000003' };

  await api('POST', '/gigs/j1/apply', { token: wTok });
  const apps = await api('GET', '/me/applications', { token: wTok });
  ok(apps.json?.some((a) => a.gigId === 'j1' && a.status === 'applied'), 'application recorded');

  const owner1 = await loginAs(GIG_OWNER.j1);
  const applicants = await api('GET', '/gigs/j1/applicants', { token: owner1 });
  ok(applicants.json?.applicants?.some((a) => a.worker.id === wId && a.status === 'applied'), 'employer sees the applicant (they no longer vanish)');
  ok(applicants.json?.applicants?.[0]?.worker?.tier?.name !== undefined, 'applicants carry their real tier and rating');
  ok((await api('GET', '/gigs/j1/applicants', { token: eTok })).status === 403, 'only the gig owner sees its applicants');
  ok((await api('GET', '/gigs/j1/applicants', { token: wTok })).status === 403, 'workers cannot list applicants');

  ok((await api('POST', '/gigs/j1/complete', { token: wTok, body: { rating: 5 } })).status === 409, 'a worker cannot complete a job they were not hired for');
  ok((await api('POST', '/gigs/j1/hire', { token: eTok, body: { workerId: wId } })).status === 403, 'only the owner can hire for a gig');
  ok((await api('POST', '/gigs/j1/hire', { token: owner1, body: { workerId: eReg.json.user.id } })).status === 404, 'cannot hire someone who never applied');
  ok((await api('POST', '/gigs/j1/hire', { token: owner1, body: { workerId: wId } })).json?.ok, 'employer hires the applicant');
  ok((await api('POST', '/gigs/j1/hire', { token: owner1, body: { workerId: wId } })).status === 409, 'cannot hire twice for one gig');
  ok(!(await api('GET', '/gigs')).json.some((g) => g.id === 'j1'), 'a filled gig leaves the open feed');

  const myJobs = await api('GET', '/me/jobs', { token: wTok });
  ok(myJobs.json?.some((j) => j.gig.id === 'j1' && j.status === 'hired'), 'the hired worker can still see the job');

  /* A rating nobody chose must not become the best one. Both routes used to read
     `Number(body.rating) || 5`, so a missing value — or the literal 0 an
     untouched picker now sends — was stored as five stars. */
  const noStars = await api('POST', '/gigs/j1/complete', { token: wTok, body: { rating: 0 } });
  ok(noStars.status === 400 && noStars.json?.field === 'rating', 'an unchosen rating is refused, not rounded up to five');
  ok((await api('POST', '/gigs/j1/complete', { token: wTok, body: {} })).status === 400, 'and a missing rating is refused too');
  ok((await api('POST', '/gigs/j1/complete', { token: wTok, body: { rating: 9 } })).status === 400, 'as is a rating off the scale');

  const done = await api('POST', '/gigs/j1/complete', { token: wTok, body: { rating: 5 } });
  ok(done.json?.status === 'worker_done', 'worker marks the work done and rates the employer');
  ok((await api('POST', '/gigs/j1/complete', { token: wTok, body: { rating: 5 } })).status === 409, 'cannot mark done twice');
  ok((await api('GET', '/me/cv', { token: wTok })).json?.cv?.jobsDone === 0, 'the CV does NOT move until the employer confirms');

  const hires = await api('GET', '/me/hires', { token: owner1 });
  const appJ1 = hires.json?.find((h) => h.gig.id === 'j1');
  ok(appJ1?.status === 'worker_done', 'employer sees work awaiting confirmation');
  ok((await api('POST', `/applications/${appJ1.applicationId}/confirm`, { token: eTok, body: { rating: 5 } })).status === 403, 'only the gig owner can confirm');
  const confirmed = await api('POST', `/applications/${appJ1.applicationId}/confirm`, { token: owner1, body: { rating: 4, review: 'Great work on both cars, arrived early.' } });
  ok(confirmed.json?.ok && confirmed.json?.rating === 4, 'employer confirms and rates the worker');
  ok((await api('POST', `/applications/${appJ1.applicationId}/confirm`, { token: owner1, body: { rating: 5 } })).status === 409, 'cannot confirm the same job twice');

  const afterOne = await api('GET', '/me/cv', { token: wTok });
  ok(afterOne.json?.cv?.jobsDone === 1, 'confirmation writes the CV entry, got ' + afterOne.json?.cv?.jobsDone);
  ok(afterOne.json?.history?.[0]?.review === 'Great work on both cars, arrived early.', "the employer's own words land on the CV");
  ok(afterOne.json?.history?.[0]?.rating === 4, "the CV rating is the EMPLOYER's rating of the worker");
  ok(afterOne.json?.profile?.skills?.includes('carwash'), 'a confirmed job teaches the worker a new skill');

  // Two more full loops to reach the Trusted tier.
  let cv = afterOne.json.cv;
  for (const id of ['j2', 'j3']) {
    const owner = await loginAs(GIG_OWNER[id]);
    await api('POST', `/gigs/${id}/apply`, { token: wTok });
    await api('POST', `/gigs/${id}/hire`, { token: owner, body: { workerId: wId } });
    await api('POST', `/gigs/${id}/complete`, { token: wTok, body: { rating: 5 } });
    const h = await api('GET', '/me/hires', { token: owner });
    const a = h.json.find((x) => x.gig.id === id);
    await api('POST', `/applications/${a.applicationId}/confirm`, { token: owner, body: { rating: 5 } });
    cv = (await api('GET', '/me/cv', { token: wTok })).json.cv;
  }
  ok(cv?.jobsDone === 3, 'worker has 3 completed jobs, got ' + cv?.jobsDone);
  ok(cv?.tier?.name === 'Trusted', 'worker tiered up to Trusted, got ' + cv?.tier?.name);
  ok(cv?.history?.length === undefined, 'cv snapshot returned'); // cv is snapshot; history is sibling

  // 8) formal jobs
  const formal = await api('GET', '/formal-jobs');
  ok(Array.isArray(formal.json) && formal.json.length === 8, 'eight formal jobs');

  // 9) employer browses talent -> sees seeded workers + the new one
  const talent = await api('GET', '/talent', { token: eTok });
  ok(Array.isArray(talent.json) && talent.json.length >= 5, 'talent list populated, got ' + talent.json?.length);
  const bongani = talent.json.find((t) => t.name === 'Bongani Zulu');
  ok(bongani?.tier?.name === 'Elite', 'seeded Bongani is Elite, got ' + bongani?.tier?.name);
  ok(talent.json.some((t) => t.name === 'Lwazi Khumalo' && t.jobsDone === 3), 'the newly-active worker appears in talent with 3 jobs');

  // 9a) one worker whose saved skills cannot be read no longer fails the
  //     whole list (it put a "couldn't load your data" banner on every sign-in)
  {
    const { run: dbRun, get: dbGet } = await import('./db.mjs');
    const victim = talent.json.find((t) => t.name === 'Lwazi Khumalo');
    const before = await dbGet('SELECT skills FROM worker_profiles WHERE user_id = ?', [victim.id]);
    await dbRun('UPDATE worker_profiles SET skills = ? WHERE user_id = ?', ['not json', victim.id]);
    const again = await api('GET', '/talent', { token: eTok });
    ok(again.status === 200 && again.json.length >= talent.json.length - 1, 'talent still loads with one unreadable profile, got ' + again.status);
    await dbRun('UPDATE worker_profiles SET skills = ? WHERE user_id = ?', [before.skills, victim.id]);
    ok((await api('POST', '/client/load-failure', { token: eTok, body: { part: 'talent', status: 500, message: 'x' } })).status === 204, 'the app can report a list that failed');
    ok((await api('POST', '/client/load-failure', { token: eTok, body: { part: 'nonsense' } })).status === 400, 'but only a list it really loads');
    ok((await api('POST', '/client/load-failure', { body: { part: 'talent' } })).status === 401, 'and only when signed in');
  }

  // 9b) hiring loop: employer invites the worker to their posted gig
  const myGigs = await api('GET', '/me/gigs', { token: eTok });
  ok(myGigs.json?.some((g) => g.id === postedId), 'employer sees their own posted gig');
  const inv = await api('POST', `/talent/${wId}/invite`, { token: eTok, body: { gigId: postedId, message: 'Please help' } });
  ok(inv.status === 201 && inv.json?.ok, 'employer invites worker to a gig');
  ok((await api('POST', `/talent/${wId}/invite`, { token: wTok, body: { gigId: postedId } })).status === 403, 'worker cannot invite');
  const invs = await api('GET', '/me/invitations', { token: wTok });
  ok(invs.json?.length === 1 && invs.json[0]?.gig?.id === postedId, 'worker sees the pending invitation');
  const resp = await api('POST', `/invitations/${invs.json[0].id}/respond`, { token: wTok, body: { accept: true } });
  ok(resp.json?.ok && resp.json?.accepted === true, 'worker accepts invitation');
  // An invitation is the employer already choosing this worker, so accepting hires them.
  ok((await api('GET', '/me/applications', { token: wTok })).json?.some((a) => a.gigId === postedId && a.status === 'hired'), 'accepting an invitation hires the worker outright');
  ok((await api('GET', '/me/invitations', { token: wTok })).json?.length === 0, 'accepted invitation is no longer pending');
  ok((await api('GET', '/me/hires', { token: eTok })).json?.some((h) => h.gig.id === postedId && h.status === 'hired'), 'the inviting employer sees the hire');

  // 9c) chat: employer and worker message each other.
  // Baseline first — being hired also drops a message in the worker's inbox.
  const eId = eReg.json.user.id;
  const unreadBefore = (await api('GET', '/messages/unread-count', { token: wTok })).json.count;
  ok(unreadBefore >= 1, 'being hired lands a message in the worker\'s inbox');
  const send1 = await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'Hi, are you free Saturday?' } });
  ok(send1.status === 201 && send1.json?.id, 'employer sends a message');
  ok((await api('POST', '/messages', { token: eTok, body: { toUserId: eId, body: 'x' } })).status === 400, 'cannot message yourself');
  const unread = await api('GET', '/messages/unread-count', { token: wTok });
  ok(unread.json?.count === unreadBefore + 1, `a new message raises unread by one (got ${unread.json?.count}, expected ${unreadBefore + 1})`);
  const thread = await api('GET', `/messages/thread/${eId}`, { token: wTok });
  // The employer's own hire message for `postedId` is in this thread too.
  ok(thread.json?.messages?.length >= 1 && thread.json?.other?.id === eId, 'worker reads the thread');
  /* Loading a thread no longer clears unread — it marks the messages
     delivered. Saying you have read them is a separate, explicit statement,
     because the app also syncs threads nobody is looking at. */
  ok((await api('GET', '/messages/unread-count', { token: wTok })).json?.count === unreadBefore + 1, 'loading a thread does not claim it was read');
  ok((await api('POST', '/messages/read', { token: wTok, body: { userId: eId } })).json?.ok === true, 'the worker marks the conversation read');
  ok((await api('GET', '/messages/unread-count', { token: wTok })).json?.count === unreadBefore, 'reading a thread clears only that thread\'s unread');
  await api('POST', '/messages', { token: wTok, body: { toUserId: eId, body: 'Yes, morning works.' } });
  const convos = await api('GET', '/messages/conversations', { token: eTok });
  ok(convos.json?.length === 1 && convos.json[0]?.user?.id === wId && convos.json[0]?.unread === 1, 'employer sees the conversation with 1 unread reply');

  // 9c-ii) replying, editing and withdrawing a message.
  {
    const reply = await api('POST', '/messages', { token: wTok, body: { toUserId: eId, body: 'Saturday from 8am?', replyToId: send1.json.id } });
    ok(reply.status === 201 && reply.json?.replyTo?.id === send1.json.id, 'a message can quote one already in the thread');
    ok(reply.json?.replyTo?.body === 'Hi, are you free Saturday?', 'the quote carries the original text');

    // A reply id from outside this conversation must not resolve — otherwise
    // the quote leaks a stranger's message into someone else's thread.
    const outsider = await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'unrelated' } });
    const thirdParty = await loginAs(GIG_OWNER.j2);
    ok((await api('POST', '/messages', { token: thirdParty, body: { toUserId: wId, body: 'x', replyToId: outsider.json.id } })).status === 400,
      'cannot quote a message from a conversation you are not part of');

    // Edit: sender only, and always marked.
    ok((await api('PATCH', `/messages/${reply.json.id}`, { token: eTok, body: { body: 'hacked' } })).status === 403, 'only the sender can edit a message');
    ok((await api('PATCH', `/messages/${reply.json.id}`, { token: wTok, body: { body: '   ' } })).status === 400, 'an edit cannot blank a message');
    const edited = await api('PATCH', `/messages/${reply.json.id}`, { token: wTok, body: { body: 'Saturday from 9am?' } });
    ok(edited.status === 200 && edited.json?.body === 'Saturday from 9am?', 'the sender edits their message');
    ok(edited.json?.editedAt, 'an edited message is marked as edited');
    ok(edited.json?.replyTo?.id === send1.json.id, 'editing keeps the quoted message attached');

    // Delete: sender only, soft, and the body never comes back.
    ok((await api('DELETE', `/messages/${reply.json.id}`, { token: eTok })).status === 403, 'only the sender can delete a message');
    const deleted = await api('DELETE', `/messages/${reply.json.id}`, { token: wTok });
    ok(deleted.status === 200 && deleted.json?.deleted === true, 'the sender withdraws their message');
    ok(deleted.json?.body === '', 'a withdrawn message returns no body');
    ok((await api('PATCH', `/messages/${reply.json.id}`, { token: wTok, body: { body: 'back again' } })).status === 409, 'a deleted message cannot be edited back');

    const after = await api('GET', `/messages/thread/${wId}`, { token: eTok });
    const tomb = after.json.messages.find((m) => m.id === reply.json.id);
    ok(tomb?.deleted === true && tomb?.body === '', 'the thread serves the tombstone, never the withdrawn text');
    ok(after.json?.editWindowMinutes > 0, 'the thread publishes the edit window');

    // Deleting twice is a no-op rather than an error — the button may well be
    // tapped twice on a slow connection.
    ok((await api('DELETE', `/messages/${reply.json.id}`, { token: wTok })).status === 200, 'deleting an already-deleted message is harmless');
  }

  // 9c-iib) "for me": delete one message, clear a chat, delete a chat.
  // The other person's copy must never change.
  {
    const theirs = await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'for-me test' } });
    const hide = await api('POST', `/messages/${theirs.json.id}/hide`, { token: wTok });
    ok(hide.status === 200, 'anyone in the conversation can delete a message for themselves, even one they did not send');
    const wSees = (await api('GET', `/messages/thread/${eId}`, { token: wTok })).json.messages.map((m) => m.id);
    const eSees = (await api('GET', `/messages/thread/${wId}`, { token: eTok })).json.messages.map((m) => m.id);
    ok(!wSees.includes(theirs.json.id), 'a message deleted for me is gone from my thread');
    ok(eSees.includes(theirs.json.id), 'and still in theirs');
    ok((await api('POST', `/messages/${theirs.json.id}/hide`, { token: wTok })).status === 200, 'deleting for me twice is harmless');
    const outsider = await loginAs(GIG_OWNER.j2);
    ok((await api('POST', `/messages/${theirs.json.id}/hide`, { token: outsider })).status === 404, 'a stranger cannot touch a message in someone else\'s chat');

    // Clear: unread from them stops counting, without a read receipt.
    await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'unread before clear' } });
    const before = (await api('GET', '/messages/unread-count', { token: wTok })).json.count;
    const cleared = await api('POST', '/messages/clear', { token: wTok, body: { userId: eId } });
    ok(cleared.status === 200 && cleared.json?.clearedAt, 'a chat can be cleared');
    ok(cleared.json.unread < before, 'clearing drops its unread messages from the badge');
    const wThread = await api('GET', `/messages/thread/${eId}`, { token: wTok });
    ok(wThread.json.messages.length === 0 && wThread.json.clearedAt, 'a cleared chat opens empty');
    const eThread = await api('GET', `/messages/thread/${wId}`, { token: eTok });
    ok(eThread.json.messages.length > 0, 'the other person keeps every message');
    ok(eThread.json.messages.filter((m) => m.senderId === eId).every((m) => !m.read || m.body !== 'unread before clear'),
      'clearing does not tell them their unread message was read');
    const wConvos = (await api('GET', '/messages/conversations', { token: wTok })).json;
    const row = wConvos.find((c) => c.user.id === eId);
    ok(row && row.lastMessage === '' && row.unread === 0, 'Clear chat keeps the conversation listed, empty');
    const sinceSync = (await api('GET', `/messages/sync?since=${encodeURIComponent('1970-01-01')}`, { token: wTok })).json.messages;
    ok(!sinceSync.some((m) => (m.senderId === eId || m.recipientId === eId)), 'catch-up sync does not bring cleared messages back');

    // A new message after the clear shows normally.
    const fresh = await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'after the clear' } });
    const after = (await api('GET', `/messages/thread/${eId}`, { token: wTok })).json.messages;
    ok(after.length === 1 && after[0].id === fresh.json.id, 'only what is said after a clear appears');

    // Delete chat: gone from the list until somebody writes again.
    ok((await api('POST', '/messages/clear', { token: wTok, body: { userId: eId, remove: true } })).json?.removed === true, 'a chat can be deleted');
    ok(!(await api('GET', '/messages/conversations', { token: wTok })).json.some((c) => c.user.id === eId), 'a deleted chat leaves the list');
    ok((await api('GET', '/messages/conversations', { token: eTok })).json.some((c) => c.user.id === wId), 'but not theirs');
    await api('POST', '/messages', { token: eTok, body: { toUserId: wId, body: 'back again' } });
    const back = (await api('GET', '/messages/conversations', { token: wTok })).json.find((c) => c.user.id === eId);
    ok(back?.lastMessage === 'back again' && back?.unread === 1, 'a new message brings a deleted chat back, with only the new message');
    ok((await api('POST', '/messages/clear', { token: wTok, body: { userId: wId } })).status === 400, 'you cannot clear a chat with yourself');
    await api('POST', '/messages/read', { token: wTok, body: { userId: eId } });
  }

  // 9c-iii) the SMS payload template. A provider whose field names differ is an
  // env change, not a code change — but only if the template survives real
  // message text.
  {
    const { renderSmsBody, DEFAULT_SMS_BODY, toE164 } = await import('./notify.mjs');

    ok(JSON.parse(renderSmsBody(DEFAULT_SMS_BODY, '+27821234567', 'Your code is 1234')).to === '+27821234567',
      'the default template carries the number');
    ok(JSON.parse(renderSmsBody(DEFAULT_SMS_BODY, '+27821234567', 'Your code is 1234')).body === 'Your code is 1234',
      'the default template carries the message');

    // The reason values are JSON-escaped rather than interpolated raw.
    const risky = [
      'Sipho', String.fromCharCode(34), 's gig',
      String.fromCharCode(10), 'line two ', String.fromCharCode(92), ' end',
    ].join('');
    const out = JSON.parse(renderSmsBody(DEFAULT_SMS_BODY, '+27821234567', risky));
    ok(out.body === risky, 'quotes, newlines and backslashes survive the template intact');

    // A different provider's field names, purely via the template.
    const alt = renderSmsBody('{"msisdn":"{{to}}","text":"{{text}}"}', '+27831112222', 'hi');
    ok(JSON.parse(alt).msisdn === '+27831112222' && JSON.parse(alt).text === 'hi',
      'a provider with different field names needs no code change');

    let threw = false;
    try { renderSmsBody('{"to":"{{to}}", oops}', '+27821234567', 'x'); } catch { threw = true; }
    ok(threw, 'a malformed template fails loudly rather than posting broken JSON');

    ok(toE164('0821234567') === '+27821234567', 'a local number is normalised to E.164');
    ok(toE164('27821234567') === '+27821234567', 'an international number is left alone');

    // Not every gateway wants the leading plus (SMS Messenger does not).
    const digits = JSON.parse(renderSmsBody('{"recipientNumber":"{{to_digits}}","message":"{{text}}"}', '+27821234567', 'hi'));
    ok(digits.recipientNumber === '27821234567', '{{to_digits}} drops the leading plus');
    ok(digits.message === 'hi', 'and still carries the message');

    // {{to}} must not be substituted inside {{to_digits}} first.
    const both = JSON.parse(renderSmsBody('{"a":"{{to}}","b":"{{to_digits}}"}', '+27821234567', 'x'));
    ok(both.a === '+27821234567' && both.b === '27821234567', 'both number placeholders resolve independently');

    // Providers that authenticate with their own named headers.
    const { authHeaders } = await import('./notify.mjs');
    const prevHeaders = process.env.VUKA_SMS_HEADERS;
    process.env.VUKA_SMS_HEADERS = '{"email":"me@example.co.za","token":"abc123"}';
    const h = authHeaders();
    ok(h.email === 'me@example.co.za' && h.token === 'abc123', 'custom auth headers are passed through');
    ok(h.Authorization === undefined, 'and no Authorization header is invented');

    process.env.VUKA_SMS_HEADERS = 'not json';
    let hdrThrew = false;
    try { authHeaders(); } catch { hdrThrew = true; }
    ok(hdrThrew, 'a malformed header map fails loudly rather than sending unauthenticated');

    delete process.env.VUKA_SMS_HEADERS;
    process.env.VUKA_SMS_USER = 'u'; process.env.VUKA_SMS_PASS = 'p';
    ok(authHeaders().Authorization === `Basic ${Buffer.from('u:p').toString('base64')}`, 'user/pass still builds Basic auth');
    delete process.env.VUKA_SMS_USER; delete process.env.VUKA_SMS_PASS;
    if (prevHeaders === undefined) delete process.env.VUKA_SMS_HEADERS; else process.env.VUKA_SMS_HEADERS = prevHeaders;
  }

  // 9c-iv) sign-in tells you which thing went wrong. Someone who never
  // registered was previously told their "number or password" was incorrect,
  // so they retyped a correct password forever.
  {
    const unknown = await api('POST', '/auth/login', { body: { phone: '0839990404', password: 'whatever123' } });
    ok(unknown.status === 401, 'an unknown number cannot sign in');
    ok(unknown.json?.reason === 'no_account', 'and the app is told there is no account, so it can offer sign-up');

    const wrongPw = await api('POST', '/auth/login', { body: { phone: '0829990001', password: 'definitely-wrong' } });
    ok(wrongPw.status === 401, 'a wrong password cannot sign in');
    ok(wrongPw.json?.reason === 'wrong_password', 'and is reported as a password problem, not a missing account');
    ok(wrongPw.json?.error !== unknown.json?.error, 'the two failures no longer read identically');
  }

  // 9d) follow graph
  const soc0 = await api('GET', `/users/${wId}/social`, { token: eTok });
  ok(soc0.json?.isFollowing === false, 'employer not yet following the worker');
  const foll = await api('POST', `/users/${wId}/follow`, { token: eTok });
  ok(foll.json?.isFollowing === true && foll.json?.followers >= 1, 'employer follows the worker');
  ok((await api('GET', `/users/${wId}/social`, { token: eTok })).json?.isFollowing === true, 'follow state persists');
  ok((await api('POST', `/users/${eId}/follow`, { token: eTok })).status === 400, 'cannot follow yourself');
  const mine = await api('GET', '/me/following', { token: eTok });
  ok(mine.json?.some((u) => u.id === wId), 'worker appears in employer\'s following list');
  const unf = await api('DELETE', `/users/${wId}/follow`, { token: eTok });
  ok(unf.json?.isFollowing === false, 'employer unfollows the worker');

  // 9d2) finding people to follow
  {
    const found = await api('GET', '/users/search?q=khuma', { token: eTok });
    const hit = found.json?.results?.find((u) => u.id === wId);
    ok(found.status === 200 && !!hit, 'a member can find another by part of their surname');
    ok(hit?.location === 'Katlehong' && hit?.role === 'worker' && hit?.isFollowing === false, 'with their area, role and follow state');
    ok(!JSON.stringify(found.json).includes('0829990001') && !('phone' in (hit ?? {})), 'and never their phone number');
    ok((await api('GET', '/users/search?q=0829990001', { token: eTok })).json?.results?.length === 0,
      'a phone number finds nobody — search cannot reveal who is on Vuka');
    ok((await api('GET', '/users/search?q=LWAZI', { token: eTok })).json?.results?.[0]?.id === wId, 'case does not matter, and a first-name match leads');
    ok(!(await api('GET', '/users/search?q=lwazi', { token: wTok })).json?.results?.some((u) => u.id === wId), 'nobody finds themselves');
    ok((await api('GET', '/users/search?q=%25', { token: eTok })).json?.results?.length === 0, 'a % is a letter, not a wildcard');
    ok((await api('GET', '/users/search?q=l', { token: eTok })).json?.results?.length === 0, 'one letter is too little to search on');
    const fresh = await api('GET', '/users/search', { token: eTok });
    ok(fresh.status === 200 && fresh.json?.results?.length > 0, 'with no query it suggests the newest members');
    ok((await api('GET', '/users/search?q=lwazi')).status === 401, 'searching needs an account');
  }

  // 9e) engine config is served and matches the server's own engine
  const cfg = await api('GET', '/config');
  ok(cfg.json?.minWage > 0, 'config exposes the fair-pay minimum wage');
  ok(cfg.json?.tiers?.length === 4 && cfg.json.tiers[1]?.minJobs === 3, 'config exposes tier thresholds');
  ok(cfg.json?.badges?.some((b) => b.id === 'first' && b.threshold === 1), 'config exposes badge thresholds');

  // 9f) employer rating is a real average of worker→employer reviews
  const j4 = (await api('GET', '/gigs/j4')).json; // untouched by this run
  ok(j4?.employerRating === 4.7 && j4?.employerRatingCount === 10, `seeded employer rating is averaged (got ${j4?.employerRating} / ${j4?.employerRatingCount})`);
  // j2 was completed above, so its employer picked up one extra 5★ review.
  const j2 = (await api('GET', '/gigs/j2')).json;
  ok(j2?.employerRatingCount === 11, `completing a gig records a worker→employer rating (got ${j2?.employerRatingCount})`);
  const newGig = (await api('GET', `/gigs/${postedId}`)).json;
  ok(newGig?.employerRating === null && newGig?.employerRatingCount === 0, 'a brand-new employer has no invented rating');
  const eRating = await api('GET', '/me/employer-rating', { token: eTok });
  ok(eRating.json?.rating === null && eRating.json?.count === 0, 'employer with no completed jobs has no rating yet');
  ok((await api('GET', '/me/employer-rating', { token: wTok })).status === 403, 'workers have no employer rating');

  // 9g) formal-job applications are server-side and tier-gated
  ok((await api('POST', '/formal-jobs/f1/apply')).status === 401, 'formal apply requires auth');
  const fApply = await api('POST', '/formal-jobs/f1/apply', { token: wTok }); // worker is Trusted (tier 1)
  ok(fApply.status === 201 && fApply.json?.ok, 'Trusted worker applies to a tier-1 formal role');
  ok((await api('POST', '/formal-jobs/f1/apply', { token: wTok })).json?.already === true, 'applying twice is idempotent');
  ok((await api('POST', '/formal-jobs/f8/apply', { token: wTok })).status === 403, 'tier-3 role is refused to a Trusted worker');
  ok((await api('POST', '/formal-jobs/nope/apply', { token: wTok })).status === 404, 'unknown formal role 404s');
  const fApps = await api('GET', '/me/formal-applications', { token: wTok });
  ok(fApps.json?.length === 1 && fApps.json[0]?.jobId === 'f1', 'formal application is listed back');
  ok((await api('GET', '/me/formal-applications', { token: eTok })).status === 403, 'employers have no formal applications');

  // 9h) banking details: stored encrypted, returned masked
  ok((await api('GET', '/me/banking')).status === 401, 'banking requires auth');
  ok((await api('GET', '/me/banking', { token: wTok })).json === null, 'no banking details to start');
  ok((await api('PUT', '/me/banking', { token: wTok, body: { holder: 'L Khumalo', bank: 'nope', accountType: 'savings', accountNumber: '1234567890' } })).status === 400, 'unknown bank rejected');
  ok((await api('PUT', '/me/banking', { token: wTok, body: { holder: 'L Khumalo', bank: 'capitec', accountType: 'savings', accountNumber: '123' } })).status === 400, 'short account number rejected');
  const bSave = await api('PUT', '/me/banking', { token: wTok, body: { holder: 'L Khumalo', bank: 'capitec', accountType: 'savings', accountNumber: '1234567890' } });
  ok(bSave.status === 200 && bSave.json?.last4 === '7890', 'banking details saved and masked to last 4');
  ok(bSave.json?.accountNumber === undefined && JSON.stringify(bSave.json).includes('1234567890') === false, 'full account number is never returned');
  const bRead = await api('GET', '/me/banking', { token: wTok });
  ok(bRead.json?.holder === 'L Khumalo' && bRead.json?.bank === 'capitec' && bRead.json?.last4 === '7890', 'banking details read back masked');
  // Stored ciphertext must not contain the number in the clear.
  const { get: dbGet } = await import('./db.mjs');
  const bRow = await dbGet('SELECT * FROM banking_details WHERE user_id = ?', [wId]);
  ok(!bRow.account_number_enc.includes('1234567890') && bRow.account_number_enc.startsWith('v1:'), 'account number is encrypted at rest');
  const bKeep = await api('PUT', '/me/banking', { token: wTok, body: { holder: 'Lwazi Khumalo', bank: 'capitec', accountType: 'cheque' } });
  ok(bKeep.json?.last4 === '7890' && bKeep.json?.accountType === 'cheque', 'omitting the number keeps the stored account');
  ok((await api('DELETE', '/me/banking', { token: wTok })).json?.ok, 'banking details deleted');
  ok((await api('GET', '/me/banking', { token: wTok })).json === null, 'deleted banking details are gone');

  // 9i) account-level preferences
  ok((await api('GET', '/me/preferences', { token: wTok })).json?.jobAlerts === true, 'job alerts default to on');
  ok((await api('PUT', '/me/preferences', { token: wTok, body: { jobAlerts: 'yes' } })).status === 400, 'non-boolean preference rejected');
  ok((await api('PUT', '/me/preferences', { token: wTok, body: { jobAlerts: false } })).json?.jobAlerts === false, 'job alerts turned off');
  ok((await api('GET', '/me/preferences', { token: wTok })).json?.jobAlerts === false, 'preference persists');
  ok((await api('PUT', '/me/preferences', { token: wTok, body: { jobAlerts: true } })).json?.jobAlerts === true, 'job alerts turned back on');

  // 9i) Msizi's model fallback: gated, honest when switched off, and the
  // guards that do not depend on a provider actually hold.
  {
    // The owner's list of who has joined: owner only, with contact details.
    {
      ok(wReg.json.user?.features?.owner === true, 'the owner account is told it can see registered people');
      const people = await api('GET', '/owner/people', { token: wTok });
      ok(people.status === 200 && people.json?.totals?.all >= 2, 'the owner sees everyone who has joined');
      const emp = people.json.people.find((x) => x.id === eId);
      ok(emp && emp.role === 'employer' && emp.phone && emp.joined, 'with role, phone number and join date');
      ok(people.json.totals.workers + people.json.totals.employers === people.json.totals.all, 'and the totals add up');
      const refused = await api('GET', '/owner/people', { token: eTok });
      ok(refused.status === 403 && refused.json?.reason === 'not_owner', 'nobody else can read the list');
      ok((await api('GET', '/owner/people')).status === 401, 'not even without signing in');

      // The owner can switch sides, and back, with one account.
      const toEmp = await api('POST', '/owner/role', { token: wTok, body: { role: 'employer' } });
      ok(toEmp.status === 200 && toEmp.json?.user?.role === 'employer' && toEmp.json.token, 'the owner can switch to employer and gets a new token');
      const oTok = toEmp.json.token;
      ok((await api('GET', '/me/gigs', { token: oTok })).status === 200, 'the new token works on employer pages');
      const own = await api('POST', '/gigs', { token: oTok, body: { title: 'Owner test wash', category: 'carwash', hours: 2, payPerHour: 60, location: 'Soweto', when: 'Sat 09:00', description: 'Two cars.' } });
      const back = await api('POST', '/owner/role', { token: oTok, body: { role: 'worker' } });
      ok(back.status === 200 && back.json?.user?.role === 'worker' && Array.isArray(back.json?.history), 'and back to worker, with their record intact');
      ok(own.status === 201 && own.json?.id, 'as an employer the owner can post a job');
      const self = await api('POST', `/gigs/${own.json?.id}/apply`, { token: back.json.token });
      ok(self.status === 409 && self.json?.reason === 'own_job', 'but cannot apply for a job they posted');
      ok((await api('POST', `/talent/${wReg.json.user.id}/invite`, { token: oTok, body: { message: 'hi' } })).status === 409, 'nor invite themselves');
      ok((await api('POST', '/owner/role', { token: back.json.token, body: { role: 'admin' } })).status === 400, 'only worker or employer');
      ok((await api('POST', '/owner/role', { token: eTok, body: { role: 'worker' } })).status === 403, 'nobody else can switch roles');
    }

    // Sample data stays off the live site: jobs, formal roles and workers.
    {
      const was = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const gigs = (await api('GET', '/gigs')).json;
        ok(Array.isArray(gigs) && !gigs.some((g) => /^j\d$/.test(g.id)), 'live: no sample jobs in the job list');
        ok((await api('GET', '/gigs/j1')).status === 404, 'live: a sample job cannot be opened by link');
        ok((await api('GET', '/formal-jobs')).json?.length === 0, 'live: none of the invented formal roles are listed');
        ok((await api('POST', '/formal-jobs/f1/apply', { token: wTok })).status === 404, 'live: nor can anyone apply to one');
        const talent = (await api('GET', '/talent', { token: eTok })).json;
        ok(Array.isArray(talent) && !talent.some((t) => t.name === 'Bongani Zulu' || t.name === 'Thandeka Mokoena'), 'live: employers see no sample workers');
        ok(talent.some((t) => t.id === wReg.json.user.id), 'live: but real workers are still listed');
      } finally {
        process.env.NODE_ENV = was;
      }
      ok((await api('GET', '/gigs/j1')).status === 200, 'in development the sample data is still there');
    }

    // Real payments through Paystack (payments.mjs), against a fake Paystack
    // that records every request, so the shapes sent are checked too.
    {
      const http = await import('node:http');
      const crypto = await import('node:crypto');
      const seen = [];
      let chargeResult = 'success';
      const fake = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
          const body = raw ? JSON.parse(raw) : null;
          seen.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
          const send = (data) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ status: true, message: 'ok', data })); };
          if (req.url.startsWith('/bank')) return send([{ name: 'Capitec Business', code: '450105', active: true }, { name: 'Capitec Bank', code: '470010', active: true }, { name: 'First National Bank', code: '250655', active: true }]);
          if (req.url === '/subaccount') return send({ subaccount_code: 'ACCT_worker1' });
          if (req.url === '/transaction/initialize') return send({ authorization_url: `https://checkout.paystack.test/${body.reference}`, access_code: 'x', reference: body.reference });
          if (req.url.startsWith('/transaction/verify/')) return send({ status: 'success', reference: req.url.split('/').pop(), customer: { email: 'grace@example.com' }, authorization: { authorization_code: 'AUTH_test1', reusable: true, last4: '4081', brand: 'visa', exp_month: '12', exp_year: '2030' } });
          if (req.url === '/refund') return send({ status: 'pending' });
          if (req.url === '/transaction/charge_authorization') {
            if (chargeResult === 'paused') return send({ paused: true, authorization_url: 'https://checkout.paystack.test/resume/abc', reference: body.reference });
            return send({ status: chargeResult, reference: body.reference, gateway_response: chargeResult === 'success' ? 'Approved' : 'Declined' });
          }
          res.statusCode = 404; res.end(JSON.stringify({ status: false, message: 'not found' }));
        });
      });
      await new Promise((r) => fake.listen(0, r));
      process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake';
      process.env.PAYSTACK_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
      process.env.VUKA_FEE_PERCENT = '10';
      try {
        const cfg = await api('GET', '/payments/config', { token: eTok });
        ok(cfg.json?.provider === 'paystack' && cfg.json.mode === 'test' && cfg.json.feePercent === 10 && cfg.json.card === null, 'payments: Paystack on in test mode, 10% fee, no card yet');
        ok((await api('GET', '/health')).json?.payments === 'paystack-test', 'payments: health reports Paystack test mode');

        // A fresh worker with no bank details, and a job for them.
        const pw = await api('POST', '/auth/register', { body: { role: 'worker', name: 'Pay Worker', phone: '0829990077', password: 'test1234', age: 24, location: 'Soweto', skills: ['carwash'], verifyToken: await verifyPhone('0829990077') } });
        const pwTok = pw.json.token;
        const gig = await api('POST', '/gigs', { token: eTok, body: { title: 'Wash two cars', category: 'carwash', hours: 2, payPerHour: 50, location: 'Soweto', when: 'Sat 09:00', description: 'Two cars.' } });
        ok(gig.status === 201, 'payments: employer posts a job');
        const listed = (await api('GET', `/gigs/${gig.json.id}`)).json;
        ok(listed?.paymentsMode === 'card' && listed.funding === undefined, 'payments: jobs show card mode and no "funds secured" state');
        ok((await api('POST', `/gigs/${gig.json.id}/fund`, { token: eTok })).json?.reason === 'card_payments', 'payments: the old fund button is refused');
        const oldApp = await api('POST', '/gigs', { token: eTok, body: { fund: true, title: 'Old app posting', category: 'carwash', hours: 1, payPerHour: 50, location: 'Soweto', when: 'Sun 10:00', description: 'x' } });
        ok(oldApp.status === 201 && !(await (await import('./db.mjs')).get('SELECT 1 AS x FROM escrow WHERE gig_id = ?', [oldApp.json.id])), 'payments: a post asking to "secure the pay" holds nothing in card mode');
        await api('POST', `/gigs/${gig.json.id}/apply`, { token: pwTok });
        const noCard = await api('POST', `/gigs/${gig.json.id}/hire`, { token: eTok, body: { workerId: pw.json.user.id } });
        ok(noCard.status === 409 && noCard.json?.reason === 'needs_card', 'payments: no hiring without a card on file');

        // Adding a card: needs an email, goes to Paystack's page, is refunded.
        const noMail = await api('POST', '/payments/card', { token: eTok, body: {} });
        ok(noMail.status === 409 && noMail.json?.reason === 'needs_email', 'payments: asks for an email when the account has none');
        const start = await api('POST', '/payments/card', { token: eTok, body: { email: 'grace@example.com' } });
        ok(start.status === 200 && start.json?.url?.startsWith('https://checkout.paystack.test/') && start.json.reference, 'payments: card check returns the Paystack page');
        const init = seen.find((x) => x.url === '/transaction/initialize');
        ok(init?.body?.amount === 500 && init.body.currency === 'ZAR' && init.body.channels?.[0] === 'card' && init.body.callback_url?.endsWith('/paystack-return') && init.auth === 'Bearer sk_test_fake',
          'payments: card check is R5 in cents, ZAR, card only, returns to /paystack-return, with the secret key');
        ok((await api('POST', '/payments/verify', { token: wTok, body: { reference: start.json.reference } })).status === 404, 'payments: nobody else can verify a payment');
        const ver = await api('POST', '/payments/verify', { token: eTok, body: { reference: start.json.reference } });
        ok(ver.status === 200 && ver.json?.card?.last4 === '4081', 'payments: the card is saved after Paystack confirms it');
        ok(seen.some((x) => x.url === '/refund' && x.body?.transaction === start.json.reference), 'payments: and the check charge is refunded');

        // Hire, work, confirm: the worker has no bank details yet.
        ok((await api('POST', `/gigs/${gig.json.id}/hire`, { token: eTok, body: { workerId: pw.json.user.id } })).json?.ok, 'payments: with a card on file, hiring works');
        await api('POST', `/gigs/${gig.json.id}/complete`, { token: pwTok, body: { rating: 5 } });
        const appRow = (await api('GET', '/me/hires', { token: eTok })).json.find((h) => h.gig.id === gig.json.id);
        const conf = await api('POST', `/applications/${appRow.applicationId}/confirm`, { token: eTok, body: { rating: 5 } });
        ok(conf.json?.payment?.status === 'waiting_bank', 'payments: confirmed, but waiting for the worker bank details');
        ok(!seen.some((x) => x.url === '/transaction/charge_authorization'), 'payments: nothing is charged before the worker can receive it');

        // The worker adds bank details: a subaccount, and the waiting job is paid.
        const bank = await api('PUT', '/me/banking', { token: pwTok, body: { holder: 'Pay Worker', bank: 'capitec', accountType: 'savings', accountNumber: '9876543210' } });
        ok(bank.json?.payout === 'ready', 'payments: bank details become a Paystack payout account');
        const sub = seen.find((x) => x.url === '/subaccount');
        ok(sub?.body?.settlement_bank === '470010' && sub.body.account_number === '9876543210' && sub.body.business_name === 'Pay Worker',
          'payments: subaccount uses the right bank code (Capitec Bank, not Business) and account number');
        const charge = seen.find((x) => x.url === '/transaction/charge_authorization');
        ok(charge?.body?.amount === 11000 && charge.body.transaction_charge === '1000' && charge.body.subaccount === 'ACCT_worker1'
          && charge.body.bearer === 'account' && charge.body.authorization_code === 'AUTH_test1' && charge.body.currency === 'ZAR',
          'payments: charged R110 (R100 pay + R10 fee), worker subaccount gets R100, Vuka bears the Paystack charge');
        const pay = await api('GET', `/applications/${appRow.applicationId}/payment`, { token: pwTok });
        ok(pay.json?.payment?.status === 'success' && pay.json.payment.pay === 100 && pay.json.price.fee === 10, 'payments: the worker sees they were paid R100');
        const wal = await api('GET', '/me/wallet', { token: pwTok });
        ok(wal.json?.mode === 'card' && wal.json.paid === 100 && wal.json.payments?.[0]?.status === 'success', 'payments: the wallet lists it as paid');
        const again = await api('POST', `/applications/${appRow.applicationId}/pay`, { token: eTok, body: {} });
        ok(again.json?.payment?.status === 'success' && seen.filter((x) => x.url === '/transaction/charge_authorization').length === 1, 'payments: a paid job is never charged twice');

        // A declined card, then the bank asking the employer to approve.
        const gig2 = await api('POST', '/gigs', { token: eTok, body: { title: 'Wash one car', category: 'carwash', hours: 1, payPerHour: 50, location: 'Soweto', when: 'Sun 09:00', description: 'One car.' } });
        await api('POST', `/gigs/${gig2.json.id}/apply`, { token: pwTok });
        await api('POST', `/gigs/${gig2.json.id}/hire`, { token: eTok, body: { workerId: pw.json.user.id } });
        await api('POST', `/gigs/${gig2.json.id}/complete`, { token: pwTok, body: { rating: 5 } });
        const app2 = (await api('GET', '/me/hires', { token: eTok })).json.find((h) => h.gig.id === gig2.json.id);
        chargeResult = 'failed';
        const c2 = await api('POST', `/applications/${app2.applicationId}/confirm`, { token: eTok, body: { rating: 4 } });
        ok(c2.json?.payment?.status === 'failed', 'payments: a declined card is reported, not hidden');
        chargeResult = 'paused';
        const retry = await api('POST', `/applications/${app2.applicationId}/pay`, { token: eTok, body: {} });
        ok(retry.json?.payment?.status === 'paused' && retry.json.payment.authUrl === 'https://checkout.paystack.test/resume/abc', 'payments: when the bank wants approval, the employer gets the link');
        const checkout = await api('POST', `/applications/${app2.applicationId}/pay`, { token: eTok, body: { method: 'checkout' } });
        const init2 = seen.filter((x) => x.url === '/transaction/initialize').pop();
        ok(checkout.json?.url && init2.body.amount === 5500 && init2.body.subaccount === 'ACCT_worker1' && init2.body.transaction_charge === '500',
          'payments: or pays on the Paystack page, split the same way');
        ok((await api('POST', `/applications/${app2.applicationId}/pay`, { token: pwTok, body: {} })).status === 403, 'payments: a worker cannot trigger a charge');

        // The webhook signature, as Paystack signs it.
        const { verifySignature } = await import('./payments.mjs');
        const raw = Buffer.from('{"event":"charge.success"}');
        const t = Math.floor(Date.now() / 1000);
        const sig = crypto.createHmac('sha512', 'whsec_test').update(`${t}.`).update(raw).digest('hex');
        ok(verifySignature(raw, `t=${t},v1=k1:${sig}`, ['whsec_test']) === 'k1', 'payments: a correctly signed webhook is accepted');
        ok(verifySignature(raw, `t=${t},v1=k1:${sig}`, ['whsec_other']) === null, 'payments: a wrong secret is refused');
        ok(verifySignature(raw, `t=${t - 1000},v1=k1:${sig}`, ['whsec_test']) === null, 'payments: an old signature is refused');
        ok((await fetch(BASE + '/payments/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw })).status === 404, 'payments: webhook is off until its secret is set');
      } finally {
        delete process.env.PAYSTACK_SECRET_KEY;
        delete process.env.PAYSTACK_BASE_URL;
        delete process.env.VUKA_FEE_PERCENT;
        fake.close();
      }
      ok((await api('GET', '/payments/config', { token: eTok })).json?.provider === 'ledger', 'payments: without a key, the test-mode ledger is back');
    }

    ok((await api('POST', '/assistant/ask', { body: { question: 'hi' } })).status === 401, 'assistant requires auth');
    // Msizi, text and voice, for everyone.
    ok(wReg.json.user?.features?.msizi === true && wReg.json.user?.features?.msiziVoice === true, 'the owner account has Msizi and its voice');
    const otherMe = (await api('GET', '/auth/me', { token: eTok })).json?.user?.features;
    ok(otherMe?.msizi === true && otherMe?.msiziVoice === true && otherMe?.owner === false, 'every other account has Msizi with its voice, but not the owner pages');
    const forOthers = await api('POST', '/assistant/ask', { token: eTok, body: { question: 'how do I post a job?' } });
    ok(forOthers.status !== 403, 'and the server lets them ask', String(forOthers.status));
    ok((await api('POST', '/assistant/voice/check', { token: eTok, body: { texts: ['Hello.'] } })).status !== 403, 'anyone can ask whether an answer can be read aloud');
    ok((await api('POST', '/assistant/voice', { token: eTok, body: { text: 'Hello.' } })).status !== 403, 'and have it read aloud');
    ok((await api('POST', '/assistant/ask', { token: wTok, body: { question: '  ' } })).status === 400, 'empty question rejected');
    const off = await api('POST', '/assistant/ask', { token: wTok, body: { question: 'can I bring my child to a job?', lang: 'en' } });
    ok(off.status === 503 && off.json?.reason === 'not_configured', 'with no key, it says so rather than failing');
    const h = (await api('GET', '/health')).json;
    ok(h?.ai?.configured === false, 'health reports the fallback as off');
    const A = await import('./assistant.mjs');
    ok(!A.redact('my ID is 9001015009087 and phone 071 234 5678').match(/\d{5}/), 'ID and phone numbers are masked before leaving');
    ok(A.redact('mail me at a.b@c.co.za').includes('[email]'), 'email addresses are masked');
    ok(A.tidy('**Yes** you can.\n- one\n# Heading') === 'Yes you can.\n• one\nHeading', 'markdown is flattened to the plain text the app renders');
    ok(A.violatesFacts('Vuka does not hold your money. The employer pays you directly.'), 'the old "paid directly" model is caught — pay is in escrow now');
    ok(A.violatesFacts('Even after you are hired, the employer can take the money back.'), 'a late reversal claim is caught');
    ok(!A.violatesFacts('Once you are hired the funds are locked and cannot be taken back.'), 'the true statement about locking is not');
    ok(!A.violatesFacts('The employer secures the pay before hiring and it goes to your wallet.'), 'the escrow description is not');
    ok(/test mode/.test(A.withTestNote('Your pay goes to your wallet.', 'en')), 'a money answer gets the test-mode note');
    ok(/sokuhlola/.test(A.withTestNote('Imali yakho iya ku-wallet.', 'zu')), 'in the language of the answer');
    ok(A.withTestNote(A.withTestNote('Imali yakho iya ku-wallet.', 'zu'), 'zu').split('sokuhlola').length === 2, 'and never twice in isiZulu either');
    ok(A.withTestNote('Payments are in test mode. Your pay goes to your wallet.', 'en').split('test mode').length === 2, 'and never twice');
    ok(A.withTestNote('Meet in daylight.', 'en') === 'Meet in daylight.', 'answers not about money are untouched');
    // Off-topic questions are refused by the app, not answered by the model.
    ok(A.isOffTopic('OFFTOPIC') && A.isOffTopic('**OFFTOPIC**') && A.isOffTopic('Off-topic.') && A.isOffTopic('<think>x</think>OFFTOPIC'),
      'the model\'s off-topic signal is recognised however it is dressed');
    ok(!A.isOffTopic('Apply under Find work. That is not off topic.') && !A.isOffTopic('Offtopicness'),
      'an answer that merely mentions the words is not swallowed');
    // Tightened 2026-09-29 after review.
    ok(A.violatesFacts('The employer can cancel after hiring and get a refund.'), '"after hiring … cancel … refund" is caught');
    ok(A.violatesFacts('After you hire, you can take the funds back.'), '"after you hire … take the funds back" is caught');
    ok(!A.violatesFacts('After you hire someone the funds are locked and you cannot take them back.'), 'the true locked statement still passes');
    ok(A.withTestNote('The minimum wage is R30.23 an hour, so this job is fair pay.', 'en').indexOf('test mode') === -1,
      'a fair-pay answer is not given a payments note');
    ok(/test mode/.test(A.withTestNote('There is a test you can take. Your wallet shows your balance.', 'en')),
      'the word "test" alone does not count as a test-mode note');
    ok(A.tidy('You start on 🌱 New, then 🥉 Trusted.') === 'You start on New, then Trusted.', 'emoji are taken out of AI answers');
    // Off-topic: the model's own kind no is kept, the marker is not.
    ok(A.offTopicReply('OFFTOPIC: I can\'t help with the weather, sorry. I can help you find work or get paid on Vuka.') === 'I can\'t help with the weather, sorry. I can help you find work or get paid on Vuka.', 'an off-topic reply keeps the model\'s own words, without the marker');
    ok(A.offTopicReply('OFFTOPIC') === '' && A.offTopicReply('**OFFTOPIC**') === '', 'a bare marker leaves the app to say its own');
    ok(A.offTopicReply('OFFTOPIC: The Springboks won 27 to 22.') === '', 'a "decline" that answers with figures anyway is dropped');
    // Card payments (Paystack): the ledger's truths become the errors.
    ok(A.violatesFacts('The pay moves into your Vuka wallet and you withdraw it to your bank.', 'card'), 'card mode: wallet talk is caught');
    ok(A.violatesFacts('The employer secures the pay before hiring.', 'card'), 'card mode: "secures the pay" is caught');
    ok(!A.violatesFacts('Vuka does not hold your money. Paystack sends your pay straight to your bank account.', 'card'), 'card mode: "Vuka does not hold the money" is true now');
    ok(A.violatesFacts('After you hire, you can take the money back.', 'card'), 'card mode: late reversal is still caught');
    ok(!A.factsFor('card').some((f) => /wallet into|secured pay stays locked|Funds secured/.test(f)), 'card facts carry no ledger wording');
    ok(A.factsFor('ledger').some((f) => /Funds secured/.test(f)) && !A.factsFor('ledger').some((f) => /Paystack/.test(f)), 'ledger facts unchanged');
    ok(/Paystack/.test(A.paymentAnswer('employer', 'card')) && /wallet/.test(A.paymentAnswer('worker', 'ledger')), 'the safe answer follows the model');

    // The natural voice: gated, bounded, and honest when it is off.
    ok((await api('POST', '/assistant/voice', { body: { text: 'Hello' } })).status === 401, 'voice requires auth');
    ok((await api('POST', '/assistant/voice', { token: wTok, body: { text: 'x'.repeat(201) } })).status === 400, 'a clip over 200 characters is refused');
    const vOff = await api('POST', '/assistant/voice', { token: wTok, body: { text: 'Welcome to Vooka.' } });
    ok(vOff.status === 503 && vOff.json?.reason === 'not_configured', 'with no key the voice says so, and the app uses the phone');
    ok(h?.voice?.configured === false && h?.voice?.dailyCap > 0, 'health reports the voice and its daily cap');
    ok((await api('POST', '/assistant/voice/check', { body: { texts: ['Hello.'] } })).status === 401, 'the whole-answer voice check requires auth');
    ok((await api('POST', '/assistant/voice/check', { token: wTok, body: { texts: ['Hello.'] } })).json?.speakable === false,
      'with no voice set up, no answer is promised in the natural voice');

    /* Clips are sent as MP3, not the provider's WAV (Render suspended the site
       for bandwidth on 2026-11-30). A saved WAV is served once as it is, then
       swapped for its MP3, which is what everyone after gets. */
    {
      const M = await import('./mp3.mjs');
      const V = await import('./voice.mjs');
      const { run: dbRun } = await import('./db.mjs');
      const { createHash } = await import('node:crypto');
      const makeWav = (rate, seconds, { unknownSize = false } = {}) => {
        const n = rate * seconds;
        const b = Buffer.alloc(44 + n * 2);
        b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(unknownSize ? 0xffffffff : 36 + n * 2, 4); b.write('WAVE', 8, 'latin1');
        b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
        b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
        b.write('data', 36, 'latin1'); b.writeUInt32LE(unknownSize ? 0xffffffff : n * 2, 40);
        for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 9) * 6000 + Math.sin(i / 37) * 3000), 44 + i * 2);
        return b;
      };
      const wav = makeWav(24000, 3);
      ok(M.isWav(wav) && M.audioType(wav) === 'audio/wav', 'a WAV is recognised');
      ok(M.decodeWav(makeWav(24000, 1, { unknownSize: true })).samples.length === 24000, 'a streamed WAV with no size still reads');
      const mp3 = await M.encodeMp3(wav);
      ok(!M.isWav(mp3) && M.audioType(mp3) === 'audio/mpeg' && mp3.length < wav.length / 8, `MP3 is far smaller (${wav.length} → ${mp3.length} bytes)`);
      ok(await M.encodeMp3(Buffer.from('RIFF0000WAVEjunk')).then(() => false, () => true), 'an unreadable WAV is refused, not crashed on');

      const text = 'Welcome to Vooka.';
      await dbRun('INSERT INTO tts_clips (key, voice, bytes, size, created_at, used_at) VALUES (?,?,?,?,?,?)',
        [createHash('sha256').update(`hannah\u0000${text}`).digest('hex'), 'hannah', wav, wav.length, new Date().toISOString(), new Date().toISOString()]);
      process.env.VUKA_GROQ_API_KEY = 'test-not-called';
      try {
        const fetchClip = async () => {
          const r = await fetch(BASE + '/assistant/voice', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wTok}` }, body: JSON.stringify({ text }) });
          return { status: r.status, type: r.headers.get('content-type'), bytes: (await r.arrayBuffer()).byteLength };
        };
        const first = await fetchClip();
        ok(first.status === 200 && /audio\/wav/.test(first.type) && first.bytes === wav.length, 'a saved WAV is served at once, nobody waits for encoding');
        await V.voiceShrinkSettled();
        const second = await fetchClip();
        ok(second.status === 200 && /audio\/mpeg/.test(second.type) && second.bytes < wav.length / 8, 'after that the same clip is sent as MP3');
        const row = await dbGet('SELECT size FROM tts_clips WHERE key = ?', [createHash('sha256').update(`hannah\u0000${text}`).digest('hex')]);
        ok(Number(row?.size) === second.bytes, 'and the saved copy is the MP3, so it survives a restart');

        /* One voice per answer, decided at once: only recorded answers are read
           in the natural voice, and nothing is made while someone waits. */
        const fresh = await api('POST', '/assistant/voice', { token: wTok, body: { text: 'A sentence nobody has recorded.' } });
        ok(fresh.status === 404 && fresh.json?.reason === 'not_saved', 'an answer that is not recorded is refused at once, not made while they wait');
        ok((await api('POST', '/assistant/voice/check', { token: wTok, body: { texts: [text] } })).json?.speakable === true,
          'a recorded answer is promised in the natural voice');
        ok((await api('POST', '/assistant/voice/check', { token: wTok, body: { texts: [text, 'A sentence nobody has recorded.'] } })).json?.speakable === false,
          'an answer only partly recorded is read wholly by the phone, never switching halfway');
      } finally {
        delete process.env.VUKA_GROQ_API_KEY;
      }
    }
  }

  // 9j) safety reports are stored, not just toasted
  ok((await api('POST', '/safety/report', { body: { concern: 'x' } })).status === 401, 'safety report requires auth');
  ok((await api('POST', '/safety/report', { token: wTok, body: { concern: '  ' } })).status === 400, 'empty safety report rejected');
  const rep = await api('POST', '/safety/report', { token: wTok, body: { concern: 'The address was not what was agreed.', gigId: 'j4', aboutUserId: eId } });
  ok(rep.status === 201 && rep.json?.id, 'safety report filed');
  const repRow = await dbGet('SELECT * FROM safety_reports WHERE id = ?', [rep.json.id]);
  ok(repRow?.concern.startsWith('The address') && repRow?.gig_id === 'j4' && repRow?.about_user_id === eId, 'safety report persisted with its links');
  const repBad = await api('POST', '/safety/report', { token: wTok, body: { concern: 'Something happened.', gigId: 'does-not-exist', aboutUserId: 'nobody' } });
  ok(repBad.status === 201, 'a bad gig/user reference never loses the report');
  ok((await dbGet('SELECT * FROM safety_reports WHERE id = ?', [repBad.json.id]))?.gig_id === null, 'unknown references are dropped, not stored');

  // 9k) SA ID validation (unit-level — the gate KYC submissions pass through)
  const { validateSaId } = await import('./said.mjs');
  ok(validateSaId('0001015009085').ok === true, 'a valid SA ID passes');
  ok(validateSaId('0001015009086').ok === false, 'a wrong check digit fails');
  ok(validateSaId('000101500908').ok === false, '12 digits fail');
  ok(validateSaId('0013015009085').ok === false, 'month 13 fails');

  /* The eleventh digit is status: 0 citizen, 1 permanent resident, 2 refugee.
     Only the first two are handled, and what matters here is how the third is
     refused. A recognised refugee may seek employment under s27(f) of the
     Refugees Act, so telling them their ID is invalid would be false as well as
     insulting. The refusal has to name Vuka's limitation, not their document. */
  {
    const luhn = (d12) => {
      let sum = 0, dbl = true;
      for (let i = d12.length - 1; i >= 0; i--) {
        let n = Number(d12[i]);
        if (dbl) { n *= 2; if (n > 9) n -= 9; }
        sum += n; dbl = !dbl;
      }
      return String((10 - (sum % 10)) % 10);
    };
    const withStatus = (digit) => { const b = '9001015009' + digit + '8'; return b + luhn(b); };

    ok(validateSaId(withStatus('0')).ok === true, 'a citizen ID is accepted');
    ok(validateSaId(withStatus('1')).ok === true, 'a permanent-resident ID is accepted');
    ok(validateSaId(withStatus('0')).citizen === true, 'and citizenship is reported from the eleventh digit');
    ok(validateSaId(withStatus('1')).citizen === false, 'a permanent resident is not reported as a citizen');

    const refugee = validateSaId(withStatus('2'));
    ok(refugee.ok === false, 'a refugee status digit is not verified yet');
    ok(!/not a valid|invalid/i.test(refugee.reason), `and is not told their ID is invalid (got "${refugee.reason}")`);
    ok(/Vuka can only verify/.test(refugee.reason), 'the refusal names our limitation rather than their document');
  }
  ok(validateSaId('0001015009085').gender === 'male' && validateSaId('0001010009080').gender === 'female', 'gender digit read correctly');
  ok(validateSaId('0001015009085').dateOfBirth === '2000-01-01', 'date of birth is read from the ID');

  // 9l) ID verification is reviewed, never self-asserted
  ok((await api('GET', '/me/id-verification', { token: wTok })).json?.status === 'none', 'no ID submission to start');
  ok((await api('POST', '/me/id-verification', { token: wTok, body: { fullName: 'Lwazi Khumalo', idNumber: '0001015009086' } })).status === 400, 'an invalid ID number is refused');
  ok((await api('POST', '/me/id-verification', { token: wTok, body: { fullName: 'L', idNumber: '0001015009085' } })).status === 400, 'a too-short name is refused');
  const kyc = await api('POST', '/me/id-verification', { token: wTok, body: { fullName: 'Lwazi Khumalo', idNumber: '0001015009085' } });
  ok(kyc.status === 201 && kyc.json?.status === 'pending' && kyc.json?.last4 === '9085', 'a valid submission lands as pending, masked to last 4');
  ok((await api('POST', '/me/id-verification', { token: wTok, body: { fullName: 'Lwazi Khumalo', idNumber: '0001015009085' } })).status === 409, 'a second submission while pending is refused');
  ok((await api('GET', '/me/cv', { token: wTok })).json?.profile?.idVerified === false, 'a pending submission does NOT grant the badge');
  const kycRow = await dbGet("SELECT * FROM id_verifications WHERE user_id = ?", [wId]);
  ok(!kycRow.id_number_enc.includes('0001015009085') && kycRow.id_number_enc.startsWith('v1:'), 'the ID number is encrypted at rest');
  ok((await api('GET', '/me/cv', { token: wTok })).json?.profile?.age === validateSaId('0001015009085').age, 'age is taken from the ID, not from what was typed');

  // ops review grants the badge (the seam a KYC provider would replace)
  ok((await api('GET', '/admin/id-verifications')).status === 404, 'admin routes are off without VUKA_ADMIN_TOKEN');
  process.env.VUKA_ADMIN_TOKEN = 'test-admin-token';
  const pending = await fetch(BASE + '/admin/id-verifications', { headers: { 'x-admin-token': 'test-admin-token' } }).then((r) => r.json());
  ok(pending.some((p) => p.userId === wId && p.last4 === '9085'), 'ops can list pending submissions');
  const decideRes = await fetch(BASE + `/admin/id-verifications/${pending[0].id}/decide`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-token' }, body: JSON.stringify({ approve: true }),
  });
  ok(decideRes.status === 200, 'ops approves the submission');
  ok((await api('GET', '/me/cv', { token: wTok })).json?.profile?.idVerified === true, 'approval grants the verified badge');
  ok((await fetch(BASE + `/admin/id-verifications/${pending[0].id}/decide`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'wrong-length-tok' }, body: '{}' })).status === 401, 'a wrong admin token is refused');
  /* An employer has no worker_profiles row. Verification used to be granted with
     UPDATE worker_profiles, so approving an employer matched nothing and left
     them unverified — after their ID number had already been taken, encrypted
     and stored. Identity now lives on users, which both roles have. */
  {
    const empTok = (await api('POST', '/auth/register', { body: { role: 'employer', name: 'Naledi Khumalo', phone: '0829990012', password: 'test1234', verifyToken: await verifyPhone('0829990012') } })).json.token;
    ok((await api('GET', '/me/id-verification', { token: empTok })).json?.status === 'none', 'an employer starts unverified');
    ok((await api('POST', '/me/id-verification', { token: empTok, body: { fullName: 'Naledi Khumalo', idNumber: '8001015009087' } })).status === 201,
      'an employer can submit an ID for verification');

    const queue = await fetch(BASE + '/admin/id-verifications', { headers: { 'x-admin-token': 'test-admin-token' } }).then((r) => r.json());
    const mine = queue.find((q) => q.name === 'Naledi Khumalo');
    ok(!!mine, "the employer's submission reaches the ops queue");
    await fetch(BASE + `/admin/id-verifications/${mine.id}/decide`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-token' }, body: JSON.stringify({ approve: true }),
    });
    ok((await api('GET', '/me/id-verification', { token: empTok })).json?.status === 'verified',
      'and approving it actually verifies them — this silently did nothing before');
    const found = (await api('GET', `/users/search?q=${encodeURIComponent('Naledi')}`, { token: wTok })).json?.results?.find((r) => r.name === 'Naledi Khumalo');
    ok(found?.idVerified === true, 'and people search shows them as verified', JSON.stringify(found));
  }
  delete process.env.VUKA_ADMIN_TOKEN;

  // 9n) distance is measured, not typed in
  {
    const noPos = await api('GET', '/gigs');
    ok(noPos.json.every((g) => g.distanceSource === 'listed'), 'with no viewer position every distance is flagged as a label, not a measurement');

    // Sandton — a long way from the Soweto gigs, so the ordering is unambiguous.
    const from = 'lat=-26.1076&lng=28.0567';
    const measured = await api('GET', `/gigs?${from}`);
    ok(measured.json.every((g) => g.distanceSource === 'measured'), 'a viewer position turns every seeded gig into a measured distance');
    const kms = measured.json.map((g) => g.distanceKm);
    ok(kms.every((k, i) => i === 0 || k >= kms[i - 1]), 'the measured feed comes back nearest-first');
    ok(kms.every((k) => k > 5 && k < 60), 'Soweto gigs measure a plausible distance from Sandton');

    // Same gig, viewed from next door, is closer than when viewed from Sandton.
    const pimville = await api('GET', '/gigs?lat=-26.2686&lng=27.8956');
    const near = pimville.json[0];
    const far = measured.json.find((g) => g.id === near?.id);
    ok(near && far && near.distanceKm < far.distanceKm, 'the same gig is nearer to a viewer who is nearer to it');

    ok((await api('GET', '/gigs?lat=999&lng=abc')).json.every((g) => g.distanceSource === 'listed'), 'a nonsense position is ignored rather than trusted');

    // A gig posted with device coordinates is placed on those, not on its text.
    const exact = await api('POST', '/gigs', { token: eTok, body: { title: 'Fix a gate', category: 'garden', hours: 2, payPerHour: 70, location: 'Sandton', when: 'Mon', description: 'Hinges.', lat: -26.1076, lng: 28.0567 } });
    ok(exact.status === 201, 'a gig posts with coordinates from the employer device');
    const atSandton = (await api('GET', `/gigs?${from}`)).json.find((g) => g.id === exact.json.id);
    ok(atSandton?.distanceKm === 0, 'a gig at the viewer position measures 0 km away');
    ok(exact.json.distanceKm === 0 && exact.json.distanceSource === 'listed', 'an unmeasured distance is 0/listed — never an invented number');

    // A gig we can't place has no meaningful distance, and its label is 0 —
    // so it must NOT lead a "nearest first" feed just because 0 sorts lowest.
    const nowhere = await api('POST', '/gigs', { token: eTok, body: { title: 'Somewhere unlisted', category: 'errands', hours: 1, payPerHour: 60, location: 'Qqzzx Unlisted Place', when: 'Tue', description: 'No coordinates for this one.' } });
    ok(nowhere.status === 201, 'a gig posts even when its location cannot be placed');
    const ranked = (await api('GET', `/gigs?${from}`)).json;
    ok(ranked.find((g) => g.id === nowhere.json.id)?.distanceSource === 'listed', 'an unplaceable gig is reported as unmeasured');
    ok(ranked[0].distanceSource === 'measured', 'the nearest-first feed still leads with a measured distance');
    const lastMeasured = ranked.findLastIndex((g) => g.distanceSource === 'measured');
    const firstListed = ranked.findIndex((g) => g.distanceSource === 'listed');
    ok(firstListed === -1 || firstListed > lastMeasured, 'unmeasured listings sort after every measured one, not among them');

    const { haversineKm, coordsForPlace, parseCoords } = await import('./geo.mjs');
    ok(Math.abs(haversineKm({ lat: -26.2041, lng: 28.0473 }, { lat: -33.9249, lng: 18.4241 }) - 1265) < 25, 'Johannesburg to Cape Town measures ~1265 km');
    ok(haversineKm({ lat: 1, lng: 2 }, { lat: 1, lng: 2 }) === 0, 'a point is zero km from itself');
    ok(coordsForPlace('Orlando West, Soweto').lat === coordsForPlace('orlando west').lat, 'a place name is found inside free text, case-insensitively');
    ok(coordsForPlace('Somewhere Unlisted') === null, 'an unknown place resolves to null rather than a guess');
    ok(parseCoords(0, 0) === null && parseCoords('abc', 1) === null && parseCoords(91, 0) === null, 'null island, non-numbers and out-of-range are all rejected');
  }

  // 9o) web push — the free channel job alerts now ride on
  {
    const { encryptPayload } = await import('./push.mjs');
    // RFC 8291 §5 known-answer vector. Hand-rolled crypto that isn't checked
    // against the spec's own numbers is not worth trusting.
    const vector = encryptPayload(
      'When I grow up, I want to be a watermelon',
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      'BTBZMqHH6r4Tts7J_aSIgg',
      { salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'), serverPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url') }
    );
    ok(vector.body.toString('base64url') === 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
      'push payload encryption reproduces the RFC 8291 test vector byte for byte');

    const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
    const endpoint = 'https://push.vuka.invalid/sub/abc123';
    ok((await api('POST', '/push/subscribe', { body: { endpoint, keys } })).status === 401, 'subscribing requires auth');
    ok((await api('POST', '/push/subscribe', { token: wTok, body: { endpoint: 'http://insecure.example/x', keys } })).status === 400, 'a non-https endpoint is refused');
    ok((await api('POST', '/push/subscribe', { token: wTok, body: { endpoint, keys: { p256dh: 'tooshort', auth: keys.auth } } })).status === 400, 'a subscription with malformed keys is refused');
    ok((await api('POST', '/push/subscribe', { token: wTok, body: { endpoint, keys } })).status === 201, 'a valid subscription is stored');
    const subCount = async () => Number((await dbGet('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', [wId]))?.n ?? -1);
    ok((await subCount()) === 1, 'one row per device');
    ok((await api('POST', '/push/subscribe', { token: wTok, body: { endpoint, keys } })).status === 201, 're-subscribing the same endpoint updates rather than duplicates');
    ok((await subCount()) === 1, 'still one row after re-subscribing');

    // The endpoint host does not resolve, so this exercises the failure path
    // without touching the network — and proves a dead device is reported, not
    // silently swallowed.
    ok((await api('POST', '/push/test', { token: wTok })).status === 409, 'a test push to an unreachable device reports failure instead of pretending');
    ok((await api('POST', '/push/unsubscribe', { token: wTok, body: { endpoint } })).status === 200, 'unsubscribing works');
    ok((await subCount()) === 0, 'the subscription is gone');

    ok((await api('GET', '/config')).json?.vapidPublicKey === process.env.VUKA_VAPID_PUBLIC_KEY, 'the client can fetch the VAPID public key it needs to subscribe');
    ok((await api('GET', '/health')).json?.pushConfigured === true, 'health reports whether push can actually be delivered');
    // Deploy verification depends on this being present and never invented.
    const commit = (await api('GET', '/health')).json?.commit;
    ok(typeof commit === 'string' && commit.length > 0, 'health names the build it is serving');
    ok(commit === 'unknown' || /^[0-9a-f]{7}$/.test(commit), 'the build marker is a short SHA, or an honest "unknown"');
  }

  // 9n-ii) the profile can be edited, and email is a second way in.
  // Until this existed a profile was written once at sign-up and never again —
  // so a typo in a name was permanent, and the Education section of every CV
  // was empty because sign-up never asked for it.
  {
    const { isValidEmail, normEmail } = await import('./server.mjs');

    ok(isValidEmail('thandeka@example.co.za'), 'a normal address is accepted');
    ok(isValidEmail('a.b+tag@mail.example.com'), 'plus-addressing and dots are accepted');
    ok(!isValidEmail('thandeka'), 'a bare word is rejected');
    ok(!isValidEmail('thandeka@localhost'), 'a domain with no dot is rejected');
    ok(!isValidEmail('a b@example.co.za'), 'whitespace is rejected');
    ok(!isValidEmail(''), 'empty is rejected');
    ok(normEmail('  Thandeka@Example.CO.ZA ') === 'thandeka@example.co.za', 'addresses are normalised for storage');

    const before = (await api('GET', '/me/profile', { token: wTok })).json;
    ok(before?.profile !== undefined, 'a worker can read their own profile');
    ok(Array.isArray(before?.languages) && before.languages.includes('isiZulu'),
      'the languages a CV can list are offered by the server, not hard-coded in the app');

    // Everything sign-up never asked for.
    const saved = await api('PUT', '/me/profile', { token: wTok, body: {
      name: 'Thandeka Mokoena', location: 'Soweto, Johannesburg',
      education: 'National Senior Certificate, Morris Isaacson High School, 2021',
      bio: 'Reliable and on time.', email: 'Thandeka@Example.CO.ZA',
      languages: ['English', 'isiZulu', 'Klingon'],
    } });
    ok(saved.status === 200, 'the profile saves');
    ok(saved.json?.profile?.education?.startsWith('National Senior Certificate'), 'education is stored — the CV section that was always empty');
    ok(saved.json?.user?.email === 'thandeka@example.co.za', 'the email is stored lower-cased');
    ok(JSON.stringify(saved.json?.profile?.languages) === JSON.stringify(['English', 'isiZulu']),
      'only real South African languages are kept; anything else is dropped rather than trusted');

    ok((await api('PUT', '/me/profile', { token: wTok, body: { name: '', location: 'Soweto' } })).status === 400, 'a blank name is refused');
    ok((await api('PUT', '/me/profile', { token: wTok, body: { name: 'T', location: '' } })).status === 400, 'a blank location is refused');
    const badEmail = await api('PUT', '/me/profile', { token: wTok, body: { name: 'T', location: 'Soweto', email: 'not-an-address' } });
    ok(badEmail.status === 400 && badEmail.json?.field === 'email', 'a malformed email is refused, and the field is named so the form can point at it');

    // One account per address.
    // A second account, registered here so this block does not depend on
    // tokens the password-reset section deliberately invalidates.
    const otherTok = (await api('POST', '/auth/register', { body: { role: 'employer', name: 'Kagiso Moloi', phone: '0829990011', password: 'test1234', verifyToken: await verifyPhone('0829990011') } })).json.token;
    const taken = await api('PUT', '/me/profile', { token: otherTok, body: {
      name: 'Someone Else', location: 'Sandton', email: 'thandeka@example.co.za',
    } });
    ok(taken.status === 400 && /already used/i.test(taken.json?.error ?? ''), 'an email already on another account is refused');

    // Sign in with either credential, in the same field.
    ok((await api('POST', '/auth/login', { body: { identifier: 'thandeka@example.co.za', password: 'test1234' } })).status === 200,
      'the email signs in');
    ok((await api('POST', '/auth/login', { body: { identifier: 'THANDEKA@EXAMPLE.CO.ZA', password: 'test1234' } })).status === 200,
      'and is case-insensitive, because nobody types their own address the same way twice');
    ok((await api('POST', '/auth/login', { body: { identifier: '0829990001', password: 'test1234' } })).status === 200,
      'the phone number still signs in');
    const wrongEmail = await api('POST', '/auth/login', { body: { identifier: 'nobody@example.co.za', password: 'test1234' } });
    ok(wrongEmail.status === 401 && /email address/i.test(wrongEmail.json?.error ?? ''),
      'an unknown email says so in the language of an email, not a phone number');
  }

  // 9n-iii) the shared CV is shareable, not publishable.
  // A page naming a young person and listing where they live and everywhere
  // they have worked must not end up in a search for their name.
  {
    const res = await fetch(`${BASE}/public/cv/${wId}`);
    const body = await res.json();
    ok(res.status === 200, 'a shared CV link resolves without auth');
    ok(/noindex/.test(res.headers.get('x-robots-tag') ?? ''), 'and tells search engines not to index it');
    ok(body.profile && body.profile.age === undefined, 'age is not sent to the public page — it can identify a minor');
    ok(body.profile && body.profile.education === undefined, 'nor education level, which says nothing about the work');
    ok(typeof body.profile.location === 'string', 'the suburb is still sent, because an employer needs to know where they are');
    ok(Array.isArray(body.history), 'the work history — the point of the page — is still there');
  }

  // 9o-ii) push is the free channel and SMS is the paid fallback — never both.
  // Three lifecycle SMS per completed job was the largest avoidable cost the
  // platform had. A regression here doubles the bill in silence, so it is
  // guarded in both directions rather than assumed.
  {
    const { smsAttempts } = await import('./notify.mjs');
    const { run: dbRun } = await import('./db.mjs');
    const { createServer } = await import('node:http');
    const { randomUUID } = await import('node:crypto');

    // A push endpoint that actually accepts, unlike the .invalid host above —
    // that one can only ever exercise the failure path.
    let pushed = 0;
    const pushHost = createServer((req, res) => { pushed++; res.writeHead(201); res.end(); });
    await new Promise((r) => pushHost.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${pushHost.address().port}/sub/live`;

    const emp = (await api('POST', '/auth/register', { body: { role: 'employer', name: 'Thandi Mokoena', phone: '0829990008', password: 'test1234', verifyToken: await verifyPhone('0829990008') } })).json.token;

    /** Post a gig, hire the worker, and wait for the detached notify to settle. */
    const hireOnce = async (title) => {
      const g = await api('POST', '/gigs', { token: emp, body: { fund: true, title, category: 'cleaning', hours: 2, payPerHour: 60, location: 'Soweto', when: 'Wed 09:00' } });
      await api('POST', `/gigs/${g.json.id}/apply`, { token: wTok });
      await api('POST', `/gigs/${g.json.id}/hire`, { token: emp, body: { workerId: wId } });
      await new Promise((r) => setTimeout(r, 400));   // reach() runs detached
    };

    await dbRun('INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?,?)',
      [randomUUID(), wId, endpoint,
       'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
       'BTBZMqHH6r4Tts7J_aSIgg', new Date().toISOString()]);

    /* Count the change, not the total. Posting a gig also pushes a job alert to
       nearby workers who opted in, so how many pushes land here depends on where
       this worker happens to live — an absolute count silently becomes a test of
       the gazetteer instead of a test of the fallback. */
    const smsBefore = smsAttempts();
    const pushBefore = pushed;
    await hireOnce('Kitchen deep clean');
    ok(pushed > pushBefore, 'a hire notice goes out over push when the worker has a live subscription');
    ok(smsAttempts() === smsBefore, 'and costs no SMS — the free channel is not duplicated');

    // Same event, no reachable device: the notice must still arrive.
    await dbRun('DELETE FROM push_subscriptions WHERE user_id = ?', [wId]);
    const smsMid = smsAttempts();
    const pushMid = pushed;
    await hireOnce('Windows and stoep');
    ok(pushed === pushMid, 'no further push once the subscription is gone');
    ok(smsAttempts() === smsMid + 1, 'SMS carries the notice instead — the fallback still fires');

    await new Promise((r) => pushHost.close(r));
  }

  // 9p) ops triage — someone can now receive safety reports and formal applications
  {
    ok((await api('GET', '/admin/safety-reports')).status === 404, 'triage routes are off without VUKA_ADMIN_TOKEN');
    process.env.VUKA_ADMIN_TOKEN = 'test-admin-token';
    const admin = (method, path, body) => fetch(BASE + path, {
      method, headers: { 'Content-Type': 'application/json', 'x-admin-token': 'test-admin-token' },
      body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

    const open = await admin('GET', '/admin/safety-reports');
    ok(open.status === 200 && open.json.length >= 1, 'open safety reports are listed for triage');
    const withLinks = open.json.find((r) => r.gig?.id === 'j4');
    ok(withLinks?.reporter?.name && withLinks?.about?.name, 'a report arrives with the people and the gig attached');
    ok((await admin('POST', `/admin/safety-reports/${withLinks.id}/resolve`, { status: 'nonsense' })).status === 400, 'an unknown outcome is refused');
    ok((await admin('POST', `/admin/safety-reports/${withLinks.id}/resolve`, { status: 'actioned', note: 'Called both parties.' })).status === 200, 'a report can be resolved with a note');
    ok(!(await admin('GET', '/admin/safety-reports')).json.some((r) => r.id === withLinks.id), 'a resolved report leaves the open queue');
    ok((await admin('GET', '/admin/safety-reports?status=all')).json.some((r) => r.id === withLinks.id && r.note === 'Called both parties.'), 'the full history keeps the note');
    ok((await admin('POST', '/admin/safety-reports/nope/resolve', { status: 'actioned' })).status === 404, 'resolving an unknown report 404s');

    const fApps = await admin('GET', '/admin/formal-applications');
    ok(fApps.status === 200 && fApps.json.some((a) => a.job.id === 'f1'), "the worker's formal application actually reaches someone");
    const app1 = fApps.json.find((a) => a.job.id === 'f1');
    ok(app1.worker?.tier && typeof app1.worker?.jobsDone === 'number', 'the reviewer sees the verified record, not just a name');
    ok((await admin('POST', `/admin/formal-applications/${app1.id}/decide`, { status: 'maybe' })).status === 400, 'an unknown decision is refused');
    ok((await admin('POST', `/admin/formal-applications/${app1.id}/decide`, { status: 'rejected', note: 'Filled internally.' })).status === 200, 'an application can be decided');
    const seen = (await api('GET', '/me/formal-applications', { token: wTok })).json.find((a) => a.jobId === 'f1');
    ok(seen?.status === 'rejected' && seen?.note === 'Filled internally.' && seen?.decidedAt, 'the worker is told the outcome — not left in silence');
    ok(!(await admin('GET', '/admin/formal-applications')).json.some((a) => a.id === app1.id), 'a decided application leaves the queue');

    const errs = await admin('GET', '/admin/errors');
    ok(errs.status === 200 && errs.json?.target === 'log' && Array.isArray(errs.json?.errors), 'recent errors are readable without a paid monitoring plan');

    /* An employer taking down their own listing — the ordinary case, as
       opposed to support removing one. */
    const mine = await api('POST', '/gigs', {
      token: eTok,
      body: { title: 'Withdraw me', category: 'carwash', hours: 2, payPerHour: 60, location: 'Soweto', when: 'This week', description: 'Temporary.' },
    });
    ok(mine.status === 201, 'an employer posts a job of their own');
    ok((await api('DELETE', `/gigs/${mine.json.id}`, { token: wTok })).status === 403, 'a worker cannot remove a listing');
    ok((await api('DELETE', `/gigs/${mine.json.id}`, { token: owner1 })).status === 403, 'another employer cannot remove it either');
    await api('POST', `/gigs/${mine.json.id}/apply`, { token: wTok });
    const withdrawn = await api('DELETE', `/gigs/${mine.json.id}`, { token: eTok });
    ok(withdrawn.status === 200 && withdrawn.json?.applicantsNotified === 1, 'the owner withdraws it and the applicant is told');
    ok(!(await api('GET', '/gigs')).json.some((g) => g.id === mine.json.id), 'the withdrawn listing leaves the feed');
    ok(!(await api('GET', '/me/applications', { token: wTok })).json.some((a) => a.gigId === mine.json.id), "and leaves the worker's applications");
    ok((await api('DELETE', `/gigs/${mine.json.id}`, { token: eTok })).status === 404, 'withdrawing it twice 404s');

    const held = await api('POST', '/gigs', {
      token: eTok,
      body: { fund: true, title: 'Hired, so it stays', category: 'carwash', hours: 2, payPerHour: 60, location: 'Soweto', when: 'This week', description: 'Temporary.' },
    });
    await api('POST', `/gigs/${held.json.id}/apply`, { token: wTok });
    await api('POST', `/gigs/${held.json.id}/hire`, { token: eTok, body: { workerId: wId } });
    ok((await api('DELETE', `/gigs/${held.json.id}`, { token: eTok })).status === 409, 'an owner cannot remove a job someone is hired for');

    /* Taking a listing down. Until now nothing could: a QA probe titled with an
       HTML tag sat at the top of the live demo feed for weeks because no route
       existed that could remove it. */
    const newGig = (title) => api('POST', '/gigs', {
      token: eTok,
      body: { fund: true, title, category: 'carwash', hours: 2, payPerHour: 60, location: 'Soweto', when: 'This week', description: 'Temporary.' },
    });

    const junk = await newGig('Delete me - listing cleanup test');
    ok(junk.status === 201 && junk.json?.id, 'a gig can be posted, ready to delete');
    ok((await admin('DELETE', '/admin/gigs/does-not-exist')).status === 404, 'deleting an unknown gig 404s');
    const gone = await admin('DELETE', `/admin/gigs/${junk.json.id}`);
    ok(gone.status === 200 && gone.json?.deleted === junk.json.id, 'an admin can take a listing down');
    ok(!(await api('GET', '/gigs')).json.some((g) => g.id === junk.json.id), 'the deleted listing leaves the feed');

    /* But not once it is somebody's pay: a hired job is a worker's reference
       and their earnings, and neither should vanish because a listing was
       tidied up. Those get cancelled, and that flow does not exist yet. */
    const taken = await newGig('Already hired - must survive deletion');
    await api('POST', `/gigs/${taken.json.id}/apply`, { token: wTok });
    ok((await api('POST', `/gigs/${taken.json.id}/hire`, { token: eTok, body: { workerId: wId } })).json?.ok, 'the worker is hired for it');
    const refused = await admin('DELETE', `/admin/gigs/${taken.json.id}`);
    ok(refused.status === 409, 'a gig someone was hired for cannot be deleted');
    // Not via the feed: a hired gig has already left it. Ask for it directly.
    ok((await api('GET', `/gigs/${taken.json.id}`, { token: wTok })).status === 200, 'and it is still there afterwards');

    delete process.env.VUKA_ADMIN_TOKEN;
    ok((await fetch(BASE + `/admin/gigs/${taken.json.id}`, { method: 'DELETE' })).status === 404, 'gig deletion is off without VUKA_ADMIN_TOKEN');
  }

  // 9m) password reset by SMS code
  ok((await api('POST', '/auth/password/request', { body: { phone: '0000' } })).status === 400, 'reset needs a valid number');
  const unknown = await api('POST', '/auth/password/request', { body: { phone: '0899999999' } });
  ok(unknown.status === 200 && unknown.json?.devCode === undefined, 'an unknown number gets the same answer, with no code');
  const reqReset = await api('POST', '/auth/password/request', { body: { phone: '0829990002' } });
  ok(reqReset.status === 200 && reqReset.json?.devCode?.length === 6, 'a registered number gets a 6-digit reset code');
  ok((await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: '000000', password: 'newpass123' } })).status === 400, 'a wrong reset code is refused');
  ok((await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: reqReset.json.devCode, password: 'short' } })).status === 400, 'a weak new password is refused');
  const confirmReset = await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: reqReset.json.devCode, password: 'brand-new-pass' } });
  ok(confirmReset.status === 200 && confirmReset.json?.token, 'reset succeeds and signs the user straight in');
  ok((await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: reqReset.json.devCode, password: 'another-pass' } })).status === 400, 'a used reset code cannot be replayed');
  ok((await api('POST', '/auth/login', { body: { phone: '0829990002', password: 'brand-new-pass' } })).status === 200, 'the new password works');
  // The old session must die with the old password.
  ok((await api('GET', '/me/gigs', { token: eTok })).status === 401, 'sessions from before the reset are ended');
  ok((await api('GET', '/me/gigs', { token: confirmReset.json.token })).status === 200, 'the session issued by the reset works');

  // A session opened in the same second as a reset must not outlive it. Timing
  // makes this hard to hit by accident — the previous whole-second comparison
  // passed locally and failed on a faster machine — so it is pinned here: the
  // token the first reset issued is itself only a moment old when the second
  // reset lands on it.
  const resetAgain = await api('POST', '/auth/password/request', { body: { phone: '0829990002' } });
  ok(resetAgain.json?.devCode?.length === 6, 'a second reset code can be requested');
  const secondReset = await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: resetAgain.json.devCode, password: 'third-password-x' } });
  ok(secondReset.status === 200 && secondReset.json?.token, 'the second reset succeeds');
  ok((await api('GET', '/me/gigs', { token: confirmReset.json.token })).status === 401, 'a session minted moments before a reset is ended by it, same second or not');
  ok((await api('GET', '/me/gigs', { token: secondReset.json.token })).status === 200, "a reset's own token survives its own cut-off");

  // Three resets inside one second is where a clock-derived cut-off breaks
  // down, so the monotonic one is checked twice over.
  const thirdRequest = await api('POST', '/auth/password/request', { body: { phone: '0829990002' } });
  const thirdReset = await api('POST', '/auth/password/confirm', { body: { phone: '0829990002', code: thirdRequest.json.devCode, password: 'fourth-password-x' } });
  ok(thirdReset.status === 200, 'a third reset succeeds');
  ok((await api('GET', '/me/gigs', { token: secondReset.json.token })).status === 401, 'back-to-back resets each end the session the previous one issued');
  ok((await api('GET', '/me/gigs', { token: thirdReset.json.token })).status === 200, 'and the newest session still works');

  // 10) demo login works with seeded credentials
  const demo = await api('POST', '/auth/login', { body: { phone: '0710000000', password: 'demo1234' } });
  ok(demo.status === 200 && demo.json?.user?.name === 'Thandeka Mokoena', 'demo worker login works');
  ok(demo.json?.cv?.jobsDone === 2 && demo.json?.cv?.jobsToGo === 1, 'demo worker: 2 jobs, 1 to Trusted');

  // 10b) auto-release: work the employer never came back to confirm.
  // The whole point is that an employer's silence can no longer cancel a
  // worker's progress — but it must not manufacture a reputation either.
  {
    const { releaseDueJobs } = await import('./autorelease.mjs');
    const { computeCv } = await import('./engine.mjs');

    const mixed = computeCv([
      { rating: 4, pay: 100, safety_flag: 0, category: 'garden' },
      { rating: 0, pay: 200, safety_flag: 0, category: 'errands' },
    ], false);
    ok(mixed.jobsDone === 2, 'unrated work still counts as a job done');
    ok(mixed.totalEarned === 300, 'unrated work still counts toward total earned');
    ok(mixed.avg === 4, 'an unrated job does not drag the average down');

    const unratedOnly = computeCv([{ rating: 0, pay: 50, safety_flag: 0, category: 'errands' }], false);
    ok(unratedOnly.jobsDone === 1 && unratedOnly.avg === 0, 'a worker with only unrated work has jobs but no average yet');

    ok((await api('GET', '/config')).json?.autoReleaseHours > 0, 'config publishes the confirmation window');

    // A fresh employer: the one above owns phone 0829990002, whose sessions the
    // password-reset section deliberately invalidates.
    const arEmp = (await api('POST', '/auth/register', { body: { role: 'employer', name: 'Sipho Ndlovu', phone: '0829990007', password: 'test1234', verifyToken: await verifyPhone('0829990007') } })).json.token;

    const posted = await api('POST', '/gigs', { token: arEmp, body: { fund: true, title: 'Move some boxes', category: 'errands', hours: 3, payPerHour: 55, location: 'Soweto', when: 'Tue 08:00' } });
    const gigId = posted.json.id;
    await api('POST', `/gigs/${gigId}/apply`, { token: wTok });
    await api('POST', `/gigs/${gigId}/hire`, { token: arEmp, body: { workerId: wId } });
    ok((await api('POST', `/gigs/${gigId}/complete`, { token: wTok, body: { rating: 5 } })).json?.status === 'worker_done', 'worker marks the job done');

    const idle = await releaseDueJobs({ hours: 72 });
    ok(!idle.some((r) => r.gig_id === gigId), 'a job still inside the window is left alone');

    const before = (await api('GET', '/me/cv', { token: wTok })).json.cv;
    const later = new Date(Date.now() + 73 * 3_600_000);
    const released = await releaseDueJobs({ now: later, hours: 72 });
    ok(released.some((r) => r.gig_id === gigId), 'a job past the window is auto-released');

    // Other fixtures may come due in the same sweep, so measure against what
    // this sweep actually credited to this worker rather than a fixed number.
    const mine = released.filter((r) => r.worker_id === wId);
    const earned = mine.reduce((s, r) => s + Math.round(r.hours * r.pay_per_hour), 0);

    const after = (await api('GET', '/me/cv', { token: wTok })).json;
    ok(after.cv.jobsDone === before.jobsDone + mine.length, 'auto-released work lands on the CV');
    ok(after.cv.totalEarned === before.totalEarned + earned, 'auto-released work counts toward total earned');
    ok(Math.abs(after.cv.avg - before.avg) < 1e-9, "an employer's silence does not move the worker's average");

    const row = after.history.find((h) => h.jobTitle === 'Move some boxes');
    ok(row?.autoReleased === true, 'the CV entry is flagged as auto-released');
    ok(row?.rating === 0, 'the auto-released entry carries no rating rather than a zero-star one');

    ok(!(await releaseDueJobs({ now: later, hours: 72 })).some((r) => r.gig_id === gigId), 'a released job is never released twice');
    ok((await api('GET', '/me/cv', { token: wTok })).json.cv.jobsDone === after.cv.jobsDone, 'a second sweep does not double-count');

    const hire = (await api('GET', '/me/hires', { token: arEmp })).json?.find((h) => h.gig.id === gigId);
    ok(hire?.status === 'completed', 'the employer sees it as completed');
    ok((await api('POST', `/applications/${hire.applicationId}/confirm`, { token: arEmp, body: { rating: 5 } })).status === 409,
      'an employer cannot retro-rate a job that was already auto-released');
  }

  /* 12) chat, properly.

     Everything a conversation has to get right that a happy-path send does not
     exercise: that a retry cannot post twice, that history pages, that only
     the two people in a thread can open what was sent in it, that a receipt
     means what it says, and that the live channel actually delivers. */
  {
    const mk = async (phone, name, role) => {
      const r = await api('POST', '/auth/register', {
        body: { role, name, phone, password: 'chatpass123', age: 25, location: 'Soweto', skills: ['garden'], verifyToken: await verifyPhone(phone) },
      });
      if (r.status !== 201) throw new Error(`could not register ${name}: ${r.status} ${JSON.stringify(r.json)}`);
      return { id: r.json.user.id, tok: r.json.token };
    };
    const A = await mk('0829991001', 'Chat Alpha', 'employer');
    const B = await mk('0829991002', 'Chat Beta', 'worker');
    const C = await mk('0829991003', 'Chat Gamma', 'worker');

    // --- idempotency: the same clientId can be sent as often as you like ---
    const cid = 'client-' + Math.random().toString(36).slice(2);
    const first = await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: 'Same message', clientId: cid } });
    ok(first.status === 201, 'a new message is created');
    ok(first.json?.clientId === cid, 'the message carries the sender\'s own id back');
    const retry = await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: 'Same message', clientId: cid } });
    ok(retry.status === 200, 'a retry of the same message is not a creation');
    ok(retry.json?.id === first.json.id, 'a retry returns the message that already exists');
    const threadAB = await api('GET', `/messages/thread/${B.id}`, { token: A.tok });
    ok(threadAB.json.messages.filter((m) => m.clientId === cid).length === 1, 'a retried message appears exactly once in the thread');

    // A different clientId is a different message, even with identical text.
    const twin = await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: 'Same message', clientId: cid + '-2' } });
    ok(twin.status === 201 && twin.json.id !== first.json.id, 'the same words sent twice on purpose are two messages');

    // --- receipts: sent → delivered → read, and never backwards ---
    ok(first.json.delivered === false && first.json.read === false, 'a message starts out neither delivered nor read');
    await api('GET', `/messages/thread/${A.id}`, { token: B.tok });
    const afterOpen = await api('GET', `/messages/thread/${B.id}`, { token: A.tok });
    const seen = afterOpen.json.messages.find((m) => m.id === first.json.id);
    ok(seen?.delivered === true, 'opening the thread marks what was waiting as delivered');
    ok(seen?.read === false, 'opening a thread is not the same as reading it');
    ok((await api('GET', '/messages/unread-count', { token: B.tok })).json.count >= 2, 'unread survives a thread being loaded');

    const readRes = await api('POST', '/messages/read', { token: B.tok, body: { userId: A.id } });
    ok(readRes.json?.ok === true && readRes.json.marked >= 2, 'reading the conversation marks the messages read');
    ok(readRes.json.unread === 0, 'the read receipt returns the new unread total');
    const afterRead = await api('GET', `/messages/thread/${B.id}`, { token: A.tok });
    ok(afterRead.json.messages.find((m) => m.id === first.json.id)?.read === true, 'the sender sees it was read');
    ok((await api('POST', '/messages/read', { token: B.tok, body: {} })).status === 400, 'a read receipt has to name a conversation');

    // --- delta sync: ask for what changed, get only what changed ---
    const cursor = afterRead.json.messages[afterRead.json.messages.length - 1].createdAt;
    const quiet = await api('GET', `/messages/thread/${B.id}?since=${encodeURIComponent(cursor)}`, { token: A.tok });
    ok(quiet.json.messages.length === 1, 'a delta with nothing new returns only the message on the cursor');
    await api('POST', '/messages', { token: B.tok, body: { toUserId: A.id, body: 'Yes, Saturday works', clientId: 'b-1' } });
    const delta = await api('GET', `/messages/thread/${B.id}?since=${encodeURIComponent(cursor)}`, { token: A.tok });
    ok(delta.json.messages.some((m) => m.body === 'Yes, Saturday works'), 'a delta carries what arrived after the cursor');
    ok(delta.json.messages.length === 2, 'a delta carries nothing that was already in hand');

    const sync = await api('GET', `/messages/sync?since=${encodeURIComponent(cursor)}`, { token: A.tok });
    ok(Array.isArray(sync.json?.messages) && typeof sync.json.unread === 'number', 'the cross-thread sync returns messages and an unread total');
    ok((await api('GET', '/messages/sync', { token: A.tok })).json.messages.length === 0, 'a sync with no cursor asks for nothing');

    // --- history pages, newest first, without gaps ---
    for (let i = 0; i < 12; i++) {
      await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: `line ${i}`, clientId: `bulk-${i}` } });
    }
    const page1 = await api('GET', `/messages/thread/${B.id}?limit=5`, { token: A.tok });
    ok(page1.json.messages.length === 5, 'a page is the size that was asked for');
    ok(page1.json.hasMore === true, 'a page that is not the whole thread says so');
    ok(page1.json.messages[4].body === 'line 11', 'the first page is the newest messages');
    const page2 = await api('GET', `/messages/thread/${B.id}?limit=5&before=${encodeURIComponent(page1.json.messages[0].createdAt)}`, { token: A.tok });
    ok(page2.json.messages.length === 5, 'the page above loads');
    ok(page2.json.messages.every((m) => m.createdAt < page1.json.messages[0].createdAt), 'the page above is strictly older');
    ok(!page2.json.messages.some((m) => page1.json.messages.some((n) => n.id === m.id)), 'consecutive pages do not overlap');

    /* Two messages written in the same millisecond must still have an order,
       or paging through history would drop one at every page boundary. */
    const stamps = page1.json.messages.map((m) => m.createdAt);
    ok(new Set(stamps).size === stamps.length, 'no two messages share a timestamp');

    // --- attachments: a voice note, end to end ---
    const clip = Buffer.from('ID3-not-really-audio-but-bytes'.repeat(20));
    const up = await upload(A.tok, clip, 'audio/webm;codecs=opus', { kind: 'voice', durationMs: 4200, waveform: '1357986421' });
    ok(up.status === 201 && up.json?.id, 'a voice note uploads');
    ok(up.json.mime === 'audio/webm', 'the codec parameter is stripped from the stored type');
    ok(up.json.durationMs === 4200 && up.json.waveform === '1357986421', 'the clip keeps its length and its waveform');
    ok(up.json.size === clip.length, 'the stored size is the size that arrived');

    const voiceMsg = await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, attachmentId: up.json.id, clientId: 'voice-1' } });
    ok(voiceMsg.status === 201, 'a voice note can be sent with no text at all');
    ok(voiceMsg.json.kind === 'voice' && voiceMsg.json.attachment?.durationMs === 4200, 'the message carries the clip');
    ok((await api('POST', '/messages', { token: A.tok, body: { toUserId: C.id, attachmentId: up.json.id, clientId: 'voice-2' } })).status === 409,
      'a clip that has already been sent cannot be sent again');
    ok((await api('POST', '/messages', { token: B.tok, body: { toUserId: A.id, attachmentId: up.json.id, clientId: 'voice-3' } })).status === 404,
      "you cannot send somebody else's recording as your own");
    ok((await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, clientId: 'empty-1' } })).status === 400,
      'a message with neither words nor a clip is refused');

    // Only the two people in the conversation can open the bytes.
    const fetchClip = async (token) => (await fetch(`${BASE}/attachments/${up.json.id}`, { headers: { Authorization: `Bearer ${token}` } }));
    const asSender = await fetchClip(A.tok);
    ok(asSender.status === 200, 'the sender can play back their own clip');
    ok(asSender.headers.get('content-type') === 'audio/webm', 'the clip comes back as the type it was stored under');
    ok(Buffer.from(await asSender.arrayBuffer()).equals(clip), 'the bytes that come back are the bytes that went in');
    ok((await fetchClip(B.tok)).status === 200, 'the person it was sent to can play it');
    ok((await fetchClip(C.tok)).status === 403, 'a stranger cannot open a clip from a conversation they are not in');
    ok((await fetch(`${BASE}/attachments/${up.json.id}`)).status === 401, 'a clip is not public');

    ok((await upload(A.tok, clip, 'audio/webm', { kind: 'voice', durationMs: 50 })).status === 400, 'a recording too short to be speech is refused');
    ok((await upload(A.tok, clip, 'application/pdf', { kind: 'voice', durationMs: 3000 })).status === 415, 'a file that is not audio is refused as a voice note');
    ok((await upload(A.tok, Buffer.alloc(0), 'audio/webm', { kind: 'voice', durationMs: 3000 })).status === 400, 'an empty upload is refused');
    /* Over the ceiling. body-parser rejects this before any handler runs, so
       without explicit handling it surfaced as a 500 — "something went wrong
       on our side" for a problem the sender can actually fix. */
    const huge = await upload(A.tok, Buffer.alloc(3 * 1024 * 1024, 1), 'audio/webm', { kind: 'voice', durationMs: 30_000 });
    ok(huge.status === 413, `a file over the size ceiling is refused as too large (got ${huge.status})`);
    ok(/too large/i.test(huge.json?.error ?? ''), 'and says so in words the sender can act on');
    const capped = await upload(A.tok, clip, 'audio/mp4', { kind: 'voice', durationMs: 999_999 });
    ok(capped.json.durationMs === 60_000, 'a clip claiming to be longer than the cap is trimmed to it');
    ok((await upload(A.tok, clip, 'image/jpeg', { kind: 'image', w: 1200, h: 900 })).json?.width === 1200, 'a photo keeps its dimensions');

    // The inbox says what a wordless message actually is.
    const inbox = (await api('GET', '/messages/conversations', { token: B.tok })).json;
    const fromA = inbox.find((c) => c.user.id === A.id);
    ok(fromA?.lastMessage === '🎤 Voice note', 'the inbox describes a voice note rather than showing an empty line');
    ok(fromA?.lastKind === 'voice', 'the inbox says what kind the last message was');

    // Withdrawing a voice note has to take the audio with it.
    ok((await api('PATCH', `/messages/${voiceMsg.json.id}`, { token: A.tok, body: { body: 'changed my mind' } })).status === 409,
      'a voice note cannot be silently rewritten as text');
    ok((await api('DELETE', `/messages/${voiceMsg.json.id}`, { token: A.tok })).json?.deleted === true, 'a voice note can be withdrawn');
    ok((await fetchClip(A.tok)).status === 404, 'withdrawing a voice note deletes the recording, not just the link to it');
    const afterDelete = (await api('GET', `/messages/thread/${A.id}`, { token: B.tok })).json.messages.find((m) => m.id === voiceMsg.json.id);
    ok(afterDelete?.deleted === true && afterDelete?.attachment === null, 'the withdrawn message keeps its place and loses its clip');

    /* Uploads nobody ever claimed.

       A recording is uploaded before the message that refers to it, so a send
       that fails permanently — or an app closed between the two requests —
       leaves bytes with nothing pointing at them. On a deployment whose only
       durable storage is one small database, that leak is the storage budget. */
    {
      const { sweepOrphanAttachments } = await import('./server.mjs');

      const orphan = await upload(A.tok, clip, 'audio/webm', { kind: 'voice', durationMs: 3000 });
      const kept = await upload(A.tok, clip, 'audio/webm', { kind: 'voice', durationMs: 3000 });
      const keptMsg = await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, attachmentId: kept.json.id, clientId: 'kept-1' } });
      ok(keptMsg.status === 201, 'one clip is claimed by a message and one is not');

      const open = (id, token) => fetch(`${BASE}/attachments/${id}`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status);

      // Nothing is old enough yet, so a sweep now must not touch either.
      ok((await sweepOrphanAttachments(new Date())) === 0, 'a fresh upload is not swept out from under a send in progress');
      ok((await open(orphan.json.id, A.tok)) === 200, 'and it is still there');

      // An hour later, the unclaimed one has definitively been abandoned.
      const later = new Date(Date.now() + 2 * 3600_000);
      ok((await sweepOrphanAttachments(later)) >= 1, 'an upload no message ever claimed is swept');
      ok((await open(orphan.json.id, A.tok)) === 404, 'its bytes are gone');
      ok((await open(kept.json.id, A.tok)) === 200, 'a clip that was actually sent is left alone');
    }


    // --- typing, which is only ever a signal ---
    ok((await api('POST', '/messages/typing', { token: A.tok, body: { toUserId: B.id } })).json?.ok === true, 'a typing ping is accepted');
    ok((await api('POST', '/messages/typing', { token: A.tok, body: { toUserId: A.id } })).json?.ok === true, 'typing at yourself is harmless');

    // --- the live channel ---
    const ticketRes = await api('POST', '/events/ticket', { token: B.tok });
    ok(typeof ticketRes.json?.ticket === 'string', 'a signed-in user can get a connection ticket');
    ok((await fetch(`${BASE}/events?ticket=not-a-real-ticket`)).status === 401, 'the live channel refuses an invalid ticket');

    const stream = await fetch(`${BASE}/events?ticket=${encodeURIComponent(ticketRes.json.ticket)}`);
    ok(stream.status === 200, 'the live channel opens');
    ok((stream.headers.get('content-type') || '').startsWith('text/event-stream'), 'the live channel is an event stream');

    const events = [];
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    const pump = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          buffered += decoder.decode(value, { stream: true });
          let cut;
          while ((cut = buffered.indexOf('\n\n')) !== -1) {
            const block = buffered.slice(0, cut);
            buffered = buffered.slice(cut + 2);
            const name = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (name) events.push({ name, data: data ? JSON.parse(data) : null });
          }
        }
      } catch { /* the stream was cancelled below */ }
    })();

    const waitFor = async (name, ms = 3000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const hit = events.find((e) => e.name === name);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      return null;
    };

    ok(await waitFor('ready'), 'the live channel says hello when it opens');
    ok((await api('GET', '/health')).json?.live?.connections >= 1, 'health reports the open connection');
    /* Attachments are what will actually fill the database — a message is a
       couple of hundred bytes, a minute of speech is a hundred kilobytes. */
    const st = (await api('GET', '/health')).json?.storage;
    ok(st?.attachmentCount >= 1, 'health counts the attachments stored');
    ok(st?.attachmentBytes >= 1, 'and how many bytes they take');
    ok(typeof st?.attachmentShare === 'number', 'and what share of the database that is');

    await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: 'Live one', clientId: 'live-1' } });
    const pushed = await waitFor('message');
    ok(pushed?.data?.body === 'Live one', 'a message arrives on the live channel without being asked for');

    await api('POST', '/messages/typing', { token: A.tok, body: { toUserId: B.id } });
    ok((await waitFor('typing'))?.data?.from === A.id, 'a typing signal arrives on the live channel');

    /* Delivered without anybody opening anything: the message reached a device
       that was listening, which is the whole point of the receipt. */
    const liveRow = (await api('GET', `/messages/thread/${B.id}`, { token: A.tok })).json.messages.find((m) => m.clientId === 'live-1');
    ok(liveRow?.delivered === true, 'a message pushed to an open app is delivered without a fetch');

    /* --- presence ---

       B has a stream open and is in the foreground, so A should see them as
       online, and a message to B should NOT raise a push: they are looking at
       it. Both of those used to be decided by "is a socket open", which a
       backgrounded tab satisfies indefinitely. */
    ok((await api('GET', `/messages/thread/${B.id}`, { token: A.tok })).json?.online === true,
      'someone with the app open and in front of them reads as online');
    ok((await api('GET', '/health')).json?.live?.visible >= 1, 'health separates visible connections from open ones');

    // B puts the app in the background. The stream stays open; B does not.
    ok((await api('POST', '/messages/presence', { token: B.tok, body: { visible: false } })).json?.online === false,
      'backgrounding the app reports the person as away');
    ok((await api('GET', '/health')).json?.live?.connections >= 1,
      'the stream is still open while the app is in the background');
    ok((await api('GET', `/messages/thread/${B.id}`, { token: A.tok })).json?.online === false,
      'and the other side is told they are away, not online');

    /* The message still arrives down the open stream — it should be there when
       they come back — but it is no longer treated as seen. */
    events.length = 0;
    await api('POST', '/messages', { token: A.tok, body: { toUserId: B.id, body: 'While away', clientId: 'away-1' } });
    ok((await waitFor('message'))?.data?.body === 'While away',
      'a message still reaches a backgrounded app over the open stream');

    ok((await api('POST', '/messages/presence', { token: B.tok, body: { visible: true } })).json?.online === true,
      'coming back to the app reports the person as online again');

    /* A presence change is pushed to the people in a conversation with them,
       rather than waited for. This is the actual bug: the app read presence
       once when a thread opened and never again, so a status that changed
       while you were reading stayed wrong until you navigated away and back. */
    const aTicket = await api('POST', '/events/ticket', { token: A.tok });
    const aStream = await fetch(`${BASE}/events?ticket=${encodeURIComponent(aTicket.json.ticket)}`);
    const aEvents = [];
    const aReader = aStream.body.getReader();
    const aDecoder = new TextDecoder();
    let aBuf = '';
    const aPump = (async () => {
      try {
        for (;;) {
          const { done, value } = await aReader.read();
          if (done) return;
          aBuf += aDecoder.decode(value, { stream: true });
          let cut;
          while ((cut = aBuf.indexOf('\n\n')) !== -1) {
            const block = aBuf.slice(0, cut);
            aBuf = aBuf.slice(cut + 2);
            const name = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (name) aEvents.push({ name, data: data ? JSON.parse(data) : null });
          }
        }
      } catch { /* cancelled below */ }
    })();
    const waitForA = async (name, ms = 3000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const hit = aEvents.find((e) => e.name === name);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 25));
      }
      return null;
    };
    ok(await waitForA('ready'), "A's own stream opens");

    aEvents.length = 0;
    await api('POST', '/messages/presence', { token: B.tok, body: { visible: false } });
    const gone = await waitForA('presence');
    ok(gone?.data?.userId === B.id && gone?.data?.online === false,
      'A is told, without asking, that B went away');

    aEvents.length = 0;
    await api('POST', '/messages/presence', { token: B.tok, body: { visible: true } });
    const back = await waitForA('presence');
    ok(back?.data?.userId === B.id && back?.data?.online === true, 'and told when B comes back');

    /* Closing the app is the case this was reported for. Dropping the stream
       has to read as gone immediately, with no timer in between. */
    aEvents.length = 0;
    await reader.cancel().catch(() => {});
    await pump;
    const closed = await waitForA('presence');
    ok(closed?.data?.userId === B.id && closed?.data?.online === false,
      'closing the app tells the other side straight away');

    await aReader.cancel().catch(() => {});
    await aPump;
    await new Promise((r) => setTimeout(r, 120));
    ok((await api('GET', '/health')).json?.live?.connections === 0, 'a closed connection is let go of');
  }

  /* 12b) Eighteen, enforced.

     The terms have always said 18 and over. Nothing checked it, and the client
     quietly substituted 18 whenever the field was blank — so the app's own
     terms said one thing and its database said another.

     POPIA s34 prohibits processing a child's personal information outright
     unless a competent person consents, and Vuka has no way to obtain that
     consent. So this is not a policy preference; it is the difference between
     a lawful row and an unlawful one. */
  {
    const tryRegister = async (phone, extra) => {
      const proof = await verifyPhone(phone);
      return api('POST', '/auth/register', {
        body: { role: 'worker', name: 'Age Check', phone, password: 'agecheck123', verifyToken: proof, location: 'Soweto', skills: ['garden'], ...extra },
      });
    };

    const young = await tryRegister('0829992001', { age: 16 });
    ok(young.status === 400, 'a worker under 18 cannot register');
    ok(young.json?.reason === 'under_age', 'and the refusal says why in a form the app can act on');
    ok(young.json?.field === 'age', 'and points at the field that has to change');
    ok(/18 or older/.test(young.json?.error ?? ''), 'and says it in plain words');

    ok((await tryRegister('0829992002', { age: 17 })).status === 400, '17 is still under 18');

    /* The one that actually bit: no age at all. The client used to turn this
       into 18 before it ever left the phone, so the account was created with
       an age nobody had given. */
    ok((await tryRegister('0829992003', {})).status === 400, 'a worker with no age given cannot register');
    ok((await tryRegister('0829992004', { age: 'twenty' })).status === 400, 'an age that is not a number is refused');
    ok((await tryRegister('0829992005', { age: 150 })).status === 400, 'an impossible age is refused');

    const ok18 = await tryRegister('0829992006', { age: 18 });
    ok(ok18.status === 201, 'exactly 18 is allowed');
    const cv = await api('GET', '/me/cv', { token: ok18.json.token });
    ok(cv.json?.profile?.age === 18, 'and the age stored is the age given');

    /* An employer is not a worker profile and has no age field at all, so the
       check must not stand in their way. */
    ok((await api('POST', '/auth/register', {
      body: { role: 'employer', name: 'Hiring Co', phone: '0829992007', password: 'agecheck123', verifyToken: await verifyPhone('0829992007') },
    })).status === 201, 'an employer registers without an age');
  }


  /* 12c) Blocking.

     A safety report waits for a human. Blocking is what somebody being
     harassed can do about it in the next second, without anyone's approval —
     and it had to exist the moment a conversation could carry voice notes and
     photographs. */
  {
    const mkUser = async (phone, name, role) => {
      const r = await api('POST', '/auth/register', {
        body: { role, name, phone, password: 'blockpass123', age: 28, location: 'Soweto', skills: ['garden'], verifyToken: await verifyPhone(phone) },
      });
      if (r.status !== 201) throw new Error(`could not register ${name}: ${r.status}`);
      return { id: r.json.user.id, tok: r.json.token };
    };
    const emp = await mkUser('0829993001', 'Block Employer', 'employer');
    const wrk = await mkUser('0829993002', 'Block Worker', 'worker');

    // A normal conversation first, so there is history to preserve.
    ok((await api('POST', '/messages', { token: emp.tok, body: { toUserId: wrk.id, body: 'Are you free Saturday?', clientId: 'blk-1' } })).status === 201,
      'they can message each other before any block');
    ok((await api('POST', '/messages', { token: wrk.tok, body: { toUserId: emp.id, body: 'Yes', clientId: 'blk-2' } })).status === 201,
      'and in both directions');

    ok((await api('POST', `/users/${emp.id}/block`, { token: wrk.tok })).json?.blocked === true, 'the worker blocks the employer');
    ok((await api('POST', `/users/${wrk.id}/block`, { token: wrk.tok })).status === 400, 'nobody can block themselves');
    ok(!(await api('GET', '/users/search?q=block', { token: wrk.tok })).json?.results?.some((u) => u.id === emp.id),
      'a blocked person no longer turns up in search');
    ok(!(await api('GET', '/users/search?q=block', { token: emp.tok })).json?.results?.some((u) => u.id === wrk.id),
      'and nor does the person who blocked them');

    // The blocked side is told the message did not go, and nothing more.
    const refused = await api('POST', '/messages', { token: emp.tok, body: { toUserId: wrk.id, body: 'Hello?', clientId: 'blk-3' } });
    ok(refused.status === 403, 'the blocked person can no longer send');
    ok(refused.json?.reason === 'blocked', 'and gets a neutral reason');
    ok(!/block/i.test(refused.json?.error ?? ''), `the refusal does not tell them they were blocked (got "${refused.json?.error}")`);

    /* And the blocker is stopped too. A one-way block would let someone
       silence the replies while still talking at the person. */
    const ownRefusal = await api('POST', '/messages', { token: wrk.tok, body: { toUserId: emp.id, body: 'Still here', clientId: 'blk-4' } });
    ok(ownRefusal.status === 403, 'the blocker cannot send either');
    ok(ownRefusal.json?.reason === 'you_blocked', 'and is told it is their own doing');
    ok(/unblock/i.test(ownRefusal.json?.error ?? ''), 'and how to undo it');

    // The record survives. It is where a rate and a start time were agreed.
    const thread = await api('GET', `/messages/thread/${emp.id}`, { token: wrk.tok });
    ok(thread.json?.messages?.length >= 2, 'the conversation history is still there');
    ok(thread.json?.blocked === true, 'and the blocker is told the thread is blocked');
    const otherSide = await api('GET', `/messages/thread/${wrk.id}`, { token: emp.tok });
    ok(otherSide.json?.blocked === false, 'while the blocked person is told nothing');
    ok(otherSide.json?.online === false, 'and cannot see whether they are online');

    // Typing must not leak through either.
    ok((await api('POST', '/messages/typing', { token: emp.tok, body: { toUserId: wrk.id } })).json?.ok === true,
      'a typing ping from a blocked person is accepted and goes nowhere');

    // The other ways to reach somebody.
    const postedGig = await api('POST', '/gigs', { token: emp.tok, body: { fund: true, title: 'Sweep the yard', category: 'garden', location: 'Soweto', hours: 2, payPerHour: 60, when: 'Sat', description: 'Yard needs a tidy before the weekend.' } });
    ok(postedGig.status === 201, 'the employer can still post work');
    const invited = await api('POST', `/talent/${wrk.id}/invite`, { token: emp.tok, body: { gigId: postedGig.json.id } });
    ok(invited.status === 403, 'a blocked employer cannot invite the worker to a job');
    ok((await api('POST', `/users/${wrk.id}/follow`, { token: emp.tok })).status === 403, 'and cannot follow them');

    // The blocker's own list, and undoing it.
    const list = await api('GET', '/me/blocks', { token: wrk.tok });
    ok(list.json?.length === 1 && list.json[0].id === emp.id, 'the blocker can see who they have blocked');
    ok(list.json[0].name === 'Block Employer' && !!list.json[0].blockedAt, 'with a name and when');
    ok((await api('GET', '/me/blocks', { token: emp.tok })).json?.length === 0, 'the blocked person sees nothing in theirs');

    ok((await api('DELETE', `/users/${emp.id}/block`, { token: wrk.tok })).json?.blocked === false, 'the block can be undone');
    ok((await api('POST', '/messages', { token: emp.tok, body: { toUserId: wrk.id, body: 'Thanks', clientId: 'blk-5' } })).status === 201,
      'and messages flow again straight away');
    ok((await api('GET', '/me/blocks', { token: wrk.tok })).json?.length === 0, 'and the list is empty again');

    // Blocking twice is not an error, and does not create a second row.
    await api('POST', `/users/${emp.id}/block`, { token: wrk.tok });
    ok((await api('POST', `/users/${emp.id}/block`, { token: wrk.tok })).status === 200, 'blocking someone already blocked is harmless');
    ok((await api('GET', '/me/blocks', { token: wrk.tok })).json?.length === 1, 'and does not duplicate them in the list');
    await api('DELETE', `/users/${emp.id}/block`, { token: wrk.tok });
    ok((await api('DELETE', `/users/${emp.id}/block`, { token: wrk.tok })).status === 200, 'unblocking someone who is not blocked is harmless');

    ok((await api('POST', `/users/${emp.id}/block`)).status === 401, 'blocking requires a signed-in account');
  }
  /* 12d) A failure to measure the database is not the database failing.

     /api/health does two unrelated things: one trivial query that keeps a free
     Supabase project from being paused, and a much heavier measurement of how
     full it is getting. They live in separate try blocks.

     A note on what this actually protects, because the first version of this
     test asserted the wrong thing and passed either way. Sharing one try block
     would NOT have made the service report the database as down — `database`
     is assigned before the measurement runs, so a throw from it leaves the
     flag true. What sharing costs is the LABEL: every storage failure would
     have been captured as 'health:database', sending whoever is on call to
     look at a database that was fine the whole time.

     So the discriminating assertion is the one on `where`. The rest is worth
     holding too — a measurement that cannot be taken must not take the health
     check down with it — but only the label tells the two arrangements apart. */
  {
    const { exec } = await import('./db.mjs');
    const errorsSeen = async () => (await fetch(`${BASE}/admin/errors`, { headers: { 'x-admin-token': 'test-admin-token' } })).json();

    const before = (await api('GET', '/health')).json;
    ok(before?.database?.ok === true && before?.storage !== null, 'health is healthy to begin with');

    /* An earlier block deliberately clears the admin token to prove the ops
       routes disappear without it. Borrow it back to read what was captured,
       and hand it straight back. */
    const hadToken = process.env.VUKA_ADMIN_TOKEN;
    process.env.VUKA_ADMIN_TOKEN = 'test-admin-token';

    // Take the attachments table away underneath it — storageStats reads it.
    await exec('ALTER TABLE attachments RENAME TO attachments_hidden');
    let captured;
    try {
      const during = (await api('GET', '/health')).json;
      ok(during?.ok === true, 'the route still answers 200, so Render does not cycle the instance');
      ok(during?.database?.ok === true, 'the database still reports as reachable when the measurement fails');
      ok(typeof during?.database?.latencyMs === 'number', 'and still times its own query');
      ok(during?.storage === null, 'and the figures it could not take come back as null rather than wrong');
      captured = (await errorsSeen()).errors?.[0];
    } finally {
      // Always put both back, or every later assertion in this file is nonsense.
      await exec('ALTER TABLE attachments_hidden RENAME TO attachments');
      if (hadToken === undefined) delete process.env.VUKA_ADMIN_TOKEN;
      else process.env.VUKA_ADMIN_TOKEN = hadToken;
    }

    ok(captured?.where === 'health:storage',
      `the failure is filed against storage, not the database (got "${captured?.where}")`);

    const after = (await api('GET', '/health')).json;
    ok(after?.storage?.dbBytes > 0, 'and the figures come back once it can be measured again');
    ok(after?.database?.ok === true, 'with the database still reachable throughout');
  }


  // 10z) Escrow, test mode. The rules the product owner set on 2026-09-25:
  // fund before anyone is hired; free reversal until then, locked after;
  // confirmation (or auto-release) moves the pay into the worker's wallet;
  // the worker withdraws to their bank.
  {
    const reg = async (role, name, phone) => (await api('POST', '/auth/register', {
      body: { role, name, phone, password: 'test1234', verifyToken: await verifyPhone(phone), ...(role === 'worker' ? { age: 24, location: 'Soweto' } : {}) },
    })).json;
    const E = await reg('employer', 'Busi Nkosi', '0829990020');
    const W = await reg('worker', 'Themba Mokoena', '0829990021');
    const job = { title: 'Wash my windows', category: 'cleaning', hours: 3, payPerHour: 60, location: 'Soweto', when: 'Sat' };

    // Posted without funds: visible, appliable, but nobody can be hired.
    const bare = (await api('POST', '/gigs', { token: E.token, body: job })).json;
    ok(bare.funding === 'none' && bare.totalPay === 180 && bare.paymentsMode === 'test', 'an unfunded gig says so, with its total and the mode');
    ok((await api('POST', `/gigs/${bare.id}/apply`, { token: W.token })).status < 300, 'a worker can still apply to an unfunded gig');
    const blocked = await api('POST', `/gigs/${bare.id}/hire`, { token: E.token, body: { workerId: W.user.id } });
    ok(blocked.status === 409 && blocked.json?.reason === 'needs_funding', 'hiring onto an unfunded gig is refused');
    ok(/R180/.test(blocked.json?.error ?? ''), 'and the refusal says how much to add', blocked.json?.error);
    ok((await api('POST', `/gigs/${bare.id}/fund`, { token: W.token })).status === 403, 'a worker cannot fund a gig');
    ok((await api('POST', `/gigs/${bare.id}/unfund`, { token: E.token })).json?.reason === 'not_funded', 'nothing to reverse on an unfunded gig');

    // Funded later, then reversed for free, then funded again.
    const f1 = await api('POST', `/gigs/${bare.id}/fund`, { token: E.token });
    ok(f1.status === 201 && f1.json?.amount === 180 && f1.json?.mode === 'test', 'the employer funds it later — the full pay');
    ok((await api('POST', `/gigs/${bare.id}/fund`, { token: E.token })).status === 200, 'funding twice does not take the money twice');
    ok((await api('GET', `/gigs/${bare.id}`)).json?.funding === 'held', 'workers now see the funds are secured');
    const rev = await api('POST', `/gigs/${bare.id}/unfund`, { token: E.token });
    ok(rev.json?.refunded === 180 && rev.json?.fee === 0, 'before anyone is hired the employer can take it all back, at zero fee');
    ok((await api('GET', `/gigs/${bare.id}`)).json?.funding === 'none', 'and the gig shows unfunded again');
    await api('POST', `/gigs/${bare.id}/fund`, { token: E.token });

    // Hire: now it locks.
    ok((await api('POST', `/gigs/${bare.id}/hire`, { token: E.token, body: { workerId: W.user.id } })).json?.ok, 'a funded gig can be hired');
    const locked = await api('POST', `/gigs/${bare.id}/unfund`, { token: E.token });
    ok(locked.status === 409 && locked.json?.reason === 'locked', 'once someone is hired the funds are locked to them');
    const w0 = (await api('GET', '/me/wallet', { token: W.token })).json;
    ok(w0.balance === 0 && w0.pending === 180 && w0.mode === 'test', 'the worker sees the pay waiting for them, not yet in the wallet');

    // Done and confirmed: into the wallet.
    await api('POST', `/gigs/${bare.id}/complete`, { token: W.token, body: { rating: 5 } });
    const hire = (await api('GET', '/me/hires', { token: E.token })).json.find((h) => h.gig.id === bare.id);
    const conf = await api('POST', `/applications/${hire.applicationId}/confirm`, { token: E.token, body: { rating: 5 } });
    ok(conf.json?.released === 180, 'confirming releases the pay');
    const w1 = (await api('GET', '/me/wallet', { token: W.token })).json;
    ok(w1.balance === 180 && w1.pending === 0, 'and it reflects in the worker\'s wallet');
    ok(w1.entries[0]?.kind === 'release' && w1.entries[0]?.gigTitle === 'Wash my windows' && w1.entries[0]?.testMode, 'the wallet says which job it was for, and that it is test mode');
    ok((await api('GET', `/gigs/${bare.id}`)).json?.funding === 'released', 'the gig shows the pay as released');

    // Withdraw: needs a bank account, then empties the wallet.
    const noBank = await api('POST', '/me/wallet/withdraw', { token: W.token });
    ok(noBank.status === 409 && noBank.json?.reason === 'needs_banking', 'withdrawing needs bank details first');
    await api('PUT', '/me/banking', { token: W.token, body: { holder: 'T Mokoena', bank: 'capitec', accountType: 'savings', accountNumber: '9876543210' } });
    const out = await api('POST', '/me/wallet/withdraw', { token: W.token });
    ok(out.json?.amount === 180 && /3210/.test(out.json?.to ?? '') && out.json?.mode === 'test', 'the worker withdraws it all to their bank (test mode)');
    ok((await api('GET', '/me/wallet', { token: W.token })).json?.balance === 0, 'and the wallet is empty');
    ok((await api('POST', '/me/wallet/withdraw', { token: W.token })).json?.reason === 'empty', 'nothing more to withdraw');

    // Deleting an unfilled funded gig refunds it.
    const temp = (await api('POST', '/gigs', { token: E.token, body: { ...job, title: 'Changed my mind', fund: true } })).json;
    ok(temp.funding === 'held', 'a gig can be funded in the same step as posting it');
    const del = await api('DELETE', `/gigs/${temp.id}`, { token: E.token });
    ok(del.json?.refunded === 180, 'removing an unfilled job gives the funds back');

    // Invitations obey the same rule.
    const inviteGig = (await api('POST', '/gigs', { token: E.token, body: { ...job, title: 'Invite only' } })).json;
    await api('POST', `/talent/${W.user.id}/invite`, { token: E.token, body: { gigId: inviteGig.id } });
    const myInv = (await api('GET', '/me/invitations', { token: W.token })).json.find((i) => i.gig.id === inviteGig.id);
    ok(myInv?.gig?.funding === 'none', 'an invitation shows whether its gig is funded');
    const acc = await api('POST', `/invitations/${myInv.id}/respond`, { token: W.token, body: { accept: true } });
    ok(acc.status === 409 && acc.json?.reason === 'needs_funding', 'accepting an invitation to an unfunded gig waits for the funds');
    ok((await api('GET', '/me/invitations', { token: W.token })).json.some((i) => i.id === myInv.id), 'and the invitation stays open');
    await api('POST', `/gigs/${inviteGig.id}/fund`, { token: E.token });
    ok((await api('POST', `/invitations/${myInv.id}/respond`, { token: W.token, body: { accept: true } })).status < 300, 'once funded, it can be accepted');

    ok((await api('GET', '/health')).json?.payments === 'test', 'health reports payments are in test mode');
  }

  // 10y) Scanned ID: the card and the person it belongs to (2026-09-29).
  // Consent, a checked draft, three encrypted photos, submit, review, and the
  // photos gone once it is decided. One ID cannot be verified on two accounts.
  {
    const reg = async (role, name, phone) => (await api('POST', '/auth/register', {
      body: { role, name, phone, password: 'test1234', verifyToken: await verifyPhone(phone), ...(role === 'worker' ? { age: 24, location: 'Soweto' } : {}) },
    })).json;
    const A = await reg('worker', 'Thandeka Mokoena', '0829990030');
    const B = await reg('worker', 'Someone Else', '0829990031');
    // A valid female ID born 17 May 1995 (Luhn completed in the test).
    const luhnDigit = (s) => { for (let d = 0; d <= 9; d++) { const id = s + d; let sum = 0, dbl = false;
      for (let i = id.length - 1; i >= 0; i--) { let n = +id[i]; if (dbl) { n *= 2; if (n > 9) n -= 9; } sum += n; dbl = !dbl; }
      if (sum % 10 === 0) return id; } return null; };
    const ID = luhnDigit('950517012308');
    const barcode = { source: 'pdf417', surname: 'MOKOENA', names: 'THANDEKA', sex: 'F', nationality: 'RSA', dateOfBirth: '17 MAY 1995', idNumber: ID };
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7)]);
    const put = (tok, id, kind, bytes = jpeg, type = 'image/jpeg') => fetch(`${BASE}/me/id-verification/${id}/documents/${kind}`, {
      method: 'PUT', headers: { 'Content-Type': type, Authorization: `Bearer ${tok}` }, body: bytes,
    });

    ok((await api('POST', '/me/id-verification/scan', { token: A.token, body: { fullName: 'Thandeka Mokoena', idNumber: ID, scan: barcode } })).json?.reason === 'consent',
      'a scan without consent is refused');
    const start = await api('POST', '/me/id-verification/scan', { token: A.token, body: { consent: true, fullName: 'Thandeka Mokoena', idNumber: ID, scan: barcode } });
    ok(start.status === 201 && start.json?.status === 'draft' && start.json?.method === 'scan', 'a scan starts as a draft');
    ok(typeof start.json?.challenge === 'string' && start.json.challenge.length > 5, 'the draft carries a random instruction for the second selfie');
    ok(start.json?.checks?.idFromBarcode === true && start.json?.checks?.dateOfBirth === true && start.json?.checks?.sex === true && start.json?.checks?.name === true,
      'the barcode agrees with the number, the birth date, the sex and the name', JSON.stringify(start.json?.checks));
    ok((await api('GET', '/me/id-verification', { token: A.token })).json?.status === 'none', 'an unfinished scan does not show as submitted');
    const vid = start.json.id;

    // Mismatches are recorded, not refused — a reviewer weighs them.
    const other = await api('POST', '/me/id-verification/scan', { token: B.token, body: { consent: true, fullName: 'Someone Else', idNumber: luhnDigit('880229567808'),
      scan: { source: 'pdf417', surname: 'MOKOENA', names: 'THANDEKA', sex: 'F', dateOfBirth: '17 MAY 1995', idNumber: ID } } });
    ok(other.status === 201 && ['idFromBarcode', 'dateOfBirth', 'sex', 'name'].every((k) => other.json?.checks?.mismatches?.includes(k)),
      'a barcode that disagrees with what was typed is flagged on every count', JSON.stringify(other.json?.checks));

    ok((await api('POST', `/me/id-verification/${vid}/submit`, { token: A.token })).json?.reason === 'missing', 'submitting without the photos is refused');
    ok((await put(A.token, vid, 'card_front', jpeg, 'text/plain')).status === 415, 'a photo must be an image');
    ok((await put(A.token, vid, 'passport')).status === 400, 'an unknown photo kind is refused');
    ok((await put(B.token, vid, 'card_front')).status === 404, 'nobody can add photos to someone else\'s submission');
    for (const kind of ['card_front', 'card_back', 'selfie', 'selfie_challenge']) ok((await put(A.token, vid, kind)).status === 200, `the ${kind} photo is accepted`);
    ok((await put(A.token, vid, 'selfie')).status === 200, 'a retaken photo replaces the first');
    const { all: dbAll, get: dbGet } = await import('./db.mjs');
    const stored = await dbAll('SELECT kind, bytes_enc FROM id_documents WHERE verification_id = ?', [vid]);
    ok(stored.length === 4, 'one photo per kind is kept, not every retake', String(stored.length));
    ok(stored.every((r) => { const b = Buffer.from(r.bytes_enc); return b[0] === 1 && b.indexOf(Buffer.from([0xff, 0xd8, 0xff])) === -1; }),
      'the photos are encrypted at rest — no JPEG is readable in the database');

    const sent = await api('POST', `/me/id-verification/${vid}/submit`, { token: A.token });
    ok(sent.json?.status === 'pending' && sent.json?.homeAffairs?.mode === 'test' && sent.json?.homeAffairs?.status === 'not_run',
      'submitting sends it for review, with the Home Affairs step in test mode', JSON.stringify(sent.json?.homeAffairs));
    ok((await put(A.token, vid, 'selfie')).status === 409, 'photos cannot be changed once it is sent');

    // The same ID on another account is refused while it is under review.
    const dup = await api('POST', '/me/id-verification/scan', { token: B.token, body: { consent: true, fullName: 'Someone Else', idNumber: ID, scan: { source: 'typed' } } });
    ok(dup.status === 409 && dup.json?.reason === 'id_in_use', 'an ID under review on one account cannot be used on another');
    ok((await api('POST', '/me/id-verification', { token: B.token, body: { fullName: 'Someone Else', idNumber: ID } })).json?.reason === 'id_in_use',
      'nor typed in by hand');

    // The owner reviews from the app, signed in, with no admin token.
    const ownerQueue = await api('GET', '/owner/id-verifications', { token: wTok });
    ok(ownerQueue.status === 200 && ownerQueue.json?.some((q) => q.id === vid && q.documents.includes('card_back')),
      'the owner sees the waiting ID check, with the photo of the back', String(ownerQueue.status));
    const ownerImg = await fetch(`${BASE}/owner/id-verifications/${vid}/documents/card_back`, { headers: { Authorization: `Bearer ${wTok}` } });
    ok(ownerImg.status === 200 && Buffer.from(await ownerImg.arrayBuffer()).equals(jpeg), 'and can open its photos');
    ok((await api('GET', '/owner/id-verifications', { token: A.token })).status === 403, 'nobody else can see the ID checks');
    ok((await api('POST', `/owner/id-verifications/${vid}/decide`, { token: A.token, body: { approve: true } })).status === 403, 'or decide one');
    ok((await api('GET', '/owner/id-verifications')).status === 401, 'not even without signing in');

    // Review.
    process.env.VUKA_ADMIN_TOKEN = 'test-admin-token';
    const adminHeaders = { 'x-admin-token': 'test-admin-token' };
    const queue = await (await fetch(`${BASE}/admin/id-verifications`, { headers: adminHeaders })).json();
    const mine = queue.find((q) => q.id === vid);
    ok(mine?.method === 'scan' && mine?.documents?.length === 4 && mine?.challenge && mine?.scan?.surname === 'MOKOENA',
      'the reviewer sees the scan, the checks, the instruction and the three photos', JSON.stringify(mine));
    ok(mine && !('idNumber' in (mine.scan ?? {})), 'the barcode\'s copy of the ID number is not kept');
    const img = await fetch(`${BASE}/admin/id-verifications/${vid}/documents/selfie`, { headers: adminHeaders });
    const imgBytes = Buffer.from(await img.arrayBuffer());
    ok(img.status === 200 && imgBytes.equals(jpeg) && img.headers.get('cache-control') === 'no-store', 'the reviewer can open a photo, decrypted, never cached');
    ok((await fetch(`${BASE}/admin/id-verifications/${vid}/documents/selfie`)).status === 401, 'nobody else can');
    await fetch(`${BASE}/admin/id-verifications/${vid}/decide`, { method: 'POST', headers: { ...adminHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ approve: true }) });
    ok((await dbGet('SELECT COUNT(*) AS n FROM id_documents WHERE verification_id = ?', [vid])).n == 0, 'once decided, the photos are deleted');
    ok((await api('GET', '/me/id-verification', { token: A.token })).json?.status === 'verified', 'and the person is verified');
    ok((await api('POST', '/me/id-verification/scan', { token: B.token, body: { consent: true, fullName: 'Someone Else', idNumber: ID, scan: { source: 'typed' } } })).json?.reason === 'id_in_use',
      'a verified ID cannot be verified again on another account');
    delete process.env.VUKA_ADMIN_TOKEN;
  }

  /* 12x) Notifications. Everything lands in the inbox behind the bell; what
     reaches the phone is the person's choice, per kind. */
  {
    const mk = async (phone, name, role) => {
      const r = await api('POST', '/auth/register', {
        body: { role, name, phone, password: 'noticepass123', age: 24, location: 'Soweto', skills: ['garden'], verifyToken: await verifyPhone(phone) },
      });
      if (r.status !== 201) throw new Error(`could not register ${name}: ${r.status}`);
      return { id: r.json.user.id, tok: r.json.token };
    };
    const settle = () => new Promise((r) => setTimeout(r, 200));
    /* The console SMS provider logs what it would send, so the suite can see
       whether a text went out. */
    const texts = [];
    const log = console.log;
    console.log = (...a) => { if (String(a[0]).startsWith('[sms:console]')) texts.push(String(a[0])); log(...a); };
    const postGig = async (tok, title) => (await api('POST', '/gigs', {
      token: tok, body: { fund: true, title, category: 'garden', hours: 2, payPerHour: 60, location: 'Soweto', when: 'Sat 09:00', description: 'x' },
    })).json.id;

    try {
      const boss = await mk('0829994001', 'Notice Boss', 'employer');
      const kid = await mk('0829994002', 'Notice Worker', 'worker');

      const d = (await api('GET', '/me/preferences', { token: kid.tok })).json;
      ok(d?.notify?.work === true && d?.notify?.messages === true && d?.notify?.money === true && d?.previews === true && d?.quietHours === null,
        'every kind of notification starts on, with details shown and no quiet hours');

      const g1 = await postGig(boss.tok, 'Notice job one');
      await api('POST', `/gigs/${g1}/apply`, { token: kid.tok });
      await settle();
      const inbox = (await api('GET', '/notifications', { token: boss.tok })).json;
      ok(inbox?.unread === 1 && inbox.items[0]?.type === 'new-application' && inbox.items[0].body.includes('Notice Worker'),
        'an employer is now told when someone applies');

      await api('POST', `/gigs/${g1}/hire`, { token: boss.tok, body: { workerId: kid.id } });
      await settle();
      ok((await api('GET', '/notifications', { token: kid.tok })).json?.items?.some((n) => n.type === 'hired' && n.category === 'work'),
        'the worker finds the hire under the bell');
      ok(texts.some((t) => t.includes('+27829994002') && t.includes('hired')), 'and, with no phone subscribed, gets the hire by SMS');

      // A kind switched off: no phone, no SMS — but still in the inbox.
      const off = (await api('PUT', '/me/preferences', { token: kid.tok, body: { notify: { work: false } } })).json;
      ok(off?.notify?.work === false && off?.notify?.money === true && off?.jobAlerts === true, 'one switch changes and the others stay as they were');
      const g2 = await postGig(boss.tok, 'Notice job two');
      await api('POST', `/gigs/${g2}/apply`, { token: kid.tok });
      await settle();
      texts.length = 0;
      await api('POST', `/gigs/${g2}/hire`, { token: boss.tok, body: { workerId: kid.id } });
      await settle();
      ok(!texts.some((t) => t.includes('+27829994002')), 'with job updates off, a hire sends no SMS');
      const kin = (await api('GET', '/notifications', { token: kid.tok })).json;
      ok(kin?.items?.filter((n) => n.type === 'hired').length === 2, 'yet it is still waiting under the bell');

      // Private previews: the SMS says something happened, not what.
      await api('PUT', '/me/preferences', { token: kid.tok, body: { notify: { work: true }, previews: false } });
      const g3 = await postGig(boss.tok, 'Secret garden job');
      await api('POST', `/gigs/${g3}/apply`, { token: kid.tok });
      await settle();
      texts.length = 0;
      await api('POST', `/gigs/${g3}/hire`, { token: boss.tok, body: { workerId: kid.id } });
      await settle();
      const sent = texts.find((t) => t.includes('+27829994002'));
      ok(!!sent && !sent.includes('Secret garden') && !sent.includes('Notice Boss'), 'with details hidden, the text names neither the job nor the employer');

      // Reading.
      const first = kin.items[0];
      const before = (await api('GET', '/notifications', { token: kid.tok })).json.unread;
      ok((await api('POST', '/notifications/read', { token: boss.tok, body: { id: first.id } })).json?.unread === (await api('GET', '/notifications', { token: boss.tok })).json.unread
        && (await api('GET', '/notifications', { token: kid.tok })).json.unread === before, 'nobody can mark someone else\'s notification read');
      ok((await api('POST', '/notifications/read', { token: kid.tok, body: { id: first.id } })).json?.unread === before - 1, 'one can be marked read');
      ok((await api('POST', '/notifications/read', { token: kid.tok })).json?.unread === 0, 'or all of them at once');
      ok((await api('GET', '/notifications')).status === 401, 'the inbox needs an account');

      // Quiet hours and validation.
      const q = (await api('PUT', '/me/preferences', { token: kid.tok, body: { quietHours: { start: 21, end: 7 } } })).json;
      ok(q?.quietHours?.start === 21 && q?.quietHours?.end === 7, 'quiet hours can be set across midnight');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { quietHours: null } })).json?.quietHours === null, 'and cleared');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { quietHours: { start: 9, end: 9 } } })).status === 400, 'quiet hours that start and end together are refused');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { quietHours: { start: 25, end: 7 } } })).status === 400, 'as is an hour that does not exist');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { notify: { bogus: true } } })).status === 400, 'an unknown kind is refused');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { previews: 'no' } })).status === 400, 'a switch must be true or false');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: {} })).status === 400, 'an empty change is refused');
      ok((await api('PUT', '/me/preferences', { token: kid.tok, body: { jobAlerts: false } })).json?.notify?.jobs === false,
        'the old job-alerts switch and the new one are the same setting');
    } finally {
      console.log = log;
    }
  }

  /* 12y) The server speaks the app's language: errors in the language of the
     screen that asked, notices and SMS in the language of the person they
     are for. */
  {
    const { readFileSync: readSrc, readdirSync } = await import('node:fs');
    const { MESSAGES } = await import('./i18n/messages.mjs');
    const { localize } = await import('./i18n/index.mjs');
    const tables = {
      zu: (await import('./i18n/zu.mjs')).zu, xh: (await import('./i18n/xh.mjs')).xh,
      st: (await import('./i18n/st.mjs')).st, af: (await import('./i18n/af.mjs')).af,
    };

    /* Every user-facing error in the server's code is on the list, so a new
       one cannot ship untranslated without this failing. Admin and
       developer-only messages stay English on purpose. */
    const DEV = ['status must be one of', 'must be true or false', 'There is no notification setting', 'push service responded',
      'Nothing to change', 'notify must be an object'];
    const shape = (s) => s.replace(/\$\{[^}]*\}/g, '{x}').replace(/\{\w+\}/g, '{x}');
    const listed = new Set(MESSAGES.map(shape));
    /* Every string literal inside an `error:` value however it is written —
       a plain string, a ternary between two, a template — and the messages
       the escrow module throws, which reach the person unchanged. A regex on
       `error: '…'` alone missed the sign-in screen's own two messages. */
    const literalsIn = (expr) => {
      const out = [];
      for (let i = 0; i < expr.length; i++) {
        const q = expr[i];
        if (q !== "'" && q !== '"' && q !== '`') continue;
        let j = i + 1, buf = '';
        while (j < expr.length && expr[j] !== q) {
          if (expr[j] === '\\') { buf += expr[j + 1]; j += 2; continue; }
          if (q === '`' && expr[j] === '$' && expr[j + 1] === '{') {
            let depth = 1; j += 2;
            while (j < expr.length && depth) { if (expr[j] === '{') depth++; else if (expr[j] === '}') depth--; j++; }
            buf += '{x}'; continue;
          }
          buf += expr[j++];
        }
        out.push(buf); i = j;
      }
      return out;
    };
    const valuesOf = (src, re) => {
      const out = [];
      for (const m of src.matchAll(re)) {
        let i = m.index + m[0].length, depth = 0;
        const start = i;
        for (; i < src.length; i++) {
          const c = src[i];
          if (c === "'" || c === '"' || c === '`') { const q = c; i++; while (i < src.length && src[i] !== q) i += src[i] === '\\' ? 2 : 1; continue; }
          if ('([{'.includes(c)) depth++;
          else if (')]}'.includes(c)) { if (depth === 0) break; depth--; }
          else if (c === ',' && depth === 0) break;
        }
        out.push(src.slice(start, i));
      }
      return out;
    };
    const unlisted = [];
    for (const f of readdirSync(here).filter((n) => n.endsWith('.mjs') && !['test.mjs', 'seed.mjs', 'smstest.mjs', 'vapid.mjs'].includes(n))) {
      const src = readSrc(join(here, f), 'utf8');
      const found = [...valuesOf(src, /\berror:\s*/g), ...valuesOf(src, /new EscrowError\(/g)]
        .flatMap(literalsIn)
        .filter((s) => /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(s));
      for (const msg of found) if (!DEV.some((d) => msg.includes(d)) && !listed.has(shape(msg))) unlisted.push(`${f}: ${msg}`);
    }
    ok(unlisted.length === 0, `every error the server can send is in i18n/messages.mjs${unlisted.length ? ` — missing: ${unlisted.slice(0, 3).join(' | ')}` : ''}`);

    const names = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
    for (const [lang, table] of Object.entries(tables)) {
      const missing = MESSAGES.filter((m) => !table[m]?.trim());
      const broken = MESSAGES.filter((m) => table[m] && names(table[m]) !== names(m));
      const extra = Object.keys(table).filter((k) => !MESSAGES.includes(k));
      ok(missing.length === 0, `${lang}: every server message is translated (${missing.length} missing${missing.length ? `, e.g. "${missing[0]}"` : ''})`);
      ok(broken.length === 0, `${lang}: every server translation keeps its placeholders${broken.length ? ` — "${broken[0]}"` : ''}`);
      ok(extra.length === 0, `${lang}: no translation for a message the server no longer says${extra.length ? ` — "${extra[0]}"` : ''}`);
    }

    // The matcher: literal, templated, a value that is itself a phrase, and the unknown.
    const code = "That code isn't right. Please check and try again.";
    ok(localize('zu', code) === tables.zu[code] && localize('zu', code) !== code, 'a fixed message is translated');
    const chose = localize('zu', 'Sipho Dlamini chose you for "Wash my car".');
    ok(chose.includes('Sipho Dlamini') && chose.includes('Wash my car') && chose !== 'Sipho Dlamini chose you for "Wash my car".',
      'a templated message is translated with its names carried across');
    ok(localize('af', 'A worker applied for "Paint".').includes(tables.af['A worker']), 'and a value that is itself a known phrase is translated too');
    ok(localize('zu', 'Something the server never says.') === 'Something the server never says.', 'anything unknown stays exactly as it was');
    ok(localize('en', code) === code, 'English is untouched');

    // Over the wire.
    const wrongEn = await api('POST', '/auth/login', { body: { phone: '0829990001', password: 'not-the-password' } });
    const wrongZu = await api('POST', '/auth/login', { body: { phone: '0829990001', password: 'not-the-password' }, headers: { 'X-Vuka-Lang': 'zu' } });
    ok(wrongZu.status === wrongEn.status && wrongZu.json?.error === tables.zu[wrongEn.json?.error] && wrongZu.json?.reason === wrongEn.json?.reason,
      'an error goes back in the language the app asked in, with the same status and reason');
    const noAccount = await api('POST', '/auth/login', { body: { identifier: '0839990505', password: 'whatever123' }, headers: { 'X-Vuka-Lang': 'xh' } });
    ok(noAccount.json?.reason === 'no_account' && noAccount.json?.error === tables.xh["We don't have an account for that number yet. Create one — it takes a minute."],
      'including the one chosen between two messages — the sign-in screen\'s "no account"');

    const texts = [];
    const log = console.log;
    console.log = (...a) => { if (String(a[0]).startsWith('[sms:console]')) texts.push(String(a[0])); log(...a); };
    try {
      const otp = await api('POST', '/auth/otp', { body: { phone: '0829995001' }, headers: { 'X-Vuka-Lang': 'af' } });
      const want = tables.af['Your Vuka Uzenzele code is {code}. It expires in 10 minutes.'].replace('{code}', otp.json?.devCode);
      ok(texts.some((t) => t.includes(want)), 'the sign-up code SMS is written in the language of the screen that asked for it');

      const r1 = await api('POST', '/auth/register', {
        body: { role: 'employer', name: 'Taal Werkgewer', phone: '0829995002', password: 'taalpass123', verifyToken: await verifyPhone('0829995002') },
      });
      const r2 = await api('POST', '/auth/register', {
        body: { role: 'worker', name: 'Taal Werker', phone: '0829995003', password: 'taalpass123', age: 22, location: 'Soweto', skills: ['garden'], verifyToken: await verifyPhone('0829995003') },
      });
      await api('GET', '/me/preferences', { token: r1.json.token, headers: { 'X-Vuka-Lang': 'af' } });
      const gig = (await api('POST', '/gigs', {
        token: r1.json.token, body: { fund: true, title: 'Tuinwerk', category: 'garden', hours: 2, payPerHour: 60, location: 'Soweto', when: 'Sat 09:00', description: 'x' },
      })).json.id;
      await api('POST', `/gigs/${gig}/apply`, { token: r2.json.token }); // the worker's app is in English
      await new Promise((r) => setTimeout(r, 250));
      const n = (await api('GET', '/notifications', { token: r1.json.token })).json?.items?.[0];
      ok(n?.title === tables.af['New applicant'] && n?.body.includes('Taal Werker') && n?.body.includes('Tuinwerk'),
        "a notice is written in the recipient's language, not the sender's");
    } finally {
      console.log = log;
    }
  }

  // 11) auth rate limiting: repeated failed logins eventually get throttled (429).
  // Runs last so tripping the limiter doesn't affect earlier assertions.
  let saw429 = false;
  for (let i = 0; i < 60; i++) {
    const r = await api('POST', '/auth/login', { body: { phone: '0710000000', password: 'wrong-password' } });
    if (r.status === 429) { saw429 = true; break; }
  }
  ok(saw429, 'auth endpoint rate-limits repeated failed logins (429)');

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
