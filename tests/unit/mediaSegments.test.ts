import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findSkipTarget,
  getCreditsStartSeconds,
  isEndCredits,
  parseMediaSegments,
  type MediaSegment,
} from '../../src/utils/mediaSegments';

const read = (file: string) => fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
const TICKS = 10_000_000;
const seg = (Type: string, start: number, end: number) => ({
  Id: 'x',
  ItemId: 'i',
  Type,
  StartTicks: start * TICKS,
  EndTicks: end * TICKS,
});

// Shapes measured on the real library (2 Jan 2027)
const EPISODE_SECONDS = 1488.36; // The Magic School Bus S1E1
const episode = parseMediaSegments({
  Items: [seg('Outro', 1468.7, EPISODE_SECONDS), seg('Intro', 0, 52.56)],
  TotalRecordCount: 2,
});

describe('media segments: Intro Skipper ranges from /MediaSegments', () => {
  it('parses Jellyfin ticks into seconds, sorted, dropping unknown, broken and too short ranges', () => {
    expect(episode).toEqual([
      { type: 'Intro', startSeconds: 0, endSeconds: 52.56 },
      { type: 'Outro', startSeconds: 1468.7, endSeconds: EPISODE_SECONDS },
    ]);
    const messy = parseMediaSegments({
      Items: [
        seg('Unknown', 0, 30),
        seg('Intro', 10, 12), // 2 s: noise
        { Type: 'Intro', StartTicks: '0', EndTicks: 30 * TICKS },
        { Type: 'Recap', StartTicks: -5 * TICKS, EndTicks: 30 * TICKS },
        null,
        seg('Recap', 0, 45),
        seg('Preview', 1400, 1480),
      ],
    });
    expect(messy.map((s) => s.type)).toEqual(['Recap', 'Preview']);
    expect(parseMediaSegments(null)).toEqual([]);
    expect(parseMediaSegments({})).toEqual([]);
    expect(parseMediaSegments({ Items: 'no' })).toEqual([]);
  });

  it('Skip Intro shows inside the intro only, and hides just before its end', () => {
    expect(findSkipTarget(episode, 0, EPISODE_SECONDS)?.kind).toBe('intro');
    expect(findSkipTarget(episode, 30, EPISODE_SECONDS)).toEqual({ kind: 'intro', segment: episode[0] });
    expect(findSkipTarget(episode, 51.5, EPISODE_SECONDS)).toBeNull();
    expect(findSkipTarget(episode, 60, EPISODE_SECONDS)).toBeNull();
    expect(findSkipTarget(episode, Number.NaN, EPISODE_SECONDS)).toBeNull();
    expect(findSkipTarget([], 10, EPISODE_SECONDS)).toBeNull();
  });

  it('end credits get no Skip button (Up Next starts there); a mid-file Outro gets Skip Credits', () => {
    expect(findSkipTarget(episode, 1470, EPISODE_SECONDS)).toBeNull();
    // Stan si Bran aviatori: an Outro that ends 9:40 before the end of the film
    const film = parseMediaSegments({ Items: [seg('Outro', 3498.6, 3515.2)] });
    expect(findSkipTarget(film, 3500, 4096.2)).toEqual({ kind: 'credits', segment: film[0] });
    const recap = parseMediaSegments({ Items: [seg('Recap', 0, 40)] });
    expect(findSkipTarget(recap, 5, 1300)?.kind).toBe('recap');
    const preview = parseMediaSegments({ Items: [seg('Preview', 1200, 1290)] });
    expect(findSkipTarget(preview, 1250, 1300)).toBeNull();
  });

  it('only an Outro that runs to the end, in the second half of the file, is the end credits', () => {
    expect(isEndCredits(episode[1], EPISODE_SECONDS)).toBe(true);
    expect(getCreditsStartSeconds(episode, EPISODE_SECONDS)).toBe(1468.7);
    // Mid-film Outro: no credits-based Up Next
    const film = parseMediaSegments({ Items: [seg('Outro', 3498.6, 3515.2)] });
    expect(getCreditsStartSeconds(film, 4096.2)).toBeNull();
    // Alphablocks: an "Outro" from 2:03 to the end of a 5:06 episode starts in the first half: ignored
    const early: MediaSegment[] = [{ type: 'Outro', startSeconds: 122.8, endSeconds: 305.8 }];
    expect(getCreditsStartSeconds(early, 305.8)).toBeNull();
    // Space Jam: two Outros, only the last one runs to the end
    const twoOutros = parseMediaSegments({
      Items: [seg('Outro', 6641.9, 6725.3), seg('Outro', 6871.8, 6931.3)],
    });
    expect(getCreditsStartSeconds(twoOutros, 6931.3)).toBe(6871.8);
    // An Outro that ends within 15 s of the end still counts
    expect(getCreditsStartSeconds(parseMediaSegments({ Items: [seg('Outro', 1400, 1475)] }), 1488)).toBe(1400);
    expect(getCreditsStartSeconds(episode, 0)).toBeNull();
    expect(getCreditsStartSeconds(episode, Number.NaN)).toBeNull();
    expect(getCreditsStartSeconds([], 1488)).toBeNull();
  });

  it('the player uses the segments for the Skip button and for the Up Next countdown', () => {
    const player = read('src/components/VideoPlayer.tsx');
    expect(player).toContain('fetchMediaSegments(currentSession, detailsItemId)');
    expect(player).toContain('findSkipTarget(mediaSegments, displayCurrentTime, displayDuration)');
    expect(player).toContain('(liveDur - liveCur <= 15 || (creditsStart !== null && liveCur >= creditsStart))');
    expect(player).toContain('const skipFocused = Boolean(skipBtnRef.current) && document.activeElement === skipBtnRef.current;');
    expect(player).toContain('data-tv-row="skip"');

    const i18n = read('src/i18n.tsx');
    for (const key of ['skipIntro', 'skipRecap', 'skipCredits']) {
      expect(i18n.match(new RegExp(`\\n  ${key}: '`, 'g'))?.length).toBe(2);
    }
    expect(i18n).toContain("skipCredits: 'Sari peste generic'");
  });
});
