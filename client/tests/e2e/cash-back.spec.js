const { test, expect } = require('@playwright/test');
const { rejects } = require('assert/strict');
const { createHash } = require('crypto');
const { readFileSync } = require('fs');
const { execFileSync } = require('child_process');
const path = require('path');
const { runInNewContext } = require('vm');
const { installFakeEventSource } = require('./support/fakeEventSource');
const { createLiveBettingMockState, createShellMockState, installAppApiMocks } = require('./support/mockAppApi');
const { bet, quoted, accepted, rejected } = require('../fixtures/cashBack');

const longName = 'Northern Mountain Falcons United Sporting Association - Southern Coastal Owls Athletic Club';
const makeLongBet = () => bet({
  rows: Array.from({ length: 5 }, (_, index) => ({
    ...bet().rows[0], _id: `long-row-${index}`, eventId: `long-event-${index}`,
    productId: `long-product-${index}`, oddsId: `exact-odds-${index}`,
    selectionId: `exact-selection-${index}`,
    eventName: index === 0 ? longName : `International Championship ${index}: ${longName}`,
    oddsName: 'Northern Mountain Falcons United Sporting Association',
    productName: 'Match result — original full-time selection',
    oddsValue: index === 0 ? 3 : 1,
  })),
});
const getCard = (page, id = 'slip-one') => page.locator(`[data-slip-id="${id}"]`);
const sourceBinding = () => {
  const root = path.resolve(__dirname, '../../..');
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  const paths = [...new Set([
    ...git(['diff', '--name-only', '--', 'client']),
    ...git(['ls-files', '--others', '--exclude-standard', '--', 'client']),
  ])].sort();
  const digest = createHash('sha256');
  const files = paths.map((file) => {
    const bytes = readFileSync(path.join(root, file));
    digest.update(`${file}\0`).update(bytes);
    return { path: file, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const [baseHead, baseTree] = git(['rev-parse', 'HEAD', 'HEAD^{tree}']);
  return { baseHead, baseTree, workingClientSha256: digest.digest('hex'), files,
    scope: 'Uncommitted local implementation; parent alone assembles the immutable candidate.' };
};

const createState = () => {
  const state = createShellMockState();
  state.currentUser = { id: 'cash-back-browser-owner', email: 'cashback-ui@example.com' };
  state.bets = [makeLongBet(), bet({
    _id: 'other-bet', slipId: 'other-slip', rows: [{ ...bet().rows[0], eventName: 'Independent sibling slip' }],
  })];
  state.cashRequests = [];
  state.operations = new Map();
  state.quoteBodies = new Map();
  state.receipts = [];
  state.pendingDecisions = new Map();
  state.publish = (operation) => {
    state.operations.set(operation.clientOperationId, operation);
    if (operation.receipt) {
      state.bets = state.bets.map((entry) => entry.slipId === operation.slipId
        && entry.cashBackFinancial.revision <= operation.receipt.financial.revision
        ? { ...entry, status: operation.receipt.financial.status, cashBackFinancial: operation.receipt.financial } : entry);
    }
    if (operation.state === 'ACCEPTED' && !state.receipts.some((item) => item.decisionId === operation.receipt.decisionId)) {
      state.receipts.unshift(operation.receipt);
    }
  };
  return state;
};

// UI-only HTTP evidence, not a substitute for the separately exercised backend.
// Exact bodies/IDs replay immutable offers; 202 is pending, never acceptance.
const prepare = async (page, state) => {
  await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  await page.route('**/api/bet/*/cash-back/**', async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const body = method === 'POST' ? route.request().postDataJSON() : null;
    const slipId = decodeURIComponent(url.pathname.split('/')[3]);
    state.cashRequests.push({ method, path: url.pathname, body });
    const send = (data, status = 200) => route.fulfill({
      status, contentType: 'application/json', headers: { 'cache-control': 'no-store' }, body: JSON.stringify(data),
    });
    const conflict = (code) => send({ errors: [{ code, message: code }] }, 409);
    if (url.pathname.endsWith('/quote')) {
      const previous = state.quoteBodies.get(body.clientOperationId);
      if (previous && JSON.stringify(previous) !== JSON.stringify(body)) return conflict('OPERATION_CONFLICT');
      if (!previous) {
        expect(Object.keys(body).sort()).toEqual(['action', 'clientOperationId', 'portion']);
        state.quoteBodies.set(body.clientOperationId, body);
        const offer = quoted(body, {
          slipId, financial: state.bets.find((entry) => entry.slipId === slipId).cashBackFinancial,
        });
        state.operations.set(body.clientOperationId, state.holdQuote
          ? { ...offer.quote.operation, state: 'QUOTE_PENDING' } : offer);
      }
      if (state.loseQuoteOnce) {
        state.loseQuoteOnce = false;
        return route.abort('failed');
      }
      const operation = state.operations.get(body.clientOperationId);
      return send(operation, operation.state === 'QUOTE_PENDING' ? 202 : 200);
    }
    if (url.pathname.endsWith('/accept')) {
      expect(Object.keys(body).sort()).toEqual(['action', 'clientOperationId', 'quoteId']);
      const operation = state.operations.get(body.clientOperationId);
      if (!operation || operation.quote.quoteId !== body.quoteId) return conflict('QUOTE_CHANGED');
      if (['ACCEPTED', 'REJECTED'].includes(operation.state)) return send(operation);
      if (operation.state === 'CONFIRM_PENDING') return send(operation, 202);
      const before = state.bets.find((entry) => entry.slipId === slipId).cashBackFinancial;
      if (before.revision !== operation.quote.financial.revision || Date.now() >= Date.parse(operation.quote.expiresAt)) {
        const decision = rejected(operation, before.revision !== operation.quote.financial.revision ? 'STALE_REVISION' : 'QUOTE_EXPIRED',
          { ...before, revision: before.revision + 1 });
        state.publish(decision);
        return send(decision);
      }
      if (state.rejectNextConfirmation) {
        const decision = rejected(operation, state.rejectNextConfirmation);
        state.rejectNextConfirmation = null;
        state.publish(decision);
        return send(decision);
      }
      const decision = accepted(operation);
      if (state.holdNextConfirmation) {
        state.holdNextConfirmation = false;
        state.pendingDecisions.set(body.clientOperationId, decision);
        state.operations.set(body.clientOperationId, { ...operation, state: 'CONFIRM_PENDING' });
        return route.abort('failed');
      }
      state.publish(decision);
      return send(decision);
    }
    if (url.pathname.endsWith('/history')) {
      const offset = url.searchParams.get('cursor') ? 20 : 0;
      const entries = state.receipts.filter((receipt) => receipt.quote.operation.slipId === slipId);
      return send({ items: entries.slice(offset, offset + 20), nextCursor: entries.length > offset + 20 ? 'next-page' : null });
    }
    const operation = [...state.operations.values()].find((item) => url.pathname.endsWith(item.operationId));
    if (!operation) return send({ errors: [{ code: 'OPERATION_NOT_FOUND', message: 'Operation not found' }] }, 404);
    return send(operation, ['QUOTE_PENDING', 'CONFIRM_PENDING'].includes(operation.state) ? 202 : 200);
  });
};

const loadProtectedAcceptanceHelpers = (assertion = expect) => {
  const specPath = 'infra/oci/agents/oci-live-acceptance.spec.js';
  const source = readFileSync(path.resolve(__dirname, '../../..', specPath), 'utf8');
  const helpers = runInNewContext(`${source}\n({ betCard, placeAdditionalAcceptanceBet, assertCollapsedEventTime });`, {
    URL,
    process: { env: {} },
    require: (name) => {
      if (name === '@playwright/test') return {
        test: Object.assign(() => {}, { afterEach: () => {} }),
        expect: assertion,
      };
      if (name === 'fs' || name === 'child_process') return {};
      if (name === './tennis-live-acceptance') {
        const forbidden = () => { throw new Error('Production tennis journeys must not run in cash-back helper tests'); };
        return { startTennisJourney: forbidden, finishTennisJourney: forbidden };
      }
      if (name === '../scripts/cash-back-acceptance-recovery-stan') {
        return {
          withStoppedResulting: () => {
            throw new Error('Protected recovery operations must not run in client helper tests');
          },
        };
      }
      if (name === 'path' || name === 'crypto') return require(name);
      throw new Error(`Unexpected protected acceptance dependency: ${name}`);
    },
  }, { filename: specPath });
  return { ...helpers, specPath, source };
};

for (const betKind of ['LIVE', 'PRE_MATCH']) {
  test(`protected OCI additional ${betKind} page preserves its offline fixture scope`, async ({ page, context }, testInfo) => {
    const { placeAdditionalAcceptanceBet, specPath, source } = loadProtectedAcceptanceHelpers();
    const state = createLiveBettingMockState();
    state.currentUser.role = 'ADMIN';
    state.bets = [];
    state.events.forEach((event, index) => {
      event.eventId = String(index + 1).repeat(24);
      event.visibility = 'OFFLINE';
    });
    const fixture = state.events.find((event) => Boolean(event.live) === (betKind === 'LIVE'));
    const sibling = state.events.find((event) => event !== fixture);
    if (fixture.live) {
      fixture.live.currentMarkets = [{
        ...fixture.live.currentMarkets[0],
        marketId: `${fixture.eventId}:SECOND_HALF_SCORE`,
        marketType: 'SECOND_HALF_SCORE',
        selections: [{ selectionId: 'score-0-0', side: 'NONE', label: '0 - 0', odds: 3.5 }],
      }];
    }
    const submitBoard = state.submitBoard;
    state.submitBoard = (body) => {
      const result = submitBoard(body);
      if (result.status === 200) {
        state.bets = [{
          _id: `bet-${body.slipId}`, slipId: body.slipId, betKind,
          status: 'CONFIRMED', wager: Number(body.wager), rows: state.boards[betKind].rows,
        }];
        state.boards[betKind] = null;
      }
      return result;
    };
    const configurePage = async (target) => {
      await installFakeEventSource(target);
      await installAppApiMocks(target, state);
    };
    await configurePage(page);
    const scopedUrl = `/?ui=v2&theme=dark&acceptanceEventIds=${fixture.eventId}`;
    await page.goto(scopedUrl);
    await expect(page.getByRole('article', { name: fixture.name })).toBeVisible();
    await expect(page.getByRole('article', { name: sibling.name })).toHaveCount(0);

    const additionalPage = await context.newPage();
    const originalGet = additionalPage.request.get;
    // Browser routing does not intercept the helper's two APIRequestContext reads.
    additionalPage.request.get = async (url) => {
      expect(['/api/slip/boards', '/api/bet']).toContain(url);
      const body = url === '/api/slip/boards' ? state.boards : state.bets;
      return { ok: () => true, json: async () => JSON.parse(JSON.stringify(body)) };
    };
    try {
      await configurePage(additionalPage);
      await additionalPage.goto('/?ui=v2&theme=dark');
      await expect(additionalPage.getByTitle('My bets')).toBeVisible();
      await expect(additionalPage.getByRole('article', { name: fixture.name })).toHaveCount(0);
      await expect(page.getByRole('article', { name: fixture.name })).toBeVisible();

      const placed = await placeAdditionalAcceptanceBet(additionalPage, fixture, betKind);
      expect(placed.status).toBe('CONFIRMED');
      expect(state.submissions).toHaveLength(1);
      expect(state.submissions[0].rows.every((row) => row.eventId === fixture.eventId)).toBe(true);
      expect(new URL(additionalPage.url()).searchParams.get('acceptanceEventIds')).toBe(fixture.eventId);
      await expect(additionalPage.getByRole('article', { name: fixture.name })).toBeVisible();
      await expect(additionalPage.getByRole('article', { name: sibling.name })).toHaveCount(0);
      await additionalPage.reload();
      await expect(additionalPage.getByRole('article', { name: fixture.name })).toBeVisible();

      state.currentUser = null;
      await additionalPage.reload();
      await expect(additionalPage.getByRole('link', { name: 'Log in', exact: true })).toBeVisible();
      await expect(additionalPage.getByRole('article', { name: fixture.name })).toHaveCount(0);
      expect(state.unhandledRequests).toEqual([]);
      await testInfo.attach('protected-additional-page-scope', {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({
          evidence: 'Actual additional-page helper and rendered application with HTTP mocks; no production operations',
          betKind, source: sourceBinding(),
          protectedSpec: { path: specPath, sha256: createHash('sha256').update(source).digest('hex') },
          unscopedAdditionalPageExcluded: true, mainPageRemainedScoped: true,
          exactFixturePlaced: true, siblingExcluded: true, reloadPreservedScope: true,
          anonymousScopeRefused: true,
        }, null, 2)),
      });
    } finally {
      additionalPage.request.get = originalGet;
      await additionalPage.close();
    }
  });
}

for (const mode of ['compatibility', 'active']) {
  test(`protected OCI bet-card helper selects the exact rendered slip in ${mode} mode across reload`, async ({ page }, testInfo) => {
    const { betCard, specPath, source } = loadProtectedAcceptanceHelpers();
    const state = createState();
    const slipId = state.bets[1].slipId; // A second card catches accidental first-card selection.
    const siblingId = state.bets[0].slipId;
    await prepare(page, state);
    if (mode === 'compatibility') {
      await page.route('**/api/bet/*/cash-back/{quote,accept}', (route) => route.fulfill({
        status: 503, contentType: 'application/json', headers: { 'cache-control': 'no-store' },
        body: JSON.stringify({ errors: [{ code: 'AUTHORITY_UNAVAILABLE', message: 'AUTHORITY_UNAVAILABLE' }] }),
      }));
    }
    await page.goto('/bets?ui=v1&theme=dark');
    const snapshots = [];
    const checkCards = async (stage, status) => {
      const selected = betCard(page, slipId);
      const sibling = betCard(page, siblingId);
      await expect(selected).toHaveCount(1);
      await expect(selected).toHaveAttribute('data-slip-id', slipId);
      await expect(selected.locator('.my-bets-status')).toHaveText(status);
      await expect(sibling).toHaveCount(1);
      await expect(sibling).toHaveAttribute('data-slip-id', siblingId);
      await expect(sibling.locator('.my-bets-status')).toHaveText('CONFIRMED');
      // Negative control: the old protected selector cannot find this real card.
      const oldTextSelector = page.locator('.my-bets-card').filter({ hasText: `Slip ${slipId}` });
      await expect(oldTextSelector).toHaveCount(0);
      snapshots.push({
        stage, slipId: await selected.getAttribute('data-slip-id'),
        status: await selected.locator('.my-bets-status').innerText(),
        siblingId: await sibling.getAttribute('data-slip-id'),
        siblingStatus: await sibling.locator('.my-bets-status').innerText(),
        oldTextMatches: await oldTextSelector.count(),
      });
      return selected;
    };
    const selected = await checkCards('before-action', 'CONFIRMED');
    await selected.getByRole('button', { name: 'Get cash-back offer', exact: true }).click();
    if (mode === 'active') {
      await selected.getByRole('button', { name: 'Confirm full cash back', exact: true }).click();
    } else {
      await expect(selected.getByRole('alert')).toContainText('Current market authority could not be verified');
      await expect(selected.getByRole('button', { name: 'Confirm full cash back', exact: true })).toHaveCount(0);
    }
    const status = mode === 'active' ? 'CASH BACK' : 'CONFIRMED';
    await checkCards('before-reload', status);
    await page.reload();
    const restored = await checkCards('after-reload', status);
    await restored.getByRole('button', { name: 'Cash-back history', exact: true }).click();
    await expect(restored).toContainText(mode === 'active'
      ? '1 receipt loaded. End of available history.' : '0 receipts loaded. End of available history.');
    await expect(restored.locator('.cash-back-receipts li')).toHaveCount(mode === 'active' ? 1 : 0);
    await checkCards('history-loaded', status);
    expect(state.cashRequests.filter((request) => request.path.endsWith('/accept')).map((request) => request.path))
      .toEqual(mode === 'active' ? [`/api/bet/${slipId}/cash-back/accept`] : []);
    await testInfo.attach('protected-bet-card-rendered-contract', {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({
        evidence: 'Real MyBets render with HTTP mocks; protected registration/operations are not executed',
        mode, source: sourceBinding(),
        protectedSpec: { path: specPath, sha256: createHash('sha256').update(source).digest('hex') },
        snapshots,
      }, null, 2)),
    });
  });
}

test.describe('Protected My Bets event-time assertions', () => {
  test.use({ locale: 'en-US', timezoneId: 'America/Los_Angeles' });

  test('protected OCI event-time helper rejects missing or mismatched metadata in browser-local time', async ({ page }, testInfo) => {
    const { assertCollapsedEventTime, betCard, specPath, source } = loadProtectedAcceptanceHelpers();
    const negative = loadProtectedAcceptanceHelpers(expect.configure({ timeout: 100 }));
    expect(negative.source).toBe(source);
    const state = createState();
    state.bets = state.bets.map((entry) => ({
      ...entry, timestamp: '2030-01-01T01:15:00.000Z',
      rows: entry.rows.map((row, index) => ({
        ...row,
        eventTime: index === 0 ? '2030-01-03T01:45:00.000Z' : '2030-01-02T01:45:00.000Z',
        timestamp: '2030-01-02T12:30:00.000Z',
      })),
    }));
    await prepare(page, state);
    await page.goto('/bets?ui=v2&theme=dark');
    const checked = [];
    for (const entry of state.bets) {
      await assertCollapsedEventTime(page, entry);
      await betCard(page, entry.slipId).locator('.my-bets-pick span').evaluate((node) => node.remove());
      await rejects(() => negative.assertCollapsedEventTime(page, entry), /toBeVisible/);
      await page.reload();
      const restored = await assertCollapsedEventTime(page, entry);
      await rejects(() => negative.assertCollapsedEventTime(page, {
        ...entry, rows: [{ ...entry.rows[0], eventTime: entry.timestamp }, ...entry.rows.slice(1)],
      }), /toBeVisible/);
      await rejects(() => negative.assertCollapsedEventTime(page, {
        ...entry, timestamp: entry.rows[0].eventTime,
      }), /toHaveText/);
      checked.push({
        ...restored, removedSpanRejected: true, eventTimeConflationRejected: true, placementTimeConflationRejected: true,
      });
    }
    const browserTime = await page.evaluate((timestamp) => ({
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      eventDay: new Date(timestamp).getDate(),
    }), state.bets[0].rows[0].eventTime);
    expect(browserTime).toEqual({ timeZone: 'America/Los_Angeles', eventDay: 2 });
    expect(new Date(state.bets[0].rows[0].eventTime).getUTCDate()).toBe(3);
    expect(checked).toHaveLength(2);
    expect(state.cashRequests.filter((request) => request.method === 'POST')).toEqual([]);
    expect(state.submissions).toEqual([]);
    await testInfo.attach('my-bets-event-time-protected-helper-corr2', {
      contentType: 'application/json',
      body: Buffer.from(JSON.stringify({
        evidence: 'Actual protected helper on rendered HTTP mocks; protected main/recovery never executed',
        source: sourceBinding(),
        protectedSpec: { path: specPath, sha256: createHash('sha256').update(source).digest('hex') },
        nodeTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, browserTime,
        negativeExpectTimeoutMs: 100, productionExpectTimeoutUnchanged: true,
        checked, cashBackPosts: 0, betSubmissions: 0,
      }, null, 2)),
    });
  });
});

test('keyboard, lost responses, reload and a second-tab revision preserve the reviewed amount and receipts', async ({ page, context }, testInfo) => {
  const state = createState();
  state.loseQuoteOnce = true;
  await prepare(page, state);
  await page.goto('/bets?ui=v1&theme=dark');
  const card = getCard(page);
  await expect(card.getByText(longName, { exact: true })).toBeVisible();
  const mode = card.getByRole('button', { name: 'Partial stake', exact: true });
  await mode.focus();
  await page.keyboard.press('Enter');
  const input = card.getByLabel('Stake to close (Stanbucks)');
  await input.fill('40.00');
  await input.press('Tab');
  await expect(card.getByRole('button', { name: 'Get cash-back offer' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('alert')).toContainText('Network failure');
  const firstBody = state.cashRequests.find((item) => item.path.endsWith('/quote')).body;
  await page.reload();
  await expect(card.getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled();
  expect(state.cashRequests.filter((item) => item.path.endsWith('/quote')).map((item) => item.body)).toEqual([firstBody, firstBody]);
  await expect(input).toHaveValue('40.00');
  await card.getByRole('button', { name: 'Bet details · 5 selections' }).click();
  await input.focus();

  const secondTab = await context.newPage();
  await prepare(secondTab, state);
  await secondTab.goto('/bets?ui=v2&theme=light');
  const secondCard = getCard(secondTab);
  await expect(secondCard.getByRole('button', { name: 'Confirm partial cash back' })).toBeVisible();
  await secondCard.getByLabel('Stake to close (Stanbucks)').fill('20.00');
  await secondCard.getByRole('button', { name: 'Get new offer' }).click();
  await expect(secondCard.locator('.cash-back-offer')).toContainText('Stake to close20.00');
  await secondCard.getByRole('button', { name: 'Confirm partial cash back' }).click();
  await expect(secondCard).toContainText('Cash back recorded.');
  await page.bringToFront();
  await expect(card).toContainText('This offer is no longer current');
  await expect(input).toHaveValue('40.00');
  await expect(input).toBeFocused();
  await expect(card.getByRole('button', { name: 'Hide bet details' })).toHaveAttribute('aria-expanded', 'true');
  await expect(card.getByRole('button', { name: 'Confirm partial cash back' })).toBeDisabled();
  await expect(getCard(page, 'other-slip').getByRole('button', { name: 'Get cash-back offer' })).toBeEnabled();
  await secondTab.close();

  await card.getByRole('button', { name: 'Get new offer' }).click();
  await expect(card.getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled();
  state.holdNextConfirmation = true;
  await card.getByRole('button', { name: 'Confirm partial cash back' }).focus();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('alert')).toContainText('Network failure');
  const [id, decision] = [...state.pendingDecisions.entries()][0];
  await expect(card).toContainText('Confirmation pending');
  await page.reload();
  await expect(card).toContainText('Confirmation pending');
  await expect.poll(() => Date.now(), { timeout: 10000 }).toBeGreaterThan(Date.parse(decision.quote.expiresAt));
  await expect(card.getByRole('button', { name: 'Get new offer' })).toBeDisabled();
  await expect(card).not.toContainText('Cash back recorded.');
  state.publish(decision); // Delivery of the already-durable, pre-expiry decision.
  await card.getByRole('button', { name: 'Check confirmation status' }).click();
  await expect(card).toContainText('Cash back recorded.');
  await expect(card).toContainText('Remaining stake: 40.00 Stanbucks');
  await card.getByRole('button', { name: 'Cash-back history' }).click();
  await expect(card).toContainText('2 receipts loaded. End of available history.');
  await expect(card.locator('.cash-back-receipts li')).toHaveCount(2);
  const consent = state.cashRequests.filter((item) => item.path.endsWith('/accept') && item.body.clientOperationId === id);
  expect(consent).toHaveLength(1);
  expect(consent[0].body).toEqual({ action: 'CONFIRM', clientOperationId: id, quoteId: decision.quote.quoteId });
  const stored = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('betstan.cash-back.v1:')));
  expect(stored).toEqual([]);
  const visibleText = await card.innerText();
  expect(visibleText).not.toMatch(/decision-|quote-|exact-selection-|paid|credited|funds transferred/i);
  const operationLookups = state.cashRequests.filter((item) => item.method === 'GET' && item.path.includes('/operations/')).length;
  // Three offers, two tabs, and one seven-second pending recovery are bounded;
  // equivalent storage records must not start a cross-tab request echo loop.
  expect(operationLookups).toBeLessThan(30);
  await testInfo.attach('cash-back-ui-journey', {
    contentType: 'application/json',
    body: Buffer.from(JSON.stringify({
      evidence: 'HTTP mocks; not a live deployment',
      preserved: ['exact retry body', 'partial amount', 'expanded selections', 'input focus', 'sibling form'],
      pendingPastExpiry: true, receipts: state.receipts.length,
      confirmPostsForRecoveredOperation: consent.length,
      operationLookups,
    }, null, 2)),
  });
});

const measureLayout = (page) => page.evaluate(() => {
  const root = document.querySelector('.my-bets-board');
  const rect = (node) => {
    const box = node.getBoundingClientRect();
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height };
  };
  const visible = (node) => node.getClientRects().length && rect(node).height > 0
    && getComputedStyle(node).visibility !== 'hidden';
  const describe = (node) => ({
    slipId: node.closest('[data-slip-id]')?.dataset.slipId ?? null,
    element: node.tagName.toLowerCase(), className: node.className,
  });
  const containerWidths = [root, ...root.querySelectorAll('.my-bets-toolbar, .my-bets-find, .my-bets-filter-context, .my-bets-filter-disclosure, .my-bets-card, .my-bets-summary, .my-bets-summary-heading, .my-bets-pick, .my-bets-position, .my-bets-pending, .my-bets-pending-item, .card-body, .my-bets-row, .my-bets-row > [data-label], .my-bets-footer, .cash-back, .cash-back-strip, .cash-back-editor, .cash-back-amount, .cash-back-offer, .cash-back-expired, .cash-back-review-context, .cash-back-history, .cash-back-history__header, .cash-back-history__body, .cash-back-values, .cash-back-values > div, .cash-back-actions, .cash-back-receipts, .cash-back-receipt, .cash-back-receipt__values, .cash-back-receipt__values > div')]
    .filter(visible).map((node) => ({ ...describe(node), client: node.clientWidth, scroll: node.scrollWidth }));
  const overflow = containerWidths.filter((entry) => entry.scroll > entry.client);
  const contains = (outer, inner) => inner.left >= outer.left && inner.right <= outer.right
    && inner.top >= outer.top && inner.bottom <= outer.bottom;
  const measurePairs = (nodes) => nodes.flatMap((left, index) => nodes.slice(index + 1).flatMap((right, offset) => {
    // Compare independent controls, not a legitimate interactive ancestor with
    // its descendant. Labels/text are measured separately, not as controls.
    if (left.contains(right) || right.contains(left)) return [];
    const a = rect(left); const b = rect(right);
    return [{
      left: index, right: index + offset + 1,
      sameActionGroup: Boolean(left.closest('.cash-back-actions')
        && left.closest('.cash-back-actions') === right.closest('.cash-back-actions')),
      overlapWidth: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
      overlapHeight: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
    }];
  }));
  const overlaps = (pair) => pair.overlapWidth > 0 && pair.overlapHeight > 0;
  const cardNodes = [...root.querySelectorAll('.my-bets-card')].filter(visible);
  const cards = cardNodes.map((node) => ({ ...describe(node), bounds: rect(node) }));
  const cardPairs = measurePairs(cardNodes);
  const controlNodes = [...root.querySelectorAll('button, input, select, textarea, a[href], summary, [role="button"]')].filter(visible);
  const controls = controlNodes.map((node) => {
    const bounds = rect(node);
    const parent = node.parentElement;
    const card = node.closest('.my-bets-card, .my-bets-toolbar, .my-bets-pending') ?? root;
    const parentBounds = rect(parent); const cardBounds = rect(card);
    return {
      ...describe(node),
      label: node.getAttribute('aria-label') || node.labels?.[0]?.textContent || node.textContent.trim(),
      bounds, parent: { ...describe(parent), bounds: parentBounds }, cardBounds,
      insideParent: contains(parentBounds, bounds), insideCard: contains(cardBounds, bounds),
    };
  });
  const containmentFailures = controls.filter((control) => !control.insideParent || !control.insideCard);
  const controlPairs = measurePairs(controlNodes);
  const collisions = controlPairs.filter(overlaps);
  const escapedText = [];
  root.querySelectorAll('.my-bets-pick, .cash-back-values dt, .cash-back-values dd, .cash-back-receipts strong, .cash-back-receipts time, .cash-back-receipt__values dt, .cash-back-receipt__values dd, .cash-back-control, .cash-back-amount label').forEach((element) => {
    if (!visible(element)) return;
    const bounds = rect(element);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode();
    while (text) {
      const range = document.createRange();
      range.selectNodeContents(text);
      [...range.getClientRects()].forEach((line) => {
        if (line.left < bounds.left - 1 || line.right > bounds.right + 1 || line.top < bounds.top - 1 || line.bottom > bounds.bottom + 1) {
          escapedText.push(element.className || element.tagName);
        }
      });
      text = walker.nextNode();
    }
  });
  const unequalRows = [];
  root.querySelectorAll('.cash-back-actions').forEach((group) => {
    const buttons = [...group.children].filter(visible).map(rect);
    buttons.forEach((left, index) => buttons.slice(index + 1).forEach((right) => {
      if (Math.abs(left.top - right.top) < 1 && Math.abs(left.height - right.height) > 1) unequalRows.push([left.height, right.height]);
    }));
  });
  const targets = controlNodes.map(rect);
  return {
    viewport: window.innerWidth, viewportHeight: window.innerHeight,
    document: { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth },
    rootWidth: rect(root).width, mainWidth: rect(root.closest('main')).width,
    containerWidths, overflow, cards, cardPairs, cardCollisions: cardPairs.filter(overlaps),
    controls, controlPairs, containmentFailures, escapedText, collisions, unequalRows,
    minimumTargetWidth: Math.min(...targets.map((box) => box.width)),
    minimumTargetHeight: Math.min(...targets.map((box) => box.height)),
  };
});

test.describe('My Bets correction 2 recovery and expiry focus', () => {
  for (const kind of ['lost response', 'known QUOTE_PENDING']) {
    test(`${kind} remains recoverable after settlement, paging and filtering`, async ({ page }, testInfo) => {
      const state = createState();
      state.loseQuoteOnce = kind === 'lost response';
      state.holdQuote = kind === 'known QUOTE_PENDING';
      await prepare(page, state);
      await page.goto('/bets?ui=v2&theme=dark');
      const card = getCard(page);
      await card.getByRole('button', { name: 'Get cash-back offer' }).click();
      await expect(card.getByRole('button', { name: 'Retry same offer request' })).toBeEnabled();
      const request = state.cashRequests.find(entry => entry.path.endsWith('/quote')).body;
      const registered = state.operations.get(request.clientOperationId);
      state.bets[0] = { ...state.bets[0], status: 'LOSS',
        cashBackFinancial: { ...state.bets[0].cashBackFinancial, revision: 2, status: 'LOSS' } };
      await page.getByRole('button', { name: 'Refresh bets' }).click();
      await expect(card.locator('.my-bets-status')).toHaveText('LOSS');
      await expect(card.getByRole('button', { name: 'Retry same offer request' })).toBeEnabled();
      await expect(card.getByRole('button', { name: 'Get new offer' })).toHaveCount(0);

      state.bets.push(...Array.from({ length: 21 }, (_, index) => bet({
        _id: `newer-bet-${index}`, slipId: `newer-slip-${index}`,
        timestamp: new Date(Date.now() + index + 1).toISOString(),
        rows: [{ ...bet().rows[0], eventName: `Newer match ${index}` }],
      })));
      await page.getByRole('button', { name: 'Refresh bets' }).click();
      await expect(card).toHaveCount(0);
      await expect(page.locator('.my-bets-card')).toHaveCount(20);
      const recovery = page.getByRole('region', { name: 'Pending cash-back operations outside this view' });
      await expect(recovery).toContainText('offer request pending');
      await page.getByRole('searchbox', { name: 'Search bets' }).fill('not-a-match');
      await expect(recovery.getByRole('button', { name: 'Retry same offer request' })).toBeEnabled();
      await expect(recovery.getByRole('button', { name: 'Check confirmation status' })).toHaveCount(0);
      if (kind === 'lost response') await expect(recovery.getByRole('alert')).toContainText('Network failure');
      const geometry = await measureLayout(page);
      expect(geometry.document.scroll).toBeLessThanOrEqual(geometry.document.client);
      expect(geometry.overflow).toEqual([]);
      expect(geometry.collisions).toEqual([]);
      expect(geometry.containmentFailures).toEqual([]);
      expect(geometry.minimumTargetHeight).toBeGreaterThanOrEqual(44);

      if (kind === 'known QUOTE_PENDING') state.operations.set(request.clientOperationId, {
        ...registered, state: 'UNAVAILABLE', reason: 'BET_NOT_CONFIRMED',
      });
      const retry = recovery.getByRole('button', { name: 'Retry same offer request' });
      await retry.focus();
      await page.keyboard.press('Enter');
      const feedback = page.locator('.my-bets-feedback');
      await expect(feedback).toContainText(kind === 'lost response'
        ? 'Cash-back offer request recovered' : 'Cash-back offer request unavailable');
      await expect(feedback).toBeFocused();
      await expect(feedback).toBeVisible();
      await expect(recovery).toHaveCount(0);
      await expect(page.getByRole('searchbox', { name: 'Search bets' })).toHaveValue('not-a-match');
      const quotePosts = state.cashRequests.filter(entry => entry.path.endsWith('/quote')).map(entry => entry.body);
      expect(quotePosts).toEqual(kind === 'lost response' ? [request, request] : [request]);
      const lookups = state.cashRequests.filter(entry => entry.path.includes('/operations/')).map(entry => entry.path);
      if (kind === 'lost response') expect(lookups).toEqual([]);
      else {
        expect(lookups.length).toBeGreaterThan(0);
        expect(lookups.every(url => url === `/api/bet/slip-one/cash-back/operations/${registered.operationId}`)).toBe(true);
      }
      expect(state.cashRequests.filter(entry => entry.path.endsWith('/accept'))).toEqual([]);
      expect(state.receipts).toEqual([]);
      await page.getByRole('searchbox', { name: 'Search bets' }).fill('Northern Mountain');
      await expect(card.locator('.my-bets-status')).toHaveText('LOSS');
      await expect(card.getByRole('button', { name: 'Get new offer' })).toHaveCount(0);
      const confirm = card.getByRole('button', { name: 'Confirm full cash back' });
      if (await confirm.count()) await expect(confirm).toBeDisabled();
      await testInfo.attach('my-bets-quote-recovery-delta', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify({
          evidence: 'Actual MyBets render with HTTP mocks; no production acceptance',
          source: sourceBinding(), kind, request, operationId: registered.operationId,
          quotePosts, lookups, terminalStatus: await card.locator('.my-bets-status').innerText(),
          feedback: await feedback.innerText(), geometry,
        }, null, 2)),
      });
    });
  }

  for (const target of ['review summary', 'unchanged mode', 'outside control']) {
    test(`expiry leaves visible logical focus from ${target}`, async ({ page }, testInfo) => {
      const state = createState();
      await page.setViewportSize({ width: 390, height: 844 });
      await prepare(page, state);
      await page.goto('/bets?ui=v2&theme=dark');
      const card = getCard(page);
      await card.getByRole('button', { name: 'Get cash-back offer' }).click();
      await expect(card.getByRole('button', { name: 'Confirm full cash back' })).toBeEnabled();
      const control = target === 'review summary' ? card.locator('.cash-back-review-context summary')
        : target === 'unchanged mode' ? card.getByRole('button', { name: 'Full remainder', exact: true })
          : page.getByRole('searchbox', { name: 'Search bets' });
      await control.focus();
      await expect(control).toBeFocused();
      await expect(card.getByRole('button', { name: 'Expired offer details' })).toBeVisible();
      const expected = target === 'outside control' ? control : card.getByRole('button', { name: 'Get new offer' });
      await expect(expected).toBeFocused();
      await expect(expected).toBeVisible();
      await expect(card.locator('.cash-back-expired .cash-back-values').first()).not.toBeVisible();
      expect(state.cashRequests.filter(entry => entry.path.endsWith('/quote'))).toHaveLength(1);
      expect(state.cashRequests.filter(entry => entry.path.endsWith('/accept'))).toHaveLength(0);
      const focus = await expected.evaluate(node => ({
        label: node.getAttribute('aria-label') || node.textContent.trim(),
        active: document.activeElement === node, visible: node.checkVisibility(),
        hiddenAncestor: Boolean(node.closest('[hidden]')),
      }));
      await testInfo.attach('my-bets-expiry-focus-delta', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify({
          evidence: 'Native keyboard/focus with unchanged seven-second quotes and HTTP mocks',
          source: sourceBinding(), target, focus,
          quotePosts: state.cashRequests.filter(entry => entry.path.endsWith('/quote')).map(entry => entry.body),
          confirmPosts: state.cashRequests.filter(entry => entry.path.endsWith('/accept')).length,
        }, null, 2)),
      });
    });
  }
});

test.describe('My Bets whole-page usability', () => {
  test.use({ locale: 'en-US', timezoneId: 'UTC', deviceScaleFactor: 1 });

  for (const sample of [
    // Paired unchanged-runtime baseline at c2ace281; same DTOs, locale and fonts.
    { width: 1600, height: 1000, variant: 'v1', theme: 'dark', baseline: 430.578125, rowBudget: 64 },
    { width: 768, height: 1000, variant: 'v2', theme: 'light', baseline: 482.578125, rowBudget: 88 },
    { width: 390, height: 844, variant: 'v3', theme: 'light', baseline: 707.875, rowBudget: 120 },
    { width: 320, height: 844, variant: 'v3', theme: 'light', baseline: 806.09375, rowBudget: 144 },
  ]) {
    test(`accepted partial history compactness at ${sample.width}px`, async ({ page }, testInfo) => {
      const state = createState();
      // Contrast evidence must sample settled token colors rather than an allowed
      // 150ms border-color transition that may still be in flight after focus.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      state.bets = [bet()];
      const request = { action: 'QUOTE', clientOperationId: 'compact-1', portion: { mode: 'PARTIAL', stakeMinor: 1000 } };
      const decision = accepted(quoted(request, { now: Date.parse('2026-09-24T12:00:00Z'), quoteId: 'compact-quote-1' }));
      state.publish(decision);
      // Recover an already-durable ACCEPTED operation through the existing HTTP
      // fixture, not just a bet bearing the PARTIAL CASH BACK badge.
      await page.addInitScript(({ ownerId, request, decision }) => {
        localStorage.setItem(`betstan.cash-back.v1:${ownerId}:${request.clientOperationId}`, JSON.stringify({
          slipId: decision.slipId, clientOperationId: request.clientOperationId,
          operationId: decision.operationId, createdAt: Date.parse(decision.quote.issuedAt),
          quoteRequest: request,
          confirmRequest: { action: 'CONFIRM', clientOperationId: request.clientOperationId, quoteId: decision.quote.quoteId },
        }));
      }, { ownerId: state.currentUser.id, request, decision });
      await page.setViewportSize({ width: sample.width, height: sample.height });
      await prepare(page, state);
      await page.goto(`/bets?ui=${sample.variant}&theme=${sample.theme}`);
      const card = getCard(page);
      const input = card.getByLabel('Stake to close (Stanbucks)');
      await expect(input).toHaveValue('10.00');
      await expect(card.locator('.cash-back-message')).toHaveText('Cash back recorded. See the receipt in cash-back history.');
      const disclosure = card.locator('.cash-back-history button').first();
      await expect(disclosure).toHaveAccessibleName('Cash-back history');
      await disclosure.focus();
      await page.keyboard.press('Enter');
      await expect(disclosure).toBeFocused();
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      await expect(card).toContainText('1 receipt loaded. End of available history.');
      await page.evaluate(() => document.fonts.ready);

      const captures = [];
      const capture = async (stage, target = card) => {
        const layout = await measureLayout(page);
        const regions = await target.locator('.cash-back').evaluate((node) => {
          const origin = node.getBoundingClientRect();
          const box = (element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, height: rect.height };
          };
          const typography = (element) => {
            const style = getComputedStyle(element);
            return { family: style.fontFamily, size: style.fontSize, lineHeight: style.lineHeight };
          };
          return {
            height: box(node).height, width: box(node).width,
            historyWidth: box(node.querySelector('.cash-back-history')).width,
            controls: [...node.querySelectorAll('button, input')].filter((element) => element.checkVisibility()).map(box),
            receipts: [...node.querySelectorAll('.cash-back-receipts li')].map((item) => ({
              height: box(item).height, text: item.textContent,
              dateTime: item.querySelector('time').dateTime,
              type: typography(item.querySelector('strong')), time: typography(item.querySelector('time')),
              amounts: [...item.querySelectorAll('dl > div')].map((field) => {
                const value = field.querySelector('dd');
                const range = document.createRange();
                range.selectNodeContents(value);
                return { ...box(field), label: field.querySelector('dt').textContent, value: value.textContent,
                  labelType: typography(field.querySelector('dt')), valueType: typography(value),
                  valueBaseline: range.getClientRects()[0].bottom };
              }),
            })),
          };
        });
        captures.push({ stage, regions, layout });
        return regions;
      };
      const one = await capture('one-receipt');
      await input.focus();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(disclosure).toBeFocused();
      await page.keyboard.press('Space');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
      await page.keyboard.press('Enter');
      await expect(card).toContainText('1 receipt loaded. End of available history.');
      await input.focus();
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.getByRole('button', { name: 'Refresh bets' })).toBeEnabled();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('10.00');
      const refreshed = await capture('same-state-refresh');
      expect(refreshed.controls).toEqual(one.controls);

      let previous = decision;
      for (let index = 2; index <= 5; index += 1) {
        previous = accepted(quoted({ ...request, clientOperationId: `compact-${index}` }, {
          financial: previous.receipt.financial, now: Date.parse('2026-09-24T12:00:00Z') + index * 1000,
          quoteId: `compact-quote-${index}`,
        }));
        state.publish(previous);
      }
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(card.locator('.cash-back-receipts li')).toHaveCount(5);
      await expect(card).toContainText('5 receipts loaded. End of available history.');
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('10.00');
      await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
      const five = await capture('five-receipts');
      // Large, valid public DTO values, not shortened strings or unsafe numbers.
      const large = accepted(quoted({ ...request, clientOperationId: 'compact-large', portion: { mode: 'FULL' } }, {
        slipId: 'large-slip',
        financial: { revision: 1, status: 'CONFIRMED', originalStakeMinor: Number.MAX_SAFE_INTEGER,
          remainingStakeMinor: Number.MAX_SAFE_INTEGER, cumulativeClosedStakeMinor: 0, cumulativeReturnMinor: 0 },
        now: Date.parse('2026-09-24T12:01:00Z'), quoteId: 'compact-quote-large', returnMinor: Number.MAX_SAFE_INTEGER,
      }));
      state.bets.push(bet({ _id: 'large-bet', slipId: 'large-slip', cashBackFinancial: large.quote.financial }));
      state.publish(large);
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      const largeCard = getCard(page, 'large-slip');
      await largeCard.getByRole('button', { name: 'Cash-back history' }).click();
      await expect(largeCard.locator('.cash-back-receipts li')).toHaveCount(1);
      const largeValues = await capture('large-values', largeCard);
      await input.focus();
      const contrast = await measureContrast(page);
      const evidence = { sample, source: sourceBinding(), captures, contrast };
      console.log('CASH_BACK_HISTORY_COMPACTNESS', JSON.stringify({
        sample, source: evidence.source, heights: captures.map(({ stage, regions }) => ({
          stage, height: regions.height, rows: regions.receipts.map((receipt) => receipt.height),
        })), contrast: { text: contrast.minimumText, controls: contrast.minimumControl, focus: contrast.focusRatio },
      }));
      await testInfo.attach('accepted-history-compactness', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify(evidence, null, 2)),
      });

      expect(one.height).toBeLessThanOrEqual(sample.baseline * (sample.width === 1600 ? 0.65 : 0.8));
      if (sample.width === 1600) expect(one.height).toBeLessThanOrEqual(260);
      expect(five.height - one.height).toBeLessThanOrEqual(4 * sample.rowBudget);
      five.receipts.forEach((receipt) => expect(receipt.height).toBeLessThanOrEqual(sample.rowBudget));
      expect(largeValues.receipts[0].text).toContain('90071992547409.91 Stanbucks');
      expect(largeValues.receipts[0].amounts.map((amount) => amount.value))
        .toEqual(['90071992547409.91 Stanbucks', '90071992547409.91 Stanbucks']);
      expect(largeValues.receipts[0].height - five.receipts[0].height).toBeLessThanOrEqual(48);
      for (const { layout, regions } of captures) {
        expect(layout.document.scroll).toBeLessThanOrEqual(layout.document.client);
        for (const key of ['overflow', 'escapedText', 'collisions', 'containmentFailures', 'unequalRows']) expect(layout[key]).toEqual([]);
        expect(layout.minimumTargetWidth).toBeGreaterThanOrEqual(44);
        expect(layout.minimumTargetHeight).toBeGreaterThanOrEqual(44);
        expect(Math.abs(regions.historyWidth - regions.width)).toBeLessThanOrEqual(1);
        regions.controls.forEach((left, index) => regions.controls.slice(index + 1).forEach((right) => {
          if (Math.abs(left.top - right.top) <= 1) expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(1);
        }));
        for (const receipt of regions.receipts) {
          expect(receipt.type.size).toBe('16px');
          expect(receipt.time.size).toBe('13.6px');
          expect(receipt.amounts.map((amount) => amount.label)).toEqual(['Closed principal', 'Recorded nominal return']);
          receipt.amounts.forEach((amount, index) => {
            expect(amount.valueType.size).toBe('16px');
            expect(amount.labelType.size).toBe('13.6px');
            expect(Math.abs(amount.left - regions.receipts[0].amounts[index].left)).toBeLessThanOrEqual(1);
            expect(Math.abs(amount.width - regions.receipts[0].amounts[index].width)).toBeLessThanOrEqual(1);
          });
          expect(Math.abs(receipt.amounts[0].valueBaseline - receipt.amounts[1].valueBaseline)).toBeLessThanOrEqual(1);
        }
      }
      expect(five.controls).toEqual(one.controls);
      expect(contrast.failures).toEqual([]);
      expect(contrast.focusRatio).toBeGreaterThanOrEqual(3);
      expect(contrast.focusWidth).toBeGreaterThanOrEqual(3);
      expect(state.cashRequests.filter((entry) => entry.method === 'POST')).toEqual([]);
    });
  }

  test('activity cash-back action lane geometry keeps expired and partial request-pending compact', async ({ page }, testInfo) => {
    const state = createState();
    state.bets = [bet(), bet({ _id: 'other-bet', slipId: 'other-slip' })];
    await page.setViewportSize({ width: 1600, height: 1000 });
    await prepare(page, state);
    await page.goto('/bets?ui=v2&theme=dark');
    const expired = getCard(page);
    const pending = getCard(page, 'other-slip');
    await expired.getByRole('button', { name: 'Get cash-back offer' }).click();
    await expect(expired.getByRole('button', { name: 'Expired offer details' })).toBeVisible();
    state.holdQuote = true;
    await pending.getByRole('button', { name: 'Partial stake', exact: true }).click();
    await pending.getByLabel('Stake to close (Stanbucks)').fill('0.1');
    await pending.getByRole('button', { name: 'Get cash-back offer' }).click();
    await expect(pending.getByRole('status')).toHaveText('Getting an offer. Availability is being checked by the server.');
    const input = pending.getByLabel('Stake to close (Stanbucks)');
    await input.focus();
    const captures = [];
    try {
      for (const width of [1600, 1024, 320]) {
        await page.setViewportSize({ width, height: 1000 });
        const layout = await measureLayout(page);
        const cards = await page.locator('.my-bets-card').evaluateAll((nodes) => nodes.map((node) => {
          const box = (element) => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height };
          };
          const position = node.querySelector('.my-bets-position');
          const input = node.querySelector('input:focus');
          const clippedFocus = [];
          if (input) {
            const style = getComputedStyle(input);
            const ring = parseFloat(style.outlineWidth) + Math.max(0, parseFloat(style.outlineOffset));
            const bounds = box(input);
            for (let ancestor = input.parentElement; ancestor; ancestor = ancestor.parentElement) {
              const clip = getComputedStyle(ancestor);
              const frame = box(ancestor);
              if ((/(hidden|clip|auto|scroll)/.test(clip.overflowX)
                  && (bounds.left - ring < frame.left || bounds.right + ring > frame.right))
                || (/(hidden|clip|auto|scroll)/.test(clip.overflowY)
                  && (bounds.top - ring < frame.top || bounds.bottom + ring > frame.bottom))) {
                clippedFocus.push(ancestor.className);
              }
            }
          }
          return {
            slipId: node.dataset.slipId, bounds: box(node), lane: box(node.querySelector('.cash-back')),
            position: box(position), positionText: box(position.querySelector('span')),
            details: box(node.querySelector('.my-bets-summary button')),
            clippedFocus,
            controls: [...node.querySelectorAll('.cash-back button')].filter((control) => control.checkVisibility())
              .map((control) => ({ label: control.textContent.trim(), bounds: box(control) })),
          };
        }));
        captures.push({ width, layout, cards });
        expect(layout.document.scroll).toBeLessThanOrEqual(layout.document.client);
        expect(layout.overflow).toEqual([]);
        expect(layout.escapedText).toEqual([]);
        expect(layout.cardCollisions).toEqual([]);
        expect(layout.collisions).toEqual([]);
        expect(layout.containmentFailures).toEqual([]);
        expect(layout.minimumTargetWidth).toBeGreaterThanOrEqual(44);
        expect(layout.minimumTargetHeight).toBeGreaterThanOrEqual(44);
        cards.forEach((card) => expect(card.clippedFocus).toEqual([]));
        const secondary = cards[0].controls.filter((control) => control.label !== 'Get new offer');
        expect(Math.max(...secondary.map((control) => control.bounds.top)) - Math.min(...secondary.map((control) => control.bounds.top))).toBeLessThanOrEqual(1);
        await expect(expired.locator('.cash-back-values:visible')).toHaveCount(0);
        await expect(pending.getByRole('button', { name: 'Retry same offer request' })).toBeVisible();
        await expect(pending.getByRole('button', { name: 'Check confirmation status' })).toHaveCount(0);
        await expect(pending.getByLabel('Stake to close (Stanbucks)')).toHaveValue('0.1');
        await expect(input).toBeFocused();
        if (width !== 1024) await testInfo.attach(`activity-cashback-${width}`, {
          contentType: 'image/png', body: await page.screenshot({ fullPage: true }),
        });
      }
      const wide = captures[0];
      wide.cards.forEach((card) => {
        // The accepted three-region desk bounds the center task at exactly
        // 1000px here so Statistics and both slips remain simultaneously useful.
        expect(card.bounds.width).toBeGreaterThanOrEqual(1000);
        expect(card.positionText.top).toBeLessThan(card.details.bottom);
        expect(card.details.top).toBeLessThan(card.positionText.bottom);
        const before = card.slipId === 'slip-one' ? 361.5 : 411.71875;
        expect(before - card.bounds.height).toBeGreaterThanOrEqual(44);
      });
      const primary = wide.cards[1].controls.filter((control) => control.label !== 'Cash-back history');
      expect(Math.max(...primary.map((control) => control.bounds.top)) - Math.min(...primary.map((control) => control.bounds.top))).toBeLessThanOrEqual(1);
      await page.setViewportSize({ width: 1600, height: 1000 });
      const fallbackFont = await page.addStyleTag({
        content: '.my-bets-board { font-family: Verdana, system-ui, sans-serif; }',
      });
      const fallbackPrimaryTops = await pending.locator('.cash-back button').evaluateAll((buttons) => buttons
        .filter((button) => button.checkVisibility() && button.textContent.trim() !== 'Cash-back history')
        .map((button) => button.getBoundingClientRect().top));
      expect(fallbackPrimaryTops).toHaveLength(primary.length);
      expect(Math.max(...fallbackPrimaryTops) - Math.min(...fallbackPrimaryTops)).toBeLessThanOrEqual(1);
      await fallbackFont.evaluate((style) => style.remove());
      await expired.getByRole('button', { name: 'Expired offer details' }).click();
      await expect(expired.locator('.cash-back-review-values')).toBeVisible();
      await expired.getByRole('button', { name: 'Cash-back history' }).click();
      await expect(expired.getByRole('button', { name: 'Hide cash-back history' })).toHaveAttribute('aria-expanded', 'true');
      await expect(expired).toContainText('0 receipts loaded. End of available history.');
      const lane = await expired.locator('.cash-back').boundingBox();
      for (const selector of ['.cash-back-expired', '.cash-back-history--open']) {
        expect(Math.abs((await expired.locator(selector).boundingBox()).width - lane.width)).toBeLessThanOrEqual(1);
      }
      const open = await measureLayout(page);
      expect(open.overflow).toEqual([]);
      expect(open.collisions).toEqual([]);
      expect(open.escapedText).toEqual([]);
      expect(state.cashRequests.filter((request) => request.path.endsWith('/accept'))).toEqual([]);
    } finally {
      await testInfo.attach('activity-cashback-action-lane', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify({
          evidence: 'Rendered HTTP mocks; expired full offer and pending partial QUOTE, not pending confirmation',
          source: sourceBinding(), captures,
        }, null, 2)),
      });
    }
  });

  test('collapsed event times remain associated and wrap without clipping at 320, 390 and desktop', async ({ page }, testInfo) => {
    const { assertCollapsedEventTime, specPath, source } = loadProtectedAcceptanceHelpers();
    const state = createState();
    const single = bet();
    const multi = makeLongBet();
    const placedTime = '2030-01-01T09:15:00.000Z';
    state.bets = [
      { ...single, timestamp: placedTime, rows: [{
        ...single.rows[0], eventTime: '2030-01-03T18:45:00.000Z', timestamp: '2030-01-02T12:30:00.000Z',
      }] },
      { ...multi, _id: 'long-bet', slipId: 'long-slip', timestamp: placedTime,
        rows: multi.rows.slice(0, 2).map((row, index) => ({
          ...row, eventTime: index === 0 ? '2030-01-04T20:00:00.000Z' : '2030-01-02T10:00:00.000Z',
        })) },
    ];
    await prepare(page, state);
    await page.goto('/bets?ui=v2&theme=dark');
    await expect(getCard(page).getByRole('heading', { name: single.rows[0].eventName })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const captures = [];
    const protectedChecks = [];
    try {
      for (const width of [320, 390, 1600]) {
        await page.setViewportSize({ width, height: width === 1600 ? 1000 : 844 });
        protectedChecks.push({
          width, single: await assertCollapsedEventTime(page, state.bets[0]),
          accumulator: await assertCollapsedEventTime(page, state.bets[1]),
        });
        for (const [slipId, eventName, time] of [
          ['slip-one', single.rows[0].eventName, 'Event time: January 3rd, 2030 18:45'],
          ['long-slip', multi.rows[0].eventName, 'Shown event time: January 4th, 2030 20:00'],
        ]) {
          const card = getCard(page, slipId);
          const summary = card.locator('.my-bets-summary');
          await expect(summary.getByRole('heading', { name: eventName })).toBeVisible();
          await expect(summary.getByText(time, { exact: true })).toBeVisible();
          await expect(summary.locator('.my-bets-placed')).toHaveText('Placed January 1st, 2030 9:15');
          await expect(summary.getByRole('button', { name: /^Bet details/ })).toHaveAttribute('aria-expanded', 'false');
          await expect(card.locator('.my-bets-details')).toHaveCount(0);
          await expect(card.locator('.my-bets-status')).toHaveText('CONFIRMED');
          await expect(summary).not.toContainText('January 2nd, 2030');
        }
        await expect(getCard(page, 'long-slip').locator('.my-bets-pick')).toContainText('Plus 1 more selections');
        const layout = await measureLayout(page);
        const metadata = await page.locator('.my-bets-pick').evaluateAll((nodes) => nodes.map((node) => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const style = getComputedStyle(node);
          return {
            slipId: node.closest('[data-slip-id]').dataset.slipId,
            text: node.textContent, lineCount: new Set([...range.getClientRects()].filter((line) => line.width > 0).map((line) => line.top)).size,
            fontFamily: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight,
          };
        }));
        captures.push({ width, layout, metadata });
        expect(layout.document.scroll).toBeLessThanOrEqual(layout.document.client);
        expect(layout.overflow).toEqual([]);
        expect(layout.escapedText).toEqual([]);
        expect(layout.cardCollisions).toEqual([]);
        expect(layout.collisions).toEqual([]);
        expect(layout.containmentFailures).toEqual([]);
        expect(layout.minimumTargetWidth).toBeGreaterThanOrEqual(44);
        expect(layout.minimumTargetHeight).toBeGreaterThanOrEqual(44);
        expect(metadata).toHaveLength(2);
        if (width < 400) metadata.forEach((entry) => expect(entry.lineCount).toBeGreaterThan(1));
        await testInfo.attach(`my-bets-event-time-${width}`, { contentType: 'image/png', body: await page.screenshot({ fullPage: true }) });
      }
      expect(state.cashRequests.filter((request) => request.method === 'POST')).toEqual([]);
    } finally {
      await testInfo.attach('my-bets-event-time-rendering', {
        contentType: 'application/json', body: Buffer.from(JSON.stringify({
          evidence: 'Rendered HTTP mocks, not human usability or production acceptance',
          source: sourceBinding(), captures, protectedChecks,
          protectedSpec: { path: specPath, sha256: createHash('sha256').update(source).digest('hex') },
        }, null, 2)),
      });
    }
  });

  for (const sample of [
    { width: 1600, height: 1000, toolbar: 211.8, single: 516.5, accumulator: 890.61, expired: 607.77, partial: 692.88 },
    { width: 390, height: 844, toolbar: 469.36, single: 946.27, accumulator: 2099.48, expired: 1046.05, partial: 1187.16 },
    { width: 768, height: 1000, toolbar: 211.8, single: 588.95, accumulator: 1117.61, expired: 687.66 },
    { width: 320, height: 844, toolbar: 469.36, single: 996.38, accumulator: 2275.14, expired: 1131.95 },
  ]) {
    test(`same-fixture compactness and readable reflow at ${sample.width}px`, async ({ page }, testInfo) => {
      const state = createState();
      state.bets = [bet(), { ...makeLongBet(), _id: 'long-bet', slipId: 'long-slip' }];
      await page.setViewportSize({ width: sample.width, height: sample.height });
      await prepare(page, state);
      await page.goto('/bets?ui=v2&theme=dark');
      const card = getCard(page);
      await expect(card.getByRole('heading', { name: 'Northern Falcons - Southern Owls' })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const captures = [];
      const capture = async (stage) => {
        const layout = await measureLayout(page);
        const regions = await page.evaluate(() => {
          const first = document.querySelector('.my-bets-card');
          const style = getComputedStyle(first);
          const height = (node) => node.getBoundingClientRect().height;
          return {
            toolbar: height(document.querySelector('.my-bets-toolbar')),
            single: height(first),
            accumulator: height(document.querySelector('[data-slip-id="long-slip"]')),
            cashBack: height(first.querySelector('.cash-back')),
            typography: { family: style.fontFamily, size: style.fontSize, lineHeight: style.lineHeight },
            visibleQuoteFields: [...first.querySelectorAll('.cash-back-values dt')]
              .filter((node) => node.checkVisibility()).map((node) => node.textContent),
            visibleSelectionRows: [...first.querySelectorAll('.my-bets-row:not(.my-bets-row--header)')]
              .filter((node) => node.checkVisibility()).length,
          };
        });
        captures.push({ stage, regions, layout });
      };
      try {
        await capture('idle');
        if (sample.width === 1600) await testInfo.attach('my-bets-idle-1600', { contentType: 'image/png', body: await page.screenshot({ fullPage: true }) });
        if (sample.partial) {
          await card.getByRole('button', { name: 'Partial stake', exact: true }).click();
          await card.getByLabel('Stake to close (Stanbucks)').fill('40.00');
          await card.getByRole('button', { name: 'Get cash-back offer' }).click();
          await expect(card.getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled();
          await capture('quote-ready-partial');
          await expect(card.locator('.cash-back-review-values')).toContainText('Stake to close40.00 Stanbucks');
          await expect(card.locator('.cash-back-review-values')).toContainText('Quoted nominal return20.00 Stanbucks');
          await expect(card.locator('.cash-back-review-values')).toContainText('Remaining stake after cash back60.00 Stanbucks');
          await card.locator('.cash-back-review-context summary').click();
          await expect(card.getByRole('list', { name: 'All original selections for this offer' })).toBeVisible();
          await expect(card.locator('.cash-back-review-context')).toContainText('Original wager100.00 Stanbucks');
          await expect(card.locator('.cash-back-review-context')).toContainText('Accepted total odds3');
          await card.locator('.cash-back-review-context summary').click();
          await card.getByRole('button', { name: 'Full remainder', exact: true }).click();
        }
        await card.getByRole('button', { name: /^Get (cash-back|new) offer$/ }).click();
        await expect(card.getByRole('button', { name: 'Confirm full cash back' })).toBeEnabled();
        const quoteCount = state.quoteBodies.size;
        await expect(card.getByRole('button', { name: 'Expired offer details' })).toBeVisible();
        await capture('expired-unconfirmed-full');
        await expect(card.getByRole('button', { name: 'Confirm full cash back' })).toHaveCount(0);
        await expect(card.getByRole('button', { name: 'Get new offer' })).toBeEnabled();
        expect(state.quoteBodies.size).toBe(quoteCount);
        if (sample.partial) {
          await testInfo.attach(`my-bets-expired-${sample.width}`, { contentType: 'image/png', body: await page.screenshot({ fullPage: true }) });
          state.holdNextConfirmation = true;
          await card.getByRole('button', { name: 'Get new offer' }).click();
          await card.getByRole('button', { name: 'Confirm full cash back' }).click();
          await expect(card).toContainText('Confirmation pending');
          const [pending] = state.pendingDecisions.values();
          await page.reload();
          await expect(card).toContainText('Confirmation pending');
          await expect.poll(() => Date.now(), { timeout: 10000 }).toBeGreaterThan(Date.parse(pending.quote.expiresAt));
          await capture('confirmation-pending-past-expiry');
          await expect(card.getByRole('button', { name: 'Check confirmation status' })).toBeVisible();
          await expect(card.getByRole('button', { name: 'Expired offer details' })).toHaveCount(0);
          expect(state.cashRequests.filter((request) => request.path.endsWith('/accept'))).toHaveLength(1);
          if (sample.width === 390) await testInfo.attach('my-bets-pending-390', { contentType: 'image/png', body: await page.screenshot({ fullPage: true }) });
        }
        for (const { layout, regions } of captures) {
          expect(layout.document.scroll).toBeLessThanOrEqual(layout.document.client);
          expect(layout.overflow).toEqual([]);
          expect(layout.cardCollisions).toEqual([]);
          expect(layout.containmentFailures).toEqual([]);
          expect(layout.collisions).toEqual([]);
          expect(layout.escapedText).toEqual([]);
          expect(layout.minimumTargetWidth).toBeGreaterThanOrEqual(44);
          expect(layout.minimumTargetHeight).toBeGreaterThanOrEqual(44);
          expect(regions.typography.size).toBe('16px');
          expect(regions.typography.lineHeight).toBe('24px');
        }
        const idle = captures[0].regions;
        const expired = captures.find((entry) => entry.stage === 'expired-unconfirmed-full').regions;
        expect(expired.visibleQuoteFields).toEqual([]);
        if (sample.partial) {
          const partial = captures.find((entry) => entry.stage === 'quote-ready-partial').regions;
          expect(partial.visibleQuoteFields).toEqual(['Stake to close', 'Quoted nominal return', 'Remaining stake after cash back']);
          expect(idle.toolbar).toBeLessThanOrEqual(sample.toolbar * 0.7);
          expect(idle.single).toBeLessThanOrEqual(sample.single * 0.65);
          expect(idle.accumulator).toBeLessThanOrEqual(sample.accumulator * 0.7);
          expect(expired.cashBack).toBeLessThanOrEqual(sample.expired * 0.3);
          expect(partial.cashBack).toBeLessThanOrEqual(sample.partial * 0.6);
        }
      } finally {
        await testInfo.attach('my-bets-compactness-comparison', {
          contentType: 'application/json', body: Buffer.from(JSON.stringify({
            evidence: 'Rendered HTTP mocks, not human usability or production acceptance',
            baselineSha256: 'c205f2ff8dce4894436d1db80cf462341b16f98e561d208e6b83fe15247a7623',
            baseline: sample, source: sourceBinding(), captures,
          }, null, 2)),
        });
      }
    });
  }

  test('request double-click and held Enter never confirm a fresh quote without a separate review activation', async ({ page }) => {
    const state = createState();
    await prepare(page, state);
    await page.goto('/bets?ui=v2&theme=dark');
    const card = getCard(page);
    const request = card.getByRole('button', { name: /^Get (cash-back|new) offer$/ });
    await request.focus();
    await page.keyboard.down('Enter');
    const confirm = card.getByRole('button', { name: 'Confirm full cash back' });
    await expect(confirm).toBeEnabled();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(request).toBeFocused();
    expect(state.quoteBodies.size).toBe(1);
    expect(state.cashRequests.filter((entry) => entry.path.endsWith('/accept'))).toHaveLength(0);
    await request.dblclick();
    await expect(confirm).toBeEnabled();
    expect(state.quoteBodies.size).toBe(2);
    expect(state.cashRequests.filter((entry) => entry.path.endsWith('/accept'))).toHaveLength(0);
    await card.locator('.cash-back-review-context summary').click();
    await expect(card.locator('.cash-back-selections li')).toHaveCount(5);
    await confirm.click();
    await expect(card.locator('.my-bets-status')).toHaveText('CASH BACK');
    expect(state.cashRequests.filter((entry) => entry.path.endsWith('/accept'))).toHaveLength(1);
  });
});

const measureContrast = (page) => page.evaluate(() => {
  const canvas = document.createElement('canvas');
  canvas.width = 1; canvas.height = 1;
  const context = canvas.getContext('2d');
  const rgba = (color) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const values = [...context.getImageData(0, 0, 1, 1).data];
    return [...values.slice(0, 3), values[3] / 255];
  };
  const blend = (front, back) => [...front.slice(0, 3).map((value, index) => value * front[3] + back[index] * (1 - front[3])), 1];
  const background = (element) => {
    if (!element) return [[255, 255, 255, 1]];
    const style = getComputedStyle(element);
    const color = rgba(style.backgroundColor);
    const base = color[3] === 1 ? [color] : background(element.parentElement).map((under) => blend(color, under));
    if (style.backgroundImage === 'none') return base;
    // The shared shell has translucent gradient stops. Bound their entire color
    // range from computed CSS instead of guessing a flat color behind the card.
    const stops = style.backgroundImage.match(/rgba?\([^)]+\)/g);
    if (!stops || style.backgroundImage.includes('url(')) throw new Error('Unmeasured background image');
    const colors = stops.flatMap((stop) => base.map((under) => blend(rgba(stop), under)));
    return [
      [...[0, 1, 2].map((index) => Math.min(...colors.map((entry) => entry[index]))), 1],
      [...[0, 1, 2].map((index) => Math.max(...colors.map((entry) => entry[index]))), 1],
    ];
  };
  const luminance = (color) => color.slice(0, 3).map((value) => value / 255)
    .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (left, right) => {
    const a = luminance(left); const b = luminance(right);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const contrastBound = (foreground, backgrounds) => {
    const foregroundLuminance = luminance(foreground);
    const bounds = backgrounds.map(luminance);
    if (foreground[3] === 1 && Math.min(...bounds) <= foregroundLuminance && Math.max(...bounds) >= foregroundLuminance) return 1;
    return Math.min(...backgrounds.map((surface) => contrast(blend(foreground, surface), surface)));
  };
  const text = [...document.querySelectorAll('.cash-back-help, .cash-back-values dt, .cash-back-values dd, .cash-back-receipts strong, .cash-back-receipts time, .cash-back-receipt__values dt, .cash-back-receipt__values dd, .cash-back-error, .cash-back-message, .cash-back-control')]
    .filter((element) => element.getClientRects().length && !element.disabled && element.getAttribute('aria-disabled') !== 'true')
    .map((element) => ({ className: element.className || element.tagName,
      ratio: contrastBound(rgba(getComputedStyle(element).color), background(element)) }));
  const controls = [...document.querySelectorAll('.cash-back-control, .my-bets-filter-group button')]
    .filter((element) => element.getClientRects().length && !element.disabled && element.getAttribute('aria-disabled') !== 'true')
    .map((element) => ({ className: element.className,
      ratio: contrastBound(rgba(getComputedStyle(element).borderTopColor), background(element.parentElement)) }));
  const input = document.querySelector('.cash-back-amount input');
  const focusStyle = getComputedStyle(input);
  const focusRatio = contrastBound(rgba(focusStyle.outlineColor), background(input.parentElement));
  const tokens = getComputedStyle(input);
  const pairs = [
    ['--text-main', '--surface-soft'], ['--text-main', '--surface-elevated'],
    ['--text-subtle', '--surface-soft'], ['--text-subtle', '--surface-elevated'],
    ['--danger', '--surface-soft'], ['--danger', '--surface-elevated'],
    ['--accent-contrast', '--accent'], ['--accent', '--surface-soft'], ['--accent', '--surface-elevated'],
  ].map(([foreground, surface]) => ({ foreground, surface,
    ratio: contrast(rgba(tokens.getPropertyValue(foreground)), rgba(tokens.getPropertyValue(surface))) }));
  return {
    minimumText: Math.min(...text.map((entry) => entry.ratio)),
    minimumControl: Math.min(...controls.map((entry) => entry.ratio)),
    focusRatio, focusWidth: parseFloat(focusStyle.outlineWidth), pairs,
    failures: text.filter((entry) => entry.ratio < 4.5).concat(controls.filter((entry) => entry.ratio < 3)),
  };
});

test('cash-back geometry at three viewports and measured shared-token contrast in all six variant/theme pairs', async ({ page }, testInfo) => {
  const state = createState();
  // Long expanded accumulator, retained partial history and a visible strict-input
  // error share the same scoped primitives across the established shell variants.
  const portion = accepted(quoted({ action: 'QUOTE', clientOperationId: 'history-portion', portion: { mode: 'PARTIAL', stakeMinor: 2000 } }));
  state.publish(portion);
  await prepare(page, state);
  await page.goto('/bets?ui=v1&theme=dark');
  const card = getCard(page);
  await card.getByRole('button', { name: 'Bet details · 5 selections' }).click();
  await card.getByRole('button', { name: 'Partial stake', exact: true }).click();
  const input = card.getByLabel('Stake to close (Stanbucks)');
  await input.fill('40.00');
  await card.getByRole('button', { name: 'Get cash-back offer' }).click();
  await expect(card.getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled();
  await card.getByRole('button', { name: 'Cash-back history' }).click();
  await expect(card.locator('.cash-back-receipts li')).toHaveCount(1);
  await input.fill('40.001');
  await card.getByRole('button', { name: 'Get new offer' }).click();
  await expect(card.getByRole('alert')).toContainText('whole cents');
  const otherCard = getCard(page, 'other-slip');
  await otherCard.getByRole('button', { name: 'Get cash-back offer' }).click();
  await expect(otherCard.getByRole('button', { name: 'Confirm full cash back' })).toBeEnabled();
  state.rejectNextConfirmation = 'QUOTE_CHANGED';
  await otherCard.getByRole('button', { name: 'Confirm full cash back' }).click();
  await expect(otherCard).toContainText('Cash back rejected.');

  const geometry = [];
  for (const viewport of [{ width: 1600, height: 1000 }, { width: 768, height: 1000 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const metrics = await measureLayout(page);
    geometry.push(metrics);
    expect(metrics.document.scroll).toBeLessThanOrEqual(metrics.document.client);
    expect(metrics.overflow).toEqual([]);
    expect(metrics.cards).toHaveLength(2);
    expect(metrics.cardPairs).toHaveLength(1);
    expect(metrics.cardCollisions).toEqual([]);
    expect(metrics.controls.length).toBeGreaterThan(0);
    expect(metrics.containmentFailures).toEqual([]);
    expect(metrics.controlPairs.some((pair) => pair.sameActionGroup)).toBe(true);
    expect(metrics.controlPairs.some((pair) => !pair.sameActionGroup)).toBe(true);
    expect(metrics.escapedText).toEqual([]);
    expect(metrics.collisions).toEqual([]);
    expect(metrics.unequalRows).toEqual([]);
    expect(metrics.minimumTargetWidth).toBeGreaterThanOrEqual(44);
    expect(metrics.minimumTargetHeight).toBeGreaterThanOrEqual(44);
    expect(Math.abs(metrics.rootWidth - metrics.mainWidth)).toBeLessThanOrEqual(1);
  }

  await page.setViewportSize({ width: 768, height: 1000 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  const enlargedText = await measureLayout(page);
  expect(enlargedText.document.scroll).toBeLessThanOrEqual(enlargedText.document.client);
  expect(enlargedText.overflow).toEqual([]);
  expect(enlargedText.collisions).toEqual([]);
  expect(enlargedText.containmentFailures).toEqual([]);
  expect(enlargedText.escapedText).toEqual([]);
  expect(enlargedText.minimumTargetHeight).toBeGreaterThanOrEqual(44);
  expect(await card.evaluate((node) => getComputedStyle(node).fontSize)).toBe('32px');
  await page.evaluate(() => { document.documentElement.style.removeProperty('font-size'); });
  await page.setViewportSize({ width: 1600, height: 1000 });
  const contrast = [];
  for (const variant of ['v1', 'v2', 'v3']) {
    for (const theme of ['dark', 'light']) {
      // A same-route location update exercises App's real query-param variant/
      // theme selection without remounting the input or starting a screenshot matrix.
      await page.evaluate(({ variant, theme }) => {
        history.pushState({}, '', `/bets?ui=${variant}&theme=${theme}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, { variant, theme });
      await expect(page.locator('.app-shell')).toHaveClass(new RegExp(`ui-variant-${variant} ui-theme-${theme}`));
      await input.focus();
      await input.press('Tab');
      await page.keyboard.press('Shift+Tab');
      await expect(input).toBeFocused();
      await page.evaluate(async () => {
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.allSettled(document.getAnimations().map((animation) => animation.finished));
      });
      const metrics = await measureContrast(page);
      contrast.push({ variant, theme, ...metrics });
      if (metrics.failures.length) console.log('CASH_BACK_CONTRAST_FAILURE', JSON.stringify({ variant, theme, ...metrics }));
      expect(metrics.failures).toEqual([]);
      expect(metrics.minimumText).toBeGreaterThanOrEqual(4.5);
      expect(metrics.minimumControl).toBeGreaterThanOrEqual(3);
      expect(metrics.focusRatio).toBeGreaterThanOrEqual(3);
      expect(metrics.focusWidth).toBeGreaterThanOrEqual(3);
      // Decorative accents are deliberately not the control/focus boundary.
      // Actual text above includes the scoped v3-light muted-text correction.
      metrics.pairs.filter((pair) => ['--text-main', '--accent-contrast'].includes(pair.foreground))
        .forEach((pair) => expect(pair.ratio).toBeGreaterThanOrEqual(4.5));
      await expect(input).toHaveValue('40.001');
      await expect(card.getByRole('button', { name: 'Hide bet details' })).toHaveAttribute('aria-expanded', 'true');
    }
  }
  const evidence = { evidence: 'Rendered HTTP mocks; computed CSS pixels and WCAG contrast bounds including gradient stops/alpha compositing', source: sourceBinding(), geometry, enlargedText, contrast };
  console.log('CASH_BACK_LAYOUT_EVIDENCE', JSON.stringify(evidence));
  await testInfo.attach('cash-back-layout-and-contrast', { contentType: 'application/json', body: Buffer.from(JSON.stringify(evidence, null, 2)) });
});
