import { describe, expect, it } from 'vitest';
import { DEMO_EPISODES, DEMO_ITEMS, DEMO_SEASONS } from '../../src/data/demoCatalog';
import {
  getSavedLanguageForProfile,
  translateGenre,
  translateLibraryName,
} from '../../src/i18n';
import { QUALITY_OPTIONS } from '../../src/types/media';

describe('static data integrity (demo catalog, i18n, quality presets)', () => {
  it('validates DEMO_ITEMS schema, unique IDs, valid enums, and HTTPS media URLs', () => {
    expect(DEMO_ITEMS.length).toBeGreaterThanOrEqual(4);
    const ids = new Set<string>();

    for (const item of DEMO_ITEMS) {
      expect(item.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(item.id)).toBe(false);
      ids.add(item.id);

      expect(item.name.trim().length).toBeGreaterThan(0);
      expect(['Movie', 'Series', 'Episode', 'BoxSet']).toContain(item.type);
      expect(Array.isArray(item.genres)).toBe(true);
      expect(item.genres.length).toBeGreaterThan(0);
      expect(item.overview.trim().length).toBeGreaterThan(10);

      if (item.year !== undefined) {
        expect(item.year).toBeGreaterThanOrEqual(1900);
        expect(item.year).toBeLessThanOrEqual(2100);
      }
      if (item.rating !== undefined) {
        expect(item.rating).toBeGreaterThanOrEqual(0);
        expect(item.rating).toBeLessThanOrEqual(10);
      }
      if (item.posterUrl) {
        expect(item.posterUrl).toMatch(/^https:\/\//);
      }
      if (item.backdropUrl) {
        expect(item.backdropUrl).toMatch(/^https:\/\//);
      }
      if (item.type === 'Movie') {
        expect(item.demoStreamUrl).toMatch(/^https:\/\//);
      }
    }
  });

  it('validates referential integrity between DEMO_ITEMS series, DEMO_SEASONS, and DEMO_EPISODES', () => {
    const seriesItems = DEMO_ITEMS.filter((i) => i.type === 'Series');
    expect(seriesItems.length).toBeGreaterThanOrEqual(1);

    for (const series of seriesItems) {
      const seasons = DEMO_SEASONS[series.id];
      expect(Array.isArray(seasons)).toBe(true);
      expect(seasons.length).toBeGreaterThan(0);

      for (const season of seasons) {
        expect(season.seasonNumber).toBeGreaterThanOrEqual(1);
        const episodes = DEMO_EPISODES[season.id];
        expect(Array.isArray(episodes)).toBe(true);
        expect(episodes.length).toBeGreaterThan(0);

        for (const ep of episodes) {
          expect(ep.type).toBe('Episode');
          expect(ep.seriesId).toBe(series.id);
          expect(ep.demoStreamUrl).toMatch(/^https:\/\//);
        }
      }
    }
  });

  it('validates Romanian UTF-8 diacritics and genre/library translations without mojibake', () => {
    const samples: Array<[string, string]> = [
      ['Action', 'Acțiune'],
      ['Adventure', 'Aventură'],
      ['Animation', 'Animație'],
      ['Drama', 'Dramă'],
      ['War', 'Război'],
      ['News', 'Știri'],
    ];

    for (const [en, ro] of samples) {
      const translated = translateGenre(en, 'ro');
      expect(translated).toBe(ro);
      expect(translated).not.toContain('\uFFFD');
      expect(translated).not.toMatch(/Ã|Å/);
      expect(translateGenre(ro, 'en')).toBe(en);
    }

    expect(translateLibraryName('Movies', 'ro')).toBe('Filme');
    expect(translateLibraryName('Shows', 'ro')).toBe('Seriale');
    expect(translateLibraryName('Filme', 'en')).toBe('Movies');
  });

  it('falls back safely when language storage contains invalid values', () => {
    localStorage.setItem('qualiadept_lang_default_v1', 'invalid-lang');
    localStorage.setItem('qualiadept_lang_profile_v1_u1', 'xx');
    const lang = getSavedLanguageForProfile('u1');
    expect(['en', 'ro']).toContain(lang);
  });

  it('validates QUALITY_OPTIONS presets are unique and well-formed', () => {
    const ids = QUALITY_OPTIONS.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('auto');
    expect(ids).toContain('1080p');
    expect(ids).toContain('720p');
    expect(ids).toContain('480p');
    expect(ids).toContain('360p');
  });
});
