import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn().mockResolvedValue({ value: null }),
    set: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  },
}));

import { reportPlaybackProgress, waitForStopReport } from '../../src/services/jellyfin';
import type { AuthSession, MediaItem } from '../../src/types/media';
import {
  patchWatchProgress,
  withDetailProgress,
  withWatchProgress,
} from '../../src/utils/watchProgress';

const movie = (id: string, extra: Partial<MediaItem> = {}): MediaItem => ({
  id,
  name: `Movie ${id}`,
  type: 'Movie',
  overview: '',
  genres: [],
  posterUrl: '',
  backdropUrl: '',
  ...extra,
});

const session: AuthSession = {
  serverUrl: 'https://media.example.test',
  accessToken: 'test-token',
  userId: 'user-1',
  username: 'tester',
  isDemo: false,
};

describe('watch progress after closing the player', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fresh server progress wins over a cached item that still says 0', () => {
    const stale = movie('a', { resumePositionSeconds: undefined, playedPercentage: 0 });
    const fresh = withWatchProgress(stale, {
      resumePositionSeconds: 612,
      playedPercentage: 34,
      isPlayed: false,
    });
    expect(fresh.resumePositionSeconds).toBe(612);
    expect(fresh.playedPercentage).toBe(34);
    expect(fresh.isPlayed).toBe(false);
    expect(stale.resumePositionSeconds).toBeUndefined();
  });

  it('clears a stale position once the server has none (title finished or reset)', () => {
    const stale = movie('a', { resumePositionSeconds: 300, playedPercentage: 20 });
    const finished = withWatchProgress(stale, { resumePositionSeconds: undefined, isPlayed: true });
    expect(finished.resumePositionSeconds).toBeUndefined();
    expect(finished.playedPercentage).toBeUndefined();
    expect(finished.isPlayed).toBe(true);
    expect(withWatchProgress(stale, { resumePositionSeconds: 0 }).resumePositionSeconds).toBeUndefined();
  });

  it('keeps the item as is when there is no fresh progress', () => {
    const item = movie('a', { resumePositionSeconds: 300 });
    expect(withWatchProgress(item, null)).toBe(item);
    expect(withWatchProgress(item, undefined)).toBe(item);
  });

  it('patches only the closed title in a list and keeps the same array when it is not listed', () => {
    const list = [movie('a'), movie('b', { resumePositionSeconds: 50 })];
    const patched = patchWatchProgress(list, 'a', { resumePositionSeconds: 90, playedPercentage: 10 });
    expect(patched).not.toBe(list);
    expect(patched[0].resumePositionSeconds).toBe(90);
    expect(patched[1]).toBe(list[1]);
    expect(patchWatchProgress(list, 'zzz', { resumePositionSeconds: 90 })).toBe(list);
    expect(patchWatchProgress(list, 'a', null)).toBe(list);
  });

  it('detail page: a movie or episode takes the fresh position, a series keeps its own values', () => {
    const fresh = { resumePositionSeconds: 1200, playedPercentage: 40, isPlayed: false };
    expect(withDetailProgress(movie('m'), fresh).resumePositionSeconds).toBe(1200);
    expect(withDetailProgress(movie('e', { type: 'Episode' }), fresh).resumePositionSeconds).toBe(1200);
    const series = movie('s', { type: 'Series', playedPercentage: 15 });
    expect(withDetailProgress(series, fresh)).toBe(series);
    const boxSet = movie('c', { type: 'BoxSet' });
    expect(withDetailProgress(boxSet, fresh)).toBe(boxSet);
  });

  it('sends the real play method and position, and lets the app wait for the stop report', async () => {
    let releaseStop: () => void = () => {};
    const fetchMock = vi.fn((url: string) =>
      url.includes('/Sessions/Playing/Stopped')
        ? new Promise<Response>((resolve) => {
            releaseStop = () => resolve({ ok: true } as Response);
          })
        : Promise.resolve({ ok: true } as Response)
    );
    vi.stubGlobal('fetch', fetchMock);

    const report = reportPlaybackProgress(session, 'item-1', 'src-1', 'ps-1', 612, true, 'stop', 'DirectPlay');
    let waited = false;
    const wait = waitForStopReport('item-1').then(() => {
      waited = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(waited).toBe(false);

    releaseStop();
    await wait;
    await report;
    expect(waited).toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://media.example.test/Sessions/Playing/Stopped');
    const body = JSON.parse(String(init.body));
    expect(body.PositionTicks).toBe(6_120_000_000);
    expect(body.PlayMethod).toBe('DirectPlay');
    expect(body.IsPaused).toBe(true);
  });

  it('defaults the play method to Transcode for callers that do not pass one', async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true } as Response));
    vi.stubGlobal('fetch', fetchMock);
    await reportPlaybackProgress(session, 'item-2', 'src-2', 'ps-2', 10, false, 'progress');
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).PlayMethod).toBe('Transcode');
  });

  it('never blocks the refresh: no report within the grace period, or a report that hangs', async () => {
    vi.useFakeTimers();
    let done = false;
    const noReport = waitForStopReport('no-report', 500, 4000).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(600);
    await noReport;
    expect(done).toBe(true);

    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    void reportPlaybackProgress(session, 'item-3', 'src-3', 'ps-3', 30, true, 'stop');
    let hungDone = false;
    const hung = waitForStopReport('item-3', 500, 4000).then(() => {
      hungDone = true;
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(hungDone).toBe(false);
    await vi.advanceTimersByTimeAsync(1100);
    await hung;
    expect(hungDone).toBe(true);
  });

  it("waits for the closing title's own report, not a slow stop of another title", async () => {
    vi.useFakeTimers();
    const releases: Record<string, () => void> = {};
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        // The DELETE of the server-side encode after a stop has no body
        if (!init?.body) return Promise.resolve({ ok: true } as Response);
        const id = JSON.parse(String(init.body)).ItemId as string;
        return new Promise<Response>((resolve) => {
          releases[id] = () => resolve({ ok: true } as Response);
        });
      })
    );
    // An earlier stop of another title is still in flight when this player closes
    void reportPlaybackProgress(session, 'older', 'src-o', 'ps-o', 40, true, 'stop');
    let done = false;
    const wait = waitForStopReport('closing', 500, 4000).then(() => {
      done = true;
    });
    // The closing player's own report starts a moment later, while it unmounts
    await vi.advanceTimersByTimeAsync(100);
    void reportPlaybackProgress(session, 'closing', 'src-c', 'ps-c', 900, true, 'stop');
    releases.older();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(false);
    releases.closing();
    await vi.advanceTimersByTimeAsync(50);
    await wait;
    expect(done).toBe(true);
  });

  it('does not report anything in Demo Mode', async () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true } as Response));
    vi.stubGlobal('fetch', fetchMock);
    await reportPlaybackProgress({ ...session, isDemo: true }, 'demo', 'src', 'ps', 5, false, 'stop');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
