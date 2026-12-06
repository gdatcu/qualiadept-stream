import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '../..');
const SRC_DIR = path.join(ROOT, 'src');

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'test' || entry.name === '__tests__') continue;
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Layer 4 — Static Security & Privacy Verification', () => {
  const sourceFiles = collectSourceFiles(SRC_DIR);

  it('contains zero unsafe DOM injection, dynamic code execution, or unauthorized tracking SDKs in src/', () => {
    expect(sourceFiles.length).toBeGreaterThan(0);

    const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'dangerouslySetInnerHTML', regex: /dangerouslySetInnerHTML/ },
      { label: 'eval()', regex: /\beval\s*\(/ },
      { label: 'new Function()', regex: /new\s+Function\s*\(/ },
      { label: '.innerHTML =', regex: /\.innerHTML\s*=/ },
      { label: 'document.write()', regex: /document\.write\s*\(/ },
      {
        label: 'unauthorized analytics/tracking SDK',
        regex: /(google-analytics|googletagmanager|\bgtag\s*\(|\bfbq\s*\(|mixpanel|amplitude|hotjar|posthog)/i,
      },
    ];

    const violations: string[] = [];

    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      const rel = path.relative(ROOT, file);
      for (const { label, regex } of forbiddenPatterns) {
        if (regex.test(content)) {
          violations.push(`${rel}: matched forbidden pattern "${label}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('enforces strict HTTP security headers in public/.htaccess', () => {
    const htaccessPath = path.join(ROOT, 'public', '.htaccess');
    expect(fs.existsSync(htaccessPath)).toBe(true);
    const htaccess = fs.readFileSync(htaccessPath, 'utf-8');

    expect(htaccess).toContain('X-Content-Type-Options "nosniff"');
    expect(htaccess).toContain('X-Frame-Options "DENY"');
    expect(htaccess).toContain('Referrer-Policy "no-referrer"');
    expect(htaccess).toContain('Permissions-Policy');
    expect(htaccess).toContain('Content-Security-Policy');
    expect(htaccess).toContain("default-src 'self'");
    expect(htaccess).toContain("frame-ancestors 'none'");
  });

  it('does not disable pinch-to-zoom in index.html viewport meta tag', () => {
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf-8');
    const viewportMatch = indexHtml.match(/<meta[^>]+name=["']viewport["'][^>]*>/i);
    expect(viewportMatch).not.toBeNull();
    const viewportTag = viewportMatch![0];
    expect(viewportTag).not.toMatch(/user-scalable\s*=\s*no/i);
    expect(viewportTag).not.toMatch(/maximum-scale\s*=\s*1(\.0)?\b/i);
  });
});
