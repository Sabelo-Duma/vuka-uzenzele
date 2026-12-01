/* The worker thread for mp3.mjs: WAV bytes in, MP3 bytes out, one at a time. */
import { parentPort } from 'node:worker_threads';
import { Mp3Encoder } from '@breezystack/lamejs';
import { decodeWav } from './mp3.mjs';

const CHUNK = 1152 * 16;

parentPort.on('message', ({ id, wav, kbps }) => {
  try {
    const { rate, samples } = decodeWav(Buffer.from(wav.buffer, wav.byteOffset, wav.byteLength));
    if (samples.length === 0) throw new Error('wav: no samples');
    const enc = new Mp3Encoder(1, rate, kbps);
    const parts = [];
    for (let i = 0; i < samples.length; i += CHUNK) parts.push(enc.encodeBuffer(samples.subarray(i, i + CHUNK)));
    parts.push(enc.flush());
    /* Its own ArrayBuffer (not Node's shared Buffer pool), so it can be handed over. */
    const mp3 = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { mp3.set(p, at); at += p.length; }
    parentPort.postMessage({ id, mp3 }, [mp3.buffer]);
  } catch (e) {
    parentPort.postMessage({ id, error: String((e && e.message) || e) });
  }
});
