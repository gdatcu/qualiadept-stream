import { expect, test } from '@playwright/test';

test.describe('Layer 3 — PWA Service Worker & Offline Resilience', () => {
  test('serves the app shell and Demo Mode reliably while completely offline', async ({
    page,
    context,
  }) => {
    await page.goto('/');

    // Wait for VitePWA Workbox service worker to register and become ready
    const swReady = await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.ready;
      return Boolean(reg.active);
    });
    expect(swReady).toBe(true);

    // Reload once so the active Service Worker controls the page
    await page.reload({ waitUntil: 'networkidle' });
    const controlled = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
    expect(controlled).toBe(true);

    // Switch browser context completely offline and reload
    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });

    // Core LoginScreen should render from precached SW assets
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    const demoBtn = page.getByRole('button', { name: /Launch Demo Preview/i });
    await expect(demoBtn).toBeVisible();

    // Demo Mode browse experience should work offline without crashing
    await demoBtn.click();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();

    await context.setOffline(false);
  });
});
