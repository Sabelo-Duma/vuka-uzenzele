/* The worker thread for mp3.mjs: WAV bytes in, MP3 bytes out, one at a time.

   Deliberately slow. Render's free server has a tenth of a CPU, shared by
   this thread and the one answering requests, so an encode at full speed
   made Msizi's other requests wait: pauses between sentences, slow answers
   (reported 2026-12-01). Nobody waits for an encode, so it works in short
   bursts and rests five times as long after each one, leaving most of the
   CPU to the requests. */
import { parentPort } from 'node:worker_threads';
import { Mp3Encoder } from '@breezystack/lamejs';
import { decodeWav } from './mp3.mjs';

const CHUNK = 1152 * 4;
const REST = Number(process.env.VUKA_MP3_REST || 5);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function encode(wav, kbps) {
  const { rate, samples } = decodeWav(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength));
  if (samples.length === 0) throw new Error('wav: no samples');
  const enc = new Mp3Encoder(1, rate, kbps);
  const parts = [];
  for (let i = 0; i < samples.length; i += CHUNK) {
    const t = performance.now();
    parts.push(enc.encodeBuffer(samples.subarray(i, i + CHUNK)));
    if (REST > 0) await pause(Math.max(1, (performance.now() - t) * REST));
  }
  parts.push(enc.flush());
  /* Its own ArrayBuffer (not Node's shared Buffer pool), so it can be handed over. */
  const mp3 = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { mp3.set(p, at); at += p.length; }
  return mp3;
}

/* One at a time: a message that arrives mid-encode waits its turn. */
let queue = Promise.resolve();
parentPort.on('message', ({ id, wav, kbps }) => {
  queue = queue.then(async () => {
    try {
      const mp3 = await encode(wav, kbps);
      parentPort.postMessage({ id, mp3 }, [mp3.buffer]);
    } catch (e) {
      parentPort.postMessage({ id, error: String((e && e.message) || e) });
    }
  });
});
