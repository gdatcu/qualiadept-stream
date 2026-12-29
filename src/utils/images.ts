/**
 * Jellyfin artwork helpers: cacheable image URLs, responsive srcsets and BlurHash placeholders.
 *
 * Jellyfin serves images without authentication, so image URLs never carry the access token.
 * The image `tag` changes whenever the artwork changes, which makes a tagged URL safe to cache
 * for a long time (see the tagged-image Cache-Control rule in oracle-vm/Caddyfile).
 */

export interface JellyfinImageOptions {
  maxWidth?: number;
  fillWidth?: number;
  fillHeight?: number;
  quality?: number;
}

/** Builds a tagged WebP image URL, e.g. `${base}/Items/<id>/Images/Primary?tag=..&fillWidth=300..` */
export function buildJellyfinImageUrl(
  base: string,
  itemId: string,
  imageType: string,
  tag: string | undefined,
  options: JellyfinImageOptions = {}
): string {
  const params = new URLSearchParams();
  if (tag) params.set('tag', tag);
  if (options.fillWidth) params.set('fillWidth', String(Math.round(options.fillWidth)));
  if (options.fillHeight) params.set('fillHeight', String(Math.round(options.fillHeight)));
  if (options.maxWidth) params.set('maxWidth', String(Math.round(options.maxWidth)));
  params.set('quality', String(options.quality ?? 80));
  params.set('format', 'Webp');
  return `${base}/Items/${itemId}/Images/${imageType}?${params.toString()}`;
}

/**
 * Returns a `srcset` for a Jellyfin image URL by rewriting its width (and, for fill images, its
 * height with the same aspect ratio). Returns undefined for any other URL (demo artwork, data: URLs).
 */
export function jellyfinSrcSet(url: string | undefined, widths: number[]): string | undefined {
  if (!url || !/\/Images\//.test(url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const fillW = Number(parsed.searchParams.get('fillWidth'));
  const fillH = Number(parsed.searchParams.get('fillHeight'));
  const hasFill = fillW > 0 && fillH > 0;
  const hasMax = Number(parsed.searchParams.get('maxWidth')) > 0;
  if (!hasFill && !hasMax) return undefined;

  const entries = [...new Set(widths.filter((w) => w > 0).map((w) => Math.round(w)))]
    .sort((a, b) => a - b)
    .map((w) => {
      const u = new URL(parsed.toString());
      if (hasFill) {
        u.searchParams.set('fillWidth', String(w));
        u.searchParams.set('fillHeight', String(Math.round((w * fillH) / fillW)));
      } else {
        u.searchParams.set('maxWidth', String(w));
      }
      return `${u.toString()} ${w}w`;
    });
  return entries.length > 0 ? entries.join(', ') : undefined;
}

// ---------------------------------------------------------------------------------------------
// BlurHash (https://blurha.sh) decoder: Jellyfin returns a short BlurHash per image tag. We draw
// it on a tiny canvas once and use the result as a blurred background while the real image loads.
// ---------------------------------------------------------------------------------------------

const BASE83 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

function decode83(str: string): number {
  let value = 0;
  for (const ch of str) {
    const digit = BASE83.indexOf(ch);
    if (digit < 0) return Number.NaN;
    value = value * 83 + digit;
  }
  return value;
}

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgb(value: number): number {
  const v = Math.max(0, Math.min(1, value));
  return v <= 0.0031308
    ? Math.round(v * 12.92 * 255 + 0.5)
    : Math.round((1.055 * Math.pow(v, 1 / 2.4) - 0.055) * 255 + 0.5);
}

function signPow(value: number, exp: number): number {
  return Math.sign(value) * Math.pow(Math.abs(value), exp);
}

/** Decodes a BlurHash to RGBA pixels, or returns null when the hash is not valid. */
export function decodeBlurHash(hash: string, width: number, height: number): Uint8ClampedArray | null {
  if (!hash || hash.length < 6 || width <= 0 || height <= 0) return null;
  const sizeFlag = decode83(hash[0]);
  if (Number.isNaN(sizeFlag)) return null;
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  if (hash.length !== 4 + 2 * numX * numY) return null;

  const quantMax = decode83(hash[1]);
  if (Number.isNaN(quantMax)) return null;
  const maxValue = (quantMax + 1) / 166;

  const colors: Array<[number, number, number]> = [];
  for (let i = 0; i < numX * numY; i++) {
    if (i === 0) {
      const dc = decode83(hash.substring(2, 6));
      if (Number.isNaN(dc)) return null;
      colors.push([srgbToLinear(dc >> 16), srgbToLinear((dc >> 8) & 255), srgbToLinear(dc & 255)]);
    } else {
      const ac = decode83(hash.substring(4 + i * 2, 6 + i * 2));
      if (Number.isNaN(ac)) return null;
      const qR = Math.floor(ac / (19 * 19));
      const qG = Math.floor(ac / 19) % 19;
      const qB = ac % 19;
      colors.push([
        signPow((qR - 9) / 9, 2) * maxValue,
        signPow((qG - 9) / 9, 2) * maxValue,
        signPow((qB - 9) / 9, 2) * maxValue,
      ]);
    }
  }

  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < numY; j++) {
        for (let i = 0; i < numX; i++) {
          const basis = Math.cos((Math.PI * x * i) / width) * Math.cos((Math.PI * y * j) / height);
          const color = colors[i + j * numX];
          r += color[0] * basis;
          g += color[1] * basis;
          b += color[2] * basis;
        }
      }
      const p = 4 * (x + y * width);
      pixels[p] = linearToSrgb(r);
      pixels[p + 1] = linearToSrgb(g);
      pixels[p + 2] = linearToSrgb(b);
      pixels[p + 3] = 255;
    }
  }
  return pixels;
}

const blurDataUrlCache = new Map<string, string | null>();

/** Turns a BlurHash into a tiny PNG data URL (cached). Returns undefined when canvas is unavailable.
 *  16x16 is enough: the browser scales it up with smoothing, which is the blur we want. */
export function blurHashToDataUrl(hash: string | undefined, width = 16, height = 16): string | undefined {
  if (!hash || typeof document === 'undefined') return undefined;
  const key = `${hash}:${width}x${height}`;
  if (blurDataUrlCache.has(key)) return blurDataUrlCache.get(key) ?? undefined;

  let result: string | null = null;
  try {
    const pixels = decodeBlurHash(hash, width, height);
    const canvas = pixels ? document.createElement('canvas') : null;
    const ctx = canvas?.getContext('2d') ?? null;
    if (pixels && canvas && ctx) {
      canvas.width = width;
      canvas.height = height;
      const imageData = ctx.createImageData(width, height);
      imageData.data.set(pixels);
      ctx.putImageData(imageData, 0, 0);
      result = canvas.toDataURL('image/png');
    }
  } catch {
    result = null;
  }
  if (blurDataUrlCache.size > 600) blurDataUrlCache.clear();
  blurDataUrlCache.set(key, result);
  return result ?? undefined;
}

/** Inline style that paints the BlurHash placeholder behind an image, or undefined without a hash. */
export function blurPlaceholderStyle(hash: string | undefined): { backgroundImage: string; backgroundSize: string } | undefined {
  const dataUrl = blurHashToDataUrl(hash);
  return dataUrl ? { backgroundImage: `url(${dataUrl})`, backgroundSize: 'cover' } : undefined;
}
