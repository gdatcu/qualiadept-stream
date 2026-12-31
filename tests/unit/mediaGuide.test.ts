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

describe('VM runbook (README.md)', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## Operating the VM (runbook)');
  const end = start >= 0 ? readme.indexOf('\n## ', start + 1) : -1;
  const runbook = start >= 0 ? readme.slice(start, end > start ? end : undefined) : '';

  it('has the runbook section', () => {
    expect(start).toBeGreaterThan(-1);
  });

  it('covers login, tmux, health check, deploys, reboot, Drive limits and removals', () => {
    for (const step of [
      'ssh -i "<key file>" <vm-user>@<vm-host>',
      'qualiadept-stream.env',
      'Ctrl+B, then D',
      "tmux new -d -s <name> '<command>; exec bash'",
      'tmux capture-pane',
      "systemctl list-units 'rclone*'",
      'mountpoint',
      'sudo systemctl daemon-reload',
      'caddy reload',
      'docker compose pull && docker compose up -d',
      '.new && mv',
      'sudo reboot',
      'do-release-upgrade',
      '429',
      'rclone rcat',
      'rclone purge',
      'Scan All Libraries',
      'Delete segments',
    ]) {
      expect(runbook).toContain(step);
    }
  });

  it('publishes no server IP address (public repo)', () => {
    expect(readme).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });
});

describe('titles that stay MKV (README.md, section 7)', () => {
  const readme = read('README.md');
  const start = readme.indexOf('### 7. Known exceptions (stay MKV)');
  const end = readme.indexOf('\n---', start);
  const listed = readme
    .slice(start, end)
    .split('\n')
    .filter((line) => line.startsWith('- '))
    .join('\n');

  it('lists only the titles still kept as MKV', () => {
    expect(start).toBeGreaterThan(-1);
    expect(listed).toContain('Alphablocks (2010) S02E02');
    expect(listed).not.toContain('Drawn Together');
    expect(listed).not.toContain('Magic Faraway Tree');
  });

  it('says how to convert the episodes with a wrong duration tag', () => {
    expect(readme.slice(start, end)).toContain('TRUST_STREAM_DURATION=1');
    expect(read('oracle-vm/convert-library.sh')).toContain('TRUST_STREAM_DURATION');
  });
});
