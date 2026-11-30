import { Preferences } from '@capacitor/preferences';

const IDB_NAME = 'qualiadept_auth_vault_v1';
const IDB_STORE = 'kv';
const IDB_VERSION = 1;

let idbPromise: Promise<IDBDatabase | null> | null = null;
let persistenceRequested = false;

function isNativeCapacitor(): boolean {
  try {
    const win = window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean };
    };
    return Boolean(win.Capacitor?.isNativePlatform?.());
  } catch {
    return false;
  }
}

function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (idbPromise) return idbPromise;

  idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

async function idbGet(key: string): Promise<string | null> {
  const db = await openVaultDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSet(key: string, value: string): Promise<void> {
  const db = await openVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbRemove(key: string): Promise<void> {
  const db = await openVaultDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

function safeLocalGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function safeLocalRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Requests persistent browser storage for Web & PWA so Android Chrome / iOS / desktop
 * browsers will not evict saved auth tokens or offline downloads under storage pressure.
 */
export async function requestPersistentBrowserStorage(): Promise<void> {
  if (persistenceRequested || typeof navigator === 'undefined') return;
  persistenceRequested = true;
  if (isNativeCapacitor()) return;
  try {
    if (typeof navigator.storage?.persisted === 'function') {
      const already = await navigator.storage.persisted();
      if (already) return;
    }
    if (typeof navigator.storage?.persist === 'function') {
      await navigator.storage.persist();
    }
  } catch {
    // Ignore unsupported StorageManager environments (e.g. Tizen TV)
  }
}

/**
 * Synchronously reads from localStorage for instant zero-flicker startup,
 * while durable hydration runs asynchronously via hydrateKeysFromVault().
 */
export function persistentGetSync(key: string): string | null {
  return safeLocalGet(key);
}

/**
 * Writes immediately to localStorage AND mirrors asynchronously to:
 * 1. @capacitor/preferences (Android native SharedPreferences in APK, CapacitorStorage on Web)
 * 2. IndexedDB (durable browser/PWA storage resistant to localStorage sweeps)
 */
export function persistentSet(key: string, value: string): void {
  safeLocalSet(key, value);
  void Preferences.set({ key, value }).catch(() => {});
  void idbSet(key, value).catch(() => {});
}

/**
 * Removes a key across localStorage, @capacitor/preferences, and IndexedDB.
 */
export function persistentRemove(key: string): void {
  safeLocalRemove(key);
  void Preferences.remove({ key }).catch(() => {});
  void idbRemove(key).catch(() => {});
}

/**
 * Reads a key across localStorage -> @capacitor/preferences -> IndexedDB,
 * healing/backfilling any storage layer that lost its copy (e.g. after APK upgrade
 * or WebView/PWA cache cleanup).
 */
export async function hydratePersistentKey(key: string): Promise<string | null> {
  const localVal = safeLocalGet(key);

  let prefVal: string | null = null;
  try {
    const res = await Preferences.get({ key });
    prefVal = typeof res.value === 'string' && res.value.length > 0 ? res.value : null;
  } catch {
    prefVal = null;
  }

  let idbVal: string | null = null;
  try {
    const raw = await idbGet(key);
    idbVal = typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch {
    idbVal = null;
  }

  // On native Android APK, Preferences (SharedPreferences) is the authoritative durable store;
  // on Web/PWA, localStorage or IndexedDB may hold the newest state if updated in another tab.
  const authoritative = isNativeCapacitor()
    ? prefVal || localVal || idbVal
    : localVal || prefVal || idbVal;

  if (!authoritative) return null;

  if (localVal !== authoritative) {
    safeLocalSet(key, authoritative);
  }
  if (prefVal !== authoritative) {
    void Preferences.set({ key, value: authoritative }).catch(() => {});
  }
  if (idbVal !== authoritative) {
    void idbSet(key, authoritative).catch(() => {});
  }

  return authoritative;
}
