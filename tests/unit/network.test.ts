import { describe, expect, it } from 'vitest';
import {
  clearStableCeiling,
  formatResolutionBadge,
  getNextLowerQuality,
  getRecommendedQuality,
  getStableCeilingQuality,
  getStoredThroughputMbps,
  qualityRank,
  recordMeasuredThroughput,
  recordStableCeiling,
} from '../../src/utils/network';

describe('network & adaptive quality utilities', () => {
  it('formats standard and cinemascope resolution badges accurately', () => {
    expect(formatResolutionBadge(3840, 1600)).toBe('4K UHD');
    expect(formatResolutionBadge(2560, 1440)).toBe('1440p QHD');
    expect(formatResolutionBadge(1920, 800)).toBe('1080p');
    expect(formatResolutionBadge(1280, 720)).toBe('720p');
    expect(formatResolutionBadge(854, 480)).toBe('480p');
    expect(formatResolutionBadge(640, 360)).toBe('360p');
    expect(formatResolutionBadge(0, 0)).toBeNull();
    expect(formatResolutionBadge(undefined, undefined)).toBeNull();
  });

  it('orders quality ranks monotonically and steps down one tier cleanly', () => {
    expect(qualityRank('auto')).toBeGreaterThan(qualityRank('1080p'));
    expect(qualityRank('1080p')).toBeGreaterThan(qualityRank('720p'));
    expect(qualityRank('720p')).toBeGreaterThan(qualityRank('480p'));
    expect(qualityRank('480p')).toBeGreaterThan(qualityRank('360p'));

    expect(getNextLowerQuality('auto', 12_000_000, 1920)).toBe('1080p');
    expect(getNextLowerQuality('1080p', 12_000_000, 1920)).toBe('720p');
    expect(getNextLowerQuality('720p', 4_000_000, 1280)).toBe('480p');
    expect(getNextLowerQuality('480p', 1_500_000, 854)).toBe('360p');
    expect(getNextLowerQuality('360p', 700_000, 640)).toBeNull();
  });

  it('stores measured throughput & stable ceiling and recovers from corrupted sessionStorage', () => {
    sessionStorage.setItem('qualiadept_measured_mbps_v3', 'not-json');
    sessionStorage.setItem('qualiadept_stable_ceiling_v2', '{corrupt');
    expect(getStoredThroughputMbps()).toBeNull();
    expect(getStableCeilingQuality()).toBeNull();

    recordMeasuredThroughput(18.5);
    expect(getStoredThroughputMbps()).toBe(18.5);

    // Small healthy segment must NOT drag down a higher stored estimate
    recordMeasuredThroughput(3.2, { isRealtimeHealthy: true });
    expect(getStoredThroughputMbps()).toBe(18.5);

    recordStableCeiling('720p');
    expect(getStableCeilingQuality()).toBe('720p');
    expect(getRecommendedQuality()).toBe('720p');

    clearStableCeiling();
    expect(getStableCeilingQuality()).toBeNull();
    expect(getRecommendedQuality()).toBe('auto');
  });
});
