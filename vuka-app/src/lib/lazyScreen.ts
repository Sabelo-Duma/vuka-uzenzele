/* ============================================================
   Loading a screen that ships as its own file (Msizi), safely across deploys.

   The problem (2026-11-29, "Msizi says the page couldn't load"): a phone
   that had Vuka open before a deploy still runs the old build, which asks for
   the old Msizi file. A deploy removes it. The old fix reloaded once, but:
     - the reload was served by the OLD service worker, i.e. the old build
       again, which failed again; and
     - its "already reloaded" flag was never cleared, so any later deploy in
       the same session went straight to the error screen.

   Now:
     1. The file is fetched quietly soon after the app opens (`prefetch`), so
        a running session already holds it before any deploy can remove it.
     2. If it still fails, the service worker is told to update first and the
        page reloads only once the new build is in charge (or after 5 s).
     3. At most one such reload a minute, by timestamp, so offline cannot loop,
        and a later deploy in the same session still gets its reload.
   ============================================================ */

const KEY = 'vuka-chunk-reload-at';
/** The screen to reopen after that reload, so the tap is not lost. */
const RESUME = 'vuka-resume-screen';

/** Read once after boot: the screen the person was opening when the reload happened. */
export function takeResumeScreen(): string | null {
  try {
    const s = sessionStorage.getItem(RESUME);
    sessionStorage.removeItem(RESUME);
    return s;
  } catch { return null; }
}
const MIN_GAP_MS = 60_000;

export function isChunkError(e: unknown): boolean {
  const m = String((e as Error)?.message ?? e);
  return /dynamically imported module|Importing a module script failed|error loading dynamically|ChunkLoadError|Failed to fetch|MIME type|Loading chunk/i.test(m);
}

/** Update the service worker, then reload into the new build. */
export async function reloadIntoNewBuild(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) {
      const switched = new Promise<void>((resolve) => {
        navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true });
        window.setTimeout(resolve, 5000);
      });
      await reg.update().catch(() => {});
      if (reg.waiting || reg.installing) await switched;
    }
  } catch { /* no service worker: a plain reload fetches the new build */ }
  window.location.reload();
}

/** Wrap a dynamic import so a missing file recovers instead of erroring. */
export function loadScreen<T>(importer: () => Promise<T>, screen?: string): () => Promise<T> {
  return () => importer().catch(async (e) => {
    if (!isChunkError(e)) throw e;
    let last = 0;
    try { last = Number(localStorage.getItem(KEY) || 0); } catch { /* no storage */ }
    if (Date.now() - last < MIN_GAP_MS) throw e;
    try {
      localStorage.setItem(KEY, String(Date.now()));
      if (screen) sessionStorage.setItem(RESUME, screen);
    } catch { /* no storage */ }
    await reloadIntoNewBuild();
    return new Promise<never>(() => {});
  });
}
