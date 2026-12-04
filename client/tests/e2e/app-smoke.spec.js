const { test, expect } = require('@playwright/test');
const authCopy = require('../../src/pages/auth/authCopy.json');
const { installFakeEventSource } = require('./support/fakeEventSource');
const {
  createBackofficeEvents,
  createLiveBettingMockState,
  createShellMockState,
  installAppApiMocks,
} = require('./support/mockAppApi');

const prepareShell = async (page, overrides = {}) => {
  await installFakeEventSource(page);
  const state = createShellMockState(overrides);
  await installAppApiMocks(page, state);
  return state;
};

// One header icon opens the tabbed login page; Create account is a tab there, not a second icon.
const expectSingleLogInEntry = async (page) => {
  const header = page.getByRole('navigation', { name: 'Primary navigation' });
  await expect(header.getByRole('link', { name: 'Log in', exact: true })).toHaveCount(1);
  await expect(page.getByTitle('Log in')).toHaveCount(1);
  await expect(header.getByRole('link', { name: 'Create account' })).toHaveCount(0);
  await expect(header.getByTitle('Create account')).toHaveCount(0);
};

test('Event mode opens a themed option list and keeps native selection and dismissal', async ({ page }) => {
  await prepareShell(page);
  for (const [theme, width] of [['dark', 1440], ['light', 390]]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/backoffice?theme=${theme}`);
    const field = page.getByLabel('Event mode', { exact: true });
    await field.click();
    await expect(field).toHaveJSProperty('value', 'live');
    await expect.poll(() => field.evaluate(el => el.matches(':open'))).toBe(true);
    const picker = await field.evaluate(el => {
      const style = getComputedStyle(el, '::picker(select)');
      return { appearance: style.appearance, background: style.backgroundColor, field: getComputedStyle(el).backgroundColor };
    });
    expect(picker.appearance).toBe('base-select');
    expect(picker.background).toBe(picker.field);
    const option = field.getByRole('option', { name: 'Pre-match only — no live game' });
    await expect(option).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(field).toBeFocused();
    await expect(field).toHaveValue('live');
    await field.click();
    await option.click();
    await expect(field).toHaveValue('pre-match');
  }
});

test('approved blue header and compact Backoffice controls retain representative geometry and contrast', async ({ page }, testInfo) => {
  const state = await prepareShell(page);
  state.backofficeEvents = createBackofficeEvents();
  state.backofficeEvents[0].liveEnabled = false;
  state.backofficeEvents[0].cashBackEnabled = false;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const evidence = [];
  for (const [index, viewport] of [
    { width: 1600, height: 1000 },
    { width: 768, height: 1000 },
    { width: 390, height: 844 },
  ].entries()) {
    const ui = ['v1', 'v2', 'v3'][index];
    for (const theme of ['dark', 'light']) {
      state.currentUser = index === 1
        ? { id: 'header-fixture', email: 'operator@example.com', role: 'USER' }
        : null;
      await page.setViewportSize(viewport);
      await page.goto(`/backoffice?ui=${ui}&theme=${theme}&acceptanceEventIds=event-1%2Cevent-2&review=header`);
      await expect(page.getByText('Showing 5 of 5 events')).toBeVisible();
      await expect(page.getByLabel('Event mode', { exact: true })).toHaveValue('live');
      await expect(page.getByLabel('Cash back', { exact: true })).toHaveValue('on');
      await expect(page.getByRole('button', { name: /Allow cash back/ }).first()).toBeVisible();
      const tools = await page.locator('.backoffice-header a').evaluateAll(links =>
        links.map(link => link.getBoundingClientRect().top));
      expect(tools).toHaveLength(3);
      expect(Math.max(...tools) - Math.min(...tools), `Backoffice destinations at ${viewport.width}px`).toBeLessThanOrEqual(1);
      const header = page.getByRole('navigation', { name: 'Primary navigation' });
      await expect(header.getByRole('group', { name: 'Layout' })).toHaveCount(0);
      const toggle = header.getByRole('button', { name: 'Toggle navigation' });
      if (viewport.width < 992) {
        await expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect((await header.boundingBox()).height).toBeLessThanOrEqual(72);
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      }
      const inspect = () => header.evaluate((navigation) => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const context = canvas.getContext('2d', { willReadFrequently: true });
        const parse = (color) => {
          context.clearRect(0, 0, 1, 1);
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
          return [r, g, b, a / 255];
        };
        const over = (a, b) => [
          ...a.slice(0, 3).map((value, i) => value * a[3] + b[i] * (1 - a[3])), 1,
        ];
        const background = (element) => element
          ? over(parse(getComputedStyle(element).backgroundColor), background(element.parentElement))
          : [255, 255, 255, 1];
        const luminance = (color) => color.slice(0, 3).reduce((sum, value, i) => {
          const channel = value / 255;
          return sum + [0.2126, 0.7152, 0.0722][i]
            * (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
        }, 0);
        const contrast = (a, b) => {
          const values = [luminance(a), luminance(b)].sort((a, b) => b - a);
          return (values[0] + 0.05) / (values[1] + 0.05);
        };
        const box = (element) => {
          const r = element.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const visible = (element) => element.getClientRects().length > 0;
        const controls = [...navigation.querySelectorAll('a, button')].filter(visible).map(box);
        const frame = box(navigation);
        const overlaps = controls.flatMap((a, i) => controls.slice(i + 1).filter((b) => (
          a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
        )));
        const text = [...navigation.querySelectorAll('.brand-release, .app-nav-link__label:not(.visually-hidden), .user-chip__name, .user-chip__avatar')].filter(visible);
        const accent = parse(getComputedStyle(document.documentElement).getPropertyValue('--accent'));
        const current = navigation.querySelector('[aria-current="page"]');
        const indicator = getComputedStyle(current, '::after');
        const theme = navigation.querySelector('.presentation-option--active');
        const focused = navigation.querySelector(':focus-visible');
        return {
          controls, collisions: overlaps.length,
          contained: controls.every((b) => b.left >= frame.left && b.right <= frame.right && b.top >= frame.top && b.bottom <= frame.bottom),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          textContrast: Math.min(...text.map((element) => contrast(parse(getComputedStyle(element).color), background(element)))),
          accentContrast: contrast(accent, background(navigation)),
          currentUnderline: indicator.content !== 'none' && indicator.borderBottomStyle === 'solid'
            && parseFloat(indicator.borderBottomWidth) >= 2 && parseFloat(indicator.width) > 0
            && parseFloat(indicator.width) < box(current).width,
          currentContrast: contrast(parse(indicator.borderBottomColor), background(current)),
          selectedContrast: contrast(parse(getComputedStyle(theme).color), background(theme)),
          focusContrast: focused ? contrast(parse(getComputedStyle(focused).outlineColor), background(focused.parentElement)) : null,
          focusWidth: focused ? getComputedStyle(focused).outlineWidth : null,
          accent,
          onlineBorders: [...document.querySelectorAll('.backoffice-state--online')].map((element) => ({
            color: parse(getComputedStyle(element).borderInlineStartColor),
            width: getComputedStyle(element).borderInlineStartWidth,
          })),
          controlBorders: [...document.querySelectorAll('.backoffice-event__controls')].map((group) => getComputedStyle(group).borderInlineStartWidth),
          scoreColumnDeltas: [...document.querySelectorAll('.backoffice-scores')].map((group) => {
            const [a, b] = [...group.querySelectorAll('input')].map(box);
            return Math.abs(a.width - b.width);
          }),
          controlRows: [...document.querySelectorAll('.backoffice-event__controls')].map((group) => new Set(
            [...group.querySelectorAll('.backoffice-scores > *, .backoffice-event__actions > *')]
              .map((node) => Math.round(node.getBoundingClientRect().bottom)),
          ).size),
        };
      });
      const dark = header.getByRole('link', { name: 'Dark', exact: true });
      await page.keyboard.press('Tab');
      await dark.focus();
      const normal = await inspect();
      expect(normal.collisions).toBe(0);
      expect(normal.contained).toBe(true);
      expect(normal.overflow).toBeLessThanOrEqual(1);
      expect(normal.controls.every((box) => box.width >= 44 && box.height >= 44)).toBe(true);
      expect(normal.currentUnderline).toBe(true);
      expect(normal.textContrast).toBeGreaterThanOrEqual(4.5);
      for (const key of ['accentContrast', 'currentContrast', 'selectedContrast', 'focusContrast']) {
        expect(normal[key], key).toBeGreaterThanOrEqual(3);
      }
      expect(normal.focusWidth).toBe('3px');
      expect(normal.accent[2]).toBeGreaterThan(normal.accent[1]);
      expect(normal.accent[2]).toBeGreaterThan(normal.accent[0]);
      expect(normal.onlineBorders.length).toBeGreaterThan(0);
      for (const border of normal.onlineBorders) {
        expect(border.color).toEqual(normal.accent);
        expect(border.width).toBe('3px');
      }
      expect(normal.controlBorders.every((width) => width === '0px')).toBe(true);
      expect(Math.max(...normal.scoreColumnDeltas)).toBeLessThanOrEqual(0.75);
      if (viewport.width >= 1200) expect(normal.controlRows).toEqual(normal.controlRows.map(() => 2));
      if (!state.currentUser) {
        await header.getByRole('link', { name: 'Log in', exact: true }).hover();
        expect((await inspect()).textContrast).toBeGreaterThanOrEqual(4.5);
      }
      await page.mouse.move(0, 0);
      await page.screenshot({ path: testInfo.outputPath(`backoffice-header-${ui}-${theme}-${viewport.width}.png`), fullPage: true });
      const skip = page.getByRole('link', { name: 'Skip to main content' });
      await skip.focus();
      await skip.press('Enter');
      await expect(page.getByRole('main')).toBeFocused();
      evidence.push({ ui, theme, viewport, ...normal });
      await page.evaluate(() => window.scrollTo(0, 0));
      await header.getByRole('link', { name: theme === 'dark' ? 'Light' : 'Dark', exact: true }).click();
      await expect(page.locator('.app-shell')).toHaveClass(new RegExp(`ui-variant-${ui} ui-theme-${theme === 'dark' ? 'light' : 'dark'}`));
      if (viewport.width < 992) await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      expect(new URL(page.url()).searchParams.get('acceptanceEventIds')).toBe('event-1,event-2');
      expect(new URL(page.url()).searchParams.get('review')).toBe('header');
    }
  }
  console.log(`Approved header evidence: ${JSON.stringify(evidence)}`);
  await testInfo.attach('approved-header-measurements', { body: JSON.stringify(evidence, null, 2), contentType: 'application/json' });
});

test('compact header collapses below 992px with keyboard-safe disclosure in every density', async ({ page }) => {
  const state = await prepareShell(page);
  for (const ui of ['v1', 'v2', 'v3']) {
    for (const currentUser of [null, { email: 'long-display-name@example.com', role: 'USER' }]) {
      state.currentUser = currentUser;
      const theme = currentUser ? 'light' : 'dark';
      await page.setViewportSize({ width: 991, height: 1000 });
      await page.goto(`/?ui=${ui}&theme=${theme}`);
      await expect(page.getByRole('heading', { name: 'Events', exact: true })).toBeVisible();
      const header = page.getByRole('navigation', { name: 'Primary navigation' });
      const toggle = header.getByRole('button', { name: 'Toggle navigation' });
      const menu = header.locator('#betstan-navbar');
      if (currentUser) await expect(header.getByText('long-display-nam')).toBeHidden();
      await expect(toggle).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-controls', 'betstan-navbar');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(menu).toBeHidden();
      const collapsedHeight = (await header.boundingBox()).height;
      expect(collapsedHeight).toBeLessThanOrEqual(72);

      await header.getByRole('link', { name: 'BetStan home' }).focus();
      await page.keyboard.press('Tab');
      await expect(toggle).toBeFocused();
      // display:none must also exclude every collapsed link from programmatic focus.
      expect(await menu.locator('a').evaluateAll((links) => links.every((link) => {
        link.focus();
        return document.activeElement !== link;
      }))).toBe(true);
      await page.keyboard.press('Tab');
      expect(await menu.evaluate((element) => element.contains(document.activeElement))).toBe(false);
      await toggle.focus();
      await toggle.press('Enter');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(menu).toBeVisible();
      const backoffice = header.getByRole('link', { name: 'Backoffice', exact: true });
      await backoffice.focus();
      await backoffice.press('Escape');
      await expect(menu).toBeHidden();
      await expect(toggle).toBeFocused();
      expect((await header.boundingBox()).height).toBe(collapsedHeight);

      await toggle.press('Space');
      await expect(menu).toBeVisible();
      await backoffice.press('Enter');
      await expect(page).toHaveURL(new RegExp(`/backoffice\\?ui=${ui}&theme=${theme}$`));
      await expect(menu).toBeHidden();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(toggle).toBeFocused();

      await page.setViewportSize({ width: 992, height: 1000 });
      await expect(toggle).toBeHidden();
      await expect(menu).toBeVisible();
      await expect(backoffice).toBeVisible();
      await expect(header.getByRole('link', { name: currentUser ? 'My bets' : 'Log in' })).toBeVisible();
      if (currentUser) await expect(header.getByText('long-display-nam')).toBeVisible();
      expect((await header.boundingBox()).height).toBeLessThanOrEqual(72);
      for (const width of [991, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(toggle).toBeVisible();
        await expect(menu).toBeHidden();
        expect((await header.boundingBox()).height).toBeLessThanOrEqual(72);
      }
    }
  }
});

test('browser favicon serves and decodes the standalone BetStan mark', async ({ page }) => {
  await prepareShell(page);
  await page.goto('/', { waitUntil: 'domcontentloaded' });

  const iconLinks = page.locator('head link[rel~="icon"]');
  await expect(iconLinks).toHaveCount(1);
  const iconLink = iconLinks.first();
  await expect(iconLink).toHaveAttribute('type', 'image/svg+xml');

  const iconHref = await iconLink.evaluate((link) => link.href);
  expect(new URL(iconHref).pathname).toBe('/brand/betstan-mark.svg');

  const iconResponse = await page.request.get(iconHref);
  expect(iconResponse.status()).toBe(200);
  expect(iconResponse.headers()['content-type']).toMatch(
    /^image\/svg\+xml(?:;\s*charset=[^;]+)?$/i
  );
  const iconBody = await iconResponse.text();
  expect(iconBody).toContain('viewBox="0 0 48 48"');
  expect(iconBody).not.toMatch(/<!doctype html|<html[\s>]/i);

  const dimensions = await page.evaluate(async (source) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    return {
      height: image.naturalHeight,
      width: image.naturalWidth,
    };
  }, iconHref);
  expect(dimensions).toEqual({ height: 48, width: 48 });
});

test('home page responds and renders shell', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await prepareShell(page);

  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('body')).toContainText('Log in');
  await expectSingleLogInEntry(page);
  expect(pageErrors).toEqual([]);
});

test('variant query param keeps app functional', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await prepareShell(page);

  await page.goto('/?ui=v3', { waitUntil: 'domcontentloaded' });
  await expectSingleLogInEntry(page);
  expect(pageErrors).toEqual([]);
});

test('signup submit does not crash UI', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await prepareShell(page, { signupError: 'Signup smoke request rejected' });

  await page.goto('/signup', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: authCopy.signup.title })).toBeVisible();
  await page.getByLabel('Username', { exact: true }).fill('qa-smoke');
  await page.getByLabel('Password', { exact: true }).fill('Password123!');
  await page.getByRole('button', { name: authCopy.signup.submit, exact: true }).click();

  await expect(page.getByText('Signup smoke request rejected')).toBeVisible();
  await expect(page.locator('body')).not.toContainText("Cannot read properties of undefined (reading 'map')");
  expect(pageErrors).toEqual([]);
});

test('login submit does not crash UI', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await prepareShell(page, { loginError: 'Login smoke request rejected' });

  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: authCopy.login.title })).toBeVisible();
  await page.getByLabel('Username or email').fill('qa-invalid');
  await page.getByLabel('Password', { exact: true }).fill('invalid-password');
  await page.getByRole('button', { name: authCopy.login.submit, exact: true }).click();

  await expect(page.getByText('Login smoke request rejected')).toBeVisible();
  await expect(page.locator('body')).not.toContainText("Cannot read properties of undefined (reading 'map')");
  expect(pageErrors).toEqual([]);
});

test('essential auth links meet the mobile target in every density profile', async ({ page }) => {
  const state = await prepareShell(page);
  await page.setViewportSize({ width: 390, height: 844 });

  const expectMeasuredTarget = async (target) => {
    const metrics = await target.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      return {
        height: bounds.height,
        width: bounds.width,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    expect(metrics.width).toBeGreaterThanOrEqual(44);
    expect(metrics.height).toBeGreaterThanOrEqual(44);
    expect(metrics.overflow).toBeLessThanOrEqual(1);
  };

  const expectTarget = async (target, href) => {
    await expect(target).toBeVisible();
    await expect(target).toHaveAttribute('href', href);
    await expectMeasuredTarget(target);
  };

  // A tab is a button with no href, so activating it must reach the destination the link used to.
  const expectTab = async (tab, destination) => {
    await expect(tab).toBeVisible();
    await expect(tab).toHaveAttribute('aria-selected', 'false');
    await expectMeasuredTarget(tab);
    await tab.click();
    await expect(page).toHaveURL(destination);
  };

  for (const uiVariant of ['v1', 'v2', 'v3']) {
    const query = `?ui=${uiVariant}&theme=light&review=auth-target`;
    // The Create account and Log in cross-links are now the tabs of one page; Forgot password?
    // and Back to log in are the essential links that remain.
    for (const { path, title, tab, link, destination } of [
      { path: '/login', title: authCopy.login.title, tab: 'Create account', destination: '/signup' },
      { path: '/login', title: authCopy.login.title, link: 'Forgot password?', destination: '/forgot-password' },
      { path: '/signup', title: authCopy.signup.title, tab: 'Log in', destination: '/login' },
      { path: '/forgot-password', title: authCopy.forgotPassword.title, link: 'Back to log in', destination: '/login' },
    ]) {
      await page.goto(`${path}${query}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
      if (tab) {
        await expectTab(page.getByRole('tab', { name: tab, exact: true }), `${destination}${query}`);
      } else {
        await expectTarget(
          page.locator('.auth-card__link.inline-control-target').filter({ hasText: link }),
          `${destination}${query}`,
        );
      }
    }
  }

  state.currentUser = null;
  for (const uiVariant of ['v1', 'v2', 'v3']) {
    const query = `?ui=${uiVariant}&theme=dark&review=anonymous-target`;
    await page.goto(`/bets${query}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(/Log in to view your bets/)).toBeVisible();
    await expectTarget(
      page.locator('.empty-state-card .inline-control-target'),
      `/login${query}`,
    );
  }

  state.currentUser = {
    id: 'permission-target-owner',
    email: 'permission-target@example.com',
  };
  await page.route('**/api/bet', (route) => route.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({
      errors: [{ message: 'Permission denied' }],
    }),
  }));

  for (const uiVariant of ['v1', 'v2', 'v3']) {
    const query = `?ui=${uiVariant}&theme=dark&review=permission-target`;
    await page.goto(`/bets${query}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('alert')).toContainText(
      'Your session could not be verified.'
    );
    await expectTarget(
      page.locator('.cash-back-error .inline-control-target'),
      `/login${query}`,
    );
  }
});

test('expanded mobile navigation scrolls away without hiding labelled controls or route content', async ({ page }) => {
  const state = createLiveBettingMockState();
  state.currentUser = null;
  state.backofficeEvents = createBackofficeEvents();
  const liveEvent = state.events.find(({ eventId }) => eventId === 'live-1');
  liveEvent.home = 'Raptors Athletic Club with an Exceptionally Long Home Name';
  liveEvent.away = 'Sharks Borough United with an Exceptionally Long Away Name';
  liveEvent.name = `${liveEvent.home} - ${liveEvent.away}`;
  await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 390, height: 844 });

  const expectedNavigationLabels = [
    'BetStan home',
    'Dark',
    'Light',
    'Backoffice',
    'Telemetry',
    'Log in',
  ];

  for (const { path, heading } of [
    { path: '/', heading: 'Events' },
    { path: '/backoffice', heading: 'Backoffice' },
    { path: '/login', heading: authCopy.login.title },
  ]) {
    await page.goto(`${path}?ui=v2&theme=dark`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
    const header = page.locator('.app-navbar');
    await expect(header).toBeVisible();
    const toggle = header.getByRole('button', { name: 'Toggle navigation' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');

    const initial = await header.evaluate((navigation) => {
      const bounds = (element) => {
        const rect = element.getBoundingClientRect();
        return {
          bottom: rect.bottom,
          height: rect.height,
          left: rect.left,
          right: rect.right,
          top: rect.top,
          width: rect.width,
        };
      };
      const controlName = (element) => {
        const clone = element.cloneNode(true);
        clone.querySelectorAll('[aria-hidden="true"]').forEach((hidden) => hidden.remove());
        return element.getAttribute('aria-label')
          || clone.textContent.trim()
          || element.querySelector('img')?.alt
          || '';
      };
      const controls = Array.from(navigation.querySelectorAll('a, button'))
        .filter((element) => element.getClientRects().length > 0).map((element) => ({
        ...bounds(element),
        name: controlName(element),
      }));
      const containers = [
        navigation,
        navigation.querySelector('.container-fluid'),
        navigation.querySelector('.app-navbar__content'),
        navigation.querySelector('.app-navbar__workspace'),
        ...navigation.querySelectorAll('.presentation-control, .presentation-control__options, .app-navbar__links'),
      ].filter(Boolean);

      return {
        bounds: bounds(navigation),
        controls,
        overflowingContainers: containers
          .filter((element) => element.scrollWidth > element.clientWidth + 1)
          .map((element) => element.className),
        position: getComputedStyle(navigation).position,
        documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });

    expect(initial.position).toBe('static');
    expect(initial.documentOverflow).toBeLessThanOrEqual(1);
    expect(initial.overflowingContainers).toEqual([]);
    expect(initial.controls.map(({ name }) => name)).toEqual([
      expectedNavigationLabels[0], 'Toggle navigation', ...expectedNavigationLabels.slice(1),
    ]);
    expect(initial.controls.every(({ height, width }) => height >= 44 && width >= 44)).toBe(true);
    expect(initial.controls.every(({ left, right }) => left >= -1 && right <= 391)).toBe(true);

    await page.evaluate((headerHeight) => {
      window.scrollTo(0, Math.ceil(headerHeight + 16));
    }, initial.bounds.height);
    await expect.poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(initial.bounds.height);

    const scrolled = await page.locator('main').evaluate((main) => {
      const navigation = document.querySelector('.app-navbar');
      const headerBounds = navigation.getBoundingClientRect();
      const mainBounds = main.getBoundingClientRect();
      return {
        headerBottom: headerBounds.bottom,
        headerPosition: getComputedStyle(navigation).position,
        mainTop: mainBounds.top,
        mainVisibleHeight: Math.max(
          0,
          Math.min(window.innerHeight, mainBounds.bottom) - Math.max(0, mainBounds.top),
        ),
        navigationAtViewportTop: Boolean(
          document.elementFromPoint(window.innerWidth / 2, 1)?.closest('.app-navbar')
        ),
      };
    });

    expect(scrolled.headerPosition).toBe('static');
    expect(scrolled.headerBottom).toBeLessThanOrEqual(0);
    expect(scrolled.navigationAtViewportTop).toBe(false);
    expect(scrolled.mainTop).toBeLessThan(32);
    expect(scrolled.mainVisibleHeight).toBeGreaterThan(300);

    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(header).toBeVisible();
    for (const label of expectedNavigationLabels) {
      await expect(header.getByRole('link', { name: label, exact: true })).toBeVisible();
    }
  }
});

test('Match Desk shell keeps semantic order and switches exactly at 1400px', async ({ page }) => {
  await prepareShell(page);

  const inspectShell = () => page.locator('.app-desk').evaluate((desk) => {
    const box = (element) => {
      const bounds = element.getBoundingClientRect();
      return {
        bottom: bounds.bottom,
        left: bounds.left,
        right: bounds.right,
        top: bounds.top,
        width: bounds.width,
      };
    };
    const main = desk.querySelector('.app-desk__main');
    const statistics = desk.querySelector('.app-desk__statistics');
    const slips = desk.querySelector('.app-desk__slips');
    const statisticsPanel = statistics.querySelector('.app-shell__sidebar');
    const slipsPanel = slips.querySelector('.app-shell__sidebar');
    return {
      desk: box(desk),
      main: box(main),
      statistics: box(statistics),
      slips: box(slips),
      mainPosition: getComputedStyle(main).position,
      statisticsPosition: getComputedStyle(statisticsPanel).position,
      slipsPosition: getComputedStyle(slipsPanel).position,
      mainBeforeStatistics: Boolean(
        main.compareDocumentPosition(statistics) & Node.DOCUMENT_POSITION_FOLLOWING
      ),
      statisticsBeforeSlips: Boolean(
        statistics.compareDocumentPosition(slips) & Node.DOCUMENT_POSITION_FOLLOWING
      ),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  await page.setViewportSize({ width: 1399, height: 1000 });
  await page.goto(
    '/?ui=v2&theme=dark&acceptanceEventIds=event-1%2Cevent-2&review=retained',
    { waitUntil: 'domcontentloaded' }
  );
  await expect(page.getByRole('heading', { name: 'Events', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'BetStan home' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('link', { name: 'Events' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Backoffice' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Telemetry' })).toBeVisible();
  await expect(page.getByRole('group', { name: 'Layout', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /^(Standard|Compact|Spacious)$/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Light', exact: true })).toHaveAttribute(
    'href',
    '/?ui=v2&theme=light&acceptanceEventIds=event-1%2Cevent-2&review=retained'
  );
  const navigationTargets = page.locator(
    '.app-nav-link:visible, .presentation-option:visible, .app-navbar__auth-link:visible'
  );
  for (const target of await navigationTargets.all()) {
    const bounds = await target.boundingBox();
    expect(bounds.width).toBeGreaterThanOrEqual(44);
    expect(bounds.height).toBeGreaterThanOrEqual(44);
  }

  const below = await inspectShell();
  expect(below.mainBeforeStatistics).toBe(true);
  expect(below.statisticsBeforeSlips).toBe(true);
  expect(below.main.top).toBeLessThan(below.statistics.top);
  expect(Math.abs(below.main.width - below.desk.width)).toBeLessThanOrEqual(1);
  expect(below.statisticsPosition).not.toBe('sticky');
  expect(below.slipsPosition).not.toBe('sticky');
  expect(below.mainPosition).not.toBe('sticky');
  expect(below.overflow).toBeLessThanOrEqual(1);

  await page.getByRole('link', { name: 'Skip to main content' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();

  await page.setViewportSize({ width: 1400, height: 1000 });
  const at = await inspectShell();
  expect(at.mainBeforeStatistics).toBe(true);
  expect(at.statisticsBeforeSlips).toBe(true);
  expect(at.statistics.left).toBeLessThan(at.main.left);
  expect(at.main.right).toBeLessThan(at.slips.left);
  expect(Math.abs(at.statistics.top - at.main.top)).toBeLessThanOrEqual(1);
  expect(Math.abs(at.slips.top - at.main.top)).toBeLessThanOrEqual(1);
  expect(at.statisticsPosition).toBe('sticky');
  expect(at.slipsPosition).toBe('sticky');
  expect(at.mainPosition).not.toBe('sticky');
  expect(at.overflow).toBeLessThanOrEqual(1);
});

test('skip navigation focuses main without a full-height frame and preserves card and control cues', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  await installAppApiMocks(page, createLiveBettingMockState());
  for (const viewport of [{ width: 1600, height: 1000 }, { width: 390, height: 844 }]) {
    for (const theme of ['dark', 'light']) {
      await page.setViewportSize(viewport);
      await page.goto(`/?ui=v2&theme=${theme}`);
      await expect(page.locator('.event-card').first()).toBeVisible();
      const main = page.getByRole('main');
      const before = await main.boundingBox();
      await page.getByRole('link', { name: 'Skip to main content' }).focus();
      await page.keyboard.press('Enter');
      await expect(main).toBeFocused();
      expect(await main.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe('none');
      const after = await main.boundingBox();
      expect(after.width).toBe(before.width);
      expect(after.height).toBe(before.height);
      const rails = await page.locator('.slip-board').evaluateAll((boards) => boards.map((board) => {
        const style = getComputedStyle(board);
        return { width: style.borderInlineStartWidth, color: style.borderInlineStartColor };
      }));
      expect(rails).toHaveLength(2);
      expect(rails.every(({ width }) => width === '3px')).toBe(true);
      expect(rails[0].color).not.toBe(rails[1].color);
      await page.screenshot({ path: testInfo.outputPath(`main-focus-${viewport.width}-${theme}.png`) });
      await page.keyboard.press('Tab');
      const controlFocus = await page.evaluate(() => {
        const style = getComputedStyle(document.activeElement);
        return { style: style.outlineStyle, width: style.outlineWidth };
      });
      expect(controlFocus).toEqual({ style: 'solid', width: '3px' });
    }
  }
});

test('Events draws no column-height accent rail in any density while short state rails remain', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  await installAppApiMocks(page, createLiveBettingMockState());
  for (const viewport of [{ width: 1600, height: 1000 }, { width: 390, height: 844 }]) {
    for (const ui of ['v1', 'v2', 'v3']) {
      for (const theme of ['dark', 'light']) {
        await page.setViewportSize(viewport);
        await page.goto(`/?ui=${ui}&theme=${theme}`);
        await expect(page.locator('.event-card').first()).toBeVisible();
        const tallRails = await page.locator('.event-stage').evaluate((stage) => {
          const cards = [...stage.querySelectorAll('.event-card')].map((card) => card.getBoundingClientRect());
          if (cards.length < 2) return ['fewer than two event cards'];
          const columnHeight = Math.max(...cards.map(({ bottom }) => bottom))
            - Math.min(...cards.map(({ top }) => top));
          return [...stage.querySelectorAll('*')].filter((element) => {
            const box = element.getBoundingClientRect();
            if (box.height < columnHeight * 0.9) return false;
            const style = getComputedStyle(element);
            const paintedStrip = box.width <= 8
              && (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.backgroundImage !== 'none');
            const thickEdge = style.borderInlineStartStyle !== 'none'
              && parseFloat(style.borderInlineStartWidth) > 1;
            return paintedStrip || thickEdge;
          }).map((element) => element.className || element.tagName);
        });
        expect(tallRails, `${ui} ${theme} ${viewport.width}px`).toEqual([]);
        const shortRails = await page.locator('.event-stage *').evaluateAll((elements) => elements.filter((element) => {
          const style = getComputedStyle(element);
          return style.borderInlineStartStyle === 'solid' && style.borderInlineStartWidth === '3px';
        }).length);
        expect(shortRails).toBeGreaterThan(0);
        if (ui === 'v3') {
          await page.screenshot({ path: testInfo.outputPath(`events-${ui}-${viewport.width}-${theme}.png`) });
        }
      }
    }
  }
});

test('Events and wildcard routes expose one logical route heading', async ({ page }) => {
  await prepareShell(page);

  for (const path of ['/', '/retained-wildcard']) {
    await page.goto(path, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { name: 'Events', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.getByText('Match desk', { exact: false })).toHaveCount(0);
  }
});

test('self-hosted display type loads for primary headings without changing body controls or mobile fit', async ({ page }) => {
  await prepareShell(page);
  await page.setViewportSize({ width: 320, height: 844 });

  const fontPath = '/fonts/barlow-condensed/barlow-condensed-latin-700-normal.woff2';
  const fontResponse = await page.request.get(fontPath);
  expect(fontResponse.status()).toBe(200);
  expect((await fontResponse.body()).subarray(0, 4).toString('ascii')).toBe('wOF2');

  for (const theme of ['dark', 'light']) {
    await page.goto(`/telemetry?ui=v2&theme=${theme}`, { waitUntil: 'domcontentloaded' });
    const heading = page.getByRole('heading', {
      level: 1,
      name: 'Telemetry and service health',
    });
    await expect(heading).toBeVisible();

    const metrics = await heading.evaluate(async (element, expectedFontPath) => {
      const beforeFontsReady = element.getBoundingClientRect();
      await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const controlFamily = getComputedStyle(
        document.querySelector('.telemetry-refresh'),
      ).fontFamily;
      return {
        bodyFamily: getComputedStyle(document.body).fontFamily,
        controlFamily,
        documentOverflow:
          document.documentElement.scrollWidth - document.documentElement.clientWidth,
        fontFamily: style.fontFamily,
        fontLoaded: document.fonts.check(
          '700 28px "Barlow Condensed"',
          element.textContent,
        ),
        fontResources: performance.getEntriesByType('resource')
          .map((entry) => new URL(entry.name).pathname)
          .filter((pathname) => pathname === expectedFontPath),
        fontWeight: style.fontWeight,
        headingOverflow: element.scrollWidth - element.clientWidth,
        fontSettlingDelta: Math.max(
          Math.abs(bounds.height - beforeFontsReady.height),
          Math.abs(bounds.left - beforeFontsReady.left),
          Math.abs(bounds.top - beforeFontsReady.top),
          Math.abs(bounds.width - beforeFontsReady.width),
        ),
        left: bounds.left,
        right: bounds.right,
        viewportWidth: document.documentElement.clientWidth,
      };
    }, fontPath);

    expect(metrics.fontFamily).toContain('Barlow Condensed');
    expect(metrics.fontWeight).toBe('700');
    expect(metrics.fontLoaded).toBe(true);
    expect(metrics.fontResources).toContain(fontPath);
    expect(metrics.bodyFamily).not.toContain('Barlow Condensed');
    expect(metrics.controlFamily).not.toContain('Barlow Condensed');
    expect(metrics.fontSettlingDelta).toBeLessThanOrEqual(0.5);
    expect(metrics.headingOverflow).toBeLessThanOrEqual(1);
    expect(metrics.documentOverflow).toBeLessThanOrEqual(1);
    expect(metrics.left).toBeGreaterThanOrEqual(0);
    expect(metrics.right).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  }
});

test('reduced motion removes effective motion while focus and state cues remain', async ({ page }) => {
  const state = createLiveBettingMockState();
  state.backofficeEvents = createBackofficeEvents();
  state.backofficeActions = {};
  await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 1000 });

  const expectMotionlessFocus = async (locator) => {
    await expect(locator).toBeVisible();
    await locator.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(locator).toBeFocused();
    const metrics = await locator.evaluate((element) => {
      const style = getComputedStyle(element);
      const durationsAreZero = (value) => value
        .split(',')
        .every((part) => Number.parseFloat(part) === 0);
      return {
        animationDurationIsZero: durationsAreZero(style.animationDuration),
        animationName: style.animationName,
        outlineStyle: style.outlineStyle,
        outlineWidth: Number.parseFloat(style.outlineWidth),
        scrollBehavior: getComputedStyle(document.documentElement).scrollBehavior,
        transitionDelayIsZero: durationsAreZero(style.transitionDelay),
        transitionDurationIsZero: durationsAreZero(style.transitionDuration),
      };
    });
    expect(metrics.animationDurationIsZero).toBe(true);
    expect(metrics.animationName).toBe('none');
    expect(metrics.transitionDelayIsZero).toBe(true);
    expect(metrics.transitionDurationIsZero).toBe(true);
    expect(metrics.scrollBehavior).toBe('auto');
    expect(metrics.outlineStyle).toBe('solid');
    expect(metrics.outlineWidth).toBeGreaterThanOrEqual(3);
  };

  await page.goto('/?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await expectMotionlessFocus(page.getByRole('link', { name: 'Backoffice', exact: true }));
  const selectedBettingControl = page.getByRole('button', {
    name: state.fixtures.preMatchSelectionLabel,
  });
  await selectedBettingControl.click();
  await expect(selectedBettingControl).toHaveAttribute('aria-pressed', 'true');
  const stateMark = selectedBettingControl.locator('.state-mark');
  await expect(stateMark).toHaveCount(1);
  await expect(stateMark).toHaveAttribute('aria-hidden', 'true');
  const markStyle = await stateMark.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      borderBottomColor: style.borderBottomColor,
      borderBottomStyle: style.borderBottomStyle,
      borderBottomWidth: Number.parseFloat(style.borderBottomWidth),
      borderLeftColor: style.borderLeftColor,
      borderLeftStyle: style.borderLeftStyle,
      borderLeftWidth: Number.parseFloat(style.borderLeftWidth),
      childNodes: element.childNodes.length,
      color: style.color,
      transform: style.transform,
    };
  });
  expect(markStyle.childNodes).toBe(0);
  expect(markStyle.borderBottomStyle).toBe('solid');
  expect(markStyle.borderLeftStyle).toBe('solid');
  expect(markStyle.borderBottomWidth).toBeGreaterThan(0);
  expect(markStyle.borderLeftWidth).toBeGreaterThan(0);
  expect(markStyle.borderBottomColor).toBe(markStyle.color);
  expect(markStyle.borderLeftColor).toBe(markStyle.color);
  expect(markStyle.transform).not.toBe('none');
  await expectMotionlessFocus(selectedBettingControl);

  await page.goto('/login?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await expectMotionlessFocus(page.getByRole('button', {
    name: authCopy.login.submit,
    exact: true,
  }));

  await page.goto('/backoffice?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Visibility: Online', { exact: false }).first()).toBeVisible();
  await expectMotionlessFocus(page.getByRole('button', {
    name: 'Take offline for Northport - Lakewood',
  }));

  await page.goto('/telemetry?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByText('Healthy', { exact: true }).first()).toBeVisible();
  await expectMotionlessFocus(page.getByRole('button', { name: 'Refresh', exact: true }));
});
