import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The media rules in README.md are what George follows when adding movies and series, and the
// VM helper scripts they name must exist in oracle-vm/. Keeps the guide and the repo in step.
const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

describe('media format guide (README.md)', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## Adding Movies & Series (Media Format)');
  const section = start >= 0 ? readme.slice(start) : '';

  it('has the media format section', () => {
    expect(start).toBeGreaterThan(-1);
  });

  it('states the Direct Play target format', () => {
    for (const rule of ['.mp4', 'faststart', 'Web Optimized', 'H.264', 'yuv420p', '1080p', 'AAC-LC', '.srt', 'UTF-8']) {
      expect(section).toContain(rule);
    }
  });

  it('says what to convert and how', () => {
    for (const rule of ['Remux only', 'HEVC', 'MPEG-2', 'AC3', 'DTS', 'Bitmap subtitles', '-movflags +faststart', '-c:a aac', 'Fast 1080p30']) {
      expect(section).toContain(rule);
    }
  });

  it('gives the Jellyfin naming for movies and episodes', () => {
    expect(section).toContain('Title (Year)/');
    expect(section).toContain('Title (Year).mp4');
    expect(section).toContain('Title (Year).ro.srt');
    expect(section).toMatch(/Season 01\/[\s\S]*Show - S01E01 - Episode name\.mp4/);
    expect(section).toContain('_replaced-mkv/');
  });

  it('names VM helper scripts that exist in oracle-vm/', () => {
    for (const script of ['oracle-vm/convert-library.sh', 'oracle-vm/run-convert.sh', 'oracle-vm/convert-status.sh']) {
      expect(section).toContain(script);
      expect(fs.existsSync(path.join(ROOT, script))).toBe(true);
    }
    expect(read('oracle-vm/run-convert.sh')).toContain('convert-library.sh convert');
  });
});
