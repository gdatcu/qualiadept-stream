import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

test.describe('Layer 3 — WCAG 2.1 AA Accessibility & Touch Targets', () => {
  test('passes axe-core WCAG 2A/2AA on LoginScreen and Demo Browse with zero critical/serious violations', async ({
    page,
  }) => {
    await page.goto('/');
    await page.waitForTimeout(300);

    // 1. Audit LoginScreen in default language
    const loginAudit = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    const loginBlockers = loginAudit.violations.filter(
      (v) => v.impact === 'critical' || v.impact === 'serious'
    );
    expect(loginBlockers, JSON.stringify(loginBlockers, null, 2)).toEqual([]);

    // 2. Switch language (EN), wait 300ms for CSS transitions, and launch Demo Browse
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await page.waitForTimeout(300);
    await page.getByRole('button', { name: /Launch Demo Preview/i }).click();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();
    await page.waitForTimeout(300);

    // 3. Audit Demo Browse view
    const browseAudit = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa'])
      .analyze();
    const browseBlockers = browseAudit.violations.filter(
      (v) => v.impact === 'critical' || v.impact === 'serious'
    );
    expect(browseBlockers, JSON.stringify(browseBlockers, null, 2)).toEqual([]);
  });

  test('enforces accessible viewport meta and >= 44x44px primary navigation touch targets', async ({
    page,
  }) => {
    await page.goto('/');

    // Assert viewport meta never disables zoom
    const viewportContent = await page
      .locator('meta[name="viewport"]')
      .getAttribute('content');
    expect(viewportContent).toBeTruthy();
    expect(viewportContent).not.toMatch(/user-scalable\s*=\s*no/i);
    expect(viewportContent).not.toMatch(/maximum-scale\s*=\s*1(\.0)?\b/i);

    // Enter Demo Mode to inspect primary navigation buttons
    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await page.getByRole('button', { name: /Launch Demo Preview/i }).click();
    await expect(page.getByRole('heading', { name: /Tears of Steel/i }).first()).toBeVisible();

    const visibleNavButtons = page.locator(
      'nav[aria-label="Primary navigation"] button:visible, nav[aria-label="Mobile navigation"] button:visible'
    );
    const count = await visibleNavButtons.count();
    expect(count).toBeGreaterThanOrEqual(4);

    for (let i = 0; i < count; i++) {
      const box = await visibleNavButtons.nth(i).boundingBox();
      expect(box).not.toBeNull();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
    }
  });
});
