import { DEMO_EPISODES, DEMO_ITEMS, DEMO_SEASONS } from '../data/demoCatalog';
import {
  QUALITY_OPTIONS,
  type ActiveStreamSession,
  type AudioTrack,
  type AuthSession,
  type ChapterItem,
  type FamilyUser,
  type LibraryView,
  type MediaItem,
  type MediaItemDetails,
  type ParentalTier,
  type PersonCredit,
  type PlaybackInfo,
  type PublicUserProfile,
  type QualityPreset,
  type RemoteTrailer,
  type SeasonItem,
  type StreamPlayMethod,
  type SubtitleTrack,
} from '../types/media';
import { getAcceptLanguageHeader, getAppLanguage } from '../i18n';
import {
  canMsePlayHevc,
  formatResolutionBadge,
  getDirectPlayVideoCodecs,
} from '../utils/network';
import {
  isRomanianTrack,
  loadSubtitlePreferences,
  pickPreferredSubtitleTrack,
  prefetchSubtitleCues,
} from '../utils/subtitles';

import { buildJellyfinImageUrl } from '../utils/images';
import { parseMediaSegments, type MediaSegment } from '../utils/mediaSegments';
import { authHeaderFor, stripUrlToken, withUrlToken } from '../utils/streamAuth';
import { isTizenTv } from '../utils/tvNavigation';
import { APP_VERSION_NAME, isCapacitorNativeApp } from './appUpdate';
import {
  hydratePersistentKey,
  persistentGetSync,
  persistentRemove,
  persistentSet,
  requestPersistentBrowserStorage,
} from './persistentStorage';

const SESSION_STORAGE_KEY = 'qualiadept_stream_session_v1';
const SAVED_PROFILES_KEY = 'qualiadept_stream_profiles_v1';
// v4: image URLs no longer carry the access token (and use cacheable tag= WebP URLs), so cached
// v3 libraries that still hold token-bearing URLs are dropped on first read.
const LIBRARY_CACHE_PREFIX = 'qualiadept_library_cache_v4_';
const LEGACY_LIBRARY_CACHE_PREFIXES = ['qualiadept_library_cache_v3_'];
const DEVICE_ID_KEY = 'qualiadept_stream_device_id';
const DEMO_FAVORITES_KEY = 'qualiadept_demo_favorites';

type SessionListener = (session: AuthSession) => void;
const sessionUpdateListeners = new Set<SessionListener>();
const capabilityReportedTokens = new Map<string, number>();

export function subscribeSessionUpdates(listener: SessionListener): () => void {
  sessionUpdateListeners.add(listener);
  return () => {
    sessionUpdateListeners.delete(listener);
  };
}

function notifySessionUpdated(session: AuthSession): void {
  sessionUpdateListeners.forEach((fn) => {
    try {
      fn(session);
    } catch {
      // Ignore listener errors
    }
  });
}

export class SessionExpiredError extends Error {
  constructor(message = 'Your session expired. Please sign in again.') {
    super(message);
    this.name = 'SessionExpiredError';
  }
}

/**
 * Resilient fetch with an AbortController timeout (safe on all Android WebViews)
 * and automatic 2x progressive retry on Wi-Fi/4G handoffs or transient 502/503/504 errors.
 */
async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  options: { timeoutMs?: number; retries?: number } = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 14_000;
  const maxRetries = options.retries ?? 2;
  const mergedHeaders: Record<string, string> = {
    'Accept-Language': getAcceptLanguageHeader(),
    ...((init.headers as Record<string, string> | undefined) || {}),
  };

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, headers: mergedHeaders, signal: controller.signal });
      window.clearTimeout(timer);
      if (attempt < maxRetries && (res.status === 502 || res.status === 503 || res.status === 504)) {
        await new Promise((r) => window.setTimeout(r, 900 * (attempt + 1)));
        continue;
      }
      return res;
    } catch (err) {
      window.clearTimeout(timer);
      lastError = err;
      if (attempt < maxRetries) {
        await new Promise((r) => window.setTimeout(r, 900 * (attempt + 1)));
        continue;
      }
    }
  }
  const isRo = getAppLanguage() === 'ro';
  if (lastError instanceof DOMException && lastError.name === 'AbortError') {
    throw new Error(
      isRo
        ? 'Conexiunea a expirat pe această rețea. Verifică semnalul și apasă Reîncearcă.'
        : 'Request timed out on this connection. Check signal and tap Retry.'
    );
  }
  const rawMsg = lastError instanceof Error ? lastError.message : '';
  if (!rawMsg || /failed to fetch|networkerror|load failed/i.test(rawMsg)) {
    throw new Error(
      isRo
        ? 'Serverul media nu răspunde momentan sau se reîncarcă. Apasă Reîncearcă în câteva secunde.'
        : 'Could not reach the media server right now. Tap Retry in a few seconds.'
    );
  }
  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

export function loadCachedLibrary(
  userId: string
): { items: MediaItem[]; resumeItems: MediaItem[] } | null {
  try {
    for (const legacy of LEGACY_LIBRARY_CACHE_PREFIXES) {
      localStorage.removeItem(`${legacy}${userId}`);
    }
    const raw = localStorage.getItem(`${LIBRARY_CACHE_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      items?: MediaItem[];
      resumeItems?: MediaItem[];
      ts?: number;
    };
    if (!Array.isArray(parsed.items) || parsed.items.length === 0) return null;
    return {
      items: parsed.items,
      resumeItems: Array.isArray(parsed.resumeItems) ? parsed.resumeItems : [],
    };
  } catch {
    return null;
  }
}

export function saveCachedLibrary(
  userId: string,
  items: MediaItem[],
  resumeItems: MediaItem[]
): void {
  try {
    localStorage.setItem(
      `${LIBRARY_CACHE_PREFIX}${userId}`,
      JSON.stringify({
        items: items.slice(0, 250),
        resumeItems: resumeItems.slice(0, 20),
        ts: Date.now(),
      })
    );
  } catch {
    // Ignore quota errors on tight storage devices
  }
}

export function clearCachedLibrary(userId: string): void {
  try {
    localStorage.removeItem(`${LIBRARY_CACHE_PREFIX}${userId}`);
  } catch {
    // Ignore storage errors
  }
}

function getClientDeviceLabel(): string {
  if (typeof window === 'undefined') return 'Web Browser';
  if (isCapacitorNativeApp()) return 'Android App';
  if (isTizenTv()) return 'Samsung Smart TV';
  const nav = window.navigator as Navigator & { standalone?: boolean };
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches || nav.standalone === true;
  if (isStandalone) {
    return /android|iphone|ipad|ipod/i.test(nav.userAgent || '') ? 'PWA Mobile' : 'PWA Desktop';
  }
  return /android|iphone|ipad|ipod/i.test(nav.userAgent || '') ? 'Mobile Browser' : 'Web Browser';
}

export function getDeviceId(): string {
  let id = persistentGetSync(DEVICE_ID_KEY);
  if (!id) {
    const prefix = isCapacitorNativeApp() ? 'cap' : isTizenTv() ? 'tv' : 'web';
    const uuid =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
    id = `${prefix}-${uuid}`;
    persistentSet(DEVICE_ID_KEY, id);
  }
  return id;
}

export function buildAuthHeader(token?: string): string {
  const safeVersion = APP_VERSION_NAME || '1.0.0';
  const base = `MediaBrowser Client="QualiadeptStream", Device="${getClientDeviceLabel()}", DeviceId="${getDeviceId()}", Version="${safeVersion}"`;
  return token ? `${base}, Token="${token}"` : base;
}

export function normalizeServerUrl(url: string): string {
  let clean = url.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(clean)) {
    clean = `https://${clean}`;
  }
  return clean;
}

export function loadSavedProfiles(): AuthSession[] {
  try {
    const raw = persistentGetSync(SAVED_PROFILES_KEY);
    const list = raw ? (JSON.parse(raw) as AuthSession[]) : [];
    // Security: NEVER keep administrator, hidden, or unverified legacy tokens in the
    // 1-tap device switcher vault. Only explicitly non-hidden (isHidden === false)
    // non-admin family profiles may be remembered on shared devices.
    const safeNonAdmin = list.filter(
      (p) =>
        !p.isDemo &&
        !p.isAdmin &&
        p.isHidden === false &&
        Boolean(p.accessToken) &&
        Boolean(p.userId)
    );
    if (safeNonAdmin.length !== list.length) {
      persistentSet(SAVED_PROFILES_KEY, JSON.stringify(safeNonAdmin));
    }
    const current = loadSavedSession();
    if (
      current &&
      !current.isDemo &&
      !current.isAdmin &&
      current.isHidden === false &&
      !safeNonAdmin.some((p) => p.userId === current.userId)
    ) {
      const merged = [current, ...safeNonAdmin];
      persistentSet(SAVED_PROFILES_KEY, JSON.stringify(merged));
      return merged;
    }
    return safeNonAdmin;
  } catch {
    return [];
  }
}

export function upsertSavedProfile(session: AuthSession): void {
  if (session.isDemo) return;
  try {
    const existing = loadSavedProfiles().filter((p) => p.userId !== session.userId);
    // Never cache administrator, hidden, or unverified sessions in the 1-tap switcher
    if (session.isAdmin || session.isHidden !== false) {
      persistentSet(SAVED_PROFILES_KEY, JSON.stringify(existing));
      return;
    }
    persistentSet(SAVED_PROFILES_KEY, JSON.stringify([session, ...existing]));
  } catch {
    // Ignore storage errors
  }
}

export function pruneHiddenSavedProfiles(
  serverUrl: string,
  publicUserIds: Set<string>
): AuthSession[] {
  try {
    if (publicUserIds.size === 0) {
      return loadSavedProfiles();
    }
    const cleanUrl = normalizeServerUrl(serverUrl);
    const existing = loadSavedProfiles();
    const kept: AuthSession[] = [];
    for (const profile of existing) {
      const sameServer = normalizeServerUrl(profile.serverUrl) === cleanUrl;
      if (sameServer && !publicUserIds.has(profile.userId)) {
        clearCachedLibrary(profile.userId);
        continue;
      }
      kept.push(profile);
    }
    if (kept.length !== existing.length) {
      persistentSet(SAVED_PROFILES_KEY, JSON.stringify(kept));
    }
    return kept;
  } catch {
    return [];
  }
}

export function removeSavedProfile(userId: string): void {
  try {
    const remaining = loadSavedProfiles().filter((p) => p.userId !== userId);
    persistentSet(SAVED_PROFILES_KEY, JSON.stringify(remaining));
  } catch {
    // Ignore storage errors
  }
}

export function loadSavedSession(): AuthSession | null {
  try {
    const localRaw = persistentGetSync(SESSION_STORAGE_KEY);
    if (localRaw) return JSON.parse(localRaw) as AuthSession;
  } catch {
    // Ignore storage parse errors
  }
  try {
    const legacySessionRaw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (legacySessionRaw) {
      const parsed = JSON.parse(legacySessionRaw) as AuthSession;
      persistentSet(SESSION_STORAGE_KEY, legacySessionRaw);
      sessionStorage.removeItem(SESSION_STORAGE_KEY);
      return parsed;
    }
  } catch {
    // Ignore sessionStorage errors
  }
  return null;
}

export function saveSession(session: AuthSession): void {
  // Always persist the active user's session across closing tabs/browsers/PWAs/APKs
  // until explicit Sign Out (even for hidden/admin accounts), while keeping the 1-tap
  // "Who's Watching?" switcher vault restricted to non-admin, non-hidden profiles.
  persistentSet(SESSION_STORAGE_KEY, JSON.stringify(session));
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  if (!session.isDemo) {
    void requestPersistentBrowserStorage();
    upsertSavedProfile(session);
  }
}

export function clearSession(): void {
  persistentRemove(SESSION_STORAGE_KEY);
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Hydrates DeviceId, active session, and saved profiles from @capacitor/preferences
 * (Android SharedPreferences) and IndexedDB (Web/PWA) into localStorage, and backfills
 * older localStorage-only logins so users never lose their session across updates.
 */
export async function hydratePersistentAuthStorage(): Promise<{
  session: AuthSession | null;
  profiles: AuthSession[];
}> {
  await Promise.all([
    hydratePersistentKey(DEVICE_ID_KEY),
    hydratePersistentKey(SESSION_STORAGE_KEY),
    hydratePersistentKey(SAVED_PROFILES_KEY),
  ]);
  void requestPersistentBrowserStorage();
  const session = loadSavedSession();
  const profiles = loadSavedProfiles();
  return { session, profiles };
}

export function createDemoSession(): AuthSession {
  const session: AuthSession = {
    serverUrl: 'https://media.qualiadept.eu',
    accessToken: 'demo-token',
    userId: 'demo-user',
    username: 'Guest Preview',
    isDemo: true,
    isAdmin: false,
  };
  saveSession(session);
  return session;
}

export async function authenticateJellyfin(
  serverUrl: string,
  username: string,
  password: string
): Promise<AuthSession> {
  const cleanUrl = normalizeServerUrl(serverUrl);
  const res = await fetchWithRetry(
    `${cleanUrl}/Users/AuthenticateByName`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: buildAuthHeader(),
      },
      body: JSON.stringify({
        Username: username.trim(),
        Pw: password,
      }),
    },
    { timeoutMs: 12_000, retries: 1 }
  );

  if (!res.ok) {
    if (res.status === 401) {
      throw new Error('Invalid username or password.');
    }
    if (res.status === 403) {
      throw new Error(
        'Access denied (HTTP 403). Make sure this account is active and has Remote Access enabled.'
      );
    }
    if (res.status >= 500) {
      throw new Error(
        `Media server error (HTTP ${res.status}). Jellyfin may be restarting or out of cache space — wait 30s and retry.`
      );
    }
    throw new Error(`Could not connect to ${cleanUrl} (HTTP ${res.status}).`);
  }

  const data = await res.json();
  const now = Date.now();
  const session: AuthSession = {
    serverUrl: cleanUrl,
    accessToken: data.AccessToken,
    userId: data.User.Id,
    username: data.User.Name,
    isDemo: false,
    isAdmin: Boolean(data.User?.Policy?.IsAdministrator),
    isHidden: Boolean(data.User?.Policy?.IsHidden),
    signedInAt: now,
    lastVerifiedAt: now,
  };
  saveSession(session);
  void reportClientCapabilities(session);
  return session;
}

/**
 * Reports client capabilities to Jellyfin (throttled per device/token) so Jellyfin
 * tracks this persistent DeviceId cleanly and keeps the device session active.
 */
export async function reportClientCapabilities(session: AuthSession): Promise<void> {
  if (session.isDemo || !session.accessToken) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const cacheKey = `${session.userId}:${session.accessToken}`;
  const lastTs = capabilityReportedTokens.get(cacheKey) || 0;
  if (Date.now() - lastTs < 10 * 60_000) return;
  capabilityReportedTokens.set(cacheKey, Date.now());
  try {
    await fetch(`${session.serverUrl}/Sessions/Capabilities/Full`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: buildAuthHeader(session.accessToken),
      },
      body: JSON.stringify({
        PlayableMediaTypes: ['Video'],
        SupportedCommands: [],
        SupportsMediaControl: false,
        SupportsPersistentIdentifier: true,
      }),
    });
  } catch {
    // Non-blocking capability heartbeat
  }
}

export type SessionVerificationResult = {
  status: 'valid' | 'unreachable' | 'unauthorized';
  session: AuthSession;
  silentReauth?: boolean;
};

/**
 * Verifies the stored Jellyfin token against /Users/Me without ever logging the user out
 * on offline state, network drops, timeouts, or 5xx server restarts.
 * If Jellyfin confirms 401 twice AND the user profile has no password, silently re-mints
 * a fresh AccessToken transparently.
 */
export async function verifyAndRefreshSession(
  session: AuthSession
): Promise<SessionVerificationResult> {
  if (session.isDemo) return { status: 'valid', session };
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { status: 'unreachable', session };
  }

  const probeMe = async (): Promise<Response> =>
    fetchWithRetry(
      `${session.serverUrl}/Users/Me`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
        cache: 'no-store',
      },
      { timeoutMs: 10_000, retries: 1 }
    );

  try {
    let res = await probeMe();
    if (res.status === 401) {
      // Double-check after a short pause so a proxy/container reload never causes a false logout
      await new Promise((r) => window.setTimeout(r, 400));
      res = await probeMe();
    }

    if (res.ok) {
      const data = await res.json();
      const now = Date.now();
      const updated: AuthSession = {
        ...session,
        username: data.Name || session.username,
        isAdmin: Boolean(data.Policy?.IsAdministrator),
        isHidden: Boolean(data.Policy?.IsHidden),
        signedInAt: session.signedInAt || now,
        lastVerifiedAt: now,
      };
      saveSession(updated);
      void reportClientCapabilities(updated);
      return { status: 'valid', session: updated };
    }

    if (res.status === 401) {
      // If this profile has no password on Jellyfin, silently re-authenticate and reuse!
      const publicList = await fetchPublicUsers(session.serverUrl);
      const matchingPub = publicList?.find((u) => u.id === session.userId);
      if (matchingPub && !matchingPub.hasPassword) {
        try {
          const fresh = await authenticateJellyfin(session.serverUrl, matchingPub.name, '');
          notifySessionUpdated(fresh);
          return { status: 'valid', session: fresh, silentReauth: true };
        } catch {
          // Fall through to unauthorized if silent re-auth fails
        }
      }
      return { status: 'unauthorized', session };
    }

    return { status: 'unreachable', session };
  } catch {
    return { status: 'unreachable', session };
  }
}

/**
 * Handles a 401 received from a data endpoint safely: verifies with /Users/Me (and
 * silently re-authenticates if possible) before ever declaring the session expired.
 */
async function resolveAuthFailure(
  session: AuthSession
): Promise<{ retry: true; session: AuthSession } | { retry: false }> {
  const check = await verifyAndRefreshSession(session);
  if (check.status === 'valid') {
    if (check.session.accessToken !== session.accessToken) {
      notifySessionUpdated(check.session);
    }
    return { retry: true, session: check.session };
  }
  if (check.status === 'unreachable') {
    const isRo = getAppLanguage() === 'ro';
    throw new Error(
      isRo
        ? 'Serverul media nu răspunde momentan. Sesiunea ta a rămas salvată — apasă Reîncearcă.'
        : 'Media server is temporarily unreachable. Your login is still saved — tap Retry.'
    );
  }
  return { retry: false };
}

/**
 * Explicitly revokes the current token on Jellyfin ONLY when the user triggers Sign Out.
 */
export async function revokeServerSession(session: AuthSession): Promise<void> {
  if (session.isDemo || !session.accessToken) return;
  capabilityReportedTokens.delete(`${session.userId}:${session.accessToken}`);
  try {
    await fetch(`${session.serverUrl}/Sessions/Logout`, {
      method: 'POST',
      keepalive: true,
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    });
  } catch {
    // Non-blocking: local logout still completes immediately even if offline
  }
}

/**
 * Refreshes user metadata (including IsAdministrator and IsHidden) and verifies
 * session health from Jellyfin so privileges and tokens stay synced.
 */
export async function refreshSessionProfile(session: AuthSession): Promise<AuthSession> {
  const result = await verifyAndRefreshSession(session);
  return result.session;
}

export async function fetchPublicUsers(serverUrl: string): Promise<PublicUserProfile[] | null> {
  try {
    const cleanUrl = normalizeServerUrl(serverUrl);
    const res = await fetchWithRetry(
      `${cleanUrl}/Users/Public`,
      { cache: 'no-store' },
      { timeoutMs: 10_000, retries: 1 }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as Array<{
      Id: string;
      Name: string;
      HasPassword?: boolean;
      PrimaryImageTag?: string;
    }>;
    if (!Array.isArray(data)) return null;
    return data.map((u) => ({
      id: u.Id,
      name: u.Name,
      hasPassword: Boolean(u.HasPassword),
      avatarUrl: u.PrimaryImageTag
        ? `${cleanUrl}/Users/${u.Id}/Images/Primary?tag=${encodeURIComponent(u.PrimaryImageTag)}&quality=85`
        : undefined,
    }));
  } catch {
    return null;
  }
}

interface RawJellyfinItem {
  Id: string;
  Name: string;
  Type: string;
  Overview?: string;
  ProductionYear?: number;
  CommunityRating?: number;
  OfficialRating?: string;
  RunTimeTicks?: number;
  Genres?: string[];
  SeriesId?: string;
  SeriesName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  ImageTags?: { Primary?: string };
  BackdropImageTags?: string[];
  ParentBackdropImageTags?: string[];
  ParentBackdropItemId?: string;
  ImageBlurHashes?: {
    Primary?: Record<string, string>;
    Backdrop?: Record<string, string>;
  };
  ProviderIds?: {
    Imdb?: string;
    Tmdb?: string;
  };
  UserData?: {
    IsFavorite?: boolean;
    Played?: boolean;
    PlayedPercentage?: number;
    PlaybackPositionTicks?: number;
  };
}

function mapJellyfinItem(raw: RawJellyfinItem, session: AuthSession): MediaItem {
  const base = session.serverUrl;

  // Image URLs carry the image tag instead of the access token: Jellyfin serves images without
  // auth, and the tag changes whenever the artwork changes, so the URL can be cached for a year.
  const primaryTag = raw.ImageTags?.Primary;
  const backdropTag = raw.BackdropImageTags?.[0];
  const parentBackdropTag = raw.ParentBackdropImageTags?.[0];
  const hasPrimary = Boolean(primaryTag);
  const hasBackdrop = Boolean(backdropTag);
  const hasParentBackdrop = Boolean(raw.ParentBackdropItemId && parentBackdropTag);

  const onTv =
    typeof window !== 'undefined' &&
    (Boolean((window as unknown as { tizen?: unknown }).tizen) || /Tizen/i.test(navigator.userAgent));
  // Default src sizes; cards add a srcset (src/utils/images.ts) so the browser picks the width it needs.
  const posterW = onTv ? 380 : 300;
  const posterH = onTv ? 570 : 450;
  const posterQ = 80;
  const backdropW = 1920;
  const backdropQ = 80;
  const isEpisode = raw.Type === 'Episode';

  const posterUrl = hasPrimary
    ? isEpisode
      ? buildJellyfinImageUrl(base, raw.Id, 'Primary', primaryTag, { maxWidth: 640, quality: posterQ })
      : buildJellyfinImageUrl(base, raw.Id, 'Primary', primaryTag, {
          fillWidth: posterW,
          fillHeight: posterH,
          quality: posterQ,
        })
    : hasBackdrop
    ? buildJellyfinImageUrl(base, raw.Id, 'Backdrop/0', backdropTag, {
        fillWidth: posterW,
        fillHeight: posterH,
        quality: posterQ,
      })
    : '';

  let backdropUrl = posterUrl;
  let backdropBlurHash: string | undefined;
  if (isEpisode && hasPrimary) {
    backdropUrl = buildJellyfinImageUrl(base, raw.Id, 'Primary', primaryTag, { maxWidth: 680, quality: posterQ });
    backdropBlurHash = primaryTag ? raw.ImageBlurHashes?.Primary?.[primaryTag] : undefined;
  } else if (hasBackdrop) {
    backdropUrl = buildJellyfinImageUrl(base, raw.Id, 'Backdrop/0', backdropTag, {
      maxWidth: backdropW,
      quality: backdropQ,
    });
    backdropBlurHash = backdropTag ? raw.ImageBlurHashes?.Backdrop?.[backdropTag] : undefined;
  } else if (hasParentBackdrop) {
    backdropUrl = buildJellyfinImageUrl(base, raw.ParentBackdropItemId!, 'Backdrop/0', parentBackdropTag, {
      maxWidth: isEpisode ? 720 : backdropW,
      quality: backdropQ,
    });
    // Jellyfin also lists the parent's backdrop hashes in the item's ImageBlurHashes, keyed by tag
    backdropBlurHash = parentBackdropTag ? raw.ImageBlurHashes?.Backdrop?.[parentBackdropTag] : undefined;
  }
  const posterBlurHash = primaryTag ? raw.ImageBlurHashes?.Primary?.[primaryTag] : undefined;

  const runtimeMinutes = raw.RunTimeTicks
    ? Math.round(raw.RunTimeTicks / 10_000_000 / 60)
    : undefined;

  const resumePositionSeconds = raw.UserData?.PlaybackPositionTicks
    ? Math.floor(raw.UserData.PlaybackPositionTicks / 10_000_000)
    : undefined;

  return {
    id: raw.Id,
    name: raw.Name,
    type:
      raw.Type === 'Series'
        ? 'Series'
        : raw.Type === 'Episode'
        ? 'Episode'
        : raw.Type === 'BoxSet'
        ? 'BoxSet'
        : 'Movie',
    overview: raw.Overview || 'No description available.',
    year: raw.ProductionYear,
    rating: raw.CommunityRating ? Number(raw.CommunityRating.toFixed(1)) : undefined,
    officialRating: raw.OfficialRating,
    runtimeMinutes,
    runtimeTicks: raw.RunTimeTicks,
    genres: raw.Genres || [],
    posterUrl,
    backdropUrl,
    posterBlurHash,
    backdropBlurHash,
    isFavorite: raw.UserData?.IsFavorite ?? false,
    isPlayed: Boolean(raw.UserData?.Played),
    playedPercentage: raw.UserData?.PlayedPercentage,
    resumePositionSeconds,
    seriesId: raw.SeriesId,
    seriesName: raw.SeriesName,
    seasonNumber: raw.ParentIndexNumber,
    episodeNumber: raw.IndexNumber,
    tmdbId: raw.ProviderIds?.Tmdb,
    imdbId: raw.ProviderIds?.Imdb,
  };
}

function getDemoFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(DEMO_FAVORITES_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

export async function fetchUserViews(session: AuthSession): Promise<LibraryView[]> {
  if (session.isDemo) return [];
  try {
    const res = await fetch(`${session.serverUrl}/Users/${session.userId}/Views`, {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      Items?: Array<{ Id: string; Name: string; CollectionType?: string }>;
    };
    return (data.Items || [])
      .filter((v) => v.CollectionType !== 'boxsets' && v.CollectionType !== 'playlists')
      .map((v) => ({
        id: v.Id,
        name: v.Name,
        collectionType: v.CollectionType,
      }));
  } catch {
    return [];
  }
}

export async function fetchLibraryItems(
  session: AuthSession,
  parentId?: string
): Promise<MediaItem[]> {
  if (session.isDemo) {
    const favs = getDemoFavorites();
    return DEMO_ITEMS.map((item) => ({ ...item, isFavorite: favs.has(item.id) }));
  }

  const params = new URLSearchParams({
    IncludeItemTypes: 'Movie,Series,Video',
    Recursive: 'true',
    SortBy: 'DateCreated,SortName',
    SortOrder: 'Descending',
    Fields: 'Overview,Genres,RunTimeTicks,OfficialRating,CommunityRating,UserData,ProviderIds',
    Limit: '1000',
  });
  if (parentId) {
    params.set('ParentId', parentId);
  }

  let activeSession = session;
  let res = await fetchWithRetry(
    `${activeSession.serverUrl}/Users/${activeSession.userId}/Items?${params.toString()}`,
    {
      headers: { Authorization: buildAuthHeader(activeSession.accessToken) },
    }
  );

  if (res.status === 401) {
    const resolved = await resolveAuthFailure(activeSession);
    if (!resolved.retry) throw new SessionExpiredError();
    activeSession = resolved.session;
    res = await fetchWithRetry(
      `${activeSession.serverUrl}/Users/${activeSession.userId}/Items?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(activeSession.accessToken) },
      }
    );
    if (res.status === 401) throw new SessionExpiredError();
  }
  if (!res.ok) throw new Error(`Failed to fetch library (HTTP ${res.status})`);
  const data = await res.json();
  return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, activeSession));
}

export async function fetchCollections(session: AuthSession): Promise<MediaItem[]> {
  if (session.isDemo) return [];
  try {
    const params = new URLSearchParams({
      IncludeItemTypes: 'BoxSet',
      Recursive: 'true',
      SortBy: 'SortName',
      SortOrder: 'Ascending',
      Fields: 'Overview,Genres,CommunityRating,UserData,ProviderIds',
      Limit: '100',
    });
    const res = await fetch(
      `${session.serverUrl}/Users/${session.userId}/Items?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
  } catch {
    return [];
  }
}

export async function fetchCollectionItems(
  session: AuthSession,
  collectionId: string
): Promise<MediaItem[]> {
  if (session.isDemo) return [];
  try {
    const params = new URLSearchParams({
      ParentId: collectionId,
      SortBy: 'ProductionYear,SortName',
      SortOrder: 'Ascending',
      Fields: 'Overview,Genres,RunTimeTicks,OfficialRating,CommunityRating,UserData,ProviderIds',
      Limit: '100',
    });
    const res = await fetch(
      `${session.serverUrl}/Users/${session.userId}/Items?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
  } catch {
    return [];
  }
}

export async function fetchResumeItems(session: AuthSession): Promise<MediaItem[]> {
  if (session.isDemo) {
    return DEMO_ITEMS.filter((i) => (i.playedPercentage ?? 0) > 0);
  }

  const params = new URLSearchParams({
    MediaTypes: 'Video',
    Limit: '20',
    Fields: 'Overview,Genres,RunTimeTicks,UserData,ProviderIds',
  });

  let activeSession = session;
  let res = await fetchWithRetry(
    `${activeSession.serverUrl}/Users/${activeSession.userId}/Items/Resume?${params.toString()}`,
    {
      headers: { Authorization: buildAuthHeader(activeSession.accessToken) },
    }
  );

  if (res.status === 401) {
    const resolved = await resolveAuthFailure(activeSession);
    if (!resolved.retry) throw new SessionExpiredError();
    activeSession = resolved.session;
    res = await fetchWithRetry(
      `${activeSession.serverUrl}/Users/${activeSession.userId}/Items/Resume?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(activeSession.accessToken) },
      }
    );
    if (res.status === 401) throw new SessionExpiredError();
  }
  if (!res.ok) return [];
  const data = await res.json();
  return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, activeSession));
}

export async function fetchNextUpEpisodes(session: AuthSession): Promise<MediaItem[]> {
  if (session.isDemo) return [];
  try {
    const params = new URLSearchParams({
      UserId: session.userId,
      Limit: '15',
      Fields: 'Overview,Genres,RunTimeTicks,UserData,ProviderIds',
    });
    const res = await fetch(`${session.serverUrl}/Shows/NextUp?${params.toString()}`, {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
  } catch {
    return [];
  }
}

export async function removeFromContinueWatching(
  session: AuthSession,
  itemId: string
): Promise<void> {
  if (session.isDemo) return;
  const headers = { Authorization: buildAuthHeader(session.accessToken) };
  // Marking played then unplayed resets PlaybackPositionTicks to 0 cleanly across all Jellyfin versions
  await fetch(`${session.serverUrl}/Users/${session.userId}/PlayedItems/${itemId}`, {
    method: 'POST',
    headers,
  });
  await fetch(`${session.serverUrl}/Users/${session.userId}/PlayedItems/${itemId}`, {
    method: 'DELETE',
    headers,
  });
  itemDetailsCache.delete(`${session.userId}:${itemId}`);
}

export async function searchJellyfinCatalog(
  session: AuthSession,
  query: string
): Promise<{ items: MediaItem[]; people: PersonCredit[] }> {
  const trimmed = query.trim();
  if (!trimmed || session.isDemo) return { items: [], people: [] };

  try {
    const headers = { Authorization: buildAuthHeader(session.accessToken) };
    const itemParams = new URLSearchParams({
      SearchTerm: trimmed,
      Recursive: 'true',
      IncludeItemTypes: 'Movie,Series,Video,BoxSet',
      Fields: 'Overview,Genres,RunTimeTicks,OfficialRating,CommunityRating,UserData,ProviderIds',
      Limit: '30',
    });
    const personParams = new URLSearchParams({
      SearchTerm: trimmed,
      UserId: session.userId,
      Limit: '10',
    });

    const [itemsRes, peopleRes] = await Promise.all([
      fetch(`${session.serverUrl}/Users/${session.userId}/Items?${itemParams.toString()}`, {
        headers,
      }),
      fetch(`${session.serverUrl}/Persons?${personParams.toString()}`, { headers }),
    ]);

    const items: MediaItem[] = itemsRes.ok
      ? (((await itemsRes.json()).Items || []) as RawJellyfinItem[]).map((raw) =>
          mapJellyfinItem(raw, session)
        )
      : [];

    const people: PersonCredit[] = peopleRes.ok
      ? (
          ((await peopleRes.json()).Items || []) as Array<{
            Id?: string;
            Name?: string;
            Type?: string;
            ImageTags?: { Primary?: string };
          }>
        )
          .filter((p) => Boolean(p.Id && p.Name))
          .map((p) => ({
            id: p.Id!,
            name: p.Name!,
            type: p.Type || 'Person',
            avatarUrl: p.ImageTags?.Primary
              ? `${session.serverUrl}/Items/${p.Id}/Images/Primary?tag=${encodeURIComponent(p.ImageTags.Primary)}&fillWidth=300&fillHeight=450&quality=80&format=Webp`
              : undefined,
          }))
      : [];

    return { items, people };
  } catch {
    return { items: [], people: [] };
  }
}

export async function fetchSeasons(
  session: AuthSession,
  seriesId: string
): Promise<SeasonItem[]> {
  if (session.isDemo) {
    return DEMO_SEASONS[seriesId] || [];
  }

  const res = await fetchWithRetry(
    `${session.serverUrl}/Shows/${seriesId}/Seasons?userId=${session.userId}`,
    {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    }
  );

  if (!res.ok) return [];
  const data = await res.json();
  return (data.Items || []).map((s: { Id: string; Name: string; IndexNumber?: number }) => ({
    id: s.Id,
    name: s.Name,
    seasonNumber: s.IndexNumber ?? 1,
  }));
}

export async function fetchEpisodes(
  session: AuthSession,
  seriesId: string,
  seasonId: string
): Promise<MediaItem[]> {
  if (session.isDemo) {
    return DEMO_EPISODES[seasonId] || [];
  }

  const params = new URLSearchParams({
    seasonId,
    userId: session.userId,
    Fields: 'Overview,RunTimeTicks,UserData',
  });

  const res = await fetchWithRetry(
    `${session.serverUrl}/Shows/${seriesId}/Episodes?${params.toString()}`,
    {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    }
  );

  if (!res.ok) return [];
  const data = await res.json();
  return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
}

export async function toggleFavorite(
  session: AuthSession,
  itemId: string,
  currentlyFavorite: boolean
): Promise<boolean> {
  if (session.isDemo) {
    const favs = getDemoFavorites();
    if (currentlyFavorite) favs.delete(itemId);
    else favs.add(itemId);
    localStorage.setItem(DEMO_FAVORITES_KEY, JSON.stringify([...favs]));
    return !currentlyFavorite;
  }

  const method = currentlyFavorite ? 'DELETE' : 'POST';
  const res = await fetch(
    `${session.serverUrl}/Users/${session.userId}/FavoriteItems/${itemId}`,
    {
      method,
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    }
  );

  if (!res.ok) throw new Error('Failed to update My List');
  return !currentlyFavorite;
}

export async function togglePlayedStatus(
  session: AuthSession,
  itemId: string,
  currentlyPlayed: boolean
): Promise<boolean> {
  if (session.isDemo) return !currentlyPlayed;

  const method = currentlyPlayed ? 'DELETE' : 'POST';
  const res = await fetch(
    `${session.serverUrl}/Users/${session.userId}/PlayedItems/${itemId}`,
    {
      method,
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    }
  );

  if (!res.ok) throw new Error('Failed to update watched status');
  itemDetailsCache.delete(`${session.userId}:${itemId}`);
  return !currentlyPlayed;
}

interface ItemDetailsCacheEntry {
  details: MediaItemDetails;
  ts: number;
}

const ITEM_DETAILS_TTL_MS = 120_000;
const itemDetailsCache = new Map<string, ItemDetailsCacheEntry>();

export async function fetchItemDetails(
  session: AuthSession,
  itemId: string
): Promise<MediaItemDetails | null> {
  if (session.isDemo) return null;
  const cacheKey = `${session.userId}:${itemId}`;
  const cached = itemDetailsCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < ITEM_DETAILS_TTL_MS) {
    return cached.details;
  }

  try {
    const res = await fetchWithRetry(
      `${session.serverUrl}/Users/${session.userId}/Items/${itemId}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      },
      { timeoutMs: 10_000, retries: 1 }
    );
    if (!res.ok) return null;
    const raw = (await res.json()) as {
      Taglines?: string[];
      Tags?: string[];
      ProviderIds?: { Imdb?: string; Tmdb?: string };
      Studios?: Array<{ Name?: string }>;
      RemoteTrailers?: Array<{ Name?: string; Url?: string }>;
      Chapters?: Array<{ Name?: string; StartPositionTicks?: number; ImageTag?: string }>;
      UserData?: { Played?: boolean; PlaybackPositionTicks?: number; PlayedPercentage?: number };
      People?: Array<{
        Id?: string;
        Name?: string;
        Role?: string;
        Type?: string;
        PrimaryImageTag?: string;
      }>;
      MediaSources?: Array<{
        Id?: string;
        MediaStreams?: RawMediaStream[];
      }>;
      Trickplay?: unknown;
    };

    const base = session.serverUrl;

    const rawPeople = Array.isArray(raw.People) ? raw.People : [];
    const people: PersonCredit[] = rawPeople
      .filter((p) => Boolean(p.Id && p.Name))
      .map((p) => ({
        id: p.Id!,
        name: p.Name!,
        role: p.Role || (p.Type && p.Type !== 'Actor' ? p.Type : undefined),
        type: p.Type || 'Actor',
        avatarUrl: p.PrimaryImageTag
          ? `${base}/Items/${p.Id}/Images/Primary?tag=${encodeURIComponent(p.PrimaryImageTag)}&fillWidth=300&fillHeight=450&quality=80&format=Webp`
          : undefined,
      }));

    const directors = rawPeople
      .filter((p) => p.Type === 'Director' && p.Name)
      .map((p) => p.Name!);
    const writers = rawPeople
      .filter((p) => p.Type === 'Writer' && p.Name)
      .map((p) => p.Name!);
    const studios = (raw.Studios || [])
      .map((s) => s.Name)
      .filter((n): n is string => Boolean(n));

    const remoteTrailers: RemoteTrailer[] = (raw.RemoteTrailers || [])
      .filter((t) => Boolean(t.Url))
      .map((t, idx) => ({
        name: t.Name || (idx === 0 ? 'Official Trailer' : `Trailer ${idx + 1}`),
        url: t.Url!,
      }));

    const chapters: ChapterItem[] = (raw.Chapters || [])
      .map((c, idx) => ({ c, idx }))
      .filter(({ c }) => typeof c.StartPositionTicks === 'number')
      .map(({ c, idx }) => ({
        index: idx,
        name: c.Name?.trim() || `Chapter ${idx + 1}`,
        startSeconds: Math.max(0, Math.floor((c.StartPositionTicks || 0) / 10_000_000)),
        imageUrl: c.ImageTag
          ? `${base}/Items/${itemId}/Images/Chapter/${idx}?tag=${encodeURIComponent(c.ImageTag)}&maxWidth=400&quality=80&format=Webp`
          : undefined,
      }))
      .sort((a, b) => a.startSeconds - b.startSeconds);

    const primarySource = raw.MediaSources?.[0];
    const streams: RawMediaStream[] = primarySource?.MediaStreams || [];
    const videoStream = streams.find((s) => s.Type === 'Video');
    const audioTracks: AudioTrack[] = streams
      .filter((s) => s.Type === 'Audio')
      .map((s) => ({
        index: s.Index,
        label: formatAudioLabel(s),
        language: s.Language || 'und',
        codec: s.Codec,
        channels: s.Channels,
        isDefault: Boolean(s.IsDefault),
      }));
    const defaultAudio = audioTracks.find((a) => a.isDefault) || audioTracks[0] || null;

    const subtitleTracks: SubtitleTrack[] = streams
      .filter((s) => s.Type === 'Subtitle')
      .map((s) => ({
        index: s.Index,
        label: formatSubtitleLabel(s),
        language: s.Language || 'und',
        isText: Boolean(s.IsTextSubtitleStream),
        isExternal: Boolean(s.IsExternal),
        codec: s.Codec,
        isDefault: Boolean(s.IsDefault),
        isForced: Boolean(s.IsForced),
      }));
    const defaultSub = subtitleTracks.find((s) => s.isDefault) || null;

    const details: MediaItemDetails = {
      tagline: raw.Taglines?.[0],
      tags: Array.isArray(raw.Tags) ? raw.Tags : [],
      people,
      directors,
      writers,
      studios,
      imdbId: raw.ProviderIds?.Imdb,
      tmdbId: raw.ProviderIds?.Tmdb,
      remoteTrailers,
      chapters,
      isPlayed: Boolean(raw.UserData?.Played),
      resumePositionSeconds: raw.UserData?.PlaybackPositionTicks
        ? Math.floor(raw.UserData.PlaybackPositionTicks / 10_000_000)
        : undefined,
      playedPercentage: raw.UserData?.PlayedPercentage,
      videoSpec: formatVideoSpec(videoStream),
      videoCodec: videoStream?.Codec?.toLowerCase(),
      audioTracks,
      subtitleTracks,
      defaultAudioIndex: defaultAudio ? defaultAudio.index : null,
      defaultSubtitleIndex: defaultSub ? defaultSub.index : null,
      trickplay: raw.Trickplay && typeof raw.Trickplay === 'object' ? raw.Trickplay : undefined,
    };

    itemDetailsCache.set(cacheKey, { details, ts: Date.now() });
    return details;
  } catch {
    return null;
  }
}

export async function fetchSimilarItems(
  session: AuthSession,
  itemId: string
): Promise<MediaItem[]> {
  if (session.isDemo) {
    return DEMO_ITEMS.filter((i) => i.id !== itemId).slice(0, 8);
  }
  try {
    const params = new URLSearchParams({
      userId: session.userId,
      Limit: '12',
      Fields: 'Overview,Genres,RunTimeTicks,OfficialRating,CommunityRating,UserData,ProviderIds',
    });
    const res = await fetch(
      `${session.serverUrl}/Items/${itemId}/Similar?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
  } catch {
    return [];
  }
}

export async function fetchPersonItems(
  session: AuthSession,
  personId: string
): Promise<MediaItem[]> {
  if (session.isDemo) return [];
  try {
    const params = new URLSearchParams({
      PersonIds: personId,
      Recursive: 'true',
      IncludeItemTypes: 'Movie,Series',
      SortBy: 'ProductionYear,SortName',
      SortOrder: 'Descending',
      Fields: 'Overview,Genres,RunTimeTicks,OfficialRating,CommunityRating,UserData,ProviderIds',
      Limit: '24',
    });
    const res = await fetch(
      `${session.serverUrl}/Users/${session.userId}/Items?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      }
    );
    if (!res.ok) return [];
    const data = await res.json();
    return (data.Items as RawJellyfinItem[]).map((raw) => mapJellyfinItem(raw, session));
  } catch {
    return [];
  }
}

export async function fetchNextEpisode(
  session: AuthSession,
  currentItem: MediaItem
): Promise<MediaItem | null> {
  if (currentItem.type !== 'Episode' || !currentItem.seriesId) return null;

  if (session.isDemo) {
    const allDemoEps = Object.values(DEMO_EPISODES).flat();
    const idx = allDemoEps.findIndex((e) => e.id === currentItem.id);
    if (idx >= 0 && idx + 1 < allDemoEps.length) {
      return allDemoEps[idx + 1];
    }
    return null;
  }

  try {
    const params = new URLSearchParams({
      userId: session.userId,
      Fields: 'Overview,RunTimeTicks,UserData',
    });
    const res = await fetchWithRetry(
      `${session.serverUrl}/Shows/${currentItem.seriesId}/Episodes?${params.toString()}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      },
      { timeoutMs: 12_000, retries: 1 }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const allEpisodes = (data.Items as RawJellyfinItem[]).map((raw) =>
      mapJellyfinItem(raw, session)
    );
    // Exclude Season 0 ("Specials") unless the user is actively watching a Special
    const watchingSpecials = currentItem.seasonNumber === 0;
    const episodes = watchingSpecials
      ? allEpisodes
      : allEpisodes.filter((ep) => ep.id === currentItem.id || ep.seasonNumber !== 0);

    const idx = episodes.findIndex((e) => e.id === currentItem.id);
    if (idx < 0) return null;

    // Advance to the next distinct episode (skipping duplicate multi-version files of the exact same SxEx)
    for (let nextIdx = idx + 1; nextIdx < episodes.length; nextIdx++) {
      const candidate = episodes[nextIdx];
      const isDuplicateSameEpisode =
        currentItem.seasonNumber != null &&
        currentItem.episodeNumber != null &&
        candidate.seasonNumber === currentItem.seasonNumber &&
        candidate.episodeNumber === currentItem.episodeNumber;
      if (!isDuplicateSameEpisode) {
        return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Intro / Outro / Recap ranges written by the Intro Skipper plugin (plan step D). The endpoint needs
 * auth (401 without), so it gets the Authorization header; empty in Demo Mode or on any error, so the
 * player simply shows no Skip button.
 */
export async function fetchMediaSegments(
  session: AuthSession,
  itemId: string
): Promise<MediaSegment[]> {
  if (session.isDemo || !session.accessToken) return [];
  try {
    const res = await fetchWithRetry(
      `${session.serverUrl}/MediaSegments/${encodeURIComponent(itemId)}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      },
      { timeoutMs: 8_000, retries: 1 }
    );
    if (!res.ok) return [];
    return parseMediaSegments(await res.json());
  } catch {
    return [];
  }
}

/**
 * One trickplay sheet (a JPEG of tileWidth x tileHeight seek-preview frames, plan step D), fetched with
 * the Authorization header (401 without). The player turns it into a blob: URL, so the token never
 * goes into an image URL. Null in Demo Mode, on an error or when the reply is not an image.
 */
export async function fetchTrickplaySheet(
  session: AuthSession,
  itemId: string,
  width: number,
  sheet: number,
  mediaSourceId?: string
): Promise<Blob | null> {
  if (session.isDemo || !session.accessToken) return null;
  const query = mediaSourceId ? `?${new URLSearchParams({ MediaSourceId: mediaSourceId }).toString()}` : '';
  try {
    const res = await fetchWithRetry(
      `${session.serverUrl}/Videos/${encodeURIComponent(itemId)}/Trickplay/${width}/${sheet}.jpg${query}`,
      {
        headers: { Authorization: buildAuthHeader(session.accessToken) },
      },
      { timeoutMs: 15_000, retries: 1 }
    );
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.size === 0 || (blob.type && !blob.type.startsWith('image/'))) return null;
    return blob;
  } catch {
    return null;
  }
}

export interface PlaybackOptions {
  audioStreamIndex?: number | null;
  /** Jellyfin stream index for an image-based subtitle (PGS/VobSub) to burn into the HLS stream */
  burnInSubtitleIndex?: number | null;
  /** Skip prefetch cache (e.g. manual Retry) so a brand new PlaySessionId is issued */
  bypassCache?: boolean;
  /** Force HLS transcoding/remuxing even if source could Direct Play (used when Direct Play stalls on mobile) */
  forceHls?: boolean;
  /** Disable DirectStream (-c:v copy) and force clean H.264 video transcoding with forced IDR keyframes */
  forceTranscode?: boolean;
  /** Fall back from HEVC fMP4 to H264 MPEG-TS if the device's MSE pipeline rejects fMP4 HEVC */
  disableHevcFmp4?: boolean;
}

interface PrefetchEntry {
  info: PlaybackInfo;
  ts: number;
}

const PREFETCH_TTL_MS = 45_000;
const playbackPrefetchCache = new Map<string, PrefetchEntry>();
const playbackInFlight = new Map<string, Promise<PlaybackInfo>>();

const COMPAT_TRANSCODE_KEY = 'qualiadept_compat_transcode_v1';
const COMPAT_TRANSCODE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const compatTranscodeMemory = new Map<string, number>();
const warmedDirectPlayUrls = new Set<string>();

function readCompatTranscodeStore(): Record<string, number> {
  try {
    const raw = localStorage.getItem(COMPAT_TRANSCODE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function shouldPreferCleanTranscode(itemId: string): boolean {
  const now = Date.now();
  const memTs = compatTranscodeMemory.get(itemId);
  if (memTs && now - memTs < COMPAT_TRANSCODE_TTL_MS) {
    return true;
  }
  const store = readCompatTranscodeStore();
  const ts = store[itemId];
  if (typeof ts === 'number' && now - ts < COMPAT_TRANSCODE_TTL_MS) {
    compatTranscodeMemory.set(itemId, ts);
    return true;
  }
  return false;
}

export function markItemNeedsCleanTranscode(itemId: string, persistToDisk = true): void {
  const now = Date.now();
  compatTranscodeMemory.set(itemId, now);
  if (!persistToDisk) return;
  try {
    const store = readCompatTranscodeStore();
    store[itemId] = now;
    const entries = Object.entries(store)
      .filter(([, ts]) => typeof ts === 'number' && now - ts < COMPAT_TRANSCODE_TTL_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 200);
    localStorage.setItem(COMPAT_TRANSCODE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearItemCleanTranscode(itemId: string): void {
  compatTranscodeMemory.delete(itemId);
  try {
    const store = readCompatTranscodeStore();
    if (itemId in store) {
      delete store[itemId];
      localStorage.setItem(COMPAT_TRANSCODE_KEY, JSON.stringify(store));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Warms Google Drive rclone VFS SSD cache for Direct Play streams:
 * 1) First 256 KB (TCP/TLS + ftyp + faststart moov atom)
 * 2) Final 768 KB for MP4/M4V/MOV files > 1 MB (caches trailing moov atom on non-faststart MP4s
 *    so mobile Chrome never stalls on sequential 0 -> EOF -> offset Google Drive roundtrips!)
 */
function warmDirectPlayRanges(info: PlaybackInfo): void {
  if (info.isHls || !info.streamUrl) return;
  if (warmedDirectPlayUrls.has(info.streamUrl)) return;
  if (warmedDirectPlayUrls.size >= 150) {
    const oldest = warmedDirectPlayUrls.values().next().value;
    if (oldest) warmedDirectPlayUrls.delete(oldest);
  }
  warmedDirectPlayUrls.add(info.streamUrl);

  const headEnd =
    info.sourceSizeBytes && info.sourceSizeBytes > 0
      ? Math.min(262_143, info.sourceSizeBytes - 1)
      : 262_143;
  fetch(info.streamUrl, {
    headers: { Range: `bytes=0-${headEnd}` },
  }).catch(() => {});

  const cont = (info.container || '').toUpperCase();
  const isMp4Family = cont === 'MP4' || cont === 'M4V' || cont === 'MOV';
  if (isMp4Family && info.sourceSizeBytes && info.sourceSizeBytes > 1_048_576) {
    const tailStart = Math.max(262_144, info.sourceSizeBytes - 786_432);
    const tailEnd = info.sourceSizeBytes - 1;
    fetch(info.streamUrl, {
      headers: { Range: `bytes=${tailStart}-${tailEnd}` },
    }).catch(() => {});
  }
}

function withCompatPlaybackOptions(
  itemId: string,
  options: PlaybackOptions
): PlaybackOptions {
  if (!options.forceTranscode && shouldPreferCleanTranscode(itemId)) {
    return {
      ...options,
      forceHls: true,
      forceTranscode: true,
      disableHevcFmp4: true,
    };
  }
  return options;
}

function buildPlaybackCacheKey(
  itemId: string,
  quality: QualityPreset,
  options: PlaybackOptions
): string {
  return `${itemId}:${quality}:${options.audioStreamIndex ?? 'def'}:${options.burnInSubtitleIndex ?? 'none'}:${options.forceHls ? 'hls' : 'any'}:${options.forceTranscode ? 'x264' : 'copy'}:${options.disableHevcFmp4 ? 'nohevc' : 'hevc'}`;
}

interface RawMediaStream {
  Type: string;
  Index: number;
  DisplayTitle?: string;
  Language?: string;
  Title?: string;
  Codec?: string;
  Channels?: number;
  Width?: number;
  Height?: number;
  BitRate?: number;
  VideoRange?: string;
  VideoRangeType?: string;
  IsDefault?: boolean;
  IsForced?: boolean;
  IsExternal?: boolean;
  IsTextSubtitleStream?: boolean;
  DeliveryUrl?: string;
}

function formatVideoSpec(s?: RawMediaStream): string | undefined {
  if (!s) return undefined;
  if (s.DisplayTitle) return s.DisplayTitle;
  const parts: string[] = [];
  const resBadge = formatResolutionBadge(s.Width, s.Height);
  if (resBadge) parts.push(resBadge);
  if (s.Codec) parts.push(s.Codec.toUpperCase());
  const range = s.VideoRangeType || s.VideoRange;
  if (range) parts.push(range);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function formatAudioLabel(s: RawMediaStream): string {
  if (s.DisplayTitle) return s.DisplayTitle;
  const parts: string[] = [];
  if (s.Title) parts.push(s.Title);
  else if (s.Language) parts.push(s.Language.toUpperCase());
  else parts.push(`Track #${s.Index}`);
  if (s.Codec) parts.push(s.Codec.toUpperCase());
  if (s.Channels) parts.push(s.Channels === 6 ? '5.1' : s.Channels === 8 ? '7.1' : `${s.Channels}ch`);
  return parts.join(' · ');
}

function formatSubtitleLabel(s: RawMediaStream): string {
  if (s.DisplayTitle) return s.DisplayTitle;
  const parts: string[] = [];
  if (s.Title) parts.push(s.Title);
  else if (s.Language) parts.push(s.Language.toUpperCase());
  else parts.push(`Subtitle #${s.Index}`);
  if (s.IsForced) parts.push('Forced');
  return parts.join(' · ');
}

const VIDEO_TRANSCODE_REASONS = new Set([
  'VideoCodecNotSupported',
  'VideoProfileNotSupported',
  'VideoLevelNotSupported',
  'VideoResolutionNotSupported',
  'VideoBitDepthNotSupported',
  'VideoFramerateNotSupported',
  'VideoBitrateNotSupported',
  'ContainerBitrateExceedsLimit',
  'AnamorphicVideoNotSupported',
  'InterlacedVideoNotSupported',
  'RefFramesNotSupported',
  'VideoRangeNotSupported',
  'VideoRangeTypeNotSupported',
  'SubtitleCodecNotSupported',
]);

async function fetchPlaybackInfoUncached(
  session: AuthSession,
  item: MediaItem,
  quality: QualityPreset,
  options: PlaybackOptions,
  forceHevcFmp4 = false
): Promise<PlaybackInfo> {
  if (session.isDemo) {
    const url = item.demoStreamUrl || 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
    return {
      streamUrl: url,
      isHls: url.endsWith('.m3u8'),
      playMethod: 'DirectPlay',
      mediaSourceId: item.id,
      playSessionId: `demo-${Date.now()}`,
      audioTracks: [],
      defaultAudioIndex: null,
      subtitles: item.demoSubtitles || [],
    };
  }

  const preset = QUALITY_OPTIONS.find((q) => q.id === quality) || QUALITY_OPTIONS[0];
  const needsBurnIn = options.burnInSubtitleIndex !== undefined && options.burnInSubtitleIndex !== null;
  const hasExplicitAudio = options.audioStreamIndex !== undefined && options.audioStreamIndex !== null;
  const forceVideoTranscode = Boolean(options.forceTranscode);
  // Original ('auto') allows up to 120 Mbps for DirectPlay/DirectStream; when forcing clean CPU transcode, cap at 16 Mbps
  const maxBitrate = preset.videoBitrate ?? (forceVideoTranscode ? 16_000_000 : 120_000_000);
  const allowDirectPlay = !needsBurnIn && !hasExplicitAudio && !options.forceHls && !forceVideoTranscode;
  // Keep DirectStream (-c:v copy lossless video remux) enabled for MKVs unless burning bitmap subtitles or
  // explicitly recovering from a DirectStream remux / keyframe-alignment error (fragParsingError).
  const allowDirectStream = !needsBurnIn && !forceVideoTranscode;

  const cachedCodec = itemDetailsCache.get(`${session.userId}:${item.id}`)?.details.videoCodec;
  const useHevcFmp4 =
    !options.disableHevcFmp4 &&
    !options.forceHls &&
    !forceVideoTranscode &&
    !needsBurnIn &&
    quality === 'auto' &&
    canMsePlayHevc() &&
    (forceHevcFmp4 || cachedCodec === 'hevc' || cachedCodec === 'h265');

  const playbackBody: Record<string, unknown> = {
    MaxStreamingBitrate: maxBitrate,
    EnableDirectPlay: allowDirectPlay,
    EnableDirectStream: allowDirectStream,
    EnableTranscoding: true,
    AllowVideoStreamCopy: allowDirectStream,
    AllowAudioStreamCopy: !forceVideoTranscode,
    DeviceProfile: {
      MaxStreamingBitrate: maxBitrate,
      DirectPlayProfiles: allowDirectPlay
        ? [
            {
              Container: 'mp4,m4v,mov,webm',
              Type: 'Video',
              VideoCodec: getDirectPlayVideoCodecs(),
              AudioCodec: 'aac,mp3,opus',
            },
          ]
        : [],
      CodecProfiles: preset.maxWidth
        ? [
            {
              Type: 'Video',
              Codec: 'h264,hevc,vp9,av1,mpeg4,mpeg2video',
              Conditions: [
                {
                  Condition: 'LessThanEqual',
                  Property: 'Width',
                  Value: String(preset.maxWidth),
                  IsRequired: false,
                },
              ],
            },
          ]
        : [],
      TranscodingProfiles: [
        {
          Container: useHevcFmp4 ? 'mp4' : 'ts',
          Type: 'Video',
          VideoCodec: useHevcFmp4 ? 'h264,hevc' : 'h264',
          AudioCodec: 'aac',
          Protocol: 'hls',
          Context: 'Streaming',
          MaxAudioChannels: '2',
          // 6s segments match Jellyfin's native HLS grid so 5-6s GOP remuxes never emit 0-keyframe empty segments
          SegmentLength: 6,
          MinSegments: 1,
          BreakOnNonKeyFrames: false,
        },
      ],
      SubtitleProfiles: [
        { Format: 'vtt', Method: 'External' },
        { Format: 'srt', Method: 'External' },
        { Format: 'ass', Method: 'External' },
        { Format: 'ssa', Method: 'External' },
        { Format: 'subrip', Method: 'External' },
        { Format: 'pgssub', Method: 'Encode' },
        { Format: 'dvdsub', Method: 'Encode' },
      ],
    },
  };

  if (hasExplicitAudio) {
    playbackBody.AudioStreamIndex = options.audioStreamIndex;
  }
  // Explicitly set SubtitleStreamIndex: -1 prevents Jellyfin from auto-burning a default PGS subtitle unless chosen
  playbackBody.SubtitleStreamIndex = needsBurnIn ? options.burnInSubtitleIndex : -1;

  let res = await fetchWithRetry(
    `${session.serverUrl}/Items/${item.id}/PlaybackInfo?UserId=${session.userId}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: buildAuthHeader(session.accessToken),
      },
      body: JSON.stringify(playbackBody),
    },
    { timeoutMs: 18_000, retries: 2 }
  );

  if (res.status === 401) {
    const resolved = await resolveAuthFailure(session);
    if (!resolved.retry) throw new SessionExpiredError();
    session = resolved.session;
    res = await fetchWithRetry(
      `${session.serverUrl}/Items/${item.id}/PlaybackInfo?UserId=${session.userId}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: buildAuthHeader(session.accessToken),
        },
        body: JSON.stringify(playbackBody),
      },
      { timeoutMs: 18_000, retries: 1 }
    );
    if (res.status === 401) throw new SessionExpiredError();
  }
  if (!res.ok) {
    const isRo = getAppLanguage() === 'ro';
    if (res.status >= 500) {
      throw new Error(
        isRo
          ? `Serverul media se reîncarcă momentan (HTTP ${res.status}). Apasă Reîncearcă în câteva secunde.`
          : `Media server is temporarily restarting or busy (HTTP ${res.status}). Tap Retry in a few seconds.`
      );
    }
    throw new Error(
      isRo
        ? `Informațiile de redare au eșuat (HTTP ${res.status}).`
        : `Playback info failed (HTTP ${res.status}).`
    );
  }
  const data = await res.json();
  const source = data.MediaSources?.[0];
  if (!source) {
    throw new Error(
      getAppLanguage() === 'ro'
        ? 'Nu s-a găsit nicio sursă video redabilă pentru acest titlu.'
        : 'No playable media source found.'
    );
  }

  const streams: RawMediaStream[] = source.MediaStreams || [];
  const videoStream = streams.find((s) => s.Type === 'Video');
  const detectedCodecLower = (videoStream?.Codec || '').toLowerCase();
  const detectedContainerLower = String(source.Container || '').toLowerCase();

  // If DirectPlay on an MP4/MOV/M4V already failed/stalled (options.forceHls === true), do NOT attempt
  // lossless -c:v copy HLS remux on it: Jellyfin does not extract KeyframeData for MP4 containers, so
  // mid-file resume/seek in DirectStream produces empty/misaligned TS segments -> fragParsingError!
  // Renegotiate once with forceTranscode: true so FFmpeg outputs clean IDR-aligned H.264 segments.
  if (
    options.forceHls &&
    !forceVideoTranscode &&
    ['mp4', 'm4v', 'mov'].includes(detectedContainerLower)
  ) {
    return fetchPlaybackInfoUncached(
      session,
      item,
      quality,
      { ...options, forceTranscode: true, disableHevcFmp4: true },
      false
    );
  }

  // If playing in Original ('auto') and we discover an uncached HEVC/H.265 MKV on an HEVC-capable TV/browser,
  // transparently renegotiate once with fMP4 (h264,hevc) so Jellyfin performs lossless -c:v copy instead of CPU transcoding!
  if (
    !options.disableHevcFmp4 &&
    !options.forceHls &&
    !forceVideoTranscode &&
    !useHevcFmp4 &&
    !forceHevcFmp4 &&
    !needsBurnIn &&
    quality === 'auto' &&
    canMsePlayHevc() &&
    (detectedCodecLower === 'hevc' || detectedCodecLower === 'h265') &&
    !source.SupportsDirectPlay &&
    String(source.TranscodingUrl || '').includes('VideoCodecNotSupported')
  ) {
    return fetchPlaybackInfoUncached(session, item, quality, options, true);
  }

  const playSessionId: string = data.PlaySessionId || crypto.randomUUID();
  const mediaSourceId: string = source.Id;
  const token = encodeURIComponent(session.accessToken);

  // Extract all Audio tracks
  const audioTracks: AudioTrack[] = streams
    .filter((s) => s.Type === 'Audio')
    .map((s) => ({
      index: s.Index,
      label: formatAudioLabel(s),
      language: s.Language || 'und',
      codec: s.Codec,
      channels: s.Channels,
      isDefault: Boolean(s.IsDefault),
    }));

  const defaultAudioIndex: number | null =
    typeof source.DefaultAudioStreamIndex === 'number'
      ? source.DefaultAudioStreamIndex
      : audioTracks.find((a) => a.isDefault)?.index ?? audioTracks[0]?.index ?? null;

  const effectiveAudioIndex = hasExplicitAudio ? options.audioStreamIndex! : defaultAudioIndex;

  // Extract ALL subtitles: text subtitles via WebVTT, bitmap subtitles (PGS/VobSub) via Jellyfin HLS burn-in
  const subtitles: SubtitleTrack[] = streams
    .filter((s) => s.Type === 'Subtitle')
    .map((s) => {
      const isText = Boolean(s.IsTextSubtitleStream);
      let url: string | undefined;
      if (isText) {
        if (s.DeliveryUrl) {
          const resolved = new URL(s.DeliveryUrl, session.serverUrl);
          // WebVTT for every browser. No token in the URL: fetchSubtitleCues sends the Authorization
          // header, and Chromecast adds it back with withUrlToken (utils/streamAuth.ts).
          resolved.pathname = resolved.pathname.replace(/\.(srt|ass|ssa|subrip)$/i, '.vtt');
          url = stripUrlToken(resolved.toString());
        } else {
          url = `${session.serverUrl}/Videos/${item.id}/${mediaSourceId}/Subtitles/${s.Index}/0/Stream.vtt`;
        }
      }
      return {
        index: s.Index,
        label: formatSubtitleLabel(s),
        language: s.Language || 'und',
        isText,
        isExternal: Boolean(s.IsExternal),
        codec: s.Codec,
        isDefault: Boolean(s.IsDefault),
        isForced: Boolean(s.IsForced),
        url,
      };
    });

  // Allow Direct Play whenever the native MP4/WebM source already fits within the selected quality cap
  const activeAudioStream =
    streams.find((s) => s.Type === 'Audio' && s.Index === effectiveAudioIndex) ||
    streams.find((s) => s.Type === 'Audio');
  const sourceBitrate: number | undefined =
    typeof source.Bitrate === 'number' ? source.Bitrate : videoStream?.BitRate;
  const sourceSizeBytes: number | undefined =
    typeof source.Size === 'number' && source.Size > 0 ? source.Size : undefined;
  const sourceWidth: number | undefined = videoStream?.Width;
  const sourceHeight: number | undefined = videoStream?.Height;
  const videoCodec: string | undefined = videoStream?.Codec?.toUpperCase();
  const videoRange: string | undefined = videoStream?.VideoRangeType || videoStream?.VideoRange;
  const audioCodec: string | undefined = activeAudioStream?.Codec?.toUpperCase();
  const audioChannels: number | undefined = activeAudioStream?.Channels;
  const container: string | undefined = source.Container
    ? String(source.Container).toUpperCase()
    : undefined;
  const fitsSelectedQuality =
    quality === 'auto' ||
    ((!sourceBitrate || sourceBitrate <= maxBitrate) &&
      (!preset.maxWidth || !sourceWidth || sourceWidth <= preset.maxWidth));

  const isNonDefaultAudio =
    hasExplicitAudio && defaultAudioIndex !== null && options.audioStreamIndex !== defaultAudioIndex;
  const canDirectPlay =
    allowDirectPlay &&
    !isNonDefaultAudio &&
    fitsSelectedQuality &&
    source.SupportsDirectPlay &&
    ['mp4', 'm4v', 'mov', 'webm'].includes(detectedContainerLower);

  if (canDirectPlay) {
    return {
      // Direct Play is a native <video src>, which cannot send headers, so this URL keeps api_key.
      streamUrl: `${session.serverUrl}/Videos/${item.id}/stream?static=true&mediaSourceId=${mediaSourceId}&api_key=${token}`,
      isHls: false,
      playMethod: 'DirectPlay',
      transcodeReasons: [],
      mediaSourceId,
      playSessionId,
      audioTracks,
      defaultAudioIndex,
      subtitles,
      sourceBitrate,
      sourceSizeBytes,
      sourceWidth,
      sourceHeight,
      videoCodec,
      videoRange,
      audioCodec,
      audioChannels,
      container,
    };
  }

  let hlsUrl: string;
  let transcodeReasons: string[] = [];
  if (source.TranscodingUrl) {
    // Always prefer Jellyfin's server-negotiated TranscodingUrl (includes SegmentContainer, TranscodeReasons,
    // PlaySessionId, h264 profile/level, and remux/stream-copy decisions when source fits the bitrate/width cap).
    const parsed = new URL(source.TranscodingUrl, session.serverUrl);
    const rawReasons = parsed.searchParams.get('TranscodeReasons') || '';
    transcodeReasons = rawReasons
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    if (effectiveAudioIndex !== null && (hasExplicitAudio || !parsed.searchParams.has('AudioStreamIndex'))) {
      parsed.searchParams.set('AudioStreamIndex', String(effectiveAudioIndex));
    }
    if (forceVideoTranscode) {
      parsed.searchParams.set('AllowVideoStreamCopy', 'false');
      parsed.searchParams.set('AllowAudioStreamCopy', 'false');
      parsed.searchParams.set('VideoCodec', 'h264');
      parsed.searchParams.set('AudioCodec', 'aac');
      parsed.searchParams.set('SegmentContainer', 'ts');
    }
    if (needsBurnIn) {
      parsed.searchParams.set('SubtitleStreamIndex', String(options.burnInSubtitleIndex));
      parsed.searchParams.set('SubtitleMethod', 'Encode');
    } else {
      parsed.searchParams.delete('SubtitleStreamIndex');
      parsed.searchParams.delete('SubtitleMethod');
    }
    // Jellyfin puts the token in TranscodingUrl (ApiKey=). hls.js sends it as the Authorization header
    // instead (xhrSetup in VideoPlayer); native HLS on iOS Safari adds it back with withUrlToken.
    hlsUrl = stripUrlToken(parsed.toString());
  } else {
    const audioBitrate = quality === 'auto' || quality === '1080p' ? 256_000 : 192_000;
    const videoBitrate = Math.max(400_000, (preset.videoBitrate ?? 16_000_000) - audioBitrate);
    const hlsParams = new URLSearchParams({
      MediaSourceId: mediaSourceId,
      PlaySessionId: playSessionId,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      AudioBitrate: String(audioBitrate),
      VideoBitrate: String(videoBitrate),
      TranscodingMaxAudioChannels: '2',
      SegmentContainer: 'ts',
      SegmentLength: '6',
      MinSegments: '1',
      BreakOnNonKeyFrames: 'false',
      DeviceId: getDeviceId(),
    });
    if (forceVideoTranscode) {
      hlsParams.set('AllowVideoStreamCopy', 'false');
      hlsParams.set('AllowAudioStreamCopy', 'false');
    }
    if (preset.maxWidth) {
      hlsParams.set('MaxWidth', String(preset.maxWidth));
    }
    if (effectiveAudioIndex !== null) {
      hlsParams.set('AudioStreamIndex', String(effectiveAudioIndex));
    }
    if (needsBurnIn) {
      hlsParams.set('SubtitleStreamIndex', String(options.burnInSubtitleIndex));
      hlsParams.set('SubtitleMethod', 'Encode');
    }
    hlsUrl = `${session.serverUrl}/Videos/${item.id}/master.m3u8?${hlsParams.toString()}`;
  }

  const isVideoTranscoded =
    forceVideoTranscode ||
    needsBurnIn ||
    !fitsSelectedQuality ||
    !source.TranscodingUrl ||
    transcodeReasons.some((r) => VIDEO_TRANSCODE_REASONS.has(r));
  const playMethod: StreamPlayMethod = isVideoTranscoded ? 'Transcode' : 'DirectStream';

  return {
    streamUrl: hlsUrl,
    isHls: true,
    playMethod,
    transcodeReasons,
    mediaSourceId,
    playSessionId,
    audioTracks,
    defaultAudioIndex,
    subtitles,
    sourceBitrate,
    sourceSizeBytes,
    sourceWidth,
    sourceHeight,
    videoCodec,
    videoRange,
    audioCodec,
    audioChannels,
    container,
  };
}

/**
 * Warms Jellyfin PlaybackInfo in the background (while user views DetailModal or nears end of an episode)
 * so tapping Play starts with 0ms PlaybackInfo wait. For Direct Play MP4s, also warms both the first 256 KB
 * and final 768 KB (trailing moov atom on non-faststart MP4s) in Google Drive rclone's VFS SSD cache.
 */
export function prefetchPlaybackInfo(
  session: AuthSession,
  item: MediaItem,
  quality: QualityPreset = 'auto'
): void {
  if (session.isDemo || item.type === 'Series') return;
  const effectiveOptions = withCompatPlaybackOptions(item.id, {});
  const key = buildPlaybackCacheKey(item.id, quality, effectiveOptions);
  const cached = playbackPrefetchCache.get(key);
  if (cached && Date.now() - cached.ts < PREFETCH_TTL_MS) return;
  if (playbackInFlight.has(key)) return;

  const promise = fetchPlaybackInfoUncached(session, item, quality, effectiveOptions)
    .then((info) => {
      playbackPrefetchCache.set(key, { info, ts: Date.now() });
      warmDirectPlayRanges(info);
      // Only pre-warm standalone external (.srt/.vtt) subtitles in background; never kick off
      // full-file MKV FFmpeg subtitle demuxing on Google Drive before video playback starts!
      const activeAudio =
        info.audioTracks.find((a) => a.index === info.defaultAudioIndex) || info.audioTracks[0];
      const subPrefs = loadSubtitlePreferences();
      const preferredSub = pickPreferredSubtitleTrack(info.subtitles, {
        preferredLanguage: subPrefs.preferredLanguage,
        appLang: getAppLanguage(),
        activeAudioLanguage: activeAudio?.language,
        activeAudioLabel: activeAudio?.label,
      });
      if (preferredSub?.isText && preferredSub.isExternal && preferredSub.url) {
        prefetchSubtitleCues(
          preferredSub.url,
          authHeaderFor(preferredSub.url, session.serverUrl, buildAuthHeader(session.accessToken))
        );
      }
      return info;
    })
    .finally(() => {
      playbackInFlight.delete(key);
    });

  playbackInFlight.set(key, promise);
  promise.catch(() => {});
}

export async function getPlaybackInfo(
  session: AuthSession,
  item: MediaItem,
  quality: QualityPreset = 'auto',
  options: PlaybackOptions = {}
): Promise<PlaybackInfo> {
  const effectiveOptions = withCompatPlaybackOptions(item.id, options);
  const key = buildPlaybackCacheKey(item.id, quality, effectiveOptions);

  if (!effectiveOptions.bypassCache) {
    const cached = playbackPrefetchCache.get(key);
    if (cached && Date.now() - cached.ts < PREFETCH_TTL_MS) {
      playbackPrefetchCache.delete(key);
      warmDirectPlayRanges(cached.info);
      return cached.info;
    }
    const inFlight = playbackInFlight.get(key);
    if (inFlight) {
      const info = await inFlight;
      playbackPrefetchCache.delete(key);
      warmDirectPlayRanges(info);
      return info;
    }
  }

  const info = await fetchPlaybackInfoUncached(session, item, quality, effectiveOptions);
  warmDirectPlayRanges(info);
  return info;
}

/**
 * Requests a dedicated, server-authorized PlaybackInfo + TranscodingUrl specifically for Chromecast
 * so the TV gets its own real PlaySessionId (never conflicting with the paused phone session)
 * and a smooth Chromecast-friendly bitrate cap (8 Mbps default).
 */
export async function getCastPlaybackInfo(
  session: AuthSession,
  item: MediaItem,
  quality: QualityPreset,
  options: PlaybackOptions = {}
): Promise<{ streamUrl: string; isHls: boolean; playSessionId: string; mediaSourceId: string }> {
  if (session.isDemo) {
    const url = item.demoStreamUrl || 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8';
    return {
      streamUrl: url,
      isHls: url.endsWith('.m3u8'),
      playSessionId: `demo-cast-${Date.now()}`,
      mediaSourceId: item.id,
    };
  }

  const preset = QUALITY_OPTIONS.find((q) => q.id === quality) || QUALITY_OPTIONS[0];
  const maxBitrate = preset.videoBitrate ?? 8_000_000;
  const needsBurnIn = options.burnInSubtitleIndex !== undefined && options.burnInSubtitleIndex !== null;
  const hasExplicitAudio = options.audioStreamIndex !== undefined && options.audioStreamIndex !== null;

  const body: Record<string, unknown> = {
    DeviceProfile: {
      MaxStreamingBitrate: maxBitrate,
      DirectPlayProfiles:
        quality !== 'auto' || needsBurnIn || hasExplicitAudio
          ? []
          : [
              {
                Container: 'mp4,m4v,webm',
                Type: 'Video',
                VideoCodec: 'h264,vp9',
                AudioCodec: 'aac,mp3,opus',
              },
            ],
      TranscodingProfiles: [
        {
          Container: 'ts',
          Type: 'Video',
          VideoCodec: 'h264',
          AudioCodec: 'aac',
          Protocol: 'hls',
          Context: 'Streaming',
          MaxAudioChannels: '2',
          SegmentLength: 6,
          MinSegments: 2,
          BreakOnNonKeyFrames: true,
        },
      ],
      SubtitleProfiles: [
        { Format: 'vtt', Method: 'External' },
        { Format: 'srt', Method: 'External' },
        { Format: 'pgssub', Method: 'Encode' },
        { Format: 'dvdsub', Method: 'Encode' },
      ],
    },
    SubtitleStreamIndex: needsBurnIn ? options.burnInSubtitleIndex : -1,
  };

  if (hasExplicitAudio) {
    body.AudioStreamIndex = options.audioStreamIndex;
  }

  const res = await fetch(
    `${session.serverUrl}/Items/${item.id}/PlaybackInfo?UserId=${session.userId}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `MediaBrowser Client="QualiadeptCast", Device="Chromecast", DeviceId="${getDeviceId()}-cast", Version="${APP_VERSION_NAME || '1.0.0'}", Token="${session.accessToken}"`,
      },
      body: JSON.stringify(body),
    }
  );

  if (!res.ok) throw new Error(`Cast playback info failed (HTTP ${res.status})`);
  const data = await res.json();
  const source = data.MediaSources?.[0];
  if (!source) throw new Error('No playable media source found for Cast.');

  const playSessionId: string = data.PlaySessionId || crypto.randomUUID();
  const mediaSourceId: string = source.Id;
  const token = encodeURIComponent(session.accessToken);

  const canDirectPlay =
    quality === 'auto' &&
    !needsBurnIn &&
    !hasExplicitAudio &&
    source.SupportsDirectPlay &&
    ['mp4', 'm4v', 'webm'].includes((source.Container || '').toLowerCase());

  // The Chromecast receiver fetches these URLs itself and cannot send headers, so every Cast URL
  // keeps its token (api_key here, ApiKey in Jellyfin's TranscodingUrl).
  if (canDirectPlay) {
    return {
      streamUrl: `${session.serverUrl}/Videos/${item.id}/stream?static=true&mediaSourceId=${mediaSourceId}&api_key=${token}`,
      isHls: false,
      playSessionId,
      mediaSourceId,
    };
  }

  if (source.TranscodingUrl) {
    return {
      streamUrl: new URL(source.TranscodingUrl, session.serverUrl).toString(),
      isHls: true,
      playSessionId,
      mediaSourceId,
    };
  }

  const audioBitrate = 192_000;
  const videoBitrate = Math.max(500_000, maxBitrate - audioBitrate);
  const fallbackParams = new URLSearchParams({
    MediaSourceId: mediaSourceId,
    PlaySessionId: playSessionId,
    VideoCodec: 'h264',
    AudioCodec: 'aac',
    AudioBitrate: String(audioBitrate),
    VideoBitrate: String(videoBitrate),
    TranscodingMaxAudioChannels: '2',
    SegmentContainer: 'ts',
    SegmentLength: '6',
    MinSegments: '2',
    BreakOnNonKeyFrames: 'true',
    DeviceId: `${getDeviceId()}-cast`,
    api_key: session.accessToken,
  });
  if (preset.maxWidth) fallbackParams.set('MaxWidth', String(preset.maxWidth));
  if (hasExplicitAudio) fallbackParams.set('AudioStreamIndex', String(options.audioStreamIndex));
  if (needsBurnIn) {
    fallbackParams.set('SubtitleStreamIndex', String(options.burnInSubtitleIndex));
    fallbackParams.set('SubtitleMethod', 'Encode');
  }

  return {
    streamUrl: `${session.serverUrl}/Videos/${item.id}/master.m3u8?${fallbackParams.toString()}`,
    isHls: true,
    playSessionId,
    mediaSourceId,
  };
}

// The final position report of each title whose player is closing (sent while it unmounts), so the
// app can wait for THAT title's report before refreshing Continue Watching and its progress. Kept
// per title: a slow stop of another title (an earlier close, a quality switch, a cancelled download)
// must not stand in for the report of the player that is closing now.
const pendingStopReports = new Map<string, Promise<void>>();
const stopSettledAt = new Map<string, number>();
let latestStopReport: Promise<void> | null = null;
let latestStopSettledAt = 0;

/**
 * Resolves once the final position report (/Sessions/Playing/Stopped) of itemId (or of the latest
 * title when itemId is omitted) has reached the server, so a refresh right after closing the player
 * sees the saved position. A report that has not started yet (the player unmounts just after the
 * close handler runs) is waited for up to graceMs; a newer report for the same title that starts
 * while waiting is waited for too. The whole wait never exceeds timeoutMs and never rejects.
 */
export async function waitForStopReport(
  itemId?: string,
  graceMs = 500,
  timeoutMs = 4000
): Promise<void> {
  const calledAt = Date.now();
  const deadline = calledAt + timeoutMs;
  const pendingNow = () => (itemId ? pendingStopReports.get(itemId) : latestStopReport) ?? null;
  const settledAt = () => (itemId ? stopSettledAt.get(itemId) ?? 0 : latestStopSettledAt);
  while (!pendingNow() && settledAt() < calledAt && Date.now() - calledAt < graceMs) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  let pending = pendingNow();
  while (pending && Date.now() < deadline) {
    const current: Promise<void> = pending;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      current.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    const next = pendingNow();
    pending = next && next !== current ? next : null;
  }
}

export async function reportPlaybackProgress(
  session: AuthSession,
  itemId: string,
  mediaSourceId: string,
  playSessionId: string,
  positionSeconds: number,
  isPaused: boolean,
  event: 'start' | 'progress' | 'stop',
  playMethod: StreamPlayMethod = 'Transcode'
): Promise<void> {
  if (session.isDemo) return;

  const endpoint =
    event === 'start'
      ? '/Sessions/Playing'
      : event === 'stop'
      ? '/Sessions/Playing/Stopped'
      : '/Sessions/Playing/Progress';

  const authHeader = buildAuthHeader(session.accessToken);
  const keepalive = event === 'stop';

  // Non-blocking telemetry: never throws
  const send: Promise<void> = fetch(`${session.serverUrl}${endpoint}`, {
    method: 'POST',
    keepalive,
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader,
    },
    body: JSON.stringify({
      ItemId: itemId,
      MediaSourceId: mediaSourceId,
      PlaySessionId: playSessionId,
      PositionTicks: Math.floor(positionSeconds * 10_000_000),
      IsPaused: isPaused,
      PlayMethod: playMethod,
    }),
  }).then(
    () => undefined,
    () => undefined
  );

  if (event === 'stop') {
    const tracked: Promise<void> = send.then(() => {
      // The cached details still hold the position from before this playback
      itemDetailsCache.delete(`${session.userId}:${itemId}`);
      const settled = Date.now();
      stopSettledAt.set(itemId, settled);
      latestStopSettledAt = settled;
      if (pendingStopReports.get(itemId) === tracked) pendingStopReports.delete(itemId);
      if (latestStopReport === tracked) latestStopReport = null;
    });
    pendingStopReports.set(itemId, tracked);
    latestStopReport = tracked;
  }
  await send;

  // Immediately terminate any server-side FFmpeg process for this PlaySessionId so rapid quality
  // switches or 10-15 family members browsing never leave zombie transcodes filling CPU or cache.
  if (event === 'stop' && playSessionId) {
    const params = new URLSearchParams({
      deviceId: getDeviceId(),
      playSessionId,
    });
    fetch(`${session.serverUrl}/Videos/ActiveEncodings?${params.toString()}`, {
      method: 'DELETE',
      keepalive: true,
      headers: { Authorization: authHeader },
    }).catch(() => {});
  }
}

export type DownloadPresetId = 'standard' | 'high' | 'saver' | 'original';

export interface DownloadStreamInfo {
  downloadUrl: string;
  playSessionId: string;
  mediaSourceId: string;
  container: string;
  fileSizeBytes?: number;
  estimatedBytes?: number;
  isTranscoded: boolean;
  subtitles: SubtitleTrack[];
}

const DOWNLOAD_BITRATES: Record<DownloadPresetId, { bitrate?: number; maxWidth?: number }> = {
  standard: { bitrate: 2_200_000, maxWidth: 1280 },
  high: { bitrate: 5_000_000, maxWidth: 1920 },
  saver: { bitrate: 1_100_000, maxWidth: 854 },
  original: {},
};

/**
 * Negotiates a progressive MP4 (or direct original) download URL via Jellyfin PlaybackInfo
 * so users can download compact 720p (~1.3 GB) or 1080p (~3 GB) offline copies instead of 10+ GB masters,
 * while still supporting 0%-CPU Direct Download whenever the source already fits the chosen size cap.
 */
export async function getDownloadStreamInfo(
  session: AuthSession,
  item: MediaItem,
  presetId: DownloadPresetId,
  forInAppPlayer = true
): Promise<DownloadStreamInfo> {
  if (session.isDemo) {
    throw new Error('Offline downloads require signing in to your Jellyfin server.');
  }

  const spec = DOWNLOAD_BITRATES[presetId];
  const maxBitrate = spec.bitrate ?? 80_000_000;
  // In-app downloads fetch with the Authorization header (offlineDownloads.ts), so their URLs carry no
  // token. A "save to device" link is downloaded by the browser itself and cannot send headers.
  const forDevice = (url: string): string =>
    forInAppPlayer ? url : withUrlToken(url, session.accessToken, session.serverUrl);

  const playbackBody: Record<string, unknown> = {
    MaxStreamingBitrate: maxBitrate,
    EnableDirectPlay: true,
    EnableDirectStream: true,
    EnableTranscoding: true,
    AllowVideoStreamCopy: true,
    AllowAudioStreamCopy: true,
    SubtitleStreamIndex: -1,
    DeviceProfile: {
      MaxStreamingBitrate: maxBitrate,
      DirectPlayProfiles: [
        {
          Container: 'mp4,m4v,webm',
          Type: 'Video',
          VideoCodec: getDirectPlayVideoCodecs(),
          AudioCodec: 'aac,mp3,opus',
        },
      ],
      CodecProfiles: spec.maxWidth
        ? [
            {
              Type: 'Video',
              Codec: 'h264,hevc,vp9,av1,mpeg4,mpeg2video',
              Conditions: [
                {
                  Condition: 'LessThanEqual',
                  Property: 'Width',
                  Value: String(spec.maxWidth),
                  IsRequired: false,
                },
              ],
            },
          ]
        : [],
      TranscodingProfiles: [
        {
          Container: 'mp4',
          Type: 'Video',
          VideoCodec: 'h264',
          AudioCodec: 'aac',
          Protocol: 'http',
          Context: 'Static',
          MaxAudioChannels: '2',
        },
      ],
      SubtitleProfiles: [
        { Format: 'vtt', Method: 'External' },
        { Format: 'srt', Method: 'External' },
        { Format: 'ass', Method: 'External' },
        { Format: 'ssa', Method: 'External' },
        { Format: 'subrip', Method: 'External' },
      ],
    },
  };

  const res = await fetch(
    `${session.serverUrl}/Items/${item.id}/PlaybackInfo?UserId=${session.userId}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: buildAuthHeader(session.accessToken),
      },
      body: JSON.stringify(playbackBody),
    }
  );

  if (!res.ok) throw new Error(`Failed to prepare download (HTTP ${res.status})`);
  const data = await res.json();
  const source = data.MediaSources?.[0];
  if (!source) throw new Error('No downloadable media source found.');

  const playSessionId: string = data.PlaySessionId || crypto.randomUUID();
  const mediaSourceId: string = source.Id;
  const streams: RawMediaStream[] = source.MediaStreams || [];
  const sourceContainer = (source.Container || 'mp4').toLowerCase();
  const sourceSize: number | undefined = typeof source.Size === 'number' ? source.Size : undefined;
  const videoStream = streams.find((s) => s.Type === 'Video');
  const sourceBitrate: number | undefined =
    typeof source.Bitrate === 'number' ? source.Bitrate : videoStream?.BitRate;
  const sourceWidth: number | undefined = videoStream?.Width;

  const subtitles: SubtitleTrack[] = streams
    .filter((s) => s.Type === 'Subtitle' && Boolean(s.IsTextSubtitleStream))
    .map((s) => ({
      index: s.Index,
      label: formatSubtitleLabel(s),
      language: s.Language || 'und',
      isText: true,
      codec: s.Codec,
      isDefault: Boolean(s.IsDefault),
      isForced: Boolean(s.IsForced),
      url: `${session.serverUrl}/Videos/${item.id}/${mediaSourceId}/Subtitles/${s.Index}/0/Stream.vtt`,
    }));

  // Direct device save of raw Original file
  if (presetId === 'original' && !forInAppPlayer) {
    return {
      downloadUrl: forDevice(`${session.serverUrl}/Items/${item.id}/Download`),
      playSessionId,
      mediaSourceId,
      container: sourceContainer,
      fileSizeBytes: sourceSize,
      estimatedBytes: sourceSize,
      isTranscoded: false,
      subtitles,
    };
  }

  const fitsPreset =
    presetId === 'original' ||
    ((!sourceBitrate || sourceBitrate <= maxBitrate * 1.15) &&
      (!spec.maxWidth || !sourceWidth || sourceWidth <= spec.maxWidth));

  const isBrowserPlayableContainer = ['mp4', 'm4v', 'webm'].includes(sourceContainer);

  if (fitsPreset && source.SupportsDirectPlay && isBrowserPlayableContainer) {
    return {
      downloadUrl: forDevice(
        `${session.serverUrl}/Videos/${item.id}/stream.${sourceContainer}?static=true&mediaSourceId=${mediaSourceId}`
      ),
      playSessionId,
      mediaSourceId,
      container: sourceContainer,
      fileSizeBytes: sourceSize,
      estimatedBytes: sourceSize,
      isTranscoded: false,
      subtitles,
    };
  }

  const runtimeSec = item.runtimeTicks
    ? item.runtimeTicks / 10_000_000
    : (item.runtimeMinutes || 60) * 60;
  const estimatedBytes = spec.bitrate
    ? Math.round((runtimeSec * (spec.bitrate + 160_000)) / 8)
    : sourceSize;

  let downloadUrl: string;
  if (source.TranscodingUrl && !source.TranscodingUrl.includes('.m3u8')) {
    const parsed = new URL(source.TranscodingUrl, session.serverUrl);
    parsed.searchParams.delete('SubtitleStreamIndex');
    parsed.searchParams.delete('SubtitleMethod');
    downloadUrl = forDevice(stripUrlToken(parsed.toString()));
  } else {
    const audioBitrate = 160_000;
    const videoBitrate = Math.max(450_000, (spec.bitrate ?? 8_000_000) - audioBitrate);
    const params = new URLSearchParams({
      MediaSourceId: mediaSourceId,
      PlaySessionId: playSessionId,
      VideoCodec: 'h264',
      AudioCodec: 'aac',
      AudioBitrate: String(audioBitrate),
      VideoBitrate: String(videoBitrate),
      TranscodingMaxAudioChannels: '2',
      DeviceId: `${getDeviceId()}-dl`,
    });
    if (spec.maxWidth) {
      params.set('MaxWidth', String(spec.maxWidth));
    }
    if (typeof source.DefaultAudioStreamIndex === 'number') {
      params.set('AudioStreamIndex', String(source.DefaultAudioStreamIndex));
    }
    downloadUrl = forDevice(`${session.serverUrl}/Videos/${item.id}/stream.mp4?${params.toString()}`);
  }

  return {
    downloadUrl,
    playSessionId,
    mediaSourceId,
    container: 'mp4',
    estimatedBytes,
    isTranscoded: true,
    subtitles,
  };
}

// ============================================================================
// Admin-Only Family Account Management (requires session.isAdmin === true)
// ============================================================================

interface RawJellyfinUserPolicy {
  IsAdministrator?: boolean;
  IsHidden?: boolean;
  IsDisabled?: boolean;
  MaxParentalRating?: number | null;
  EnableMediaPlayback?: boolean;
  EnableAudioPlaybackTranscoding?: boolean;
  EnableVideoPlaybackTranscoding?: boolean;
  EnablePlaybackRemuxing?: boolean;
  EnableContentDeletion?: boolean;
  EnableAllFolders?: boolean;
  MaxActiveSessions?: number;
  AuthenticationProviderId?: string;
  PasswordResetProviderId?: string;
  [key: string]: unknown;
}

interface RawJellyfinUser {
  Id: string;
  Name: string;
  LastActivityDate?: string;
  Policy?: RawJellyfinUserPolicy;
}

function ratingToParentalTier(maxRating?: number | null): ParentalTier {
  if (typeof maxRating !== 'number') return 'adult';
  if (maxRating <= 5) return 'kids';
  if (maxRating <= 7) return 'teen';
  return 'adult';
}

function parentalTierToRating(tier: ParentalTier): number | null {
  if (tier === 'kids') return 5; // PG & below
  if (tier === 'teen') return 7; // PG-13 & below
  return null; // Unrestricted
}

function mapFamilyUser(raw: RawJellyfinUser): FamilyUser {
  const p = raw.Policy || {};
  const maxRating = typeof p.MaxParentalRating === 'number' ? p.MaxParentalRating : null;
  return {
    id: raw.Id,
    name: raw.Name,
    isAdmin: Boolean(p.IsAdministrator),
    isDisabled: Boolean(p.IsDisabled),
    isHidden: Boolean(p.IsHidden),
    parentalTier: ratingToParentalTier(maxRating),
    maxParentalRating: maxRating,
    allowTranscoding: p.EnableVideoPlaybackTranscoding !== false,
    maxActiveSessions: typeof p.MaxActiveSessions === 'number' ? p.MaxActiveSessions : 0,
    lastActivityDate: raw.LastActivityDate,
  };
}

export async function fetchAllFamilyUsers(session: AuthSession): Promise<FamilyUser[]> {
  if (session.isDemo || !session.isAdmin) return [];
  const res = await fetch(`${session.serverUrl}/Users`, {
    headers: { Authorization: buildAuthHeader(session.accessToken) },
  });
  if (!res.ok) throw new Error(`Could not load family accounts (HTTP ${res.status})`);
  const data = (await res.json()) as RawJellyfinUser[];
  return data
    .map(mapFamilyUser)
    .sort((a, b) => Number(b.isAdmin) - Number(a.isAdmin) || a.name.localeCompare(b.name));
}

export async function fetchActiveStreams(session: AuthSession): Promise<ActiveStreamSession[]> {
  if (session.isDemo || !session.isAdmin) return [];
  try {
    const res = await fetch(`${session.serverUrl}/Sessions`, {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as Array<{
      Id: string;
      UserId?: string;
      UserName?: string;
      DeviceName?: string;
      Client?: string;
      NowPlayingItem?: {
        Name?: string;
        SeriesName?: string;
        ParentIndexNumber?: number;
        IndexNumber?: number;
      };
      PlayState?: {
        PlayMethod?: string;
        IsPaused?: boolean;
      };
    }>;
    return data
      .filter((s) => Boolean(s.NowPlayingItem?.Name))
      .map((s) => {
        const item = s.NowPlayingItem!;
        const title = item.SeriesName
          ? `${item.SeriesName} · S${item.ParentIndexNumber ?? 1}E${item.IndexNumber ?? 1} · ${item.Name}`
          : item.Name || 'Playing';
        return {
          id: s.Id,
          userId: s.UserId || '',
          username: s.UserName || 'Unknown',
          deviceName: s.DeviceName || 'Device',
          client: s.Client || 'Player',
          nowPlayingTitle: title,
          playMethod: s.PlayState?.PlayMethod || 'DirectPlay',
          isPaused: Boolean(s.PlayState?.IsPaused),
        };
      });
  } catch {
    return [];
  }
}

export interface CreateFamilyUserInput {
  name: string;
  password: string;
  parentalTier: ParentalTier;
  allowTranscoding: boolean;
  maxActiveSessions: number;
  showOnSharedLogin: boolean;
}

/**
 * Creates a strictly non-admin Jellyfin user with isolated watch history, My List,
 * parental rating cap, and safe stream limits so only the owner account remains administrator.
 */
export async function createFamilyUser(
  session: AuthSession,
  input: CreateFamilyUserInput
): Promise<FamilyUser> {
  if (!session.isAdmin || session.isDemo) {
    throw new Error('Only the administrator can create family accounts.');
  }
  const cleanName = input.name.trim();
  if (!cleanName) throw new Error('Please enter a username.');
  if (input.password.length < 4) {
    throw new Error('Please use a password with at least 4 characters.');
  }

  const createRes = await fetch(`${session.serverUrl}/Users/New`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: buildAuthHeader(session.accessToken),
    },
    body: JSON.stringify({
      Name: cleanName,
      Password: input.password,
    }),
  });

  if (!createRes.ok) {
    const detail = await createRes.text().catch(() => '');
    throw new Error(detail.trim() || `Could not create user (HTTP ${createRes.status})`);
  }

  const created = (await createRes.json()) as RawJellyfinUser;
  let basePolicy: RawJellyfinUserPolicy = created.Policy || {};
  try {
    const fullRes = await fetchWithRetry(`${session.serverUrl}/Users/${created.Id}`, {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    });
    if (fullRes.ok) {
      const fullUser = (await fullRes.json()) as RawJellyfinUser;
      if (fullUser.Policy) basePolicy = fullUser.Policy;
    }
  } catch {
    // Fall back to created.Policy
  }

  const safePolicy: RawJellyfinUserPolicy = {
    ...basePolicy,
    IsAdministrator: false,
    IsDisabled: false,
    IsHidden: !input.showOnSharedLogin,
    EnableRemoteAccess: true,
    EnableAllDevices: true,
    EnableAllChannels: true,
    EnableAllFolders: true,
    EnableContentDeletion: false,
    EnableContentDownloading: true,
    EnableMediaPlayback: true,
    EnableAudioPlaybackTranscoding: true,
    EnableVideoPlaybackTranscoding: input.allowTranscoding,
    EnablePlaybackRemuxing: true,
    InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1,
    MaxParentalRating: parentalTierToRating(input.parentalTier),
    MaxActiveSessions: Math.max(0, Math.min(5, input.maxActiveSessions)),
    AuthenticationProviderId:
      basePolicy.AuthenticationProviderId ||
      'Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider',
    PasswordResetProviderId:
      basePolicy.PasswordResetProviderId ||
      'Jellyfin.Server.Implementations.Users.DefaultPasswordResetProvider',
  };

  const policyRes = await fetchWithRetry(`${session.serverUrl}/Users/${created.Id}/Policy`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: buildAuthHeader(session.accessToken),
    },
    body: JSON.stringify(safePolicy),
  });

  if (!policyRes.ok) {
    throw new Error(`User created, but applying family limits failed (HTTP ${policyRes.status})`);
  }

  return mapFamilyUser({ ...created, Policy: safePolicy });
}

export async function updateFamilyUserPolicy(
  session: AuthSession,
  userId: string,
  patch: {
    parentalTier?: ParentalTier;
    allowTranscoding?: boolean;
    isDisabled?: boolean;
    showOnSharedLogin?: boolean;
    maxActiveSessions?: number;
  }
): Promise<FamilyUser> {
  if (!session.isAdmin || session.isDemo) {
    throw new Error('Only the administrator can update family accounts.');
  }

  const getRes = await fetchWithRetry(`${session.serverUrl}/Users/${userId}`, {
    headers: { Authorization: buildAuthHeader(session.accessToken) },
  });
  if (!getRes.ok) throw new Error(`Could not fetch user settings (HTTP ${getRes.status})`);
  const existing = (await getRes.json()) as RawJellyfinUser;
  const currentPolicy: RawJellyfinUserPolicy = existing.Policy || {};

  const nextPolicy: RawJellyfinUserPolicy = {
    ...currentPolicy,
    // Never elevate a non-admin account through the family panel
    IsAdministrator: Boolean(currentPolicy.IsAdministrator),
    EnableContentDeletion: Boolean(currentPolicy.IsAdministrator)
      ? Boolean(currentPolicy.EnableContentDeletion)
      : false,
    // Always guarantee remote 5G/Wi-Fi access, all devices, and offline downloads stay allowed
    EnableRemoteAccess: true,
    EnableAllDevices: true,
    EnableAllChannels: true,
    EnableAllFolders: true,
    EnableMediaPlayback: true,
    EnableContentDownloading: true,
    InvalidLoginAttemptCount: 0,
    LoginAttemptsBeforeLockout: -1,
  };

  if (patch.parentalTier !== undefined) {
    nextPolicy.MaxParentalRating = parentalTierToRating(patch.parentalTier);
  }
  if (patch.allowTranscoding !== undefined) {
    nextPolicy.EnableVideoPlaybackTranscoding = patch.allowTranscoding;
  }
  if (patch.isDisabled !== undefined && !currentPolicy.IsAdministrator) {
    nextPolicy.IsDisabled = patch.isDisabled;
  }
  if (patch.showOnSharedLogin !== undefined) {
    nextPolicy.IsHidden = !patch.showOnSharedLogin;
  }
  if (patch.maxActiveSessions !== undefined) {
    nextPolicy.MaxActiveSessions = Math.max(0, Math.min(5, patch.maxActiveSessions));
  }

  const postRes = await fetchWithRetry(`${session.serverUrl}/Users/${userId}/Policy`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: buildAuthHeader(session.accessToken),
    },
    body: JSON.stringify(nextPolicy),
  });
  if (!postRes.ok) throw new Error(`Failed to save user settings (HTTP ${postRes.status})`);

  return mapFamilyUser({ ...existing, Policy: nextPolicy });
}

export async function resetFamilyUserPassword(
  session: AuthSession,
  userId: string,
  newPassword: string
): Promise<void> {
  if (!session.isAdmin || session.isDemo) {
    throw new Error('Only the administrator can reset passwords.');
  }
  if (newPassword.length < 4) {
    throw new Error('New password must be at least 4 characters.');
  }

  const res = await fetch(`${session.serverUrl}/Users/${userId}/Password`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: buildAuthHeader(session.accessToken),
    },
    body: JSON.stringify({
      NewPw: newPassword,
      ResetPassword: false,
    }),
  });
  if (!res.ok) throw new Error(`Failed to reset password (HTTP ${res.status})`);
}

export async function deleteFamilyUser(session: AuthSession, userId: string): Promise<void> {
  if (!session.isAdmin || session.isDemo) {
    throw new Error('Only the administrator can delete accounts.');
  }
  if (userId === session.userId) {
    throw new Error('You cannot delete your own admin account.');
  }

  const res = await fetch(`${session.serverUrl}/Users/${userId}`, {
    method: 'DELETE',
    headers: { Authorization: buildAuthHeader(session.accessToken) },
  });
  if (!res.ok) throw new Error(`Failed to delete account (HTTP ${res.status})`);
  removeSavedProfile(userId);
}

// ---------------------------------------------------------------------------
// Automatic Romanian Subtitle Check, Remote Search & Download (Jellyfin API)
// ---------------------------------------------------------------------------

export interface RemoteSubtitleCandidate {
  id: string;
  name: string;
  providerName?: string;
  format?: string;
  language?: string;
  isHashMatch?: boolean;
  communityRating?: number;
  downloadCount?: number;
  hearingImpaired?: boolean;
  aiTranslated?: boolean;
  machineTranslated?: boolean;
  forced?: boolean;
}

export type AutoRomanianSubtitleStatus =
  | 'already_present'
  | 'downloaded'
  | 'not_found'
  | 'no_permission'
  | 'error';

export interface AutoRomanianSubtitleResult {
  status: AutoRomanianSubtitleStatus;
  subtitles?: SubtitleTrack[];
  romanianTrack?: SubtitleTrack;
  providerName?: string;
}

const autoSubInFlight = new Map<string, Promise<AutoRomanianSubtitleResult>>();
const autoSubAttempted = new Map<string, AutoRomanianSubtitleStatus>();

export function invalidateItemSubtitleCaches(session: AuthSession, itemId: string): void {
  itemDetailsCache.delete(`${session.userId}:${itemId}`);
  const prefix = `${itemId}:`;
  for (const key of playbackPrefetchCache.keys()) {
    if (key.startsWith(prefix)) {
      playbackPrefetchCache.delete(key);
    }
  }
}

function rankRemoteSubtitleCandidate(c: RemoteSubtitleCandidate): number {
  let score = 0;
  if (c.isHashMatch) score += 100;
  const fmt = (c.format || '').toLowerCase();
  if (fmt === 'srt' || fmt === 'vtt' || fmt === 'ass' || fmt === 'ssa' || fmt === 'subrip') {
    score += 30;
  }
  if (c.forced) score -= 45;
  if (c.aiTranslated || c.machineTranslated) score -= 25;
  if (c.hearingImpaired) score -= 8;
  if (c.downloadCount && c.downloadCount > 0) {
    score += Math.min(22, Math.log10(c.downloadCount + 1) * 6);
  }
  if (c.communityRating && c.communityRating > 0) {
    score += Math.min(10, c.communityRating);
  }
  return score;
}

/**
 * Queries Jellyfin's installed subtitle providers (e.g. OpenSubtitles, Podnapisi)
 * for Romanian subtitles (`rum`, with `ron` fallback).
 */
export async function searchRemoteRomanianSubtitles(
  session: AuthSession,
  itemId: string
): Promise<{ candidates: RemoteSubtitleCandidate[]; permissionDenied?: boolean }> {
  if (session.isDemo) return { candidates: [] };

  const headers = { Authorization: buildAuthHeader(session.accessToken) };
  for (const langCode of ['rum', 'ron']) {
    try {
      const res = await fetchWithRetry(
        `${session.serverUrl}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${langCode}`,
        { headers },
        { timeoutMs: 14_000, retries: 0 }
      );
      if (res.status === 401 || res.status === 403) {
        return { candidates: [], permissionDenied: true };
      }
      if (!res.ok) continue;
      const rawList = (await res.json()) as Array<{
        Id?: string;
        Name?: string;
        ProviderName?: string;
        Format?: string;
        ThreeLetterISOLanguageName?: string;
        IsHashMatch?: boolean;
        CommunityRating?: number;
        DownloadCount?: number;
        HearingImpaired?: boolean;
        AiTranslated?: boolean;
        MachineTranslated?: boolean;
        Forced?: boolean;
      }>;
      if (!Array.isArray(rawList) || rawList.length === 0) continue;

      const candidates: RemoteSubtitleCandidate[] = rawList
        .filter((r) => Boolean(r.Id))
        .map((r) => ({
          id: r.Id!,
          name: r.Name || 'Romanian',
          providerName: r.ProviderName,
          format: r.Format,
          language: r.ThreeLetterISOLanguageName || langCode,
          isHashMatch: Boolean(r.IsHashMatch),
          communityRating: r.CommunityRating,
          downloadCount: r.DownloadCount,
          hearingImpaired: Boolean(r.HearingImpaired),
          aiTranslated: Boolean(r.AiTranslated),
          machineTranslated: Boolean(r.MachineTranslated),
          forced: Boolean(r.Forced),
        }))
        .sort((a, b) => rankRemoteSubtitleCandidate(b) - rankRemoteSubtitleCandidate(a));

      if (candidates.length > 0) {
        return { candidates };
      }
    } catch {
      // Try next code or fail silently
    }
  }
  return { candidates: [] };
}

/**
 * Fetches fresh subtitle tracks (with ready-to-fetch WebVTT URLs) from Jellyfin
 * bypassing local caches — used right after downloading a remote subtitle.
 */
export async function fetchFreshSubtitleTracks(
  session: AuthSession,
  itemId: string,
  preferredMediaSourceId?: string
): Promise<SubtitleTrack[]> {
  if (session.isDemo) return [];
  const res = await fetchWithRetry(
    `${session.serverUrl}/Users/${session.userId}/Items/${encodeURIComponent(itemId)}`,
    {
      headers: { Authorization: buildAuthHeader(session.accessToken) },
    },
    { timeoutMs: 10_000, retries: 1 }
  );
  if (!res.ok) return [];
  const raw = (await res.json()) as {
    MediaSources?: Array<{ Id?: string; MediaStreams?: RawMediaStream[] }>;
  };
  const source =
    (preferredMediaSourceId
      ? raw.MediaSources?.find((ms) => ms.Id === preferredMediaSourceId)
      : undefined) || raw.MediaSources?.[0];
  const mediaSourceId = source?.Id || preferredMediaSourceId || itemId;
  const streams = source?.MediaStreams || [];

  return streams
    .filter((s) => s.Type === 'Subtitle')
    .map((s) => {
      const isText = Boolean(s.IsTextSubtitleStream);
      const url = isText
        ? `${session.serverUrl}/Videos/${itemId}/${mediaSourceId}/Subtitles/${s.Index}/0/Stream.vtt`
        : undefined;
      return {
        index: s.Index,
        label: formatSubtitleLabel(s),
        language: s.Language || 'und',
        isText,
        isExternal: Boolean(s.IsExternal),
        codec: s.Codec,
        isDefault: Boolean(s.IsDefault),
        isForced: Boolean(s.IsForced),
        url,
      };
    });
}

/**
 * Automatically verifies whether an item has Romanian subtitles; if missing,
 * queries Jellyfin's remote subtitle providers (OpenSubtitles, etc.), downloads
 * the highest-ranked Romanian match into Jellyfin (persisted for all family
 * devices), invalidates caches, and returns the updated subtitle track list.
 */
export async function autoEnsureRomanianSubtitle(
  session: AuthSession,
  itemId: string,
  options: { force?: boolean; mediaSourceId?: string } = {}
): Promise<AutoRomanianSubtitleResult> {
  if (session.isDemo) {
    return { status: 'not_found' };
  }

  const dedupeKey = `${session.userId}:${itemId}`;
  const existing = autoSubInFlight.get(dedupeKey);
  if (existing) return existing;

  if (!options.force) {
    const prev = autoSubAttempted.get(dedupeKey);
    if (prev === 'not_found' || prev === 'no_permission') {
      return { status: prev };
    }
  }

  const task = (async (): Promise<AutoRomanianSubtitleResult> => {
    try {
      // 1. Re-check current item subtitles first (in case another device already downloaded RO)
      const currentTracks = await fetchFreshSubtitleTracks(
        session,
        itemId,
        options.mediaSourceId
      );
      const existingRo = currentTracks.find((s) => isRomanianTrack(s) && s.isText) ||
        currentTracks.find((s) => isRomanianTrack(s));
      if (existingRo) {
        autoSubAttempted.set(dedupeKey, 'already_present');
        return {
          status: 'already_present',
          subtitles: currentTracks,
          romanianTrack: existingRo,
        };
      }

      // 2. Search Jellyfin remote subtitle providers for Romanian
      const { candidates, permissionDenied } = await searchRemoteRomanianSubtitles(session, itemId);
      if (permissionDenied) {
        autoSubAttempted.set(dedupeKey, 'no_permission');
        return { status: 'no_permission' };
      }
      if (candidates.length === 0) {
        autoSubAttempted.set(dedupeKey, 'not_found');
        return { status: 'not_found' };
      }

      // 3. Try downloading top candidates (up to 2 in case the first provider file fails)
      const headers = { Authorization: buildAuthHeader(session.accessToken) };
      let downloadedProvider: string | undefined;
      let downloadOk = false;

      for (const candidate of candidates.slice(0, 2)) {
        const dlRes = await fetchWithRetry(
          `${session.serverUrl}/Items/${encodeURIComponent(itemId)}/RemoteSearch/Subtitles/${encodeURIComponent(candidate.id)}`,
          { method: 'POST', headers },
          { timeoutMs: 15_000, retries: 0 }
        );
        if (dlRes.status === 401 || dlRes.status === 403) {
          autoSubAttempted.set(dedupeKey, 'no_permission');
          return { status: 'no_permission' };
        }
        if (dlRes.ok) {
          downloadOk = true;
          downloadedProvider = candidate.providerName;
          break;
        }
      }

      if (!downloadOk) {
        autoSubAttempted.set(dedupeKey, 'error');
        return { status: 'error' };
      }

      // 4. Invalidate local caches and wait briefly for Jellyfin to attach the new .srt stream
      invalidateItemSubtitleCaches(session, itemId);

      for (const waitMs of [700, 1400]) {
        await new Promise((r) => window.setTimeout(r, waitMs));
        const updatedTracks = await fetchFreshSubtitleTracks(
          session,
          itemId,
          options.mediaSourceId
        );
        const newRo =
          updatedTracks.find((s) => isRomanianTrack(s) && s.isText && !s.isForced) ||
          updatedTracks.find((s) => isRomanianTrack(s) && s.isText) ||
          updatedTracks.find((s) => isRomanianTrack(s));
        if (newRo) {
          invalidateItemSubtitleCaches(session, itemId);
          autoSubAttempted.set(dedupeKey, 'downloaded');
          return {
            status: 'downloaded',
            subtitles: updatedTracks,
            romanianTrack: newRo,
            providerName: downloadedProvider,
          };
        }
      }

      autoSubAttempted.set(dedupeKey, 'not_found');
      return { status: 'not_found' };
    } catch {
      return { status: 'error' };
    } finally {
      autoSubInFlight.delete(dedupeKey);
    }
  })();

  autoSubInFlight.set(dedupeKey, task);
  return task;
}


