/* ============================================================
   Msizi's voice clips, made small enough to send.

   Groq's Orpheus voice only answers in WAV, which is uncompressed: about
   48 KB for every second of speech, so a 12-second answer is over half a
   megabyte. Msizi's voice opened to everyone on 2026-11-29, and the next day
   Render suspended the site for using its free 5 GB of monthly bandwidth.

   MP3 at 32 kbps is about 4 KB a second, twelve times smaller, plays on every
   phone, and still sounds clear for one voice speaking.

   Encoding is ordinary JavaScript and takes a noticeable moment on Render's
   small free server, so:
     - it runs in a worker thread, so the server keeps answering everyone else;
     - it is never on the path of a request (voice.mjs serves the WAV it has,
       and the next person asking for that clip gets the MP3);
     - one clip at a time, with a short queue, so a burst cannot pile up work.
   ============================================================ */

import { Worker } from 'node:worker_threads';

export const MP3_KBPS = 32;
const MAX_QUEUE = 20;

/** Is this buffer a WAV file (RIFF....WAVE)? */
export function isWav(buf) {
  return !!buf && buf.length >= 12
    && buf.toString('latin1', 0, 4) === 'RIFF'
    && buf.toString('latin1', 8, 12) === 'WAVE';
}

/** The type to send a stored clip with. */
export function audioType(buf) {
  return isWav(buf) ? 'audio/wav' : 'audio/mpeg';
}

/**
 * Read a WAV into mono 16-bit samples. Handles 16-bit PCM and 32-bit float,
 * mono or stereo, and the "size unknown" headers streaming encoders write.
 * Throws on anything else, and the clip simply stays a WAV.
 */
export function decodeWav(buf) {
  if (!isWav(buf)) throw new Error('not a wav');
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    let size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'data' && (size === 0 || size === 0xffffffff || body + size > buf.length)) size = buf.length - body;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        rate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
      if (fmt.format === 0xfffe && size >= 26) fmt.format = buf.readUInt16LE(body + 24); // WAVE_FORMAT_EXTENSIBLE
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
      break;
    }
    pos = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('wav: no fmt or data');
  const { format, channels, rate, bits } = fmt;
  if (channels < 1 || channels > 2) throw new Error(`wav: ${channels} channels`);
  const float = format === 3 && bits === 32;
  if (!(format === 1 && bits === 16) && !float) throw new Error(`wav: format ${format}/${bits}`);
  const frameBytes = (bits / 8) * channels;
  const frames = Math.floor(data.length / frameBytes);
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      const at = i * frameBytes + c * (bits / 8);
      sum += float ? Math.max(-1, Math.min(1, data.readFloatLE(at))) * 32767 : data.readInt16LE(at);
    }
    out[i] = Math.round(sum / channels);
  }
  return { rate, samples: out };
}

/* ---- the worker -------------------------------------------------------- */

let worker = null;
let nextId = 1;
const waiting = new Map();
let busy = 0;

function failAll(err) {
  for (const { reject } of waiting.values()) reject(err);
  waiting.clear();
  busy = 0;
  worker = null;
}

function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./mp3-worker.mjs', import.meta.url));
  worker.unref();
  worker.on('message', ({ id, mp3, error }) => {
    const w = waiting.get(id);
    if (!w) return;
    waiting.delete(id);
    busy -= 1;
    if (error) w.reject(new Error(error));
    else w.resolve(Buffer.from(mp3));
  });
  worker.on('error', (e) => failAll(e));
  worker.on('exit', () => failAll(new Error('mp3 worker stopped')));
  return worker;
}

/**
 * WAV in, MP3 out, in the worker thread. Rejects when the queue is full or
 * the WAV is one it cannot read; the caller keeps the WAV.
 */
export function encodeMp3(wav) {
  if (busy >= MAX_QUEUE) return Promise.reject(new Error('mp3 queue full'));
  const w = getWorker();
  const id = nextId++;
  busy += 1;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    const copy = new Uint8Array(wav); // the worker gets its own bytes
    w.postMessage({ id, wav: copy, kbps: MP3_KBPS }, [copy.buffer]);
  });
}
