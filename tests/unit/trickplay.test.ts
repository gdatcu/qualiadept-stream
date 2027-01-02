import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTrickplaySheetCache,
  getTrickplayFrame,
  getTrickplaySheetCount,
  pickTrickplayInfo,
  type TrickplayInfo,
} from '../../src/utils/trickplay';

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');

// The Trickplay field as Jellyfin returns it for an item (measured 2 Jan 2027)
const EPISODE_TRICKPLAY = {
  eb0e33cd2b10ec3bf4d1ea1e06f32197: {
    '320': { Width: 320, Height: 240, TileWidth: 10, TileHeight: 10, ThumbnailCount: 148, Interval: 10000, Bandwidth: 11313 },
  },
};
const info = pickTrickplayInfo(EPISODE_TRICKPLAY, 'eb0e33cd2b10ec3bf4d1ea1e06f32197') as TrickplayInfo;

describe('trickplay: seek-preview frames from Jellyfin sheets', () => {
  it('reads the Trickplay field for the played media source and the width closest to 320', () => {
    expect(info).toEqual({ width: 320, height: 240, tileWidth: 10, tileHeight: 10, thumbnailCount: 148, intervalMs: 10000 });
    // Unknown source id: the first source
    expect(pickTrickplayInfo(EPISODE_TRICKPLAY, 'other')?.thumbnailCount).toBe(148);
    expect(pickTrickplayInfo(EPISODE_TRICKPLAY)?.width).toBe(320);
    const twoWidths = {
      a: {
        '160': { Width: 160, Height: 90, TileWidth: 10, TileHeight: 10, ThumbnailCount: 448, Interval: 10000 },
        '480': { Width: 480, Height: 270, TileWidth: 10, TileHeight: 10, ThumbnailCount: 448, Interval: 10000 },
        '320': { Width: 320, Height: 180, TileWidth: 10, TileHeight: 10, ThumbnailCount: 448, Interval: 10000 },
      },
    };
    expect(pickTrickplayInfo(twoWidths, 'a')?.width).toBe(320);
    expect(pickTrickplayInfo(twoWidths, 'a', 500)?.width).toBe(480);
    expect(pickTrickplayInfo(null)).toBeNull();
    expect(pickTrickplayInfo({})).toBeNull();
    expect(pickTrickplayInfo({ a: { '320': { Width: 320, Height: 0, TileWidth: 10, TileHeight: 10, ThumbnailCount: 5, Interval: 10000 } } })).toBeNull();
    expect(pickTrickplayInfo({ a: 'broken' })).toBeNull();
  });

  it('maps a time to its sheet, column and row (one frame every 10 s, 100 per sheet)', () => {
    expect(getTrickplayFrame(info, 0)).toEqual({ sheet: 0, column: 0, row: 0 });
    expect(getTrickplayFrame(info, 9.9)).toEqual({ sheet: 0, column: 0, row: 0 });
    expect(getTrickplayFrame(info, 125)).toEqual({ sheet: 0, column: 2, row: 1 });
    expect(getTrickplayFrame(info, 999)).toEqual({ sheet: 0, column: 9, row: 9 });
    expect(getTrickplayFrame(info, 1000)).toEqual({ sheet: 1, column: 0, row: 0 });
    // Past the last frame (147) or before 0: clamped
    expect(getTrickplayFrame(info, 5000)).toEqual({ sheet: 1, column: 7, row: 4 });
    expect(getTrickplayFrame(info, -20)).toEqual({ sheet: 0, column: 0, row: 0 });
    expect(getTrickplayFrame(info, Number.NaN)).toEqual({ sheet: 0, column: 0, row: 0 });
    expect(getTrickplaySheetCount(info)).toBe(2);
    expect(getTrickplaySheetCount({ ...info, thumbnailCount: 448 })).toBe(5);
  });

  it('fetches each sheet once, shares a fetch in flight and revokes every blob: URL on dispose', async () => {
    const fetched: number[] = [];
    const created: string[] = [];
    const revoked: string[] = [];
    const releases: Array<(value: void) => void> = [];
    const gate = new Promise<void>((resolve) => {
      releases.push(resolve);
    });
    const cache = createTrickplaySheetCache(
      async (sheet) => {
        fetched.push(sheet);
        if (sheet === 1) await gate;
        if (sheet === 2) return null;
        if (sheet === 3) throw new Error('network');
        return new Blob(['jpg'], { type: 'image/jpeg' });
      },
      {
        create: () => {
          const url = `blob:test/${created.length}`;
          created.push(url);
          return url;
        },
        revoke: (url) => revoked.push(url),
      }
    );

    expect(await cache.load(0)).toBe(true);
    expect(await cache.load(0)).toBe(true);
    expect(cache.get(0)).toBe('blob:test/0');

    const a = cache.load(1);
    const b = cache.load(1);
    releases[0]();
    expect(await a).toBe(true);
    expect(await b).toBe(true);

    expect(await cache.load(2)).toBe(false);
    expect(await cache.load(2)).toBe(false);
    expect(await cache.load(3)).toBe(false);
    expect(await cache.load(-1)).toBe(false);
    expect(await cache.load(1.5)).toBe(false);
    expect(fetched).toEqual([0, 1, 2, 3]);

    cache.dispose();
    expect(revoked.sort()).toEqual(['blob:test/0', 'blob:test/1']);
    expect(cache.get(0)).toBeUndefined();
    expect(await cache.load(4)).toBe(false);
    expect(fetched).toEqual([0, 1, 2, 3]);
  });

  it('revokes a sheet that finishes loading after the player moved on', async () => {
    const revoked: string[] = [];
    const releases: Array<(value: void) => void> = [];
    const gate = new Promise<void>((resolve) => {
      releases.push(resolve);
    });
    const cache = createTrickplaySheetCache(
      async () => {
        await gate;
        return new Blob(['jpg'], { type: 'image/jpeg' });
      },
      { create: () => 'blob:late', revoke: (url) => revoked.push(url) }
    );
    const pending = cache.load(0);
    cache.dispose();
    releases[0]();
    expect(await pending).toBe(false);
    expect(revoked).toEqual(['blob:late']);
    expect(cache.get(0)).toBeUndefined();
  });

  it('the player loads sheets lazily from the timeline and frees them per item', () => {
    const player = read('src/components/VideoPlayer.tsx');
    expect(player).toContain('pickTrickplayInfo(trickplayState.raw, playback?.mediaSourceId)');
    expect(player).toContain('trickplayCacheRef.current?.cache.dispose();');
    expect(player).toContain('onPointerMove={(e) => {');
    expect(player).toContain('showSeekPreview(displayCurrentTime + 15, 1500);');
    expect(player).toContain('data-testid="seek-preview"');
    // No sheet is fetched before the user hovers or scrubs
    expect(player.match(/cache\.load\(/g)?.length).toBe(1);
  });
});
