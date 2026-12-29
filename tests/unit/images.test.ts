import { describe, expect, it } from 'vitest';
import { buildJellyfinImageUrl, decodeBlurHash, jellyfinSrcSet } from '../../src/utils/images';

const BASE = 'https://media.qualiadept.eu';

describe('Jellyfin artwork helpers', () => {
  it('builds tagged WebP image URLs without the access token', () => {
    const url = buildJellyfinImageUrl(BASE, 'abc', 'Primary', 'tag 1', {
      fillWidth: 300,
      fillHeight: 450,
      quality: 80,
    });
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/Items/abc/Images/Primary');
    expect(parsed.searchParams.get('tag')).toBe('tag 1');
    expect(parsed.searchParams.get('fillWidth')).toBe('300');
    expect(parsed.searchParams.get('fillHeight')).toBe('450');
    expect(parsed.searchParams.get('format')).toBe('Webp');
    expect(parsed.searchParams.has('api_key')).toBe(false);
  });

  it('builds a srcset that keeps the poster aspect ratio', () => {
    const url = buildJellyfinImageUrl(BASE, 'abc', 'Primary', 't', { fillWidth: 300, fillHeight: 450 });
    const srcset = jellyfinSrcSet(url, [400, 200, 300, 200])!;
    const entries = srcset.split(', ');
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatch(/fillWidth=200&fillHeight=300.* 200w$/);
    expect(entries[2]).toMatch(/fillWidth=400&fillHeight=600.* 400w$/);
    expect(srcset).not.toContain('api_key');
  });

  it('rewrites maxWidth for backdrops and ignores non-Jellyfin URLs', () => {
    const url = buildJellyfinImageUrl(BASE, 'abc', 'Backdrop/0', 't', { maxWidth: 1920 });
    expect(jellyfinSrcSet(url, [480, 960])).toMatch(/maxWidth=480.* 480w, .*maxWidth=960.* 960w$/);
    expect(jellyfinSrcSet('https://upload.wikimedia.org/poster.jpg', [200])).toBeUndefined();
    expect(jellyfinSrcSet('data:image/png;base64,AAAA', [200])).toBeUndefined();
    expect(jellyfinSrcSet(undefined, [200])).toBeUndefined();
  });

  it('decodes a valid BlurHash to opaque RGBA pixels and rejects invalid ones', () => {
    const pixels = decodeBlurHash('LEHV6nWB2yk8pyo0adR*.7kCMdnj', 8, 8);
    expect(pixels).not.toBeNull();
    expect(pixels!.length).toBe(8 * 8 * 4);
    for (let i = 3; i < pixels!.length; i += 4) expect(pixels![i]).toBe(255);
    // A flat mid-gray hash (#808080) must decode back to exactly 128 (no +1 rounding drift)
    const gray = decodeBlurHash('00Eyb[', 2, 2)!;
    expect(Array.from(gray.slice(0, 4))).toEqual([128, 128, 128, 255]);
    expect(decodeBlurHash('LEHV6nWB2yk8', 8, 8)).toBeNull();
    expect(decodeBlurHash('', 8, 8)).toBeNull();
    expect(decodeBlurHash('L"HV6nWB2yk8pyo0adR*.7kCMdnj', 8, 8)).toBeNull();
  });
});
