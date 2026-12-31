import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  getRecommendedQuality,
  recordStableCeiling,
} from '../../src/utils/network';
import {
  DIRECT_PLAY_LOW_BUFFER_AFTER_SEEK_MS,
  DIRECT_PLAY_SEEK_GRACE_MS,
  SEEK_GRACE_MS,
  allowLowBufferStepDown,
  isInSeekGrace,
  shouldRecordStableCeiling,
} from '../../src/utils/stallPolicy';

const T0 = 1_000_000;
const grace = (sinceSeekMs: number, isDirectPlay: boolean, seekSettled: boolean, lastSeekTs = T0) =>
  isInSeekGrace({ now: T0 + sinceSeekMs, lastSeekTs, isDirectPlay, seekSettled });

describe('stall policy: a slow seek in Direct Play is not a bandwidth stall', () => {
  beforeEach(() => sessionStorage.clear());

  it('ignores stalls 3 s after any seek, as before', () => {
    expect(SEEK_GRACE_MS).toBe(3_000);
    expect(grace(2_000, false, false)).toBe(true);
    expect(grace(2_000, true, true)).toBe(true);
    expect(grace(3_500, false, false)).toBe(false);
  });

  it('gives a Direct Play seek up to 15 s to resume (cold Drive read ~6 s)', () => {
    expect(DIRECT_PLAY_SEEK_GRACE_MS).toBe(15_000);
    expect(grace(6_000, true, false)).toBe(true);
    expect(grace(14_000, true, false)).toBe(true);
    expect(grace(16_000, true, false)).toBe(false);
  });

  it('ends the Direct Play grace once playback resumed after the seek', () => {
    expect(grace(6_000, true, true)).toBe(false);
  });

  it('keeps the 3 s rule for HLS transcodes (bandwidth stalls still lower the quality)', () => {
    expect(grace(6_000, false, false)).toBe(false);
  });

  it('has no grace before the first seek', () => {
    expect(grace(500, true, false, 0)).toBe(false);
  });

  it('never remembers a lower ceiling from a Direct Play stall', () => {
    expect(shouldRecordStableCeiling({ hasStartedPlaying: true, isDirectPlay: true })).toBe(false);
    expect(shouldRecordStableCeiling({ hasStartedPlaying: true, isDirectPlay: false })).toBe(true);
    expect(shouldRecordStableCeiling({ hasStartedPlaying: false, isDirectPlay: false })).toBe(false);
  });

  it('waits 30 s after a Direct Play seek before a low buffer lowers the quality', () => {
    expect(DIRECT_PLAY_LOW_BUFFER_AFTER_SEEK_MS).toBe(30_000);
    const low = (sinceSeekMs: number, isDirectPlay: boolean, lastSeekTs = T0) =>
      allowLowBufferStepDown({ now: T0 + sinceSeekMs, lastSeekTs, isDirectPlay });
    expect(low(8_000, true)).toBe(false);
    expect(low(31_000, true)).toBe(true);
    expect(low(8_000, false)).toBe(true);
    expect(low(500, true, 0)).toBe(true);
  });

  it('a new title on Wi-Fi ignores a remembered ceiling, so it can Direct Play again', () => {
    recordStableCeiling('480p');
    expect(getRecommendedQuality()).toBe('480p');
    expect(getRecommendedQuality({ ignoreWifiCeiling: true })).toBe('auto');
  });

  it('the player uses the policy everywhere a seek stall was judged', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../../src/components/VideoPlayer.tsx'), 'utf8');
    expect(src).not.toContain('lastSeekTsRef.current < 3000');
    expect(src).not.toContain('lastSeekTsRef.current >= 3000');
    expect(src.match(/isSeekGraceActive\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(src).toContain('shouldRecordStableCeiling(');
    expect(src).toContain('seekSettledRef.current = false');
    expect(src).toContain('seekSettledRef.current = true');
    expect(src.match(/getRecommendedQuality\(\{ ignoreWifiCeiling: true \}\)/g)?.length).toBe(3);
    expect(src).toContain('allowLowBufferStepDown({');
    const detail = fs.readFileSync(path.resolve(__dirname, '../../src/components/DetailModal.tsx'), 'utf8');
    expect(detail).not.toContain('getRecommendedQuality()');
  });
});
