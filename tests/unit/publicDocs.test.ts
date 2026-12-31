import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// This repo is public. The docs give the steps with placeholders (<vm-host>, <vm-hostname>, <vm-user>,
// <ftp-host>, <ftp-user>, <rw-remote>, <drive-folder>); the real hosts, users and Drive folders live in the
// owner's private notes and in the VM's own config. These checks keep them from coming back.
const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const PUBLIC_DOCS = ['README.md', 'PROJECT_CONTEXT.md', 'MEDIA_FORMAT_GUIDE.md', 'AGENTS.md'];
const FORBIDDEN = ['deploy@', 'ubuntu@media', 'qualiadept-media', 'gdrive-rw:', 'qualiadept_stream/'];
// user@host.tld, but not placeholders such as <vm-user>@<vm-host> or git@github.com-style examples
const EMAIL = /[A-Za-z0-9._%+-]+@(?!<)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const IPV4 = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/;
const IPV4_ALL = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
// Loopback and "all interfaces" addresses are fine in the VM scripts (local health checks)
const LOCAL_IP = /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)$/;

describe('public docs carry no real hosts, users or Drive folders', () => {
  for (const file of PUBLIC_DOCS) {
    const text = read(file);

    it(`${file}: no e-mail addresses`, () => {
      expect(text.match(EMAIL) ?? []).toEqual([]);
    });

    it(`${file}: no VM, FTP or Drive identifiers`, () => {
      for (const needle of FORBIDDEN) {
        expect(text, `${file} contains "${needle}"`).not.toContain(needle);
      }
    });

    it(`${file}: no IPv4 address`, () => {
      expect(text).not.toMatch(IPV4);
    });
  }

  it('README explains the placeholders and the private settings file', () => {
    const readme = read('README.md');
    for (const placeholder of ['<ftp-host>', '<ftp-user>', '<vm-host>', '<vm-hostname>', '<vm-user>', '<rw-remote>', '<drive-folder>']) {
      expect(readme).toContain(placeholder);
    }
    expect(readme).toContain('~/.config/qualiadept-stream.env');
  });
});

describe('oracle-vm scripts carry no VM name, logins, e-mails or Drive folders', () => {
  const scripts = fs
    .readdirSync(path.join(ROOT, 'oracle-vm'))
    .filter((name) => name.endsWith('.sh'))
    .sort();

  it('finds the VM scripts', () => {
    expect(scripts.length).toBeGreaterThan(0);
  });

  for (const name of scripts) {
    const file = `oracle-vm/${name}`;
    const text = read(file);

    it(`${file}: no VM, FTP or Drive identifiers`, () => {
      for (const needle of FORBIDDEN) {
        expect(text, `${file} contains "${needle}"`).not.toContain(needle);
      }
    });

    it(`${file}: no e-mail or public IPv4 address`, () => {
      expect(text.match(EMAIL) ?? []).toEqual([]);
      expect((text.match(IPV4_ALL) ?? []).filter((ip) => !LOCAL_IP.test(ip))).toEqual([]);
    });
  }

  it('setup-backup-and-monitor.sh takes its backup destination from the private settings file', () => {
    const text = read('oracle-vm/setup-backup-and-monitor.sh');
    expect(text).toContain('qualiadept-stream.env');
    expect(text).toContain('BACKUP_REMOTE');
  });
});

describe('oracle-vm/run-convert.sh reads the media remote from the private settings file', () => {
  const script = path.join(ROOT, 'oracle-vm/run-convert.sh');

  it('hardcodes no remote or Drive folder', () => {
    const text = read('oracle-vm/run-convert.sh');
    expect(text).not.toContain('gdrive-rw:');
    expect(text).not.toContain('qualiadept_stream/');
    expect(text).toContain('qualiadept-stream.env');
  });

  // Runs the real script against a stub ~/convert-library.sh in a throwaway HOME
  const run = (env: Record<string, string>) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'run-convert-'));
    fs.writeFileSync(path.join(home, 'convert-library.sh'), 'echo "STUB MEDIA_REMOTE=[$MEDIA_REMOTE] ARGS=[$*]"\n');
    const clean = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, ...env };
    try {
      const out = execFileSync('bash', [script, 'Movies/Test (2000)'], { env: clean, encoding: 'utf8', stdio: 'pipe' });
      return { code: 0, out, home };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}`, home };
    }
  };

  it.skipIf(process.platform === 'win32')('stops with a clear error when the remote is not configured', () => {
    const { code, out, home } = run({});
    try {
      expect(code).not.toBe(0);
      expect(out).toContain('MEDIA_REMOTE is not set');
      expect(out).toContain('qualiadept-stream.env');
      expect(out).not.toContain('STUB');
      expect(fs.readFileSync(path.join(home, 'convert.log'), 'utf8')).toContain('MEDIA_REMOTE is not set');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('uses the remote from ~/.config/qualiadept-stream.env', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'run-convert-env-'));
    fs.mkdirSync(path.join(home, '.config'));
    fs.writeFileSync(
      path.join(home, '.config/qualiadept-stream.env'),
      `MEDIA_REMOTE="media-crypt,remote='test-rw:test-folder/media-enc':"\n`
    );
    fs.writeFileSync(path.join(home, 'convert-library.sh'), 'echo "STUB MEDIA_REMOTE=[$MEDIA_REMOTE] ARGS=[$*]"\n');
    try {
      const out = execFileSync('bash', [script, 'Movies/Test (2000)'], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home },
        encoding: 'utf8',
      });
      expect(out).toContain("STUB MEDIA_REMOTE=[media-crypt,remote='test-rw:test-folder/media-enc':]");
      expect(out).toContain('ARGS=[convert Movies/Test (2000)]');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('lets an exported MEDIA_REMOTE win over the file', () => {
    const { code, out, home } = run({ MEDIA_REMOTE: 'env-remote:' });
    try {
      expect(code).toBe(0);
      expect(out).toContain('STUB MEDIA_REMOTE=[env-remote:]');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
