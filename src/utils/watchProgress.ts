import type { MediaItem } from '../types/media';

/** Watch progress of one title as Jellyfin reports it (UserData). */
export interface WatchProgress {
  resumePositionSeconds?: number;
  playedPercentage?: number;
  isPlayed?: boolean;
}

/**
 * Applies fresh progress from the server to an item that may come from a cached list.
 * Fresh always wins: a position the server no longer has (title finished or reset) is cleared.
 */
export function withWatchProgress<T extends MediaItem>(
  item: T,
  progress: WatchProgress | null | undefined
): T {
  if (!progress) return item;
  return {
    ...item,
    resumePositionSeconds:
      progress.resumePositionSeconds && progress.resumePositionSeconds > 0
        ? progress.resumePositionSeconds
        : undefined,
    playedPercentage: progress.playedPercentage,
    isPlayed: progress.isPlayed ?? item.isPlayed,
  };
}

/**
 * Patches one title's progress in a list. Returns the same array when the title is not in it,
 * so callers can skip a state update.
 */
export function patchWatchProgress(
  list: MediaItem[],
  itemId: string,
  progress: WatchProgress | null | undefined
): MediaItem[] {
  if (!progress || !list.some((i) => i.id === itemId)) return list;
  return list.map((i) => (i.id === itemId ? withWatchProgress(i, progress) : i));
}

/**
 * The item the detail page shows and plays: a movie or episode takes the progress from its freshly
 * fetched details; a series or collection keeps its own values (it resumes through its episodes).
 */
export function withDetailProgress(
  item: MediaItem,
  progress: WatchProgress | null | undefined
): MediaItem {
  if (item.type !== 'Movie' && item.type !== 'Episode') return item;
  return withWatchProgress(item, progress);
}
