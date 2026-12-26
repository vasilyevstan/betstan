const { test, expect } = require('@playwright/test');
const { createLiveBettingMockState, installAppApiMocks } = require('./support/mockAppApi');

// Cross-route design guard: a change to shared styles (header, slip, tokens) must not
// break pages it was not aimed at. Every route renders in both themes at desktop and phone width.
const routes = ['/', '/login', '/bets', '/backoffice', '/telemetry'];
const viewports = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

for (const [name, viewport] of Object.entries(viewports)) {
  for (const theme of ['dark', 'light']) {
    test(`design sweep ${name} ${theme}`, async ({ page }, testInfo) => {
      test.setTimeout(120 * 1000);
      await page.setViewportSize(viewport);
      await installAppApiMocks(page, createLiveBettingMockState());
      for (const route of routes) {
        await page.goto(`${route}?theme=${theme}`);
        await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible();
        if (route === '/telemetry') {
          await page.locator('.telemetry-metric').first().locator('.telemetry-metric__date-button').last().click();
          await expect(page.locator('.telemetry-metric__values--hourly data')).toHaveCount(24);
        }
        const evidence = await page.evaluate(() => {
          const navigation = document.querySelector('nav[aria-label="Primary navigation"]');
          const visible = (element) => element.getClientRects().length > 0;
          const controls = [...navigation.querySelectorAll('a, button')].filter(visible)
            .map((element) => element.getBoundingClientRect());
          const brand = navigation.querySelector('.navbar-brand');
          const badges = [...document.querySelectorAll('.slip-board__heading .bet-kind-badge')].filter(visible);
          const hourly = [...document.querySelectorAll('.telemetry-metric__values--hourly .telemetry-metric__pair')];
          return {
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            headerCollisions: controls.flatMap((a, i) => controls.slice(i + 1).filter((b) => (
              a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
            ))).length,
            brandUnderline: getComputedStyle(brand, '::after').content !== 'none',
            stretchedBadges: badges.filter((badge) => (
              badge.getBoundingClientRect().width > badge.parentElement.getBoundingClientRect().width * 0.8
            )).length,
            hourlyArrangements: [...new Set(hourly.map((pair) => (
              pair.querySelector('data').getBoundingClientRect().top
                >= pair.querySelector('time').getBoundingClientRect().bottom - 1 ? 'stacked' : 'inline'
            )))],
          };
        });
        const where = `${name} ${theme} ${route}`;
        expect(evidence.overflow, `${where} horizontal overflow`).toBeLessThanOrEqual(1);
        expect(evidence.headerCollisions, `${where} header collisions`).toBe(0);
        expect(evidence.brandUnderline, `${where} wordmark underline`).toBe(false);
        expect(evidence.stretchedBadges, `${where} stretched slip badges`).toBe(0);
        expect(evidence.hourlyArrangements.length, `${where} uniform hourly chips`).toBeLessThanOrEqual(1);
        await page.screenshot({ path: testInfo.outputPath(`${route.slice(1) || 'events'}.png`) });
      }
    });
  }
}

test('maintenance banner fits every theme and viewport', async ({ page }, testInfo) => {
  test.setTimeout(60 * 1000);
  await installAppApiMocks(page, createLiveBettingMockState());
  await page.route('**/maintenance.json', (route) => route.fulfill({
    status: 200, contentType: 'application/json', body: '{"maintenance":true}',
  }));
  for (const [name, viewport] of Object.entries(viewports)) {
    for (const theme of ['dark', 'light']) {
      await page.setViewportSize(viewport);
      await page.goto(`/?theme=${theme}`);
      const banner = page.getByRole('status').filter({ hasText: 'Scheduled maintenance:' });
      await expect(banner).toHaveText('Scheduled maintenance: betting is temporarily paused.');
      const evidence = await banner.evaluate((element) => {
        const rgb = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
        const luminance = (value) => {
          const [r, g, b] = rgb(value).map((channel) => {
            const c = channel / 255;
            return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const style = getComputedStyle(element);
        const [light, dark] = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a);
        const box = element.getBoundingClientRect();
        const main = document.querySelector('#main-content').getBoundingClientRect();
        return {
          contrast: (light + 0.05) / (dark + 0.05),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          aboveMain: box.bottom <= main.top,
        };
      });
      const where = `${name} ${theme}`;
      expect(evidence.contrast, `${where} banner contrast`).toBeGreaterThanOrEqual(4.5);
      expect(evidence.overflow, `${where} horizontal overflow`).toBeLessThanOrEqual(1);
      expect(evidence.aboveMain, `${where} banner above the page`).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`maintenance-${name}-${theme}.png`) });
    }
  }
});
