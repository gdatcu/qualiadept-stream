/**
 * Jellyfin media segments (plan step D). The Intro Skipper plugin fills `/MediaSegments/{itemId}`
 * with Intro and Outro (credits) ranges every night; the player turns them into a Skip Intro /
 * Skip Credits button and starts Up Next when the end credits begin.
 *
 * Measured on the real library (2 Jan 2027): intros on 165 of 189 episodes, outros on 118; 8 of 49
 * movies have an Outro, but not every Outro is the end credits (one ends 9:40 before the end of the
 * film, one episode's starts 3 min before the end of a 5-min file). So only an Outro that runs to
 * the end of the file counts as the end credits.
 */

export type MediaSegmentType = 'Intro' | 'Outro' | 'Recap' | 'Preview' | 'Commercial';

export interface MediaSegment {
  type: MediaSegmentType;
  startSeconds: number;
  endSeconds: number;
}

export type SkipKind = 'intro' | 'recap' | 'credits';

export interface SkipTarget {
  kind: SkipKind;
  segment: MediaSegment;
}

const TICKS_PER_SECOND = 10_000_000;
const KNOWN_TYPES: ReadonlySet<string> = new Set(['Intro', 'Outro', 'Recap', 'Preview', 'Commercial']);

/** Shorter segments are detection noise: no button for them. */
export const MIN_SEGMENT_SECONDS = 3;
/** An Outro that ends this close to the end of the file is the end credits. */
export const CREDITS_END_TOLERANCE_SECONDS = 15;
/** End credits start in the second half of the file (a mid-film Outro never triggers Up Next). */
const CREDITS_MIN_START_FRACTION = 0.5;
/** The button hides this close to the end of its segment (a skip would gain nothing). */
const SKIP_HIDE_BEFORE_END_SECONDS = 1.5;

/** Reads Jellyfin's `{ Items: [{ Type, StartTicks, EndTicks }] }`; unknown types, bad or too short ranges are dropped. */
export function parseMediaSegments(raw: unknown): MediaSegment[] {
  const items =
    raw && typeof raw === 'object' && Array.isArray((raw as { Items?: unknown }).Items)
      ? ((raw as { Items: unknown[] }).Items)
      : [];
  const segments: MediaSegment[] = [];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const r = entry as { Type?: unknown; StartTicks?: unknown; EndTicks?: unknown };
    if (typeof r.Type !== 'string' || !KNOWN_TYPES.has(r.Type)) continue;
    if (typeof r.StartTicks !== 'number' || typeof r.EndTicks !== 'number') continue;
    const startSeconds = r.StartTicks / TICKS_PER_SECOND;
    const endSeconds = r.EndTicks / TICKS_PER_SECOND;
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds < 0) continue;
    if (endSeconds - startSeconds < MIN_SEGMENT_SECONDS) continue;
    segments.push({ type: r.Type as MediaSegmentType, startSeconds, endSeconds });
  }
  return segments.sort((a, b) => a.startSeconds - b.startSeconds);
}

/** True when this Outro is the end credits: it runs to the end of the file and starts in its second half. */
export function isEndCredits(segment: MediaSegment, durationSeconds: number): boolean {
  if (segment.type !== 'Outro' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return false;
  return (
    segment.endSeconds >= durationSeconds - CREDITS_END_TOLERANCE_SECONDS &&
    segment.startSeconds >= durationSeconds * CREDITS_MIN_START_FRACTION
  );
}

/**
 * Start of the end credits (the last Outro that is the end credits), or null when the file has none.
 * Up Next starts here instead of 15 s before the end.
 */
export function getCreditsStartSeconds(segments: MediaSegment[], durationSeconds: number): number | null {
  let start: number | null = null;
  for (const s of segments) {
    if (isEndCredits(s, durationSeconds)) start = s.startSeconds;
  }
  return start;
}

/**
 * The segment a Skip button is shown for at `seconds`, or null. Intro and Recap skip to their end;
 * an Outro gets Skip Credits only when something follows it in the file (end credits have nothing
 * to skip to: Up Next handles those). Previews and commercials get no button.
 */
export function findSkipTarget(
  segments: MediaSegment[],
  seconds: number,
  durationSeconds: number
): SkipTarget | null {
  if (!Number.isFinite(seconds)) return null;
  for (const segment of segments) {
    if (seconds < segment.startSeconds || seconds >= segment.endSeconds - SKIP_HIDE_BEFORE_END_SECONDS) continue;
    if (segment.type === 'Intro') return { kind: 'intro', segment };
    if (segment.type === 'Recap') return { kind: 'recap', segment };
    if (segment.type === 'Outro') {
      const reachesEnd =
        Number.isFinite(durationSeconds) &&
        durationSeconds > 0 &&
        segment.endSeconds >= durationSeconds - CREDITS_END_TOLERANCE_SECONDS;
      if (!reachesEnd) return { kind: 'credits', segment };
    }
  }
  return null;
}
