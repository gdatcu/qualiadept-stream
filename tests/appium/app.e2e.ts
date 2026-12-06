import assert from 'node:assert/strict';

const APP_ID = 'eu.qualiadept.stream';
const WEBVIEW_PREFIX = `WEBVIEW_${APP_ID}`;

async function switchToAppWebView(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const contexts = (await driver.getContexts()) as string[];
    const target =
      contexts.find((c) => c === WEBVIEW_PREFIX) ||
      contexts.find((c) => c.startsWith(WEBVIEW_PREFIX)) ||
      contexts.find((c) => c.startsWith('WEBVIEW_'));
    if (target) {
      await driver.switchContext(target);
      return;
    }
    await driver.pause(1000);
  }
  const finalContexts = await driver.getContexts();
  throw new Error(
    `Timed out waiting for ${WEBVIEW_PREFIX}. Available contexts: ${JSON.stringify(finalContexts)}`
  );
}

async function dismissUpdateModalIfPresent(): Promise<void> {
  const modal = await $("//*[@data-tv-scope='modal']");
  if (await modal.isExisting() && (await modal.isDisplayed())) {
    const closeBtn = await $("//*[@data-tv-scope='modal']//button[1]");
    if (await closeBtn.isExisting()) {
      await closeBtn.click();
      await driver.pause(400);
    }
  }
}

describe('Layer 5 — Qualiadept Stream Native Android E2E (Capacitor WebView)', () => {
  it('launches APK, enters Demo Preview, navigates, and persists session across cold relaunch', async () => {
    await switchToAppWebView();
    await dismissUpdateModalIfPresent();

    // 1. Verify LoginScreen renders inside Capacitor WebView and switch to English
    const enBtn = await $("//button[normalize-space(.)='EN']");
    await enBtn.waitForDisplayed({ timeout: 25_000 });
    await dismissUpdateModalIfPresent();
    await enBtn.click();

    const demoBtn = await $("//button[contains(., 'Launch Demo Preview')]");
    await demoBtn.waitForDisplayed({ timeout: 15_000 });
    await demoBtn.click();

    // 2. Verify Demo catalog renders
    const heroHeading = await $("//*[contains(text(), 'Tears of Steel')]");
    await heroHeading.waitForDisplayed({ timeout: 25_000 });

    // 3. Navigate to Series tab in the mobile navigation bar and verify Series item renders
    const seriesTab = await $("//nav[@aria-label='Mobile navigation']//button[@data-mobile-nav-tab='series']");
    await seriesTab.waitForDisplayed({ timeout: 15_000 });
    await seriesTab.click();

    const seriesTitle = await $("//*[contains(text(), 'Open Cinema Anthology')]");
    await seriesTitle.waitForDisplayed({ timeout: 15_000 });

    // 4. Pause ~1.2s so Android WebView flushes localStorage & Capacitor Preferences to disk
    await driver.pause(1200);

    // 5. Switch back to NATIVE_APP before cold-restarting the APK
    await driver.switchContext('NATIVE_APP');
    await driver.terminateApp(APP_ID);
    await driver.pause(1000);
    await driver.activateApp(APP_ID);

    // 6. Re-attach to WebView and verify Demo session persisted across cold relaunch
    await switchToAppWebView();
    const persistedHero = await $("//*[contains(text(), 'Tears of Steel')]");
    await persistedHero.waitForDisplayed({ timeout: 25_000 });
    assert.equal(await persistedHero.isDisplayed(), true);
  });
});
