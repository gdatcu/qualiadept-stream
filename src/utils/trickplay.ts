/**
 * Trickplay seek previews (plan step D). Jellyfin stores the thumbnails of a video as JPEG sheets of
 * `tileWidth` x `tileHeight` frames, one frame every `intervalMs`, served at
 * `/Videos/{itemId}/Trickplay/{width}/{sheet}.jpg`. The sheets need auth (401 without), so the player
 * fetches them with the Authorization header into blob: URLs (never a token in an image URL).
 *
 * Measured on the real library (2 Jan 2027): 320 px frames, 10x10 per sheet, one every 10 s, so a
 * 25-min episode has 2 sheets (~1.4 MB each) and a 90-min film 6. Sheets load on the first hover or
 * scrub of the timeline, never up front.
 */

export interface TrickplayInfo {
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  thumbnailCount: number;
  intervalMs: number;
}

export interface TrickplayFrame {
  /** Sheet number: the `{sheet}.jpg` to fetch */
  sheet: number;
  column: number;
  row: number;
}

/** The frame width the player asks for first (Jellyfin's default and the only one generated here). */
export const PREFERRED_TRICKPLAY_WIDTH = 320;

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function parseResolution(raw: unknown): TrickplayInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const width = positiveInt(r.Width);
  const height = positiveInt(r.Height);
  const tileWidth = positiveInt(r.TileWidth);
  const tileHeight = positiveInt(r.TileHeight);
  const thumbnailCount = positiveInt(r.ThumbnailCount);
  const intervalMs = positiveInt(r.Interval);
  if (!width || !height || !tileWidth || !tileHeight || !thumbnailCount || !intervalMs) return null;
  return { width, height, tileWidth, tileHeight, thumbnailCount, intervalMs };
}

/**
 * Reads an item's `Trickplay` field (`{ [mediaSourceId]: { [width]: { Width, Height, TileWidth, … } } }`)
 * for one media source (the first one when it is not listed) and picks the width closest to `preferredWidth`.
 */
export function pickTrickplayInfo(
  raw: unknown,
  mediaSourceId?: string,
  preferredWidth = PREFERRED_TRICKPLAY_WIDTH
): TrickplayInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const bySource = raw as Record<string, unknown>;
  const sourceKey =
    mediaSourceId && bySource[mediaSourceId] ? mediaSourceId : Object.keys(bySource)[0];
  const byWidth = sourceKey ? bySource[sourceKey] : null;
  if (!byWidth || typeof byWidth !== 'object') return null;
  let best: TrickplayInfo | null = null;
  for (const value of Object.values(byWidth as Record<string, unknown>)) {
    const info = parseResolution(value);
    if (!info) continue;
    if (!best || Math.abs(info.width - preferredWidth) < Math.abs(best.width - preferredWidth)) {
      best = info;
    }
  }
  return best;
}

/** Where the frame for `seconds` sits: which sheet, and its column and row in that sheet. */
export function getTrickplayFrame(info: TrickplayInfo, seconds: number): TrickplayFrame {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const index = Math.min(info.thumbnailCount - 1, Math.floor((safeSeconds * 1000) / info.intervalMs));
  const perSheet = info.tileWidth * info.tileHeight;
  const inSheet = index % perSheet;
  return {
    sheet: Math.floor(index / perSheet),
    column: inSheet % info.tileWidth,
    row: Math.floor(inSheet / info.tileWidth),
  };
}

/** Number of sheets for the item (the last one may be partly empty). */
export function getTrickplaySheetCount(info: TrickplayInfo): number {
  return Math.ceil(info.thumbnailCount / (info.tileWidth * info.tileHeight));
}

export interface TrickplaySheetCache {
  /** The blob: URL of a loaded sheet, or undefined */
  get(sheet: number): string | undefined;
  /** Loads a sheet once (a failed load is not retried for this item); resolves true when it is ready */
  load(sheet: number): Promise<boolean>;
  /** Revokes every blob: URL; later loads do nothing */
  dispose(): void;
}

/**
 * One cache per played item: each sheet is fetched at most once, concurrent requests share the
 * fetch, and `dispose` revokes the blob: URLs (also for a fetch that finishes after it).
 */
export function createTrickplaySheetCache(
  fetchSheet: (sheet: number) => Promise<Blob | null>,
  urls: { create: (blob: Blob) => string; revoke: (url: string) => void } = {
    create: (blob) => URL.createObjectURL(blob),
    revoke: (url) => URL.revokeObjectURL(url),
  }
): TrickplaySheetCache {
  const ready = new Map<number, string>();
  const pending = new Map<number, Promise<boolean>>();
  const failed = new Set<number>();
  let disposed = false;

  return {
    get: (sheet) => ready.get(sheet),
    load(sheet) {
      if (disposed || failed.has(sheet) || !Number.isInteger(sheet) || sheet < 0) {
        return Promise.resolve(false);
      }
      if (ready.has(sheet)) return Promise.resolve(true);
      const inFlight = pending.get(sheet);
      if (inFlight) return inFlight;
      const task = fetchSheet(sheet)
        .catch(() => null)
        .then((blob) => {
          pending.delete(sheet);
          if (!blob) {
            failed.add(sheet);
            return false;
          }
          const url = urls.create(blob);
          if (disposed) {
            urls.revoke(url);
            return false;
          }
          ready.set(sheet, url);
          return true;
        });
      pending.set(sheet, task);
      return task;
    },
    dispose() {
      disposed = true;
      for (const url of ready.values()) urls.revoke(url);
      ready.clear();
      pending.clear();
    },
  };
}
