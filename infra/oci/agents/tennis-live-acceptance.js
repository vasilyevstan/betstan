const { expect } = require('@playwright/test');

const markets = [
  'TENNIS_MATCH_WINNER', 'TENNIS_CORRECT_SET_SCORE', 'TENNIS_CURRENT_SET_WINNER',
  'TENNIS_CURRENT_GAME_WINNER', 'TENNIS_NEXT_GAME_WINNER', 'TENNIS_NEXT_POINT_WINNER',
  'TENNIS_NEXT_OUT', 'TENNIS_DEUCE',
];

const get = async (page, url) => {
  const response = await page.request.get(url);
  expect(response.status()).toBe(200);
  return response.json();
};

const wait = { timeout: 45000, intervals: [250, 500, 1000] };
const postTo = (url) => (response) => (
  response.request().method() === 'POST' && new URL(response.url()).pathname === url
);

async function submit(page, fixture, kind, button) {
  const [picked] = await Promise.all([page.waitForResponse(postTo('/api/event/odds')), button.click()]);
  expect(picked.ok(), `Tennis ${kind} pick: HTTP ${picked.status()}`).toBe(true);
  await page.locator(`#slip-tab-${kind}`).click();
  const board = page.locator(`section[aria-labelledby="slip-board-title-${kind}"]`);
  await expect(board).toContainText(fixture.name);
  const draft = (await get(page, '/api/slip/boards'))[kind];
  expect(draft.rows).toHaveLength(1);
  const [row] = draft.rows;
  expect(row).toMatchObject({ sport: 'TENNIS', eventId: fixture.eventId });
  if (kind === 'LIVE') {
    const { marketId, marketVersion, quoteVersion, selectionId } = picked.request().postDataJSON();
    expect(row).toMatchObject({ marketId, marketVersion, quoteVersion, selectionId,
      marketType: 'TENNIS_NEXT_POINT_WINNER', target: { kind: 'POINT' } });
  } else {
    expect(row.productType).toBe('TENNIS_CORRECT_SET_SCORE');
  }
  await page.getByLabel(`Wager for ${kind === 'LIVE' ? 'LIVE' : 'PRE-MATCH'} SLIP`).fill('5');
  const [placed] = await Promise.all([page.waitForResponse(postTo('/api/slip/bet')),
    board.getByRole('button', { name: 'BET!' }).click()]);
  expect(placed.ok(), `Tennis ${kind} placement: HTTP ${placed.status()}`).toBe(true);
  return { slipId: draft._id, row };
}

async function assertTicket(page, ticket, winningSelection, choice) {
  let bet;
  await expect.poll(async () => {
    bet = (await get(page, '/api/bet')).find(item => item.slipId === ticket.slipId);
    return bet?.status;
  }, wait).toMatch(/^(WIN|LOSS)$/);
  const won = choice === winningSelection;
  const status = won ? 'WIN' : 'LOSS';
  const returnMinor = won ? Math.round(500 * ticket.row.oddsValue) : 0;
  expect(bet.status).toBe(status);
  expect(bet.rows).toHaveLength(1);
  const identity = ticket.row.target
    ? { marketType: ticket.row.marketType, marketId: ticket.row.marketId, target: ticket.row.target,
      marketVersion: ticket.row.marketVersion, quoteVersion: ticket.row.quoteVersion, selectionId: choice }
    : { productType: ticket.row.productType, outcomeKey: choice };
  expect(bet.rows[0]).toMatchObject({ ...identity, sport: 'TENNIS', eventId: ticket.row.eventId,
    oddsValue: ticket.row.oddsValue, status, winningSelection, settlementReason: 'TENNIS_DECIDED' });
  expect(bet.settledPosition).toEqual({ stakeMinor: 500, returnMinor });
  return { status, returnMinor };
}

async function startTennisJourney(page, fixture) {
  const card = page.getByRole('article', { name: fixture.name, exact: true });
  for (const product of ['Who will win?', 'Correct score (sets)', 'Opening game winner']) {
    await expect(card.getByText(product, { exact: true }).first()).toBeVisible();
  }
  const pre = await submit(page, fixture, 'PRE_MATCH',
    card.getByRole('button', { name: /^Select Correct score \(sets\) .* at / }).first());
  const next = card.locator('[data-market-type="TENNIS_NEXT_POINT_WINNER"] button').first();
  await expect(next).toBeEnabled({ timeout: 90000 });
  await expect(card.getByRole('table', { name: `Live tennis score for ${fixture.name}` })).toBeVisible();
  expect((await card.locator('[data-market-type]').evaluateAll(nodes =>
    nodes.map(node => node.dataset.marketType))).sort()).toEqual([...markets].sort());
  const live = await submit(page, fixture, 'LIVE', next);
  let point;
  const { target } = live.row;
  await expect.poll(async () => {
    const event = (await get(page, '/api/event')).find(item => item.eventId === fixture.eventId);
    point = event?.live?.incidentHistory.find(i => i.type === 'TENNIS_POINT_WON' &&
      i.set === target.set && i.game === target.game && i.point === target.point);
    return point?.winner;
  }, wait).toMatch(/^(HOME|AWAY)$/);
  const winner = `${live.row.marketId}:${live.row.marketVersion}:${point.winner}`;
  const result = await assertTicket(page, live, winner, live.row.selectionId);
  return { fixture, pre, live, target, pointWinner: point.winner, pointResult: result };
}

async function finishTennisJourney(page, journey) {
  const { fixture, pre, live, target, pointWinner, pointResult } = journey;
  let final;
  await expect.poll(async () => {
    const event = (await get(page, '/api/backoffice')).find(item => item.eventId === fixture.eventId);
    final = event?.tennisResult;
    return final?.source;
  }, { timeout: 610000, intervals: [1000, 3000] }).toBe('SIMULATED');
  const home = final.sets.filter(set => set.homeGames > set.awayGames).length;
  const away = final.sets.filter(set => set.awayGames > set.homeGames).length;
  expect(home + away).toBe(final.sets.length);
  expect(Math.max(home, away)).toBe(2);
  expect(Math.min(home, away)).toBeLessThan(2);
  const correctScore = `SETS_${home}_${away}`;
  const setResult = await assertTicket(page, pre, correctScore, pre.row.outcomeKey);
  const [refreshed] = await Promise.all([
    page.waitForResponse(response => response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/bet'),
    page.getByRole('button', { name: 'Refresh bets', exact: true }).click(),
  ]);
  expect(refreshed.ok(), `Tennis bet refresh: HTTP ${refreshed.status()}`).toBe(true);
  for (const [ticket, result] of [[live, pointResult], [pre, setResult]]) {
    const card = page.locator(`.my-bets-card[data-slip-id="${ticket.slipId}"]`);
    await card.getByRole('button', { name: /^Bet details/ }).click();
    await expect(card).toContainText(fixture.name);
    await expect(card).toContainText(result.status);
    await expect(card).toContainText(
      `Settled return on remaining stake: ${(result.returnMinor / 100).toFixed(2)} Stanbucks`);
  }
  return { mode: 'active', markets: markets.length, target, pointWinner, pointResult, correctScore, setResult };
}

module.exports = { startTennisJourney, finishTennisJourney };
