import { describe, expect, it, vi } from 'vitest';

const prefMocks = vi.hoisted(() => ({
  get: vi.fn().mockResolvedValue({ value: null as string | null }),
  set: vi.fn().mockResolvedValue(undefined),
  remove: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: prefMocks,
}));

import {
  hydratePersistentKey,
  persistentGetSync,
  persistentRemove,
  persistentSet,
} from '../../src/services/persistentStorage';
import {
  buildAuthHeader,
  clearCachedLibrary,
  clearSession,
  createDemoSession,
  getDeviceId,
  loadCachedLibrary,
  loadSavedProfiles,
  loadSavedSession,
  normalizeServerUrl,
  saveCachedLibrary,
  saveSession,
} from '../../src/services/jellyfin';
import type { AuthSession, MediaItem } from '../../src/types/media';

describe('persistentStorage & jellyfin session/cache persistence', () => {
  it('writes, reads, removes, and heals keys across storage layers', async () => {
    prefMocks.get.mockResolvedValueOnce({ value: 'from-prefs' });

    persistentSet('test_key', 'hello');
    expect(persistentGetSync('test_key')).toBe('hello');
    expect(prefMocks.set).toHaveBeenCalledWith({ key: 'test_key', value: 'hello' });

    persistentRemove('test_key');
    expect(persistentGetSync('test_key')).toBeNull();
    expect(prefMocks.remove).toHaveBeenCalledWith({ key: 'test_key' });

    // Hydrate recovers from Preferences when localStorage was cleared
    const healed = await hydratePersistentKey('test_key');
    expect(healed).toBe('from-prefs');
    expect(localStorage.getItem('test_key')).toBe('from-prefs');
    expect(prefMocks.get).toHaveBeenCalledWith({ key: 'test_key' });
  });

  it('normalizes server URLs consistently', () => {
    expect(normalizeServerUrl('media.qualiadept.eu/')).toBe('https://media.qualiadept.eu');
    expect(normalizeServerUrl('  https://media.qualiadept.eu///  ')).toBe(
      'https://media.qualiadept.eu'
    );
    expect(normalizeServerUrl('http://127.0.0.1:8096/')).toBe('http://127.0.0.1:8096');
  });

  it('recovers gracefully from corrupted session, profiles, and library cache in localStorage', () => {
    localStorage.setItem('qualiadept_stream_session_v1', '{invalid-json');
    localStorage.setItem('qualiadept_stream_profiles_v1', 'not-an-array');
    localStorage.setItem('qualiadept_library_cache_v4_user1', '{{broken');

    expect(loadSavedSession()).toBeNull();
    expect(loadSavedProfiles()).toEqual([]);
    expect(loadCachedLibrary('user1')).toBeNull();
  });

  it('persists demo session and clears it cleanly', () => {
    const demo = createDemoSession();
    expect(demo.isDemo).toBe(true);
    expect(loadSavedSession()?.userId).toBe(demo.userId);

    clearSession();
    expect(loadSavedSession()).toBeNull();
  });

  it('enforces security invariant: never retains admin, hidden, or demo profiles in 1-tap vault', () => {
    const adminProfile: AuthSession = {
      serverUrl: 'https://media.qualiadept.eu',
      userId: 'admin-1',
      username: 'Admin',
      accessToken: 'secret-admin-token',
      isAdmin: true,
      isHidden: false,
    };
    const hiddenProfile: AuthSession = {
      serverUrl: 'https://media.qualiadept.eu',
      userId: 'hidden-1',
      username: 'PrivateUser',
      accessToken: 'secret-hidden-token',
      isAdmin: false,
      isHidden: true,
    };
    const familyProfile: AuthSession = {
      serverUrl: 'https://media.qualiadept.eu',
      userId: 'family-1',
      username: 'Maria',
      accessToken: 'family-token',
      isAdmin: false,
      isHidden: false,
    };

    localStorage.setItem(
      'qualiadept_stream_profiles_v1',
      JSON.stringify([adminProfile, hiddenProfile, familyProfile])
    );

    const safeProfiles = loadSavedProfiles();
    expect(safeProfiles).toHaveLength(1);
    expect(safeProfiles[0].userId).toBe('family-1');

    // Saving a family session keeps it active
    saveSession(familyProfile);
    expect(loadSavedSession()?.username).toBe('Maria');
  });

  it('saves, loads, and clears cached library items', () => {
    const sample: MediaItem = {
      id: 'm1',
      name: 'Sample Film',
      type: 'Movie',
      genres: ['Drama'],
      overview: 'Overview',
    };
    saveCachedLibrary('u1', [sample], [sample]);
    const loaded = loadCachedLibrary('u1');
    expect(loaded?.items).toHaveLength(1);
    expect(loaded?.resumeItems).toHaveLength(1);

    clearCachedLibrary('u1');
    expect(loadCachedLibrary('u1')).toBeNull();
  });

  it('drops legacy v3 library caches that still hold token-bearing image URLs', () => {
    localStorage.setItem(
      'qualiadept_library_cache_v3_u2',
      JSON.stringify({ items: [{ id: 'old', posterUrl: 'https://x/Items/old/Images/Primary?api_key=secret' }] })
    );
    expect(loadCachedLibrary('u2')).toBeNull();
    expect(localStorage.getItem('qualiadept_library_cache_v3_u2')).toBeNull();
  });

  it('generates a stable deviceId and valid MediaBrowser auth header', () => {
    const id1 = getDeviceId();
    const id2 = getDeviceId();
    expect(id1).toBe(id2);
    expect(id1.length).toBeGreaterThan(6);

    const headerWithToken = buildAuthHeader('tok123');
    expect(headerWithToken).toContain('MediaBrowser Client="QualiadeptStream"');
    expect(headerWithToken).toContain('Token="tok123"');
  });
});
