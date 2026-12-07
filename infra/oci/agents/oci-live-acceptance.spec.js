const fs = require('fs');
const path = require('path');
const { createHash, randomUUID } = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const { test, expect } = require('@playwright/test');
const { withStoppedResulting } = require('../scripts/cash-back-acceptance-recovery-stan');
const { startTennisJourney, finishTennisJourney } = require('./tennis-live-acceptance');

const ROTATING_LIVE_MARKETS = [
  { marketType: 'NEXT_YELLOW_CARD', label: 'Next Yellow Card' },
  { marketType: 'NEXT_CORNER', label: 'Next Corner Kick' },
  { marketType: 'NEXT_FREE_KICK', label: 'Next Free Kick' },
  { marketType: 'NEXT_THROW_IN', label: 'Next Throw-In' },
  { marketType: 'NEXT_GOAL_KICK', label: 'Next Goal Kick' },
  { marketType: 'NEXT_PENALTY', label: 'Next Penalty' },
  { marketType: 'NEXT_RED_CARD', label: 'Next Red Card' },
];
const FIXED_IN_MATCH_MARKETS = [
  'HALF_TIME_RESULT',
  'SECOND_HALF_SCORE',
];
const SETTLEMENT_MARKET_TYPE = 'SECOND_HALF_SCORE';
const SETTLEMENT_REASON = 'SECOND_HALF_SCORE';
const PRE_KICKOFF_PLACEMENT_MARKET_TYPE = 'KICKOFF_TEAM';
const COUNTDOWN_MARKETS = [
  { marketType: 'KICKOFF_TEAM', label: 'Kickoff Team' },
  { marketType: 'FIRST_MINUTE_GOAL', label: 'Goal in First Minute' },
];
const ALL_LIVE_MARKET_TYPES = [
  ...ROTATING_LIVE_MARKETS.map(({ marketType }) => marketType),
  ...FIXED_IN_MATCH_MARKETS,
  ...COUNTDOWN_MARKETS.map(({ marketType }) => marketType),
];
const REQUIRED_PER_EVENT_MARKETS = [
  ...ROTATING_LIVE_MARKETS.slice(0, 4).map(({ marketType }) => marketType),
  ...FIXED_IN_MATCH_MARKETS,
  ...COUNTDOWN_MARKETS.map(({ marketType }) => marketType),
];
const STRUCTURAL_INCIDENTS = [
  'KICK_OFF',
  'ADDED_TIME_ANNOUNCED',
  'HALF_TIME',
  'SECOND_HALF_KICK_OFF',
  'FULL_TIME',
];
const TERMINAL_BET_STATUSES = ['WIN', 'LOSS', 'VOID'];
const LIVE_FIXTURE_KICKOFF_DELAY_SECONDS = 90;
const EXPECTED_PRE_KICKOFF_LIVE_ROWS = 2;
const EXPECTED_LIVE_SETTLEMENT_ROWS = 1;
const MAX_LIVE_PLACEMENT_ATTEMPTS = 5;
const RETRYABLE_LIVE_SELECTION_ERRORS = new Set([
  'Live quote is stale',
  'Market version mismatch',
]);
const RETRYABLE_CASH_BACK_REASONS = [
  'QUOTE_EXPIRED', 'QUOTE_CHANGED', 'STALE_REVISION', 'RESERVATION_DENIED',
];
// Quote snapshots report transient source states, such as a pending visibility
// publication or a concurrent hold, as AUTHORITY_UNAVAILABLE.
const RETRYABLE_CASH_BACK_QUOTE_REASONS = [
  ...RETRYABLE_CASH_BACK_REASONS, 'AUTHORITY_UNAVAILABLE',
];

const board = (page, betKind) => page.locator(
  `section[aria-labelledby="slip-board-title-${betKind}"]`,
);

const openSlipTab = async (page, betKind) => {
  await page.locator(`#slip-tab-${betKind}`).click();
  await expect(board(page, betKind)).toBeVisible();
};

const betCard = (page, slipId) => page.locator(
  `.my-bets-card[data-slip-id="${slipId}"]`,
);

const assertCollapsedEventTime = async (page, bet) => {
  const firstRow = bet.rows[0];
  expect(firstRow).toBeTruthy();
  const [eventTime, placedTime] = await page.evaluate((values) => values.map((value) => {
    const date = new Date(value ?? '');
    if (Number.isNaN(date.getTime())) throw new Error('Acceptance bet timestamp must be valid');
    const day = date.getDate();
    const suffix = day % 100 >= 11 && day % 100 <= 13
      ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[day % 10] || 'th');
    return `${date.toLocaleString('en-US', { month: 'long' })} ${day}${suffix}, ${date.getFullYear()} ${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  }), [firstRow.eventTime ?? firstRow.timestamp, bet.timestamp]);
  const card = betCard(page, bet.slipId);
  const summary = card.locator('.my-bets-summary');
  const label = bet.rows.length > 1 ? 'Shown event time' : 'Event time';
  await expect(summary.getByRole('button', { name: /^Bet details/ })).toHaveAttribute('aria-expanded', 'false');
  await expect(card.locator('.my-bets-details')).toHaveCount(0);
  await expect(summary.getByRole('heading')).toHaveText(firstRow.eventName);
  await expect(summary.getByText(`${label}: ${eventTime}`, { exact: true })).toBeVisible();
  await expect(summary.locator('.my-bets-placed')).toBeVisible();
  await expect(summary.locator('.my-bets-placed')).toHaveText(`Placed ${placedTime}`);
  return { label, eventTimeVisible: true, placementTimeVisible: true, detailsCollapsed: true };
};

const requiredEnv = (name) => {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
};

const findBySlipId = (bets, slipId) => (
  Array.isArray(bets) ? bets.find((bet) => bet.slipId === slipId) : undefined
);

const handledLiveSelectionFailures = new WeakMap();

const shouldReportApiRequestFailure = (request) => {
  const pathname = new URL(request.url()).pathname;
  const expectedStreamDisconnect = (
    request.method() === 'GET' && pathname === '/api/event/stream'
  );
  const expectedAbortedRead = (
    request.method() === 'GET' && request.failure()?.errorText === 'net::ERR_ABORTED'
  );
  return pathname.startsWith('/api/')
    && !expectedStreamDisconnect
    && !expectedAbortedRead;
};

const createBrowserErrorAudit = async (page) => {
  const sampleLimit = 128;
  const fieldLimit = 96;
  const responses = new Map();
  const requests = new Map();
  const reads = new Map();
  const browserErrors = [];
  const session = await page.context().newCDPSession(page);
  let capturing = true;
  let overflow = false;
  const staticPaths = new Set([
    '/api/auth/currentuser', '/api/auth/login', '/api/auth/logout', '/api/auth/signup',
    '/api/bet', '/api/bet/stats', '/api/event', '/api/event/odds', '/api/event/stream',
    '/api/slip', '/api/slip/boards', '/api/slip/bet', '/api/slip/clean',
    '/api/backoffice', '/api/backoffice/new_event', '/api/backoffice/result',
  ]);
  const pathname = (url) => {
    if (!/^https?:\/\//.test(url)) return '[non-http]';
    const value = new URL(url).pathname;
    if (staticPaths.has(value)) return value;
    const cashBack = /^\/api\/bet\/[^/]+\/cash-back\/(quote|accept|history|operations)(\/[^/]+)?$/
      .exec(value);
    if (cashBack) {
      return `/api/bet/:id/cash-back/${cashBack[1]}${cashBack[2] ? '/:id' : ''}`;
    }
    if (/^\/api\/bet\/[^/]+$/.test(value)) return '/api/bet/:id';
    const service = /^\/api\/(auth|bet|event|slip|backoffice)(?:\/|$)/.exec(value);
    if (service) return `/api/${service[1]}/:route`;
    if (value.startsWith('/api/')) return '/api/:route';
    return value.startsWith('/static/') ? '/static/:asset' : '/:resource';
  };
  const recordBrowserError = (error) => {
    if (browserErrors.length >= sampleLimit) overflow = true;
    else browserErrors.push(error);
  };
  const selectionKey = (url, method, body) => (
    method === 'POST'
    && new URL(url).pathname === '/api/event/odds'
    && typeof body === 'string'
      ? createHash('sha256').update(JSON.stringify([url, method, body])).digest('hex')
      : null
  );
  const describeResponse = (response) => ({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
      .includes(response.request().method()) ? response.request().method() : '[other]',
    pathname: pathname(response.url()).slice(0, fieldLimit),
    status: response.status(),
  });
  session.on('Network.requestWillBeSent', ({ requestId, request }) => {
    if (!capturing) return;
    reads.delete(requestId);
    if (request.method === 'GET' && new URL(request.url).pathname.startsWith('/api/')) {
      if (reads.size >= sampleLimit) overflow = true;
      else reads.set(requestId, { url: request.url, aborted: false });
    }
    const key = selectionKey(request.url, request.method, request.postData);
    if (key) {
      if (!requests.has(requestId) && requests.size >= sampleLimit) {
        overflow = true;
        return;
      }
      requests.set(requestId, {
        key, url: request.url, duplicate: requests.has(requestId),
      });
    }
  });
  session.on('Network.loadingFinished', ({ requestId }) => reads.delete(requestId));
  session.on('Network.loadingFailed', ({ requestId, errorText }) => {
    const read = reads.get(requestId);
    if (read && errorText === 'net::ERR_ABORTED') read.aborted = true;
    else reads.delete(requestId);
  });
  session.on('Network.responseReceived', ({ requestId, response }) => {
    if (!capturing) return;
    const request = requests.get(requestId);
    if (request) request.status = response.status;
  });
  session.on('Runtime.consoleAPICalled', (event) => {
    if (!capturing) return;
    if (event.type === 'error') {
      recordBrowserError({
        source: 'console-api',
        url: event.stackTrace?.callFrames?.[0]?.url ?? '',
        status: null,
      });
    }
  });
  session.on('Log.entryAdded', ({ entry }) => {
    if (!capturing || entry.level !== 'error') return;
    const resource = /^Failed to load resource: the server responded with a status of (\d{3}) \(.*\)$/
      .exec(entry.text);
    recordBrowserError({
      source: ['network', 'javascript', 'security', 'worker', 'rendering', 'storage']
        .includes(entry.source) ? entry.source : 'browser',
      url: entry.url ?? '',
      requestId: entry.networkRequestId,
      aborted: entry.text === 'Failed to load resource: net::ERR_ABORTED',
      status: resource ? Number(resource[1]) : null,
    });
  });
  const onResponse = (response) => {
    if (!capturing || response.status() < 400) return;
    if (!responses.has(response.request()) && responses.size >= sampleLimit) overflow = true;
    else responses.set(response.request(), response);
  };
  page.on('response', onResponse);
  await session.send('Network.enable', { maxPostDataSize: 65536 });
  await session.send('Log.enable');
  await session.send('Runtime.enable');
  return async () => {
    await session.send('Runtime.evaluate', { expression: 'void 0' });
    await session.detach();
    capturing = false;
    page.off('response', onResponse);
    const handled = [...responses.values()].filter((response) => (
      handledLiveSelectionFailures.has(response.request())
    ));
    const consoleErrors = browserErrors.filter((error) => {
      const read = reads.get(error.requestId);
      if (error.source === 'network' && error.aborted && read?.aborted
        && read.url === error.url && new URL(read.url).origin === new URL(page.url()).origin) {
        return false;
      }
      const request = requests.get(error.requestId);
      if (
        error.source !== 'network' || error.status !== 400
        || !request || request.duplicate || request.status !== 400
        || error.url !== request.url
        || new URL(error.url).origin !== new URL(page.url()).origin
      ) return true;
      const networkMatches = [...requests.values()].filter((other) => (
        other.key === request.key && other.status === 400
      ));
      const responseMatches = [...responses.values()].filter((response) => (
        response.status() === 400
        && selectionKey(
          response.url(), response.request().method(), response.request().postData(),
        ) === request.key
      ));
      return networkMatches.length !== 1 || responseMatches.length !== 1
        || !handledLiveSelectionFailures.has(responseMatches[0].request());
    }).map((error) => ({
      source: error.source.slice(0, fieldLimit),
      pathname: pathname(error.url).slice(0, fieldLimit),
      status: error.status,
    }));
    return {
      overflow,
      consoleErrors,
      httpErrors: [...responses.values()]
        .filter((response) => !handledLiveSelectionFailures.has(response.request()))
        .map(describeResponse),
      handledSelectionErrors: handled.map((response) => ({
        ...describeResponse(response),
        reason: handledLiveSelectionFailures.get(response.request()).slice(0, fieldLimit),
      })),
    };
  };
};

const responseErrorMessage = async (response) => {
  const body = await response.json().catch(() => null);
  return body?.errors?.[0]?.msg
    ?? body?.errors?.[0]?.message
    ?? body?.message
    ?? `HTTP ${response.status()}`;
};

const operatorCommand = (stage, command, args, env = process.env) => {
  const result = spawnSync(command, args, {
    env, encoding: 'utf8', timeout: 140000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) {
    throw new Error(`Protected cash-back ${stage} failed (${result.error?.code ?? result.status}).`);
  }
  return result.stdout;
};

const liveMarketSignature = async (marketCard) => {
  const quoteMetadata = await marketCard.locator('.event-market-meta').textContent();
  const selection = marketCard.getByRole('button').first();
  return `${quoteMetadata}|${await selection.getAttribute('aria-label')}`;
};

const selectLiveMarket = async ({
  fixture,
  marketType,
  page,
}) => {
  const marketId = `${fixture.eventId}:${marketType}`;
  const marketCard = page
    .getByRole('article', { name: fixture.name })
    .locator(`[data-market-type="${marketType}"]`);

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    await expect(marketCard).toHaveCount(1);
    const selection = marketCard.getByRole('button').first();
    await expect(selection).toBeEnabled({ timeout: 10000 });
    const signature = await liveMarketSignature(marketCard);
    const responsePromise = page.waitForResponse((response) => {
      if (
        new URL(response.url()).pathname !== '/api/event/odds'
        || response.request().method() !== 'POST'
      ) {
        return false;
      }

      const payload = response.request().postDataJSON();
      return payload?.eventId === fixture.eventId
        && payload?.marketId === marketId;
    });

    await selection.click();
    const response = await responsePromise;
    if (response.ok()) {
      const acceptedQuote = response.request().postDataJSON();
      await expect.poll(async () => {
        const boardsResponse = await page.request.get('/api/slip/boards');
        expect(boardsResponse.ok()).toBeTruthy();
        const boards = await boardsResponse.json();
        return boards.LIVE?.rows?.some((row) => (
          row.eventId === fixture.eventId
          && row.marketId === marketId
          && row.marketVersion === acceptedQuote.marketVersion
          && row.quoteVersion === acceptedQuote.quoteVersion
          && row.selectionId === acceptedQuote.selectionId
          && !row.moderation
        )) ?? false;
      }, {
        timeout: 10000,
        intervals: [250, 500, 1000],
      }).toBe(true);
      // APIRequestContext reads do not update React's placement snapshot.
      const liveBoard = board(page, 'LIVE');
      const selectedRow = liveBoard.locator('.slip-row-card').filter({ hasText: fixture.name });
      await expect(selectedRow).toHaveCount(1);
      await expect(selectedRow.locator('.slip-row-card__moderation')).toHaveCount(0);
      return acceptedQuote;
    }

    const errorMessage = await responseErrorMessage(response);
    if (
      response.status() !== 400
      || !RETRYABLE_LIVE_SELECTION_ERRORS.has(errorMessage)
      || attempt === 5
    ) {
      throw new Error(
        `Live selection ${fixture.eventId}/${marketType} failed: ${errorMessage}`,
      );
    }
    handledLiveSelectionFailures.set(response.request(), errorMessage);

    await expect.poll(
      () => liveMarketSignature(marketCard),
      {
        timeout: 10000,
        intervals: [100, 250, 500],
      },
    ).not.toBe(signature);
  }
};

const readOwnedBet = async (page, slipId) => {
  const response = await page.request.get('/api/bet');
  await expectResponseOk(response, 'GET /api/bet');
  const bets = await response.json();
  expect(Array.isArray(bets)).toBe(true);
  return findBySlipId(bets, slipId);
};

const waitForCashBackDrain = async (slipId, operation) => {
  const owner = requiredEnv('LIVE_ACCEPTANCE_USER_ID');
  const namespace = requiredEnv('OCI_K8S_NAMESPACE');
  if (
    !/^[a-f0-9]{24}$/.test(owner) || !/^[a-f0-9]{24}$/.test(slipId)
    || !/^[a-f0-9]{64}$/.test(operation.operationId)
  ) throw new Error('Cash-back obligation inspection requires owned exact identifiers.');
  const pods = JSON.parse(operatorCommand('Mongo identity', 'kubectl', [
    '--request-timeout=15s', 'get', 'pods', '-n', namespace,
    '-l', 'app=gaming-auth-mongo', '-o', 'json',
  ])).items;
  if (pods.length !== 1) throw new Error('Expected one retained shared Mongo pod.');
  const query = `
const owner = ${JSON.stringify(owner)};
const slipId = ${JSON.stringify(slipId)};
const operationId = ${JSON.stringify(operation.operationId)};
const resulting = db.getSiblingDB("gaming_resulting");
const root = resulting.bets.findOne({slipId, userId: owner})
  || resulting.betarchives.findOne({slipId, userId: owner});
const filter = {operationId, "operation.userId": owner, "operation.slipId": slipId};
const canonical = resulting.cashbackoperations.findOne(filter);
const projection = db.getSiblingDB("gaming_bet").cashbackoperations.findOne(filter);
print(JSON.stringify({
  rootPresent: Boolean(root),
  slotDrained: Boolean(root && !root.cashBackPending),
  terminalHistory: canonical?.stage === "TERMINAL",
  outcomePublished: canonical?.outcomePending === false,
  projectionComplete: projection?.projectionPending === false,
  receiptMatches: Boolean(canonical?.outcome?.receiptFingerprint
    && canonical.outcome.receiptFingerprint === projection?.receiptFingerprint)
}));`;
  let evidence;
  await expect.poll(() => {
    evidence = JSON.parse(operatorCommand('bounded obligation inspection', 'kubectl', [
      '--request-timeout=15s', 'exec', '-n', namespace, pods[0].metadata.name, '--',
      'mongosh', '--quiet', '--norc', '--eval', query,
      'mongodb://127.0.0.1:27017/?serverSelectionTimeoutMS=5000&socketTimeoutMS=3000',
    ]));
    return Object.keys(evidence).length === 6
      && Object.values(evidence).every((value) => value === true);
  }, { timeout: 30000, intervals: [250, 500, 1000] }).toBe(true);
  return evidence;
};

const waitForCashBackState = async (page, slipId, operationId, states) => {
  let operation;
  await expect.poll(async () => {
    const response = await page.request.get(
      `/api/bet/${slipId}/cash-back/operations/${operationId}`,
    );
    await expectResponseOk(response, 'GET cash-back operation');
    operation = await response.json();
    expect(operation.slipId).toBe(slipId);
    expect(operation.operationId).toBe(operationId);
    return states.includes(operation.state);
  }, { timeout: 30000, intervals: [200, 400, 800] }).toBe(true);
  return operation;
};

const requestCashBackQuote = async (page, slipId, portion) => {
  const request = { action: 'QUOTE', clientOperationId: randomUUID(), portion };
  const response = await page.request.post(`/api/bet/${slipId}/cash-back/quote`, {
    data: request,
  });
  expect([200, 202]).toContain(response.status());
  const registered = await response.json();
  const operation = await waitForCashBackState(
    page, slipId, registered.operationId, ['QUOTED', 'UNAVAILABLE'],
  );
  expect(operation.clientOperationId).toBe(request.clientOperationId);
  return operation;
};

const acceptCashBack = async (page, slipId, portion) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const operation = await requestCashBackQuote(page, slipId, portion);
    if (operation.state === 'UNAVAILABLE') {
      expect(RETRYABLE_CASH_BACK_QUOTE_REASONS).toContain(operation.reason);
      await new Promise(resolve => setTimeout(resolve, 2000));
      continue;
    }
    const confirm = {
      action: 'CONFIRM', clientOperationId: operation.clientOperationId,
      quoteId: operation.quote.quoteId,
    };
    const response = await page.request.post(`/api/bet/${slipId}/cash-back/accept`, {
      data: confirm,
    });
    expect([200, 202]).toContain(response.status());
    const decided = await waitForCashBackState(
      page, slipId, operation.operationId, ['ACCEPTED', 'REJECTED'],
    );
    await waitForCashBackDrain(slipId, decided);
    if (decided.state === 'REJECTED') {
      expect(RETRYABLE_CASH_BACK_REASONS).toContain(decided.receipt.reason);
      continue;
    }
    expect(decided.receipt.quote).toEqual(operation.quote);
    const financial = decided.receipt.financial;
    expect(financial.originalStakeMinor).toBe(
      financial.remainingStakeMinor + financial.cumulativeClosedStakeMinor,
    );
    return decided;
  }
  throw new Error('No current cash-back offer was accepted within the bounded journey.');
};

const acceptFullCashBackThroughUI = async (page, slipId) => {
  await page.getByTitle('My bets').click();
  const card = betCard(page, slipId);
  await expect(card).toContainText('CONFIRMED');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const quoteResponse = page.waitForResponse((response) => (
      new URL(response.url()).pathname === `/api/bet/${slipId}/cash-back/quote`
      && response.request().method() === 'POST'
    ));
    await card.getByRole('button', { name: /^Get (cash-back|new) offer$/ }).click();
    const response = await quoteResponse;
    expect([200, 202]).toContain(response.status());
    const registered = await response.json();
    const quoted = await waitForCashBackState(
      page, slipId, registered.operationId, ['QUOTED', 'UNAVAILABLE'],
    );
    expect(quoted.state).toBe('QUOTED');
    expect(quoted.quote.mode).toBe('FULL');
    await expect(card).toContainText('Quoted nominal return');
    const confirmation = page.waitForResponse((result) => (
      new URL(result.url()).pathname === `/api/bet/${slipId}/cash-back/accept`
      && result.request().method() === 'POST'
    ));
    await card.getByRole('button', { name: 'Confirm full cash back', exact: true }).click();
    expect([200, 202]).toContain((await confirmation).status());
    const decided = await waitForCashBackState(
      page, slipId, quoted.operationId, ['ACCEPTED', 'REJECTED'],
    );
    await waitForCashBackDrain(slipId, decided);
    if (decided.state === 'REJECTED') {
      expect(RETRYABLE_CASH_BACK_REASONS).toContain(decided.receipt.reason);
      continue;
    }
    expect(decided.receipt.quote).toEqual(quoted.quote);
    expect(decided.receipt.financial.remainingStakeMinor).toBe(0);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(betCard(page, slipId)).toContainText('CASH BACK');
    return decided;
  }
  throw new Error('The reviewed full cash-back offer was not accepted.');
};

const closedBetState = (bet) => ({
  status: bet.status,
  financial: bet.cashBackFinancial,
  rows: bet.rows.map((row) => ({
    id: row.id ?? row._id, status: row.status,
    winningSide: row.winningSide, winningSelection: row.winningSelection,
    settlementReason: row.settlementReason, settlementSequence: row.settlementSequence,
  })),
});

const placeAdditionalAcceptanceBet = async (page, fixture, betKind) => {
  await page.goto(
    `/?ui=v2&theme=dark&acceptanceEventIds=${fixture.eventId}`,
    { waitUntil: 'domcontentloaded' },
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (betKind === 'LIVE') {
      await selectLiveMarket({ fixture, marketType: SETTLEMENT_MARKET_TYPE, page });
    } else {
      await page.getByRole('article', { name: fixture.name })
        .getByRole('button', { name: /^Select 1X2 .* at / }).first().click();
      await expect(board(page, 'PRE_MATCH')).toContainText(fixture.name);
    }
    await openSlipTab(page, betKind);
    await page.getByLabel(`Wager for ${betKind === 'LIVE' ? 'LIVE' : 'PRE-MATCH'} SLIP`).fill('10');
    const boards = await (await page.request.get('/api/slip/boards')).json();
    const slipId = boards[betKind]._id;
    const placed = page.waitForResponse((response) => (
      new URL(response.url()).pathname === '/api/slip/bet'
      && response.request().method() === 'POST'
    ));
    await board(page, betKind).getByRole('button', { name: 'BET!' }).click();
    await expectResponseOk(await placed, `${betKind} placement`);
    let bet;
    await expect.poll(async () => {
      bet = await readOwnedBet(page, slipId);
      return bet?.status ?? 'MISSING';
    }, { timeout: 30000, intervals: [250, 500, 1000] }).toMatch(/^(CONFIRMED|DECLINED)$/);
    if (bet.status === 'CONFIRMED') return bet;
    expect(betKind).toBe('LIVE');
    expect(bet.declineReason).toBe('STALE_QUOTE');
    await expect.poll(async () => {
      const next = await (await page.request.get('/api/slip/boards')).json();
      return `${next.LIVE?.status}:${next.LIVE?.sourceSlipId}`;
    }, { timeout: 30000, intervals: [250, 500, 1000] }).toBe(`DRAFT:${slipId}`);
  }
  throw new Error('Cash-back acceptance could not place a current owned bet.');
};

const publishedFixtureIds = new Set();
const setAcceptanceVisibility = async (request, eventIds, visibility) => {
  const outcomes = await Promise.allSettled(eventIds.map(async (eventId) => {
    const response = await request.post('/api/backoffice/event_visibility', {
      data: { eventId, visibility },
    });
    await expectResponseOk(response, `Set ${visibility} visibility`);
    expect((await response.json()).visibility).toBe(visibility);
    await expect.poll(async () => {
      const catalogue = await request.get(`/api/event/events/${eventId}/markets`);
      await expectResponseOk(catalogue, 'GET event markets');
      const body = await catalogue.json();
      // Event keeps a full-time result public; a resulted fixture is already closed to betting.
      if (
        visibility === 'OFFLINE'
        && body.event?.eventId === eventId
        && body.event.status === 'RESULTED'
      ) return 'OFFLINE';
      return body.event?.eventId === eventId ? body.event.visibility : null;
    }, { timeout: 30000, intervals: [250, 500, 1000] }).toBe(visibility);
  }));
  expect(outcomes.filter(outcome => outcome.status === 'rejected')).toEqual([]);
};

const expectResponseOk = async (response, label) => {
  const detail = response.ok() ? '' : `: HTTP ${response.status()} ${await responseErrorMessage(response)}`;
  expect(response.ok(), `${label}${detail}`).toBeTruthy();
};

// Timed phase markers: the list reporter prints them live and a failure names its phase.
let journeyStartedAt = null;
let journeyCurrentPhase = 'setup';
const journeyPhase = (name) => {
  journeyStartedAt ??= Date.now();
  journeyCurrentPhase = name;
  const elapsed = Math.round((Date.now() - journeyStartedAt) / 1000);
  console.log(`[journey +${elapsed}s] ${name}`);
  test.info().annotations.push({ type: 'phase', description: `+${elapsed}s ${name}` });
};

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) {
    console.error(`[journey] failed during phase: ${journeyCurrentPhase}`);
  }
});

test.afterEach(async ({ request }) => {
  const eventIds = [...publishedFixtureIds];
  publishedFixtureIds.clear();
  await setAcceptanceVisibility(request, eventIds, 'OFFLINE');
});

test('production live matches, dual slips, and settlement stay coherent', async ({
  browser,
  page,
}) => {
  const username = requiredEnv('LIVE_ACCEPTANCE_USERNAME');
  const password = requiredEnv('LIVE_ACCEPTANCE_PASSWORD');
  const runId = requiredEnv('LIVE_ACCEPTANCE_RUN_ID');
  const evidenceFile = requiredEnv('LIVE_ACCEPTANCE_EVIDENCE_FILE');
  const cashBackMode = requiredEnv('CASH_BACK_ACCEPTANCE_MODE');
  expect(['compatibility', 'active']).toContain(cashBackMode);
  const cashBackEvidence = { mode: cashBackMode };
  const livePlacementEvidenceFile = path.join(
    path.dirname(evidenceFile),
    'live-placement-attempts.json',
  );
  const livePlacementAttempts = [];
  const persistLivePlacementAttempts = () => {
    fs.mkdirSync(path.dirname(livePlacementEvidenceFile), { recursive: true });
    fs.writeFileSync(
      livePlacementEvidenceFile,
      `${JSON.stringify({ runId, attempts: livePlacementAttempts }, null, 2)}\n`,
    );
  };
  const pageErrors = [];
  const apiFailures = [];
  const browserErrorAudit = await createBrowserErrorAudit(page);

  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (shouldReportApiRequestFailure(request)) {
      apiFailures.push(`${request.method()} ${pathname}`);
    }
  });

  const suffix = String(runId).slice(-10);
  const fixtures = [
    {
      home: `E2E-${suffix}-Alpha`,
      away: `E2E-${suffix}-Bravo`,
      kickoffDelaySeconds: LIVE_FIXTURE_KICKOFF_DELAY_SECONDS,
      visibility: 'OFFLINE',
      requestId: randomUUID(),
    },
    {
      home: `E2E-${suffix}-Charlie`,
      away: `E2E-${suffix}-Delta`,
      kickoffDelaySeconds: LIVE_FIXTURE_KICKOFF_DELAY_SECONDS,
      visibility: 'OFFLINE',
      requestId: randomUUID(),
    },
    {
      home: `E2E-${suffix}-Future`,
      away: `E2E-${suffix}-Reserve`,
      kickoffDelaySeconds: 30 * 60,
      visibility: 'OFFLINE',
      requestId: randomUUID(),
    },
  ];
  const publicContext = await browser.newContext({
    baseURL: process.env.E2E_BASE_URL,
  });
  const createFixture = async (fixture) => {
    const response = await publicContext.request.post('/api/backoffice/new_event', {
      data: fixture,
    });
    await expectResponseOk(response, 'Create fixture');
    const body = await response.json();
    fixture.eventId = body.event.eventId;
    fixture.name = body.event.name;
  };
  const futureFixture = fixtures[2];
  journeyPhase('create future fixture and log in');
  await createFixture(futureFixture);

  await page.goto('/login?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await page.getByLabel('Username or email').fill(username);
  const passwordInput = page.getByLabel('Password', { exact: true });
  let loginResponse;
  try {
    await passwordInput.fill(password);
    [loginResponse] = await Promise.all([
      page.waitForResponse((response) => {
        const request = response.request();
        return (
          new URL(response.url()).pathname === '/api/auth/login' &&
          request.method() === 'POST'
        );
      }),
      page.getByRole('button', { name: 'Log in', exact: true }).click(),
    ]);
  } finally {
    if (await passwordInput.isVisible().catch(() => false)) {
      await passwordInput.fill('');
    }
  }
  expect(loginResponse).toBeTruthy();
  await expectResponseOk(loginResponse, 'UI login');
  await expect(page.getByTitle('Backoffice')).toBeVisible();

  journeyPhase('public board and Backoffice');
  const publicPage = await publicContext.newPage();
  const publicEventsLoaded = publicPage.waitForResponse(
    (response) => (
      new URL(response.url()).pathname === '/api/event'
      && response.request().method() === 'GET'
    ),
  );
  await publicPage.goto('/?ui=v2&theme=dark', {
    waitUntil: 'domcontentloaded',
  });
  await publicEventsLoaded;
  await expect(
    publicPage.getByRole('article', { name: futureFixture.name }),
  ).toHaveCount(0);
  const publicBackofficeLink = publicPage.getByTitle('Backoffice');
  await expect(publicBackofficeLink).toBeVisible();
  await expect(publicBackofficeLink).toContainText('Backoffice');
  await publicBackofficeLink.click();
  await expect(publicPage).toHaveURL(/\/backoffice\?ui=v2&theme=dark$/);
  await expect(publicPage.getByRole('heading', { name: 'Backoffice' })).toBeVisible();
  await expect(publicPage.getByText('Create new event')).toBeVisible();
  await expect(
    publicPage.getByRole('heading', { name: futureFixture.name }),
  ).toBeVisible();
  await publicPage.close();

  journeyPhase('tennis fixture');
  const tennisMode = execFileSync('bash', ['-c',
    'source ./infra/oci/scripts/lib.sh && oci_tennis_creation_source_flag "$1"',
    'tennis-acceptance', requiredEnv('SOURCE_SHA')], { encoding: 'utf8' }).trim();
  expect(['true', 'false']).toContain(tennisMode);
  let tennisJourney;
  if (tennisMode === 'true') {
    const tennis = { sport: 'TENNIS', home: `E2E-${suffix}-Ace`, away: `E2E-${suffix}-Volley`,
      kickoffDelaySeconds: 45, visibility: 'OFFLINE', requestId: randomUUID() };
    await createFixture(tennis);
    await page.goto(`/?ui=v2&theme=dark&acceptanceEventIds=${tennis.eventId}`, {
      waitUntil: 'domcontentloaded',
    });
    publishedFixtureIds.add(tennis.eventId);
    await setAcceptanceVisibility(publicContext.request, [tennis.eventId], 'ONLINE');
    tennisJourney = await startTennisJourney(page, tennis);
  }

  journeyPhase('create and publish football fixtures');
  for (const fixture of fixtures.slice(0, 2)) {
    await createFixture(fixture);
  }
  const idempotentVisibility = await publicContext.request.post(
    '/api/backoffice/event_visibility',
    {
      data: {
        eventId: fixtures[0].eventId,
        visibility: 'OFFLINE',
      },
    },
  );
  await expectResponseOk(idempotentVisibility, 'Idempotent visibility');
  expect((await idempotentVisibility.json()).visibility).toBe('OFFLINE');

  const acceptanceEventIds = fixtures
    .map((fixture) => fixture.eventId)
    .join(',');
  const acceptanceQuery = `acceptanceEventIds=${acceptanceEventIds}`;
  await expect.poll(async () => {
    const events = await (
      await page.request.get(`/api/event?${acceptanceQuery}`)
    ).json();
    return fixtures.every((fixture) => events.some((event) => (
      event.eventId === fixture.eventId
      && event.visibility === 'OFFLINE'
    )));
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000],
  }).toBe(true);

  const publicBackoffice = await publicContext.request.get('/api/backoffice');
  expect(publicBackoffice.status()).toBe(200);
  const publicBackofficeBody = await publicBackoffice.json();
  expect(Array.isArray(publicBackofficeBody)).toBe(true);
  for (const fixture of fixtures) {
    expect(publicBackofficeBody).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventId: fixture.eventId,
          name: fixture.name,
          visibility: 'OFFLINE',
        }),
      ]),
    );
  }

  // Navigate before publication so the previous document cannot start and abort fixture catalog reads.
  await page.goto(
    `/?ui=v2&theme=dark&acceptanceEventIds=${acceptanceEventIds}`,
    { waitUntil: 'domcontentloaded' },
  );
  // Exercise ordinary admission; administrator preview is not permission to bet offline.
  for (const fixture of fixtures) publishedFixtureIds.add(fixture.eventId);
  await setAcceptanceVisibility(publicContext.request, fixtures.map(fixture => fixture.eventId), 'ONLINE');
  await page.evaluate((eventIds) => {
    const snapshots = [];
    const source = new EventSource(
      `/api/event/stream?acceptanceEventIds=${encodeURIComponent(eventIds)}`,
    );
    source.addEventListener('snapshot', (message) => {
      snapshots.push(JSON.parse(message.data));
    });
    window.__liveAcceptance = { snapshots, source };
  }, acceptanceEventIds);
  await expect.poll(
    () => page.evaluate(() => Boolean(window.__liveAcceptance)),
  ).toBe(true);
  for (const fixture of fixtures) {
    await expect(
      page.getByRole('article', { name: fixture.name }),
    ).toBeVisible({ timeout: 30000 });
  }
  for (const fixture of fixtures.slice(0, 2)) {
    const article = page.getByRole('article', { name: fixture.name });
    await expect(article.locator('.event-market-card')).toHaveCount(
      COUNTDOWN_MARKETS.length,
    );
    for (const { label } of COUNTDOWN_MARKETS) {
      const marketCard = article.locator('.event-market-card').filter({
        hasText: label,
      });
      await expect(marketCard).toBeVisible();
      await expect(marketCard.getByRole('button').first()).toBeEnabled();
    }
  }

  const futureArticle = page.getByRole('article', { name: futureFixture.name });
  await expect(futureArticle.getByText('1X2', { exact: true })).toBeVisible();
  journeyPhase('admission policy and pre-match board');
  // Use the saved admission policy as the oracle, not the browser's visibility projection.
  const policyResponse = await publicContext.request.get('/api/backoffice/risk-centre');
  expect(policyResponse.status()).toBe(200);
  const policy = await policyResponse.json();
  expect(policy.readiness.transactions).toBe('READY');
  expect(policy.revision).toBeGreaterThan(0);
  expect(policy.builtinMarkets).toContainEqual(expect.objectContaining({ id: 'PRE_MATCH:CS', sport: 'FOOTBALL' }));
  expect(Array.isArray(policy.rules)).toBe(true);
  const blocked = policy.rules.some(rule => rule.enabled === true && rule.type === 'DENY'
    && rule.scope.marketTypes?.includes('PRE_MATCH:CS'));
  const eventsResponse = await publicContext.request.get('/api/event');
  expect(eventsResponse.status()).toBe(200);
  const offered = (await eventsResponse.json()).find(event => event.eventId === futureFixture.eventId);
  expect(offered).toMatchObject({ name: futureFixture.name, visibility: 'ONLINE' });
  expect(offered.sport ?? 'FOOTBALL').toBe('FOOTBALL');
  const score = offered.products.find(product => product.type === 'CS');
  expect(score).toMatchObject({ name: 'Correct Score' });
  expect(Array.isArray(score.odds)).toBe(true);
  expect(score.odds.length).toBeGreaterThan(0);
  const scoreBlock = futureArticle.locator('.product-block--cs');
  if (blocked) {
    await expect(futureArticle.locator('.event-card__product-deck').filter({
      has: page.getByRole('button', { name: /^Select 1X2 .* at / }).and(page.locator('button:enabled')),
      hasNot: page.locator('.product-block--cs'),
    })).toBeVisible();
  } else {
    await expect(scoreBlock.getByRole('heading', { name: 'Correct Score', exact: true })).toBeVisible();
    await expect(scoreBlock.getByRole('button')).toHaveCount(score.odds.length);
    await expect(scoreBlock.getByRole('button').first()).toBeEnabled();
  }
  await futureArticle.getByRole('button', { name: /^Select 1X2 .* at / }).first().click();

  const preMatchBoard = board(page, 'PRE_MATCH');
  await expect(preMatchBoard).toContainText(futureFixture.name);
  await openSlipTab(page, 'PRE_MATCH');
  await page.getByLabel('Wager for PRE-MATCH SLIP').fill('10');

  journeyPhase('pre-kickoff LIVE placement');
  const liveBoard = board(page, 'LIVE');
  for (const fixture of fixtures.slice(0, 2)) {
    await selectLiveMarket({
      fixture,
      marketType: PRE_KICKOFF_PLACEMENT_MARKET_TYPE,
      page,
    });
  }
  await expect(liveBoard.locator('.slip-row-card')).toHaveCount(
    EXPECTED_PRE_KICKOFF_LIVE_ROWS,
    { timeout: 15000 },
  );
  await expect(liveBoard).toContainText(fixtures[0].name);
  await expect(liveBoard).toContainText(fixtures[1].name);
  await expect(preMatchBoard).toContainText(futureFixture.name);

  await expect.poll(async () => {
    const events = await (
      await page.request.get(`/api/event?${acceptanceQuery}`)
    ).json();
    return fixtures.slice(0, 2).every((fixture) => (
      events.some((event) => (
        event.eventId === fixture.eventId
        && event.live?.phase === 'PRE_MATCH'
      ))
    ));
  }, {
    timeout: 10000,
    intervals: [250, 500, 1000],
  }).toBe(true);

  const preKickoffSelectedBoards = await (
    await page.request.get('/api/slip/boards')
  ).json();
  const preKickoffLiveSlipId = preKickoffSelectedBoards.LIVE._id;
  expect(preKickoffSelectedBoards.LIVE.rows).toHaveLength(
    EXPECTED_PRE_KICKOFF_LIVE_ROWS,
  );
  expect(
    preKickoffSelectedBoards.LIVE.rows.every(
      (row) => row.marketType === PRE_KICKOFF_PLACEMENT_MARKET_TYPE,
    ),
  ).toBe(true);

  await openSlipTab(page, 'LIVE');
  await page.getByLabel('Wager for LIVE SLIP').fill('5');
  const preKickoffPlacementResponsePromise = page.waitForResponse((response) => (
    new URL(response.url()).pathname === '/api/slip/bet'
    && response.request().method() === 'POST'
  ));
  await liveBoard.getByRole('button', { name: 'BET!' }).click();
  const preKickoffPlacementResponse = await preKickoffPlacementResponsePromise;
  await expectResponseOk(preKickoffPlacementResponse, 'Pre-kickoff LIVE placement');

  await expect.poll(async () => {
    const bets = await (await page.request.get('/api/bet')).json();
    return findBySlipId(bets, preKickoffLiveSlipId)?.status;
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000],
  }).toMatch(/^(CONFIRMED|WIN|LOSS|VOID)$/);

  const preKickoffPlacedBets = await (
    await page.request.get('/api/bet')
  ).json();
  const preKickoffLiveBetAtPlacement = findBySlipId(
    preKickoffPlacedBets,
    preKickoffLiveSlipId,
  );
  expect(preKickoffLiveBetAtPlacement).toBeDefined();
  expect(preKickoffLiveBetAtPlacement.status).not.toBe('DECLINED');
  expect(preKickoffLiveBetAtPlacement.betKind).toBe('LIVE');
  expect(preKickoffLiveBetAtPlacement.rows).toHaveLength(
    EXPECTED_PRE_KICKOFF_LIVE_ROWS,
  );
  expect(
    preKickoffLiveBetAtPlacement.rows
      .map((row) => row.eventId)
      .sort(),
  ).toEqual(
    fixtures.slice(0, 2).map((fixture) => fixture.eventId).sort(),
  );
  expect(
    preKickoffLiveBetAtPlacement.rows.every(
      (row) => row.marketType === PRE_KICKOFF_PLACEMENT_MARKET_TYPE,
    ),
  ).toBe(true);
  await expect(liveBoard.locator('.slip-row-card')).toHaveCount(0, {
    timeout: 30000,
  });

  journeyPhase('kickoff and Live now');
  await expect(page.getByRole('heading', { name: 'Live now' })).toBeVisible({
    timeout: 100000,
  });
  for (const fixture of fixtures.slice(0, 2)) {
    const article = page.getByRole('article', { name: fixture.name });
    await expect(article).toBeVisible({ timeout: 100000 });
    await expect.poll(
      () => article.locator('.event-market-card').count(),
      { timeout: 100000 },
    ).toBeGreaterThan(0);
    expect(await article.locator('.event-market-card').count())
      .toBeLessThanOrEqual(6);
    await expect(
      article.locator(`[data-market-type="${SETTLEMENT_MARKET_TYPE}"]`),
    ).toBeVisible();
    for (const { label } of COUNTDOWN_MARKETS) {
      await expect(article.getByText(label, { exact: true })).toHaveCount(0);
    }
  }

  const articleLabels = await page.getByRole('article').evaluateAll(
    (articles) => articles.map((article) => article.getAttribute('aria-label')),
  );
  expect(articleLabels.indexOf(fixtures[0].name)).toBeLessThan(
    articleLabels.indexOf(futureFixture.name),
  );
  expect(articleLabels.indexOf(fixtures[1].name)).toBeLessThan(
    articleLabels.indexOf(futureFixture.name),
  );

  await selectLiveMarket({
    fixture: fixtures[0],
    marketType: SETTLEMENT_MARKET_TYPE,
    page,
  });

  const selectedBoards = await (
    await page.request.get('/api/slip/boards')
  ).json();
  expect(selectedBoards.LIVE.rows).toHaveLength(
    EXPECTED_LIVE_SETTLEMENT_ROWS,
  );

  await expect(liveBoard.locator('.slip-row-card')).toHaveCount(
    EXPECTED_LIVE_SETTLEMENT_ROWS,
    { timeout: 15000 },
  );
  await expect(liveBoard).toContainText(fixtures[0].name);
  await expect(preMatchBoard).toContainText(futureFixture.name);

  await openSlipTab(page, 'LIVE');
  await liveBoard.getByRole('button', { name: 'CLEAN' }).click();
  await expect(liveBoard.locator('.slip-row-card')).toHaveCount(0);
  const declinedLiveSlipIds = [];
  let liveSlipId;
  let acceptedLiveBet;
  let acceptedLiveQuote;

  journeyPhase('in-play LIVE placement');
  // A single moving event clock keeps this in-play acceptance deterministic.
  // The separate pre-kickoff placement above covers the multi-event slip.
  for (
    let placementAttempt = 1;
    placementAttempt <= MAX_LIVE_PLACEMENT_ATTEMPTS;
    placementAttempt += 1
  ) {
    const selectedLiveQuote = await selectLiveMarket({
      fixture: fixtures[0],
      marketType: SETTLEMENT_MARKET_TYPE,
      page,
    });
    await expect(liveBoard.locator('.slip-row-card')).toHaveCount(
      EXPECTED_LIVE_SETTLEMENT_ROWS,
      { timeout: 10000 },
    );

    await openSlipTab(page, 'LIVE');
    await page.getByLabel('Wager for LIVE SLIP').fill('5');
    const boardsBeforeLiveSubmit = await (
      await page.request.get('/api/slip/boards')
    ).json();
    liveSlipId = boardsBeforeLiveSubmit.LIVE._id;

    const placementResponsePromise = page.waitForResponse((response) => (
      new URL(response.url()).pathname === '/api/slip/bet'
      && response.request().method() === 'POST'
    ));
    await liveBoard.getByRole('button', { name: 'BET!' }).click();
    const placementResponse = await placementResponsePromise;
    await expectResponseOk(placementResponse, 'In-play LIVE placement');

    await expect.poll(async () => {
      const bets = await (await page.request.get('/api/bet')).json();
      return findBySlipId(bets, liveSlipId)?.status;
    }, {
      timeout: 30000,
      intervals: [500, 1000, 2000],
    }).toMatch(/^(CONFIRMED|WIN|LOSS|VOID|DECLINED)$/);

    const submittedBets = await (await page.request.get('/api/bet')).json();
    const submittedLiveBet = findBySlipId(submittedBets, liveSlipId);
    expect(submittedLiveBet).toBeDefined();
    livePlacementAttempts.push({
      placementAttempt,
      slipId: liveSlipId,
      selectedQuote: {
        eventId: selectedLiveQuote.eventId,
        marketId: selectedLiveQuote.marketId,
        marketVersion: selectedLiveQuote.marketVersion,
        quoteVersion: selectedLiveQuote.quoteVersion,
        quoteValidUntil: selectedLiveQuote.quoteValidUntil,
        selectionId: selectedLiveQuote.selectionId,
        oddsValue: selectedLiveQuote.oddsValue,
      },
      submittedAt: submittedLiveBet.timestamp,
      status: submittedLiveBet.status,
      declineReason: submittedLiveBet.declineReason,
      rows: submittedLiveBet.rows.map((row) => ({
        rowId: row.id,
        marketId: row.marketId,
        marketVersion: row.marketVersion,
        quoteVersion: row.quoteVersion,
        quoteValidUntil: row.quoteValidUntil,
        selectionId: row.selectionId,
        oddsValue: row.oddsValue,
        declineReason: row.declineReason,
        currentOdds: row.currentOdds,
      })),
    });
    persistLivePlacementAttempts();

    if (submittedLiveBet.status !== 'DECLINED') {
      acceptedLiveBet = submittedLiveBet;
      acceptedLiveQuote = selectedLiveQuote;
      break;
    }

    expect(submittedLiveBet.declineReason).toBe('STALE_QUOTE');
    expect(
      submittedLiveBet.rows.some((row) => row.declineReason === 'STALE_QUOTE'),
    ).toBe(true);
    declinedLiveSlipIds.push(liveSlipId);

    await expect.poll(async () => {
      const boards = await (await page.request.get('/api/slip/boards')).json();
      const restoredLiveBoard = boards.LIVE;
      return restoredLiveBoard
        ? `${restoredLiveBoard.status}:${restoredLiveBoard.sourceSlipId}`
        : 'missing';
    }, {
      timeout: 30000,
      intervals: [500, 1000, 2000],
    }).toBe(`DRAFT:${liveSlipId}`);
  }

  expect(acceptedLiveBet).toBeDefined();
  expect(acceptedLiveQuote).toBeDefined();
  expect(liveSlipId).toBeDefined();

  journeyPhase('LIVE cash back');
  if (cashBackMode === 'active') {
    const cashBackPage = await page.context().newPage();
    const fullLiveBet = await placeAdditionalAcceptanceBet(
      cashBackPage, fixtures[1], 'LIVE',
    );
    const fullLive = await acceptCashBack(
      cashBackPage, fullLiveBet.slipId, { mode: 'FULL' },
    );
    expect(fullLive.receipt.financial.remainingStakeMinor).toBe(0);
    const closed = await readOwnedBet(cashBackPage, fullLiveBet.slipId);
    expect(closed.status).toBe('CASH_BACK');
    cashBackEvidence.liveFull = {
      slipId: fullLiveBet.slipId, operation: fullLive,
      immutableState: closedBetState(closed),
    };
    await cashBackPage.close();
  }

  journeyPhase('wait for both football matches to finish (natural full match, up to 13 min)');
  await openSlipTab(page, 'PRE_MATCH');
  await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toHaveValue('10');
  await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toBeEnabled();
  await expect(preMatchBoard.getByRole('button', { name: 'BET!' })).toBeEnabled();

  await expect.poll(async () => {
    const events = await (await page.request.get('/api/backoffice')).json();
    return fixtures.slice(0, 2).every((fixture) => (
      events.some((event) => (
        event.eventId === fixture.eventId
        && event.status === 'RESULTED'
        && Number.isInteger(event.homeResult)
        && Number.isInteger(event.awayResult)
      ))
    ));
  }, {
    timeout: 13 * 60 * 1000,
    intervals: [5000],
  }).toBe(true);

  const backofficeEvents = await (
    await page.request.get('/api/backoffice')
  ).json();
  // Settlement and browser SSE delivery complete independently.
  await expect.poll(() => page.evaluate((fixtureIds) => (
    fixtureIds.flatMap((eventId, fixtureIndex) => {
      const fullTimeObserved = window.__liveAcceptance.snapshots.some(
        (snapshot) => (
          snapshot.eventId === eventId && snapshot.live.phase === 'FULL_TIME'
        ),
      );
      return fullTimeObserved
        ? []
        : [`Fixture ${fixtureIndex + 1}: missing required SSE phase FULL_TIME`];
    })
  ), fixtures.slice(0, 2).map((fixture) => fixture.eventId)), {
    timeout: 30000,
    intervals: [500, 1000, 2000],
  }).toEqual([]);

  const snapshots = await page.evaluate(
    () => window.__liveAcceptance.snapshots,
  );
  expect(JSON.stringify(snapshots)).not.toContain('liveSeed');
  expect(JSON.stringify(snapshots)).not.toContain('"seed"');

  const eventEvidence = fixtures.slice(0, 2).map((fixture, fixtureIndex) => {
    const eventSnapshots = snapshots.filter(
      (snapshot) => snapshot.eventId === fixture.eventId,
    );
    const sequences = eventSnapshots.map((snapshot) => snapshot.live.sequence);
    expect(sequences.length).toBeGreaterThan(5);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect([...sequences].sort((left, right) => left - right)).toEqual(sequences);

    const phases = new Set(
      eventSnapshots.map((snapshot) => snapshot.live.phase),
    );
    for (const phase of [
      'FIRST_HALF',
      'FIRST_HALF_STOPPAGE',
      'HALF_TIME',
      'SECOND_HALF',
      'SECOND_HALF_STOPPAGE',
      'FULL_TIME',
    ]) {
      expect(
        phases.has(phase),
        `Fixture ${fixtureIndex + 1}: missing required SSE phase ${phase}`,
      ).toBe(true);
    }

    const incidents = new Map();
    for (const snapshot of eventSnapshots) {
      for (const incident of snapshot.live.incidentHistory ?? []) {
        incidents.set(incident.id, incident);
      }
    }
    const incidentTypes = new Set(
      [...incidents.values()].map((incident) => incident.type),
    );
    for (const incidentType of STRUCTURAL_INCIDENTS) {
      expect(incidentTypes.has(incidentType)).toBe(true);
    }

    const kickoffSnapshot = eventSnapshots.find(
      (snapshot) => snapshot.live.phase === 'FIRST_HALF',
    );
    expect(kickoffSnapshot).toBeDefined();
    const kickoffActionableMarkets = kickoffSnapshot.live.currentMarkets.filter(
      (market) => ['OPEN', 'SUSPENDED'].includes(market.status),
    );
    expect(kickoffActionableMarkets.length).toBeLessThanOrEqual(6);
    expect(
      kickoffActionableMarkets.some(
        (market) => market.marketType === SETTLEMENT_MARKET_TYPE,
      ),
    ).toBe(true);
    for (const snapshot of eventSnapshots) {
      expect(
        snapshot.live.currentMarkets.filter(
          (market) => ['OPEN', 'SUSPENDED'].includes(market.status),
        ).length,
      ).toBeLessThanOrEqual(6);
    }
    const eventMarketTypes = new Set(eventSnapshots.flatMap(
      (snapshot) => snapshot.live.currentMarkets.map(
        (market) => market.marketType,
      ),
    ));
    for (const marketType of REQUIRED_PER_EVENT_MARKETS) {
      expect(eventMarketTypes.has(marketType)).toBe(true);
    }
    expect(
      ROTATING_LIVE_MARKETS.filter(
        ({ marketType }) => eventMarketTypes.has(marketType),
      ).length,
    ).toBeGreaterThanOrEqual(6);

    const finalSnapshot = [...eventSnapshots].reverse().find(
      (snapshot) => snapshot.live.phase === 'FULL_TIME',
    );
    expect(finalSnapshot).toBeDefined();
    expect(
      finalSnapshot.live.currentMarkets.every(
        (market) => market.status !== 'OPEN',
      ),
    ).toBe(true);

    const goals = { HOME: 0, AWAY: 0 };
    for (const incident of incidents.values()) {
      if (incident.type === 'GOAL') {
        goals[incident.side] += 1;
      }
    }
    expect(finalSnapshot.live.homeScore).toBe(goals.HOME);
    expect(finalSnapshot.live.awayScore).toBe(goals.AWAY);
    const secondHalfScoreMarket = finalSnapshot.live.currentMarkets.find(
      (market) => market.marketType === SETTLEMENT_MARKET_TYPE,
    );
    const halfTimeSnapshot = eventSnapshots.find(
      (snapshot) => snapshot.live.phase === 'HALF_TIME',
    );
    expect(secondHalfScoreMarket).toBeDefined();
    expect(halfTimeSnapshot).toBeDefined();
    expect(secondHalfScoreMarket.status).toBe('SETTLED');
    expect(secondHalfScoreMarket.selections).toHaveLength(10);
    expect(
      secondHalfScoreMarket.selections.map((selection) => selection.label),
    ).toEqual([
      '0 - 0',
      '1 - 0',
      '0 - 1',
      '1 - 1',
      '2 - 0',
      '0 - 2',
      '2 - 1',
      '1 - 2',
      '2 - 2',
      'Other',
    ]);
    expect(finalSnapshot.live.homeScore).toBeGreaterThanOrEqual(
      halfTimeSnapshot.live.homeScore,
    );
    expect(finalSnapshot.live.awayScore).toBeGreaterThanOrEqual(
      halfTimeSnapshot.live.awayScore,
    );
    const secondHalfHomeScore = (
      finalSnapshot.live.homeScore - halfTimeSnapshot.live.homeScore
    );
    const secondHalfAwayScore = (
      finalSnapshot.live.awayScore - halfTimeSnapshot.live.awayScore
    );
    const secondHalfScoreLabel = `${secondHalfHomeScore} - ${secondHalfAwayScore}`;
    const secondHalfScoreWinningSelection = (
      secondHalfScoreMarket.selections.find(
        (selection) => selection.label === secondHalfScoreLabel,
      )
      ?? secondHalfScoreMarket.selections.find(
        (selection) => selection.label === 'Other',
      )
    )?.selectionId;
    expect(secondHalfScoreWinningSelection).toBeDefined();

    const resultedEvent = backofficeEvents.find(
      (event) => event.eventId === fixture.eventId,
    );
    expect(resultedEvent.homeResult).toBe(finalSnapshot.live.homeScore);
    expect(resultedEvent.awayResult).toBe(finalSnapshot.live.awayScore);

    return {
      eventId: fixture.eventId,
      finalSequence: finalSnapshot.live.sequence,
      homeScore: finalSnapshot.live.homeScore,
      awayScore: finalSnapshot.live.awayScore,
      halfTimeHomeScore: halfTimeSnapshot.live.homeScore,
      halfTimeAwayScore: halfTimeSnapshot.live.awayScore,
      secondHalfScoreWinningSelection,
      incidentTypes: [...incidentTypes].sort(),
      marketTypes: [...new Set(eventSnapshots.flatMap(
        (snapshot) => snapshot.live.currentMarkets.map(
          (market) => market.marketType,
        ),
      ))].sort(),
    };
  });
  const observedIncidentTypes = new Set(
    eventEvidence.flatMap(({ incidentTypes }) => incidentTypes),
  );
  const observedMarketTypes = new Set(
    eventEvidence.flatMap(({ marketTypes }) => marketTypes),
  );
  expect(observedIncidentTypes.has('THROW_IN')).toBe(true);
  expect(observedIncidentTypes.has('GOAL_KICK')).toBe(true);
  expect([...observedMarketTypes].sort()).toEqual(
    [...ALL_LIVE_MARKET_TYPES].sort(),
  );

  journeyPhase('LIVE settlement');
  const liveEventEvidence = eventEvidence.find(
    ({ eventId }) => eventId === fixtures[0].eventId,
  );
  expect(liveEventEvidence).toBeDefined();
  const expectedLiveBetStatus = (
    acceptedLiveQuote.selectionId
      === liveEventEvidence.secondHalfScoreWinningSelection
  ) ? 'WIN' : 'LOSS';
  await expect.poll(async () => {
    const bets = await (await page.request.get('/api/bet')).json();
    const bet = findBySlipId(bets, liveSlipId);
    const row = bet?.rows?.[0];
    return {
      betStatus: bet?.status,
      rowStatus: row?.status,
      winningSelection: row?.winningSelection,
      settlementReason: row?.settlementReason,
      settlementSequence: row?.settlementSequence,
    };
  }, {
    timeout: 60000,
    intervals: [500, 1000, 2000],
  }).toEqual({
    betStatus: expectedLiveBetStatus,
    rowStatus: expectedLiveBetStatus,
    winningSelection: liveEventEvidence.secondHalfScoreWinningSelection,
    settlementReason: SETTLEMENT_REASON,
    settlementSequence: liveEventEvidence.finalSequence,
  });

  const settledBets = await (await page.request.get('/api/bet')).json();
  const preKickoffLiveBet = findBySlipId(
    settledBets,
    preKickoffLiveSlipId,
  );
  expect(preKickoffLiveBet).toBeDefined();
  expect(TERMINAL_BET_STATUSES).toContain(preKickoffLiveBet.status);
  expect(preKickoffLiveBet.betKind).toBe('LIVE');
  expect(preKickoffLiveBet.rows).toHaveLength(
    EXPECTED_PRE_KICKOFF_LIVE_ROWS,
  );
  expect(
    preKickoffLiveBet.rows.map((row) => row.eventId).sort(),
  ).toEqual(
    fixtures.slice(0, 2).map((fixture) => fixture.eventId).sort(),
  );
  expect(
    preKickoffLiveBet.rows.every((row) => (
      row.betKind === 'LIVE'
      && row.marketType === PRE_KICKOFF_PLACEMENT_MARKET_TYPE
      && row.status !== 'NOT_SETTLED'
    )),
  ).toBe(true);

  const liveBet = findBySlipId(settledBets, liveSlipId);
  expect(liveBet).toBeDefined();
  expect(liveBet.status).toBe(expectedLiveBetStatus);
  expect(liveBet.betKind).toBe('LIVE');
  expect(liveBet.rows).toHaveLength(EXPECTED_LIVE_SETTLEMENT_ROWS);
  const liveRow = liveBet.rows[0];
  expect(liveRow.eventId).toBe(fixtures[0].eventId);
  expect(liveRow.betKind).toBe('LIVE');
  expect(liveRow.marketId).toBe(acceptedLiveQuote.marketId);
  expect(liveRow.marketType).toBe(SETTLEMENT_MARKET_TYPE);
  expect(liveRow.marketVersion).toBe(acceptedLiveQuote.marketVersion);
  expect(liveRow.quoteVersion).toBe(acceptedLiveQuote.quoteVersion);
  expect(liveRow.selectionId).toBe(acceptedLiveQuote.selectionId);
  expect(liveRow.status).toBe(expectedLiveBetStatus);
  expect(liveRow.winningSelection).toBe(
    liveEventEvidence.secondHalfScoreWinningSelection,
  );
  expect(liveRow.settlementReason).toBe(SETTLEMENT_REASON);
  expect(liveRow.settlementSequence).toBe(liveEventEvidence.finalSequence);

  journeyPhase('pre-match placement, settlement and cash back');
  const boardsBeforePreMatchSubmit = await (
    await page.request.get('/api/slip/boards')
  ).json();
  const preMatchSlipId = boardsBeforePreMatchSubmit.PRE_MATCH._id;
  await openSlipTab(page, 'PRE_MATCH');
  await preMatchBoard.getByRole('button', { name: 'BET!' }).click();
  await expect.poll(async () => {
    const bets = await (await page.request.get('/api/bet')).json();
    return findBySlipId(bets, preMatchSlipId)?.status;
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000],
  }).toBe('CONFIRMED');

  if (cashBackMode === 'compatibility') {
    const response = await page.request.post(
      `/api/bet/${preMatchSlipId}/cash-back/quote`,
      { data: { action: 'QUOTE', clientOperationId: randomUUID(), portion: { mode: 'FULL' } } },
    );
    expect(response.status()).toBe(503);
    const unavailable = await response.json();
    expect(unavailable.errors[0].code).toBe('AUTHORITY_UNAVAILABLE');
    expect(unavailable.operationId).toBeUndefined();
    const history = await page.request.get(`/api/bet/${preMatchSlipId}/cash-back/history`);
    await expectResponseOk(history, 'GET cash-back history');
    expect((await history.json()).items).toEqual([]);
    cashBackEvidence.compatibility = {
      newAdmissionRefused: true, historyReadable: true, noPendingIdentifier: true,
    };
  } else {
    const firstPartial = await acceptCashBack(
      page, preMatchSlipId, { mode: 'PARTIAL', stakeMinor: 1 },
    );
    const secondPartial = await acceptCashBack(
      page, preMatchSlipId, { mode: 'PARTIAL', stakeMinor: 1 },
    );
    expect(secondPartial.receipt.financial.originalStakeMinor).toBe(1000);
    expect(secondPartial.receipt.financial.remainingStakeMinor).toBe(998);
    expect(secondPartial.receipt.financial.cumulativeClosedStakeMinor).toBe(2);
    expect(secondPartial.receipt.financial.revision).toBeGreaterThan(
      firstPartial.receipt.financial.revision,
    );
    const cashBackPage = await page.context().newPage();
    const fullBet = await placeAdditionalAcceptanceBet(cashBackPage, futureFixture, 'PRE_MATCH');
    const full = await acceptFullCashBackThroughUI(cashBackPage, fullBet.slipId);
    cashBackEvidence.preMatchFull = {
      slipId: fullBet.slipId, operation: full, confirmedThroughUI: true,
      immutableState: closedBetState(await readOwnedBet(cashBackPage, fullBet.slipId)),
    };
    await cashBackPage.close();

    const recoveryPage = await page.context().newPage();
    const recoveryBet = await placeAdditionalAcceptanceBet(
      recoveryPage, futureFixture, 'PRE_MATCH',
    );
    const recoverySlipId = recoveryBet.slipId;
    const recoveryQuote = await requestCashBackQuote(recoveryPage, recoverySlipId, { mode: 'FULL' });
    expect(recoveryQuote.state).toBe('QUOTED');
    const confirm = {
      action: 'CONFIRM', clientOperationId: recoveryQuote.clientOperationId,
      quoteId: recoveryQuote.quote.quoteId,
    };
    const interruption = await withStoppedResulting(async () => {
      const response = await recoveryPage.request.post(`/api/bet/${recoverySlipId}/cash-back/accept`, {
        data: confirm,
      });
      expect(response.status()).toBe(202);
      const pending = await response.json();
      expect(pending.state).toBe('CONFIRM_PENDING');
      expect(pending.operationId).toBe(recoveryQuote.operationId);
      fs.writeFileSync(path.join(path.dirname(evidenceFile), 'cash-back-pending.json'),
        `${JSON.stringify({ runId, slipId: recoverySlipId, operationId: pending.operationId,
          clientOperationId: pending.clientOperationId, quoteId: confirm.quoteId,
          state: pending.state })}\n`, { mode: 0o600 });
      return { pendingObservedWithZeroWorkers: true, operationId: pending.operationId };
    }, path.dirname(evidenceFile));
    const recovered = await waitForCashBackState(
      recoveryPage, recoverySlipId, recoveryQuote.operationId, ['ACCEPTED', 'REJECTED'],
    );
    const accepted = recovered.state === 'ACCEPTED';
    if (!accepted) expect(recovered.receipt.reason).toBe('QUOTE_EXPIRED');
    expect(recovered.receipt.financial.originalStakeMinor).toBe(1000);
    expect(recovered.receipt.financial.remainingStakeMinor).toBe(accepted ? 0 : 1000);
    expect(recovered.receipt.financial.cumulativeClosedStakeMinor).toBe(accepted ? 1000 : 0);
    const replay = await recoveryPage.request.post(`/api/bet/${recoverySlipId}/cash-back/accept`, {
      data: confirm,
    });
    expect(replay.status()).toBe(200);
    expect((await replay.json()).receipt).toEqual(recovered.receipt);
    const drained = await waitForCashBackDrain(recoverySlipId, recovered);
    const history = await page.request.get(`/api/bet/${preMatchSlipId}/cash-back/history`);
    expect((await history.json()).items).toHaveLength(2);
    cashBackEvidence.partial = { slipId: preMatchSlipId, operations: [firstPartial, secondPartial] };
    cashBackEvidence.recovery = {
      slipId: recoverySlipId, interruption, operation: recovered, drained,
      sameIdentityReplay: true,
      immutableState: accepted
        ? closedBetState(await readOwnedBet(recoveryPage, recoverySlipId)) : null,
    };
    await recoveryPage.close();
  }

  journeyPhase('manual result and My Bets');
  const manualResult = await publicContext.request.post('/api/backoffice/result', {
    data: {
      eventId: futureFixture.eventId,
      homeResult: 1,
      awayResult: 0,
    },
  });
  await expectResponseOk(manualResult, 'Manual result');
  await publicContext.close();
  await expect.poll(async () => {
    const bets = await (await page.request.get('/api/bet')).json();
    return findBySlipId(bets, preMatchSlipId)?.status;
  }, {
    timeout: 30000,
    intervals: [500, 1000, 2000],
  }).toBe('WIN');

  if (cashBackMode === 'active') {
    const partialSettled = await readOwnedBet(page, preMatchSlipId);
    expect(partialSettled.wager).toBe(10);
    expect(partialSettled.cashBackFinancial.status).toBe('WIN');
    expect(partialSettled.cashBackFinancial.remainingStakeMinor).toBe(998);
    expect(partialSettled.cashBackFinancial.cumulativeClosedStakeMinor).toBe(2);
    for (const full of [cashBackEvidence.liveFull, cashBackEvidence.preMatchFull]) {
      expect(closedBetState(await readOwnedBet(page, full.slipId))).toEqual(full.immutableState);
      const history = await page.request.get(`/api/bet/${full.slipId}/cash-back/history`);
      const receipts = (await history.json()).items;
      expect(receipts).toHaveLength(1);
      expect(receipts[0]).toEqual(full.operation.receipt);
    }
    const recoveryBet = await readOwnedBet(page, cashBackEvidence.recovery.slipId);
    if (cashBackEvidence.recovery.operation.state === 'ACCEPTED') {
      expect(closedBetState(recoveryBet)).toEqual(cashBackEvidence.recovery.immutableState);
    } else {
      await expect.poll(async () => (
        (await readOwnedBet(page, cashBackEvidence.recovery.slipId))?.status
      ), { timeout: 30000, intervals: [250, 500, 1000] }).toBe('WIN');
    }
    cashBackEvidence.partial.settlement = partialSettled.cashBackFinancial;
    cashBackEvidence.fullImmutableAfterResults = true;
  }

  await page.getByTitle('My bets').click();
  const myBetsEventTime = {
    accumulator: await assertCollapsedEventTime(page, preKickoffLiveBet),
    single: await assertCollapsedEventTime(page, liveBet),
  };
  const preKickoffLiveHistory = betCard(page, preKickoffLiveSlipId);
  await preKickoffLiveHistory.getByRole('button', { name: /^Bet details/ }).click();
  await expect(preKickoffLiveHistory).toContainText('Live');
  await expect(preKickoffLiveHistory).toContainText('Kickoff Team');
  await expect(preKickoffLiveHistory).toContainText(fixtures[0].name);
  await expect(preKickoffLiveHistory).toContainText(fixtures[1].name);
  await expect(preKickoffLiveHistory).toContainText(preKickoffLiveBet.status);
  const inPlayLiveHistory = betCard(page, liveSlipId);
  await expect(inPlayLiveHistory).toContainText('Live');
  await expect(inPlayLiveHistory).toContainText('Second Half Score');
  await expect(inPlayLiveHistory).toContainText(fixtures[0].name);
  await expect(inPlayLiveHistory).toContainText(liveBet.status);
  const preMatchHistory = betCard(page, preMatchSlipId);
  await expect(preMatchHistory).toContainText('Pre-match');
  await expect(preMatchHistory).toContainText('WIN');
  if (cashBackMode === 'active') await expect(preMatchHistory).toContainText('PARTIAL CASH BACK');

  journeyPhase('finish tennis journey and write evidence');
  const tennis = tennisJourney ? await finishTennisJourney(page, tennisJourney) : { mode: 'disabled' };
  await page.evaluate(() => window.__liveAcceptance.source.close());
  const browserErrors = await browserErrorAudit();
  fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  fs.writeFileSync(
    path.join(path.dirname(evidenceFile), 'browser-errors.json'),
    `${JSON.stringify(browserErrors, null, 2)}\n`,
  );
  const { consoleErrors, httpErrors } = browserErrors;
  expect(browserErrors.overflow).toBe(false);
  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(httpErrors).toEqual([]);
  expect(apiFailures).toEqual([]);

  fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
  fs.writeFileSync(evidenceFile, `${JSON.stringify({
    runId,
    events: eventEvidence,
    preKickoffLiveSlipId,
    preKickoffLiveBetStatus: preKickoffLiveBet.status,
    preKickoffLiveRows: preKickoffLiveBet.rows.map((row) => ({
      eventId: row.eventId,
      marketType: row.marketType,
      status: row.status,
    })),
    liveSlipId,
    declinedLiveSlipIds,
    livePlacementAttempts,
    liveBetStatus: liveBet.status,
    liveRow: {
      eventId: liveRow.eventId,
      marketId: liveRow.marketId,
      marketType: liveRow.marketType,
      marketVersion: liveRow.marketVersion,
      quoteVersion: liveRow.quoteVersion,
      selectionId: liveRow.selectionId,
      winningSelection: liveRow.winningSelection,
      settlementReason: liveRow.settlementReason,
      settlementSequence: liveRow.settlementSequence,
      status: liveRow.status,
    },
    preMatchSlipId,
    preMatchBetStatus: 'WIN',
    cashBack: cashBackEvidence,
    tennis,
    myBetsEventTime,
    pageErrors: pageErrors.length,
    consoleErrors: consoleErrors.length,
    apiFailures: apiFailures.length,
  }, null, 2)}\n`);
});
