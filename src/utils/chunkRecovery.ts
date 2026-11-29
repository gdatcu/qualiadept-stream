import React, { lazy } from 'react';

const CHUNK_RELOAD_TS_KEY = 'qualiadept_chunk_reload_ts';
const RELOAD_COOLDOWN_MS = 20_000;

export function isChunkLoadError(error: unknown): boolean {
  const msg =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === 'string'
      ? error
      : '';
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS|ChunkLoadError/i.test(
    msg
  );
}

export async function purgeStaleServiceWorkersAndReload(force = false): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (!force) {
    if (navigator.onLine === false) return false;
    try {
      const prev = Number(sessionStorage.getItem(CHUNK_RELOAD_TS_KEY) || '0');
      if (prev > 0 && Date.now() - prev < RELOAD_COOLDOWN_MS) {
        return false;
      }
      sessionStorage.setItem(CHUNK_RELOAD_TS_KEY, String(Date.now()));
    } catch {
      return false;
    }
  }

  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister().catch(() => false)));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => /workbox|vite-pwa|precache/i.test(k))
          .map((k) => caches.delete(k).catch(() => false))
      );
    }
  } catch {
    // Ignore SW/cache cleanup errors and still reload
  }

  window.location.reload();
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends React.ComponentType<any>>(
  importer: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      return await importer();
    } catch (firstErr) {
      // Retry once after 450ms in case of a brief Wi-Fi / 4G packet drop
      await new Promise((r) => window.setTimeout(r, 450));
      try {
        return await importer();
      } catch (secondErr) {
        if (isChunkLoadError(secondErr)) {
          const reloading = await purgeStaleServiceWorkersAndReload(false);
          if (reloading) {
            // Keep Suspense spinner visible while browser reloads fresh bundle
            return await new Promise<{ default: T }>(() => {});
          }
        }
        throw secondErr ?? firstErr;
      }
    }
  });
}
