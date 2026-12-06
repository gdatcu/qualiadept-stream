import { expect, test } from '@playwright/test';

test.describe('Layer 3 — Core E2E User Journeys & Persistence', () => {
  test('launches Demo Preview, navigates tabs, searches, and persists session & language across reload', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto('/');

    // Switch language to English and launch Demo Preview
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await expect(page.getByRole('button', { name: /Launch Demo Preview/i })).toBeVisible();
    await page.getByRole('button', { name: /Launch Demo Preview/i }).click();

    // Verify HeroBanner & catalog rendered
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();

    // Navigate to Series tab (desktop or mobile nav)
    const seriesTab = page
      .locator('nav button:visible', { hasText: /^Series$/i })
      .first();
    await seriesTab.click();
    await expect(page.getByText('Open Cinema Anthology').first()).toBeVisible();

    // Navigate back to Home tab
    const homeTab = page
      .locator('nav button:visible', { hasText: /^Home$/i })
      .first();
    await homeTab.click();

    // Search for Sintel in BrowseFilterBar
    const searchInput = page.locator('section input[type="text"]').first();
    await searchInput.fill('Sintel');
    await expect(page.getByText('Sintel').first()).toBeVisible();
    await searchInput.fill('');

    // Open DetailModal via More Info
    await page.getByRole('button', { name: /More Info/i }).first().click();
    const favBtn = page.getByTitle(/Add to My List/i).last();
    await expect(favBtn).toBeVisible();
    await favBtn.click();

    // Reload page and verify Demo session, language (EN), and My List persisted
    await page.reload();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();
    const persistedLang = await page.evaluate(() =>
      localStorage.getItem('qualiadept_lang_default_v1')
    );
    expect(persistedLang).toBe('en');

    const persistedFavs = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('qualiadept_demo_favorites') || '[]')
    );
    expect(persistedFavs.length).toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
  });
});
