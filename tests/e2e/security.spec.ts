import { expect, test } from '@playwright/test';

const ALLOWED_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  'media.qualiadept.eu',
  'stream.qualiadept.eu',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'www.gstatic.com',
  'upload.wikimedia.org',
  'mango.blender.org',
  'durian.blender.org',
  'peach.blender.org',
  'orange.blender.org',
  'test-streams.mux.dev',
  'commondatastorage.googleapis.com',
]);

test.describe('Layer 4 — Runtime Security, Network Privacy & Resilience', () => {
  test('never sends requests to unauthorized external hosts', async ({ page }) => {
    const unauthorizedRequests: string[] = [];

    page.on('request', (req) => {
      const urlStr = req.url();
      if (urlStr.startsWith('data:') || urlStr.startsWith('blob:')) return;
      try {
        const host = new URL(urlStr).hostname.toLowerCase();
        if (!ALLOWED_HOSTS.has(host)) {
          unauthorizedRequests.push(urlStr);
        }
      } catch {
        unauthorizedRequests.push(urlStr);
      }
    });

    await page.goto('/');
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await page.getByRole('button', { name: /Launch Demo Preview/i }).click();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();
    await page.waitForTimeout(500);

    expect(unauthorizedRequests).toEqual([]);
  });

  test('neutralizes XSS payloads in login and search inputs without script execution', async ({
    page,
  }) => {
    const xssPayload = '<img src=x onerror="window.__xssTriggered=true">';
    await page.goto('/');
    await page.getByRole('button', { name: 'EN', exact: true }).click();

    // Inject payload into LoginScreen username input
    const usernameInput = page.locator('#qs-login-username');
    await usernameInput.fill(xssPayload);
    expect(await page.evaluate(() => (window as unknown as { __xssTriggered?: boolean }).__xssTriggered)).toBeUndefined();

    // Launch Demo Preview and inject payload into BrowseFilterBar search input
    await page.getByRole('button', { name: /Launch Demo Preview/i }).click();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();

    const searchInput = page.locator('section input[type="text"]').first();
    await searchInput.fill(xssPayload);
    await page.waitForTimeout(250);

    expect(await page.evaluate(() => (window as unknown as { __xssTriggered?: boolean }).__xssTriggered)).toBeUndefined();
  });

  test('recovers cleanly with zero pageerror crashes when localStorage contains corrupted JSON', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.addInitScript(() => {
      localStorage.setItem('qualiadept_stream_session_v1', '{corrupted-json');
      localStorage.setItem('qualiadept_stream_profiles_v1', '[broken');
      localStorage.setItem('qualiadept_subtitle_prefs_v1', '{{{');
      localStorage.setItem('qualiadept_demo_favorites', 'not-json');
      localStorage.setItem('qualiadept_lang_default_v1', 'invalid');
    });

    await page.goto('/');
    await expect(page.locator('#qs-login-username')).toBeVisible();
    expect(pageErrors).toEqual([]);
  });
});
