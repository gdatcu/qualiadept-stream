import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// main's ruleset requires these checks by name, and GitHub auto-merges a PR the moment they pass. A workflow
// skipped by a path filter never reports them, so a docs-only PR would wait forever: pull requests run the
// workflow unfiltered, and the `changes` job skips only the long layers (Playwright, Android) when every
// changed file is docs or a hand-deployed server config.
const ROOT = path.resolve(__dirname, '../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/release-pipeline.yml'), 'utf8').replace(/\r\n/g, '\n');

const REQUIRED_CHECKS = [
  'Changed files (code or docs only)',
  'Layers 1, 2 & 4: Unit, Integration, Static Security & Build',
  'Layers 3 & 4: Playwright E2E, Offline PWA, WCAG AA & Runtime Security',
  'Layer 5: Android APK Build & Native Appium E2E',
];
const SKIP_IF =
  "if: ${{ !cancelled() && needs.unit-integration-security.result == 'success' && needs.changes.outputs.code != 'false' }}";

// The text of one trigger (under `on:`) or one job (under `jobs:`), up to the next key at the same indent
function block(key: string, indent: string): string {
  const lines = WORKFLOW.split('\n');
  const start = lines.findIndex((l) => l === `${indent}${key}:`);
  expect(start, `${key} not found`).toBeGreaterThanOrEqual(0);
  const next = lines.findIndex((l, i) => i > start && new RegExp(`^${indent}[A-Za-z0-9_-]+:`).test(l));
  return lines.slice(start, next === -1 ? undefined : next).join('\n');
}
const job = (id: string) => block(id, '  ');

// The docs patterns of the changes job, as a matcher with bash `case` semantics (* also matches /)
function docsMatcher(): (file: string) => boolean {
  const m = job('changes').match(/^\s+(\*\.md\|[^)]*)\) ;;$/m);
  expect(m, 'docs pattern line not found in the changes job').not.toBeNull();
  const res = m![1].split('|').map((p) => new RegExp(`^${p.replace(/[.+^${}()[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
  return (file) => res.some((re) => re.test(file));
}

describe('CI reports the required checks on every pull request', () => {
  it('pull_request has no path filter; push to main keeps its filter', () => {
    const pr = block('pull_request', '  ');
    expect(pr).not.toMatch(/paths(-ignore)?:/);
    expect(block('push', '  ')).toMatch(/paths-ignore:/);
  });

  it('the required check names exist as job names', () => {
    for (const name of REQUIRED_CHECKS) {
      expect(WORKFLOW, name).toMatch(new RegExp(`^    name: "?${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?$`, 'm'));
    }
  });

  it('the changes job fails closed: not a PR or no file list means code', () => {
    const changes = job('changes');
    expect(changes).toContain('name: Changed files (code or docs only)');
    expect(changes).toContain('fetch-depth: 2');
    expect(changes).toContain('git diff --name-only --no-renames HEAD^1 HEAD');
    expect(changes).toContain('[ -n "$files" ] || code=true');
    expect(changes).toMatch(/if \[ "\$EVENT" != "pull_request" \]; then\n\s+echo "code=true"/);
    expect(changes).toMatch(/\*\) code=true ;;/);
  });

  it('only docs and server configs count as docs', () => {
    const isDocs = docsMatcher();
    for (const f of ['README.md', 'AGENTS.md', 'tizen/INSTALL_SAMSUNG_43Q60D.md', '.agents/notes.txt', 'oracle-vm/run-convert.sh', 'oracle-vm/Caddyfile', 'cloudflare-monitor/worker.js', 'LICENSE']) {
      expect(isDocs(f), f).toBe(true);
    }
    for (const f of ['src/App.tsx', 'src/components/VideoPlayer.tsx', 'tests/unit/publicDocs.test.ts', '.github/workflows/release-pipeline.yml', 'package.json', 'package-lock.json', 'scripts/check.sh', 'public/manifest.webmanifest', 'index.html', 'capacitor.config.ts']) {
      expect(isDocs(f), f).toBe(false);
    }
  });

  it('layers 1, 2 & 4 run on every PR (they test the docs too)', () => {
    const unit = job('unit-integration-security');
    expect(unit).not.toMatch(/^    if:/m);
    expect(unit).not.toMatch(/^    needs:/m);
  });

  it('layers 3, 4 and 5 are skipped only for docs-only PRs', () => {
    for (const id of ['playwright-e2e-offline-a11y-security', 'android-apk-and-appium-e2e']) {
      const j = job(id);
      expect(j, id).toContain('    needs: [unit-integration-security, changes]');
      expect(j, id).toContain(`    ${SKIP_IF}`);
    }
  });

  it('production deploys only from main after every test layer', () => {
    const deploy = job('deploy');
    expect(deploy).toContain('needs: [unit-integration-security, playwright-e2e-offline-a11y-security, android-apk-and-appium-e2e]');
    expect(deploy).toContain("if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'");
  });
});
