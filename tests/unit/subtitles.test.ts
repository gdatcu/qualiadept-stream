import { describe, expect, it } from 'vitest';
import {
  getActiveSubtitleLines,
  hasRomanianSubtitle,
  isRomanianTrack,
  loadSubtitlePreferences,
  normalizeSubtitleLang,
  parseWebVtt,
  pickPreferredSubtitleTrack,
  saveSubtitlePreferences,
} from '../../src/utils/subtitles';
import type { SubtitleTrack } from '../../src/types/media';

describe('subtitles utility', () => {
  it('parses WebVTT with BOM, CRLF, tags, HTML entities, and sorts cues', () => {
    const vtt = [
      '\uFEFFWEBVTT',
      '',
      'NOTE comment block should be ignored',
      '',
      '2',
      '00:00:10.000 --> 00:00:14.500 align:center',
      '{\\an8}<i>Bună</i> &amp; &quot;bine ai venit&quot;!',
      '',
      '1',
      '00:00:02,000 --> 00:00:05,250',
      'Prima linie',
      'A doua linie',
    ].join('\r\n');

    const cues = parseWebVtt(vtt);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({
      start: 2,
      end: 5.25,
      text: 'Prima linie\nA doua linie',
    });
    expect(cues[1]).toEqual({
      start: 10,
      end: 14.5,
      text: 'Bună & "bine ai venit"!',
    });
  });

  it('ignores malformed cues and reversed timestamps', () => {
    const badVtt = [
      'WEBVTT',
      '',
      '00:00:10.000 --> 00:00:05.000',
      'Reversed',
      '',
      'not-a-timestamp --> also-bad',
      'Invalid',
      '',
      '00:01:00.000 --> 00:01:03.000',
      'Valid cue',
    ].join('\n');

    const cues = parseWebVtt(badVtt);
    expect(cues).toHaveLength(1);
    expect(cues[0].text).toBe('Valid cue');
  });

  it('returns active subtitle lines respecting offsetSeconds', () => {
    const cues = [
      { start: 5, end: 10, text: 'Hello' },
      { start: 8, end: 12, text: 'World' },
    ];

    expect(getActiveSubtitleLines(cues, 4.9)).toEqual([]);
    expect(getActiveSubtitleLines(cues, 6)).toEqual(['Hello']);
    expect(getActiveSubtitleLines(cues, 9)).toEqual(['Hello', 'World']);
    // With +2s offset, currentTime=11 corresponds to cue time 9
    expect(getActiveSubtitleLines(cues, 11, 2)).toEqual(['Hello', 'World']);
  });

  it('normalizes language codes and detects Romanian tracks', () => {
    expect(normalizeSubtitleLang('ron')).toBe('ro');
    expect(normalizeSubtitleLang('rum')).toBe('ro');
    expect(normalizeSubtitleLang('ro-RO')).toBe('ro');
    expect(normalizeSubtitleLang('und', 'Română (SDH)')).toBe('ro');
    expect(normalizeSubtitleLang('eng')).toBe('en');

    expect(isRomanianTrack({ language: 'ron', label: 'Romanian' })).toBe(true);
    expect(isRomanianTrack({ language: 'en', label: 'English' })).toBe(false);
  });

  it('picks preferred subtitle track ranking text, external, non-forced, and clean tracks highest', () => {
    const tracks: SubtitleTrack[] = [
      { index: 1, label: 'Romanian (SDH)', language: 'ro', url: '/1', isText: true, isExternal: false, isForced: false, isDefault: false },
      { index: 2, label: 'Romanian', language: 'ron', url: '/2', isText: true, isExternal: true, isForced: false, isDefault: false },
      { index: 3, label: 'English', language: 'en', url: '/3', isText: true, isExternal: true, isForced: false, isDefault: true },
    ];

    expect(hasRomanianSubtitle(tracks)).toBe(true);

    // Auto-selects external clean Romanian when UI is Romanian and audio is English
    const autoRo = pickPreferredSubtitleTrack(tracks, {
      appLang: 'ro',
      activeAudioLanguage: 'en',
    });
    expect(autoRo?.index).toBe(2);

    // Does NOT auto-enable Romanian subtitles when audio is already Romanian
    const roAudio = pickPreferredSubtitleTrack(tracks, {
      appLang: 'ro',
      activeAudioLanguage: 'ro',
    });
    expect(roAudio).toBeNull();

    // Explicit 'off' always returns null
    expect(
      pickPreferredSubtitleTrack(tracks, {
        appLang: 'ro',
        preferredLanguage: 'off',
      })
    ).toBeNull();
  });

  it('persists subtitle preferences and recovers gracefully from corrupted localStorage', () => {
    localStorage.setItem('qualiadept_subtitle_prefs_v1', '{broken-json');
    expect(loadSubtitlePreferences()).toEqual({
      size: 'md',
      style: 'pill',
      preferredLanguage: null,
    });

    saveSubtitlePreferences({ size: 'lg', style: 'box', preferredLanguage: 'RO' });
    expect(loadSubtitlePreferences()).toEqual({
      size: 'lg',
      style: 'box',
      preferredLanguage: 'ro',
    });
  });
});
