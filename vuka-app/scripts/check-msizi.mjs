/**
 * Does Msizi answer the right question, and admit it when it cannot?
 *
 * Msizi fails silently by nature. A matcher that picks the wrong entry returns
 * a confident, well-written, entirely irrelevant answer — and the person who
 * gets it has no way to tell that from a right one. Nothing throws, nothing
 * turns red, and the only symptom is a worker who believes Vuka is holding
 * their wages. So the behaviour is asserted here instead.
 *
 * Four kinds of assertion, and the second and third matter most:
 *
 *  1. The knowledge base is internally sound — every follow-up points at
 *     something real, every {placeholder} is one the engine knows how to fill.
 *  2. Real questions reach the right answer. The phrasings are the ones people
 *     actually use, including in the app's other four languages.
 *  3. Questions Vuka has no business answering reach a MISS. A knowledge base
 *     that answers "what is the weather" with the branch-code page is worse
 *     than one that shrugs.
 *  4. No figure is ever hardcoded into an answer. The minimum wage is
 *     re-gazetted every March and has already gone stale in this codebase
 *     twice; an assistant reciting last year's wage would be the third and the
 *     most convincing.
 *
 * Run: node scripts/check-msizi.mjs
 */
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
let checks = 0;

function ok(condition, message, detail) {
  checks += 1;
  if (!condition) {
    failures += 1;
    console.error(`  FAIL  ${message}`);
    if (detail) console.error(`        ${detail}`);
  }
}

/* The engine is TypeScript and imports other TypeScript. Bundling it with the
   esbuild that Vite already depends on runs the real module rather than a
   reimplementation of it — a test against a copy of the scoring logic would
   pass forever while the app did something else. */
const outDir = mkdtempSync(join(tmpdir(), 'msizi-'));
const outFile = join(outDir, 'msizi.mjs');
await build({
  entryPoints: [join(root, 'src', 'lib', 'msizi.ts')],
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  logLevel: 'silent',
});

const M = await import(pathToFileURL(outFile).href);
const { KNOWLEDGE } = await import(pathToFileURL(await bundleData()).href);

async function bundleData() {
  const file = join(outDir, 'data.mjs');
  await build({
    entryPoints: [join(root, 'src', 'data', 'msizi.ts')],
    outfile: file,
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    logLevel: 'silent',
  });
  return file;
}

console.log(`\nMsizi — ${KNOWLEDGE.length} written answers, ${M.LIVE_INTENTS.length} live answers\n`);

/* ---- A worker and an employer to ask questions as ---------------------- */

const TIER = { id: 1, name: 'Trusted', tagline: 'Proven & reliable', icon: '🥉', minJobs: 3, minRating: 4, maxFlags: 0, unlocks: 'Higher-paying gigs' };
const NEXT_TIER = { id: 2, name: 'Professional', tagline: 'Job-ready', icon: '🥈', minJobs: 8, minRating: 4.3, maxFlags: 0, unlocks: 'Formal work' };

const worker = {
  role: 'worker',
  name: 'Thabo',
  cv: {
    jobsDone: 5, avg: 4.4, totalEarned: 2150, flags: 0, categoriesWorked: 2, rep: 78,
    earnedBadges: new Set(['first', 'reliable']),
    tier: TIER, nextTier: NEXT_TIER, tierProgress: 40, jobsToGo: 3, ratingMet: true, flagBlocked: false,
  },
  minWage: 30.23, autoReleaseHours: 72, applied: 4, gigsNearby: 12, unread: 2, idVerified: true,
  payments: { card: true, live: false, feePercent: 10, cardCheck: 5 },
};

/** Somebody who signed up an hour ago. Every live answer must cope with this. */
const newcomer = { ...worker, name: 'Nomsa', cv: null, applied: 0, gigsNearby: 0, unread: 0, idVerified: false };

const employer = { ...worker, role: 'employer', name: 'Lerato', cv: null };

/* ---- 1. The knowledge base is internally sound ------------------------- */

const liveIds = new Set(M.LIVE_INTENTS.map((i) => i.id));
const knownIds = new Set([...KNOWLEDGE.map((e) => e.id), ...liveIds]);

ok(knownIds.size === KNOWLEDGE.length + M.LIVE_INTENTS.length, 'no id is used twice');

for (const e of KNOWLEDGE) {
  ok(e.asks.length > 0, `${e.id}: has at least one phrasing`);
  ok(e.body.trim().length > 40, `${e.id}: body is a real answer`);
  ok(e.title.trim().length > 0, `${e.id}: has a title`);
  for (const id of e.next ?? []) {
    ok(knownIds.has(id), `${e.id}: follow-up "${id}" exists`);
  }
}

for (const i of M.LIVE_INTENTS) {
  ok(i.asks.length > 0, `${i.id}: has at least one phrasing`);
  ok(typeof i.resolve === 'function', `${i.id}: resolves`);
}

/* Every opener must resolve, for both roles — an opener chip that points at
   nothing is a dead button on the first screen anybody sees. */
for (const role of ['worker', 'employer']) {
  const ids = M.openers(role);
  ok(ids.length > 0, `${role}: has opening suggestions`);
  for (const id of ids) ok(M.lookup(id) !== null, `${role}: opener "${id}" resolves`);
}

/* ---- 2. Placeholders, and the rule against hardcoded figures ----------- */

const KNOWN_PLACEHOLDERS = new Set([
  'minWage', 'autoReleaseHours', 'tiers', 'categories', 'badges', 'hosting', 'youthUnemployment',
  'feePercent', 'cardCheck',
]);

for (const e of KNOWLEDGE) {
  for (const m of e.body.matchAll(/\{(\w+)\}/g)) {
    ok(KNOWN_PLACEHOLDERS.has(m[1]), `${e.id}: placeholder {${m[1]}} is one the engine fills`);
  }
  const filled = M.fill(e.body, worker);
  ok(!/\{\w+\}/.test(filled), `${e.id}: nothing is left unfilled`, filled.match(/\{\w+\}/g)?.join(' '));
}

/* The whole point of the placeholders. A rand figure or a bare hour count
   typed into an answer is a number that cannot be updated from the server, and
   this is the assertion that keeps it out. */
for (const e of KNOWLEDGE) {
  const rand = e.body.match(/R\s?\d/);
  ok(rand === null, `${e.id}: no rand amount is typed into the answer`, rand?.[0]);
  const hours = e.body.match(/\b\d+\s*(hours?|days?)\b/i);
  ok(hours === null, `${e.id}: no confirmation window is typed into the answer`, hours?.[0]);
}

/* And the wage really does come from the context it was given, not a constant. */
{
  const odd = { ...worker, minWage: 99.99 };
  const answer = M.ask('what is minimum wage', odd);
  ok(answer.body.includes('99,99') || answer.body.includes('99.99'),
    'the minimum wage in an answer comes from live config, not a constant', answer.body.slice(0, 120));
}
{
  const odd = { ...worker, autoReleaseHours: 48 };
  const answer = M.ask('what if the employer never confirms', odd);
  ok(answer.body.includes('2 days'),
    'the confirmation window in an answer comes from live config', answer.body.slice(0, 160));
}

/* The fee and the card check come from the server too. Msizi never tells
   anyone the app is in test mode, whichever Paystack key is set: people are
   told how payment works, not how far along we are (2026-12-02). */
{
  const odd = { ...worker, role: 'employer', payments: { card: true, live: false, feePercent: 13, cardCheck: 7 } };
  const answer = M.ask('when is my card charged', odd);
  ok(answer.body.includes('13%') && /R\s?7/.test(answer.body), 'the fee and card check in an answer come from live config', answer.body.slice(0, 200));
  ok(!/test mode|testModeNote|real money/i.test(answer.body) && !/\n\s*$/.test(answer.body), 'and never says test mode, even on a test key', answer.body.slice(-120));
  for (const e of KNOWLEDGE) ok(!/test mode|practice run|no real money/i.test(e.body), `"${e.id}" does not say the app is in test mode`);
  const paid = M.ask('how much have I been paid', { ...worker, cardPay: { paid: 350, waiting: 0 } });
  ok(/350/.test(paid.body) && /bank/.test(paid.body), 'card mode: "how much have I been paid" reads the paid total', paid.body);
}

/* Sharing one word with an answer is not understanding the question
   (2026-11-26: "is it safe to swim at Durban beach" got the safety page).
   These must reach the model, which can say they are not about Vuka. */
{
  const notSure = [
    ['is it safe to swim at Durban beach', worker],
    ['how much data do i need to watch netflix', worker],
    ['how do i stay safe from load shedding damaging my fridge', employer],
    ['my boyfriend doesn\'t pay me back', worker],
    ['isonka sixabisa malini eShoprite', { ...worker, lang: 'xh' }],
    ['is dit veilig om by Muizenberg te swem', { ...worker, lang: 'af' }],
  ];
  for (const [q, ctx] of notSure) {
    const r = M.ask(q, ctx);
    ok(!M.sureEnough(r, q, ctx.lang ?? 'en'), `not answered directly: "${q}"`, `${r.kind}:${r.id} ${r.score.toFixed(2)}`);
  }
  const sure = [
    ['how do i withdraw my money', worker],
    ['how much have i earned', worker],
    ['whats my score', worker],
    ['hoe plaas ek \'n werk', { ...employer, lang: 'af' }],
    ['angiyitholanga i-OTP', { ...worker, lang: 'zu' }],
  ];
  for (const [q, ctx] of sure) {
    const r = M.ask(q, ctx);
    ok(M.sureEnough(r, q, ctx.lang ?? 'en'), `still answered directly: "${q}"`, `${r.kind}:${r.id} ${r.score.toFixed(2)}`);
  }
  ok(M.ask('whats my score', worker).id === 'my-score', '"whats my score" reads the person\'s own score');
}

/* ---- 3. Real questions reach the right answer -------------------------- */

const SHOULD_MATCH = [
  // Getting started
  ['how do i sign up', 'how-to-start', worker],
  ['how do i create an account', 'how-to-start', worker],
  ['i did not get my otp', 'otp-problems', worker],
  ['the sms code never arrived', 'otp-problems', worker],
  ['i forgot my password', 'forgot-password', worker],
  ['is vuka free', 'is-it-free', worker],
  ['do i have to pay to use this', 'is-it-free', worker],

  // Finding work
  ['how do i find work', 'find-work', worker],
  ['where are the jobs', 'find-work', worker],
  ['what kind of jobs are there', 'job-types', worker],
  ['what happens after i apply', 'after-i-apply', worker],
  ['why has nobody replied to my application', 'after-i-apply', worker],
  ['why is this job locked', 'formal-jobs-locked', worker],
  ['how do i unlock formal jobs', 'formal-jobs-locked', worker],

  // Record and ladder
  ['what is my record', 'my-record', worker],
  ['how is my score calculated', 'vuka-score', worker],
  ['what is the ladder', 'the-ladder', worker],
  ['what are the tiers', 'the-ladder', worker],
  ['how do i move up a tier', 'move-up-tier', worker],
  ['what is a safety flag', 'safety-flag', worker],
  ['how do i share my cv', 'public-cv', worker],

  /* Found by probing 2026-09-29 — every one of these was answered by the
     WRONG page (delete-account for a money question, the privacy page for
     "secure the pay", scam-warning for "is this real money", total-earned
     for "who made you", formal-jobs-locked for "how do i apply"). */
  ['how do i apply', 'find-work', worker],
  ['good morning msizi how do i apply for a job', 'find-work', worker],
  ['i need a job', 'find-work', worker],
  ['who made you', 'who-is-msizi', worker],
  ['the employer was rude to me', 'report-someone', worker],
  ['i feel unsafe', 'is-it-safe', worker],
  ['what tier am i', 'my-tier', worker],
  ['how do i get more jobs', 'get-more-work', worker],
  ['why am i not getting jobs', 'get-more-work', worker],
  // Escrow, worker side
  ['what does funds secured mean', 'funds-secured', worker],
  ['what does awaiting funds mean', 'funds-secured', worker],
  ['can the employer take the money back', 'funds-secured', worker],
  ['how do i withdraw my money', 'wallet-withdraw', worker],
  ['where is my wallet', 'wallet-withdraw', worker],
  ['how long does withdrawal take', 'wallet-withdraw', worker],
  ['how much is in my wallet', 'my-wallet', worker],
  ['what is my balance', 'my-wallet', worker],
  ['is this real money', 'how-payment-works', worker],
  // Escrow, employer side
  ['how do i fund a job', 'employer-fund-job', employer],
  ['how do i secure the pay', 'employer-fund-job', employer],
  ['why cant i hire', 'employer-fund-job', employer],
  ['why is hire disabled', 'employer-fund-job', employer],
  ['how do i get my money back', 'employer-fund-job', employer],
  ['can i cancel after hiring', 'employer-fund-job', employer],
  ['what happens to my money if i delete the job', 'employer-fund-job', employer],
  ['do i pay the worker directly', 'employer-fund-job', employer],
  ['how do i pay the worker', 'employer-fund-job', employer],

  // Money — the answers that must never be wrong
  ['how do i get paid', 'how-payment-works', worker],
  ['does vuka hold my money', 'how-payment-works', worker],
  ['what is the minimum wage', 'fair-pay', worker],
  ['why does vuka want my bank details', 'banking-details', worker],

  // Safety
  ['is vuka safe', 'is-it-safe', worker],
  ['how do i report someone', 'report-someone', worker],
  ['how do i block someone', 'block-someone', worker],
  ['how do i verify my id', 'id-verification', worker],
  ['what data do you keep about me', 'what-data', worker],
  ['how do i delete my account', 'delete-account', worker],

  // App behaviour
  ['does this work offline', 'works-offline', worker],
  ['how do i install the app', 'install-app', worker],
  ['how do i change the language', 'change-language', worker],
  ['how do i turn on notifications', 'notifications', worker],

  // Msizi itself
  ['who are you', 'who-is-msizi', worker],
  ['can you speak isizulu', 'msizi-languages', worker],

  // Live — about the person asking
  ['what is my score', 'my-score', worker],
  ['what is my tier', 'my-tier', worker],
  ['how many jobs have i done', 'my-jobs', worker],
  ['how much have i earned', 'my-earnings', worker],
  ['what badges do i have', 'my-badges', worker],
  ['am i verified', 'my-verification', worker],

  // Employer
  ['how do i post a job', 'post-a-job', employer],
  ['how do i choose a worker', 'choose-worker', employer],
  ['how do i confirm a job is done', 'employer-confirm', employer],
  ['does vuka take commission', 'employer-cost', employer],

  // The other four languages
  ['hoe kry ek werk', 'find-work', worker],
  ['hoe verander ek die taal', 'change-language', worker],
  ['ngingawuthola kanjani umsebenzi', 'find-work', worker],
];

for (const [question, expected, ctx] of SHOULD_MATCH) {
  const reply = M.ask(question, ctx);
  ok(reply.id === expected,
    `"${question}" → ${expected}`,
    reply.id === null
      ? `missed entirely (best score ${reply.score.toFixed(2)})`
      : `got ${reply.id} (score ${reply.score.toFixed(2)})`);
  if (reply.id === expected) {
    ok(reply.body.trim().length > 0, `"${question}" produces a body`);
  }
}

/* ---- 4. Questions Vuka has no business answering must MISS ------------- */

const SHOULD_MISS = [
  'what is the weather today',
  'who won the soccer last night',
  'how do i cook rice',
  'tell me a joke',
  'what is the capital of france',
  'sell me a car',
  'what is your favourite colour',
];

for (const question of SHOULD_MISS) {
  const reply = M.ask(question, worker);
  ok(reply.kind === 'miss',
    `"${question}" is honestly refused`,
    `answered with ${reply.id} at ${reply.score.toFixed(2)}`);
  ok(reply.suggestions.length > 0, `"${question}" still offers somewhere to go`);
}

/* An empty or nonsense question is a miss, not a crash. */
for (const junk of ['', '   ', '?!?!', '...']) {
  const reply = M.ask(junk, worker);
  ok(reply.kind === 'miss', `"${junk}" is a miss rather than an answer`);
}

/* ---- 5. Live answers survive a brand-new account ----------------------- */

for (const intent of M.LIVE_INTENTS) {
  const reply = M.askById(intent.id, newcomer);
  ok(reply !== null, `${intent.id}: answers for a new account`);
  ok(reply && reply.body.trim().length > 20,
    `${intent.id}: gives a new account a real sentence, not a blank`,
    reply?.body);
  ok(reply && !/NaN|undefined|null/.test(reply.body),
    `${intent.id}: no NaN or undefined leaks into a new account's answer`, reply?.body);
}

/* And for a worker with a record, the figures are actually theirs. */
{
  const score = M.askById('my-score', worker);
  ok(score.body.includes('78'), 'my-score reads the real score back', score.body);
  const earned = M.askById('my-earnings', worker);
  ok(earned.body.includes('2') && /R\s?2/.test(earned.body), 'my-earnings reads the real total back', earned.body);
  const tier = M.askById('my-tier', worker);
  ok(tier.body.includes('Trusted'), 'my-tier names the real tier', tier.body);
  ok(tier.body.includes('3 more'), 'my-tier says what is still missing', tier.body);
}

/* ---- 6. The two roles do not get each other's answers ------------------ */

{
  /* An employer's answer must never outrank a worker's on a worker's phone. */
  const workerAsking = M.ask('how do i get work', worker);
  ok(workerAsking.id !== 'post-a-job', 'a worker asking for work is not told how to post a job', workerAsking.id);

  const employerAsking = M.ask('how do i hire someone', employer);
  ok(employerAsking.id === 'post-a-job' || employerAsking.id === 'choose-worker',
    'an employer asking to hire gets an employer answer', employerAsking.id);

  /* Follow-up chips are never cross-role. */
  for (const role of ['worker', 'employer']) {
    const ctx = role === 'worker' ? worker : employer;
    for (const e of KNOWLEDGE) {
      const reply = M.askById(e.id, ctx);
      if (!reply) continue;
      for (const id of reply.suggestions) {
        const target = KNOWLEDGE.find((k) => k.id === id) ?? M.LIVE_INTENTS.find((l) => l.id === id);
        ok(!target?.role || target.role === role,
          `${role}: "${e.id}" does not suggest the other role's "${id}"`);
      }
    }
  }
}

/* ---- 7. Every written answer is reachable by its own first phrasing ---- */

for (const e of KNOWLEDGE) {
  const ctx = e.role === 'employer' ? employer : worker;
  const reply = M.ask(e.asks[0], ctx);
  ok(reply.id === e.id,
    `"${e.asks[0]}" reaches its own entry (${e.id})`,
    `got ${reply.id} at ${reply.score.toFixed(2)}`);
}

for (const i of M.LIVE_INTENTS) {
  const ctx = i.role === 'employer' ? employer : worker;
  const reply = M.ask(i.asks[0], ctx);
  ok(reply.id === i.id,
    `"${i.asks[0]}" reaches its own live answer (${i.id})`,
    `got ${reply.id} at ${reply.score.toFixed(2)}`);
}

/* ---- Conversation: "hello" must never be "I do not know that one" ----- */

/* Reported from a real phone: the first thing a person typed was "hello" and
   the answer was a refusal. Small talk is its own layer, checked here in all
   five languages, and it must NOT swallow real questions. */
const chatFile = join(outDir, 'chat.mjs');
await build({
  entryPoints: [join(root, 'src', 'lib', 'msiziChat.ts')],
  outfile: chatFile, bundle: true, format: 'esm', platform: 'neutral', target: 'es2022', logLevel: 'silent',
});
const C = await import(pathToFileURL(chatFile).href);

const SMALL_TALK = [
  ['hello', 'greet'], ['Hello!', 'greet'], ['hi msizi', 'greet'], ['Sawubona', 'greet'], ['Molo', 'greet'],
  ['Dumela', 'greet'], ['Hallo', 'greet'], ['howzit', 'greet'], ['good morning', 'greet'],
  ['how are you?', 'howAreYou'], ['unjani', 'howAreYou'], ['hoe gaan dit', 'howAreYou'], ['o kae', 'howAreYou'],
  ['thank you', 'thanks'], ['thanks Msizi!', 'thanks'], ['ngiyabonga', 'thanks'], ['enkosi', 'thanks'],
  ['ke a leboha', 'thanks'], ['dankie', 'thanks'],
  ['bye', 'bye'], ['sala kahle', 'bye'], ['totsiens', 'bye'],
  ['what can you do', 'capabilities'], ['help', 'capabilities'], ['ngisize', 'capabilities'],
  ['are you a robot?', 'areYouAi'], ['who are you', 'whoAreYou'], ['tell me a joke', 'joke'], ['ok', 'ack'],
];
for (const [text, intent] of SMALL_TALK) {
  const r = C.smallTalk(text, 'en', 'Thandeka', 'worker');
  ok(r?.intent === intent, `"${text}" is small talk (${intent})`, `got ${r?.intent ?? 'nothing'}`);
}

/* Replies exist and are filled in every language, with no placeholder left. */
for (const lang of ['en', 'zu', 'xh', 'st', 'af']) {
  for (const [text] of SMALL_TALK) {
    const r = C.smallTalk(text, lang, 'Thandeka', 'worker');
    ok(r && r.body.length > 5 && !/\{\w+\}/.test(r.body), `${lang}: "${text}" has a real reply`, r?.body);
  }
}
ok(C.smallTalk('hello', 'en', 'Thandeka', 'worker').body.includes('Thandeka'), 'a greeting uses the first name');
ok(C.smallTalk('Sawubona', 'en', '', 'worker').body.startsWith('Sawubona!'), 'a greeting is returned in the words it came in');

/* Real questions are NOT small talk. */
for (const q of ['how do i get paid', 'hello how do i get paid', 'thanks but what about my bank details',
  'help me find work', 'is it safe', 'what is my score']) {
  ok(C.smallTalk(q, 'en', '', 'worker') === null, `"${q}" is a question, not small talk`);
}

/* A greeting in front of a question is peeled off and the question answered. */
for (const [q, id] of [['Hi, how do I get paid?', 'how-payment-works'], ['Sawubona Msizi how do I find work', 'find-work'],
  ['hello! what is my score', 'my-score']]) {
  const { rest } = C.peelGreeting(q);
  const reply = M.ask(rest, worker);
  ok(reply.id === id, `"${q}" is answered as "${rest}" (${id})`, `got ${reply.id}`);
}

/* More ways people actually say these. */
for (const [text, intent] of [['ok cool', 'ack'], ['sounds good', 'ack'], ['how are you doing today', 'howAreYou'],
  ['can you repeat that', 'repeat'], ['say that again', 'repeat'], ['phinda', 'repeat'],
  /* The human moments: checking she is there, an apology, a compliment, being
     worn down, "and you?" answered, good night (a goodbye — it ends voice). */
  ['are you there?', 'there'], ['Msizi?', 'there'], ['ukhona', 'there'], ['sorry', 'sorry'], ['uxolo', 'sorry'],
  ['Sorry?', 'repeat'], ["you're so helpful", 'praise'], ['good bot', 'praise'],
  ["I'm tired of looking", 'down'], ['nobody hires me', 'down'], ['ngikhathele', 'down'], ['ek is moeg', 'down'],
  ["I'm good, and you?", 'imWell'], ['ngiyaphila', 'imWell'], ['good night', 'bye'], ['lala kahle', 'bye'],
  ['hi, how are you?', 'howAreYou'], ['hellooo', 'greet'], ['thanks, bye', 'bye'], ['goeiemore', 'greet']]) {
  const r = C.smallTalk(text, 'en', 'Thandeka', 'worker');
  ok(r?.intent === intent, `"${text}" is small talk (${intent})`, `got ${r?.intent ?? 'nothing'}`);
}

/* ...without swallowing the questions that look like them. */
for (const q of ['thanks, how do I get paid', "sorry, how do I get paid", "I can't find work near me",
  'are you there? how do I apply', 'good night shift work']) {
  ok(C.smallTalk(q, 'en', '', 'worker') === null, `"${q}" is a question, not small talk`);
}

/* Every line of every intent, in every language: filled, and whoAreYou still
   ends on the "type or talk" sentence that is cut without voice. Run often
   enough to see each random variant. */
for (const lang of ['en', 'zu', 'xh', 'st', 'af']) {
  for (let i = 0; i < 40; i++) {
    for (const text of ['hello', 'thanks', 'are you there', 'sorry', 'nobody hires me', 'who are you', 'good night', 'ngiyaphila']) {
      const r = C.smallTalk(text, lang, 'Thandeka', 'worker');
      if (!r || r.body.length <= 5 || /\{\w+\}/.test(r.body)) { ok(false, `${lang}: "${text}" has a real reply`, r?.body); break; }
    }
    const talk = { en: 'You can type to me or talk to me.', zu: 'Ungangibhalela noma ukhulume nami.',
      xh: 'Ungandibhalela okanye uthethe nam.', st: 'O ka ngolla kapa wa bua le nna.', af: 'Jy kan vir my tik of met my praat.' }[lang];
    const withVoice = C.smallTalk('who are you', lang, '', 'worker', true).body;
    const without = C.smallTalk('who are you', lang, '', 'worker', false).body;
    if (!withVoice.endsWith(talk) || without.includes(talk) || !/Msizi/.test(without)) {
      ok(false, `${lang}: whoAreYou ends on "type or talk", and only that is dropped without voice`, `${withVoice} | ${without}`); break;
    }
  }
}
ok(C.smallTalk('nobody hires me', 'en', '', 'worker').offerOpeners, 'a discouraged message is offered the openers');
ok(C.smallTalk('Sawubona, unjani?', 'zu', '', 'worker').body.startsWith('Sawubona. '), 'a greeting in front of "how are you" is greeted back');

/* The ledger wallet answer (no Paystack key) reads the person's own figure, and is honest when it
   cannot — loading, unreadable — rather than saying R0. */
{
  const w = (wallet) => M.askById('my-wallet', { ...worker, payments: { ...worker.payments, card: false }, wallet })?.body ?? '';
  ok(/R180/.test(w({ balance: 180, pending: 0, mode: 'test' })), 'the wallet answer reads the balance', w({ balance: 180, pending: 0, mode: 'test' }));
  ok(/secured on jobs/.test(w({ balance: 0, pending: 90, mode: 'test' })), 'and what is secured on jobs in progress');
  ok(!/test mode/.test(w({ balance: 180, pending: 0, mode: 'test' })), 'and never says it is test mode');
  ok(/loading/.test(w(undefined)) && !/R0/.test(w(undefined)), 'while loading it says so, and never invents R0');
  ok(/could not read/.test(w(null)), 'when it cannot be read it says so');
}

/* Units are added by the placeholder. "{autoReleaseHours} hours" printed
   "3 days hours" — on screen and out loud. No filled answer may double one. */
for (const e of KNOWLEDGE) {
  const body = M.askById(e.id, e.role === 'employer' ? employer : worker)?.body ?? '';
  ok(!/\b(days?|hours?) (hours?|days?)\b/.test(body), `${e.id}: no doubled unit ("3 days hours")`, body.match(/.{20}(days?|hours?) (hours?|days?).{10}/)?.[0]);
}

/* Payment is escrow now. No answer may describe the old direct-pay model. */
for (const e of KNOWLEDGE) {
  ok(!/pays? you directly|paid you directly|never handled|does not handle the money|not an escrow/i.test(e.body),
    `${e.id}: does not describe the old "paid directly" model`);
}
for (const i of M.LIVE_INTENTS) {
  const body = M.askById(i.id, worker)?.body ?? '';
  ok(!/paid you directly|never handled/i.test(body), `${i.id}: does not describe the old "paid directly" model`);
}

/* The model fallback is grounded on written answers, never on the record. */
{
  const g = M.groundingFor('does vuka keep my money', worker);
  ok(g.length > 0 && g.length <= 4, 'grounding sends a handful of entries');
  ok(g.every((e) => !/\{\w+\}/.test(e.body)), 'grounding bodies have their figures resolved');
  const titles = new Set(M.LIVE_INTENTS.map((i) => i.title));
  ok(M.groundingFor('what is my score', worker).every((e) => !titles.has(e.title)),
    'a live answer (the person\'s own record) is never sent as grounding');
  ok(M.groundingFor('zzzz qqqq', worker).length > 0, 'a question with nothing near still gets the basics');
}

/* ---- 8. A near guess is not shown as an answer ------------------------- */

/* Each of these got a confident, wrong written answer before 2026-11-25 (the
   car wash got the scam warning). The screen shows a written answer only at
   SURE_SCORE or above and asks the model otherwise, so each must stay below it
   or reach the right entry. */
{
  const sure = (r) => r.kind === 'live' || (r.kind === 'answer' && r.score >= M.SURE_SCORE);
  const notShownWrong = [
    [employer, 'i want someone to wash my car', ['post-a-job']],
    [employer, 'what if the worker doesnt pitch', []],
    [employer, 'the worker did a bad job', []],
    [employer, 'how much must i pay a gardener', ['fair-pay']],
    [worker, 'how do i message an employer', []],
    [worker, 'my phone is old will it work', ['works-offline']],
    [worker, 'how do i change my number', []],
    [worker, 'who made this app', []],
    [worker, 'can i trust this app', ['is-it-safe']],
    [worker, 'is this app free', ['is-it-free']],
    [worker, 'how long until they reply', ['after-i-apply']],
    [worker, 'why cant i see any jobs', []],
  ];
  for (const [ctx, q, rightIds] of notShownWrong) {
    const r = M.ask(q, ctx);
    ok(!sure(r) || rightIds.includes(r.id), `"${q}" is not shown as a sure answer unless it is the right one`, `got ${r.kind} ${r.id} at ${r.score.toFixed(2)}`);
  }
  const shownRight = [
    [worker, 'how do i get paid', 'how-payment-works'],
    [worker, 'i forgot my password', 'forgot-password'],
    [worker, 'how do i become trusted', 'the-ladder'],
    [worker, 'i need a job please help', 'find-work'],
    [employer, 'how do i post a job', 'post-a-job'],
    [{ ...worker, lang: 'zu' }, 'ngingawuthola kanjani umsebenzi', 'find-work'],
  ];
  for (const [ctx, q, id] of shownRight) {
    const r = M.ask(q, ctx);
    ok(sure(r) && r.id === id, `"${q}" is answered from ${id} without the model`, `got ${r.kind} ${r.id} at ${r.score.toFixed(2)}`);
  }
}

/* ---- done -------------------------------------------------------------- */

rmSync(outDir, { recursive: true, force: true });

console.log(`\n${checks - failures}/${checks} checks passed\n`);
if (failures > 0) {
  console.error(`Msizi: ${failures} failure${failures === 1 ? '' : 's'}.\n`);
  process.exit(1);
}
