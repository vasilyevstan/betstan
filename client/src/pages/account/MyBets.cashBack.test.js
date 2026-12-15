import React from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import App from '../../App';
import MyBets from './MyBets';
import useMyBets from '../../hook/useMyBets';
import { cashBackReason, CASH_BACK_POLL_MS, storageKey } from '../../cashBackUtils';
import { accepted, bet, financial, quoted, rejected } from '../../../tests/fixtures/cashBack';

jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../../Header', () => () => null);
jest.mock('../event/EventList', () => () => null);
jest.mock('../Slip', () => () => null);
jest.mock('./Statistics', () => () => null);

const currentUser = { id: 'cash-back-owner' };
const originalCrypto = window.crypto;
const copy = (value) => JSON.parse(JSON.stringify(value));
const response = (data, status = 200) => ({ data: copy(data), status });
const httpError = (status, code) => ({ response: { status, data: { errors: [{ code, message: code }] } } });
const mount = (props = {}) => render(<MyBets currentUser={currentUser} {...props} />);
const mountAccountApp = () => render(<MemoryRouter initialEntries={['/bets']}><App /></MemoryRouter>);
const card = (slipId = 'slip-one') => document.querySelector(`[data-slip-id="${slipId}"]`);
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const advance = async (ms) => act(async () => { jest.advanceTimersByTime(ms); });

const installApi = (options = {}) => {
  const state = {
    bets: options.bets ?? [bet()], operations: {}, history: { items: [], nextCursor: null },
    nextHistory: null, confirm: options.confirm, quote: options.quote,
  };
  axios.get.mockImplementation(async (url) => {
    if (url === '/api/bet') return response(state.bets);
    if (url.includes('/history')) return response(url.includes('?') ? state.nextHistory : state.history);
    const operation = Object.values(state.operations).find((item) => url.endsWith(item.operationId));
    if (operation) return response(operation, ['QUOTE_PENDING', 'CONFIRM_PENDING'].includes(operation.state) ? 202 : 200);
    throw new Error(`Unexpected test GET: ${url}`);
  });
  axios.post.mockImplementation(async (url, body) => {
    const slipId = decodeURIComponent(url.split('/')[3]);
    if (url.endsWith('/quote')) {
      const existing = state.operations[body.clientOperationId];
      if (existing) return response(existing, ['QUOTE_PENDING', 'CONFIRM_PENDING'].includes(existing.state) ? 202 : 200);
      const offer = quoted(body, { slipId, financial: state.bets.find((entry) => entry.slipId === slipId)?.cashBackFinancial });
      const operation = state.quote ? state.quote(offer) : offer;
      state.operations[body.clientOperationId] = operation;
      return response(operation);
    }
    const original = state.operations[body.clientOperationId];
    if (!original) throw httpError(404, 'OPERATION_NOT_FOUND');
    if (body.quoteId !== original.quote?.quoteId) throw httpError(409, 'QUOTE_CHANGED');
    const operation = state.confirm ? state.confirm(original) : { ...original, state: 'CONFIRM_PENDING' };
    state.operations[body.clientOperationId] = operation;
    if (operation.state === 'ACCEPTED') {
      state.bets = state.bets.map((entry) => entry.slipId === operation.slipId
        ? { ...entry, status: operation.receipt.financial.status, cashBackFinancial: operation.receipt.financial } : entry);
      state.history.items.unshift(operation.receipt);
    }
    return response(operation, operation.state === 'CONFIRM_PENDING' ? 202 : 200);
  });
  return state;
};

const getOffer = async ({ partial } = {}) => {
  await screen.findByText('Northern Falcons - Southern Owls');
  if (partial !== undefined) {
    const partialMode = within(card()).getByRole('button', { name: 'Partial stake' });
    fireEvent.click(partialMode);
    expect(partialMode).toHaveAttribute('aria-pressed', 'true');
    expect(partialMode.querySelector('.state-mark')).toHaveAttribute('aria-hidden', 'true');
    expect(partialMode.querySelector('.state-mark')).toBeEmptyDOMElement();
    expect(within(card()).getByRole('button', { name: 'Full remainder' })
      .querySelector('.state-mark')).toBeNull();
    fireEvent.change(within(card()).getByLabelText('Stake to close (Stanbucks)'), { target: { value: partial } });
  } else {
    const fullMode = within(card()).getByRole('button', { name: 'Full remainder' });
    expect(fullMode).toHaveAttribute('aria-pressed', 'true');
    expect(fullMode.querySelector('.state-mark')).toHaveAttribute('aria-hidden', 'true');
    expect(fullMode.querySelector('.state-mark')).toBeEmptyDOMElement();
    expect(within(card()).getByRole('button', { name: 'Partial stake' })
      .querySelector('.state-mark')).toBeNull();
  }
  fireEvent.click(within(card()).getByRole('button', { name: /Get (cash-back|new) offer/ }));
  return within(card()).findByRole('button', { name: partial === undefined ? 'Confirm full cash back' : 'Confirm partial cash back' });
};

// A server quote/receipt is not a readiness signal for the local restoration effect.
const findRestoredPartialInput = async (amount) => {
  const input = await screen.findByLabelText('Stake to close (Stanbucks)');
  await waitFor(() => {
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue(amount);
    expect(screen.getByRole('button', { name: 'Partial stake' })).toHaveAttribute('aria-pressed', 'true');
  });
  return input;
};

beforeEach(() => {
  let nextId = 0;
  Object.defineProperty(window, 'crypto', { configurable: true, value: { randomUUID: () => `test-operation-${++nextId}` } });
  localStorage.clear();
  axios.get.mockReset();
  axios.post.mockReset();
});
afterEach(() => {
  jest.useRealTimers();
  localStorage.clear();
  Object.defineProperty(window, 'crypto', { configurable: true, value: originalCrypto });
});

it('shows the archived tennis pick, actual winner and recorded return on the remainder without a current event', async () => {
  installApi({ bets: [bet({ status: 'WIN', cashBackFinancial: financial({ status: 'WIN', remainingStakeMinor: 6000,
    cumulativeClosedStakeMinor: 4000, cumulativeReturnMinor: 2000 }), settledPosition: { stakeMinor: 6000, returnMinor: 11340 },
    rows: [{ id: 'out-four', eventId: 'retired', sport: 'TENNIS', betKind: 'LIVE', home: 'Avery', away: 'Blair',
      eventName: 'Avery – Blair', oddsName: 'Player A', productName: 'Next out', targetLabel: 'Rally out 4',
      oddsValue: 1.89, marketId: 'four', marketVersion: 1, marketType: 'TENNIS_NEXT_OUT',
      winningSelection: 'four:1:HOME', status: 'WIN' }] })] });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: /Bet details/ }));
  expect(card().querySelector('.my-bets-pick')).toHaveTextContent('Who hits the next rally ball out? · Player A');
  const market = card().querySelector('[data-label="Market"]');
  expect(market).not.toHaveTextContent(/next out/i);
  expect(within(market).getByText('Who hits the next rally ball out?')).toBeVisible();
  expect(card()).toHaveTextContent('Player A (winner: Avery)');
  expect(card()).toHaveTextContent('Rally out 4');
  expect(card()).toHaveTextContent('Remainder stake that settled: 60.00');
  expect(card()).toHaveTextContent('Settled return on remaining stake: 113.40');
  expect(card()).toHaveTextContent('Cumulative recorded nominal return: 20.00');
  for (const value of ['hits the next rally', 'next out']) {
    fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    expect(card()).toBeVisible();
  }
  expect(axios.get.mock.calls.some(([url]) => url.startsWith('/api/event'))).toBe(false);
});

it('uses the same hitter label in the selections shown before cash-back confirmation', async () => {
  const row = { ...bet().rows[0], eventName: 'Avery - Blair', sport: 'TENNIS', betKind: 'LIVE',
    productName: 'next out', marketType: 'TENNIS_NEXT_OUT', oddsName: 'Blair' };
  installApi({ bets: [bet({ betKind: 'LIVE', rows: [row] })], quote: offer => ({
    ...offer, operation: { ...offer.operation, betKind: 'LIVE' },
  }) });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Get cash-back offer' }));
  fireEvent.click(await screen.findByText('Original selections, wager and odds'));
  expect(screen.getByRole('list', { name: 'All original selections for this offer' }))
    .toHaveTextContent('Avery - Blair · Who hits the next rally ball out? · Blair');
});

it('allows requesting a server quote for a pre-match tennis Builder but not a football custom ticket', async () => {
  const placed = bet(), row = placed.rows[0];
  const marketBet = { kind: 'BUILDER', sport: 'TENNIS', schemaVersion: 2, selections: [
    { marketId: 'winner', outcomeKey: 'HOME', marketName: 'Match winner', label: 'Rowan' },
    { marketId: 'opening', outcomeKey: 'AWAY', marketName: 'Opening game', label: 'Quinn' },
  ] };
  installApi({ bets: [bet({ rows: [{ ...row, sport: 'TENNIS', betKind: 'PRE_MATCH', marketBet }] }),
    bet({ slipId: 'football', rows: [{ ...row, marketBet: { ...marketBet, sport: 'FOOTBALL', schemaVersion: 1 } }] })] });
  mount();
  await waitFor(() => expect(within(card()).getByRole('button', { name: 'Get cash-back offer' })).toBeEnabled());
  expect(within(card('football')).queryByRole('button', { name: 'Get cash-back offer' })).toBeNull();
  fireEvent.click(within(card()).getByRole('button', { name: 'Get cash-back offer' }));
  await within(card()).findByRole('button', { name: 'Confirm full cash back' });
});

it('shows the exact partial offer and all original identities before a separate confirmation, without repricing', async () => {
  const state = installApi({ confirm: accepted });
  mount();
  const confirm = await getOffer({ partial: '40.00' });
  const offer = card().querySelector('.cash-back-offer');
  fireEvent.click(within(offer).getByText('Original selections, wager and odds'));
  expect(offer).toHaveTextContent('Stake to close40.00 Stanbucks');
  expect(offer).toHaveTextContent('Quoted nominal return20.00 Stanbucks');
  expect(offer).toHaveTextContent('Original wager100.00 Stanbucks');
  expect(offer).toHaveTextContent('Accepted total odds3');
  expect(offer).toHaveTextContent('Remaining stake after cash back60.00 Stanbucks');
  expect(offer).toHaveTextContent('Possible return on remaining stake180.00 Stanbucks');
  expect(within(offer).getByRole('list', { name: 'All original selections for this offer' })).toHaveTextContent('Northern Falcons - Southern Owls · 1X2 · Northern Falcons');
  expect(axios.post).toHaveBeenCalledTimes(1);
  const request = axios.post.mock.calls[0][1];
  expect(request).toEqual({ action: 'QUOTE', clientOperationId: expect.any(String), portion: { mode: 'PARTIAL', stakeMinor: 4000 } });
  expect(state.bets[0].wager).toBe(100);
  fireEvent.click(confirm);
  const recorded = await screen.findByText('Cash back recorded. See the receipt in cash-back history.');
  expect(recorded).toHaveClass('cash-back-message--accepted');
  expect(recorded).toHaveAttribute('tabindex', '-1');
  expect(recorded).not.toHaveAttribute('role');
  fireEvent.click(within(card()).getByRole('button', { name: /^Bet details/ }));
  expect(axios.post.mock.calls[1][1]).toEqual({ action: 'CONFIRM', clientOperationId: request.clientOperationId,
    quoteId: state.operations[request.clientOperationId].quote.quoteId });
  expect(card()).toHaveTextContent('PARTIAL CASH BACK');
  expect(card()).toHaveTextContent('Cumulative closed principal: 40.00');
  expect(card()).toHaveTextContent('Cumulative recorded nominal return: 20.00');
  expect(card()).toHaveTextContent('Possible return on remaining stake: 180.00');
  expect(screen.getByLabelText('Stake to close (Stanbucks)')).toHaveValue(40);
  expect(document.body).not.toHaveTextContent(/paid|credited|funds transferred/i);
});

it.each(['0', '-1', '40.001', '100', '100.01'])('strictly rejects partial %s without changing the amount or switching to full', async (amount) => {
  installApi();
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Partial stake' }));
  const input = screen.getByLabelText('Stake to close (Stanbucks)');
  fireEvent.change(input, { target: { value: amount } });
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  expect(screen.getByRole('alert')).toHaveTextContent('A partial must leave at least 0.01');
  expect(input).toHaveValue(Number(amount));
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(document.getElementById(input.getAttribute('aria-describedby').split(' ').at(-1))).toHaveAttribute('role', 'alert');
  expect(screen.getByRole('button', { name: 'Partial stake' })).toHaveAttribute('aria-pressed', 'true');
  expect(axios.post).not.toHaveBeenCalled();
});

it('invalidates edits/expiry, preserves the input, and requires a new identity plus explicit confirmation for a changed offer', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  installApi();
  mount();
  const confirm = await getOffer({ partial: '40.00' });
  const firstBody = axios.post.mock.calls[0][1];
  fireEvent.change(screen.getByLabelText('Stake to close (Stanbucks)'), { target: { value: '30.00' } });
  expect(confirm).toBeDisabled();
  expect(screen.getByText(/This offer is no longer current/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Get new offer' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled());
  expect(axios.post.mock.calls[1][1].clientOperationId).not.toBe(firstBody.clientOperationId);
  await advance(7001);
  expect(screen.queryByRole('button', { name: 'Confirm partial cash back' })).not.toBeInTheDocument();
  expect(screen.getByText(cashBackReason('QUOTE_EXPIRED'))).toBeInTheDocument();
  expect(within(card()).getByRole('button', { name: 'Expired offer details' })).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(within(card()).getByRole('button', { name: 'Expired offer details' }));
  expect(screen.getByLabelText('Stake to close (Stanbucks)')).toHaveValue(30);
  expect(screen.queryByRole('button', { name: 'Confirm partial cash back' })).not.toBeInTheDocument();
  expect(axios.post.mock.calls.every(([url]) => url.endsWith('/quote'))).toBe(true);
});

it.each([
  'BET_NOT_CONFIRMED', 'SELECTION_RESOLVED', 'PRE_MATCH_CUTOFF', 'MARKET_UNAVAILABLE',
  'QUOTE_EXPIRED', 'QUOTE_CHANGED', 'STALE_REVISION', 'INVALID_AMOUNT',
  'LEGACY_PRECISION_UNSUPPORTED', 'AUTHORITY_UNAVAILABLE', 'OPERATION_CONFLICT', 'RESERVATION_DENIED',
])('explains server unavailability %s without treating local CONFIRMED as eligibility', async (reason) => {
  installApi({ quote: (offer) => ({ ...offer.quote.operation, state: 'UNAVAILABLE', reason }) });
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  await screen.findByText(`Cash back unavailable. ${cashBackReason(reason)}`);
  expect(screen.queryByRole('button', { name: 'Confirm full cash back' })).not.toBeInTheDocument();
});

it.each([
  [404, 'BET_NOT_FOUND'], [409, 'OPERATION_CONFLICT'], [400, 'INVALID_REQUEST'], [503, 'CASH_BACK_UNAVAILABLE'],
])('shows actionable facade failure %s/%s', async (status, code) => {
  installApi();
  axios.post.mockRejectedValue(httpError(status, code));
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(cashBackReason(code));
  expect(screen.queryByText('Cash back recorded. See the receipt in cash-back history.')).not.toBeInTheDocument();
});

it('separates durable rejection from transport failure and requires a fresh offer', async () => {
  installApi({ confirm: (offer) => rejected(offer, 'STALE_REVISION') });
  mount();
  fireEvent.click(await getOffer());
  await within(card()).findByText(`Cash back rejected. ${cashBackReason('STALE_REVISION')}`);
  expect(screen.queryByRole('button', { name: 'Confirm full cash back' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Get new offer' })).toBeEnabled();
  expect(card()).toHaveTextContent('Original wager: 100.00');
  expect(screen.queryByText('Cash back recorded. See the receipt in cash-back history.')).not.toBeInTheDocument();
});

it('recovers a lost initial quote response on reload by retrying the identical POST, never an invented lookup', async () => {
  installApi();
  axios.post.mockRejectedValueOnce(new Error('response lost'));
  const first = mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Partial stake' }));
  fireEvent.change(screen.getByLabelText('Stake to close (Stanbucks)'), { target: { value: '40.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  await screen.findByText(/Network failure/);
  const original = copy(axios.post.mock.calls[0][1]);
  first.unmount();
  mount();
  await screen.findByRole('button', { name: 'Confirm partial cash back' });
  expect(axios.post.mock.calls[1][1]).toEqual(original);
  expect(axios.get.mock.calls.some(([url]) => url.includes('/operations/'))).toBe(false);
  await findRestoredPartialInput(40);
});

it('keeps uncertain consent locked past browser expiry and recovers its accepted receipt after reload', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi();
  const first = mount();
  const confirm = await getOffer({ partial: '40.00' });
  const post = axios.post.getMockImplementation();
  axios.post.mockImplementation(async (url, body, config) => {
    const result = await post(url, body, config);
    if (url.endsWith('/accept')) throw new Error('lost after durable registration');
    return result;
  });
  fireEvent.click(confirm);
  await screen.findByText(/Network failure/);
  await advance(9000);
  expect(screen.getByText(/Confirmation pending/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Get new offer' })).toHaveAttribute('aria-disabled', 'true');
  const quotePosts = axios.post.mock.calls.filter(([url]) => url.endsWith('/quote')).length;
  fireEvent.click(screen.getByRole('button', { name: 'Get new offer' }));
  expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/quote'))).toHaveLength(quotePosts);
  expect(confirm).not.toBeInTheDocument();
  expect(screen.queryByText(cashBackReason('QUOTE_EXPIRED'))).not.toBeInTheDocument();
  const id = Object.keys(state.operations)[0];
  state.operations[id] = accepted(state.operations[id]);
  first.unmount();
  mount();
  await screen.findByText('Cash back recorded. See the receipt in cash-back history.');
  await findRestoredPartialInput(40);
  expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/accept'))).toHaveLength(1);
  expect(card()).toHaveTextContent('Remaining stake: 60.00');
  expect(localStorage.length).toBe(0);
});

it('replays the saved confirmation after reload of an ambiguous unsubmitted POST, even if its quote has now expired', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  installApi();
  const first = mount();
  const confirm = await getOffer();
  axios.post.mockRejectedValueOnce(new Error('lost before registration'));
  fireEvent.click(confirm);
  await screen.findByText(/Network failure/);
  const consent = copy(axios.post.mock.calls[1][1]);
  await advance(8000);
  first.unmount();
  mount();
  await waitFor(() => expect(axios.post).toHaveBeenCalledTimes(3));
  expect(axios.post.mock.calls[2][1]).toEqual(consent);
  expect(await screen.findByText(/Confirmation pending/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Full remainder' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryByText('Cash back recorded. See the receipt in cash-back history.')).not.toBeInTheDocument();
});

it('never creates a quote or confirmation from consent planted before the real App resolves the owner login', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi({ confirm: accepted });
  const quoteRequest = { action: 'QUOTE', clientOperationId: 'planted', portion: { mode: 'FULL' } };
  const record = { slipId: 'slip-one', clientOperationId: 'planted', createdAt: Date.now(), quoteRequest,
    confirmRequest: { action: 'CONFIRM', clientOperationId: 'planted', quoteId: 'quote-planted' } };
  const key = storageKey(currentUser.id, record);
  localStorage.setItem(key, JSON.stringify(record));
  const login = deferred();
  const get = axios.get.getMockImplementation();
  axios.get.mockImplementation((url, config) => url === '/api/auth/currentuser' ? login.promise : get(url, config));
  mountAccountApp();
  expect(screen.getByText('Loading your account…')).toBeInTheDocument();
  expect(axios.post).not.toHaveBeenCalled();
  await act(async () => { login.resolve(response({ currentUser })); });
  await advance(CASH_BACK_POLL_MS * 3);
  fireEvent.focus(window);
  await advance(CASH_BACK_POLL_MS);
  expect(axios.post).not.toHaveBeenCalled();
  expect(await screen.findByRole('alert')).toHaveTextContent('Saved cash-back recovery data');
  expect(screen.getByRole('button', { name: 'Get cash-back offer' })).toBeDisabled();
  expect(state.operations).toEqual({});
  expect(card()).toHaveTextContent('Remaining stake: 100.00');
  expect(card()).not.toHaveTextContent(/Cash back recorded|Cash back rejected/);
  expect(localStorage.getItem(key)).toBe(JSON.stringify(record));
});

it('uses the real App auth refresh to isolate changed accounts and revoke failed recovery without sending consent', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi();
  const nextOwner = { id: 'next-owner' };
  const save = (owner, slipId, id) => {
    const quoteRequest = { action: 'QUOTE', clientOperationId: id, portion: { mode: 'PARTIAL', stakeMinor: 2000 } };
    const offer = quoted(quoteRequest, { slipId });
    const record = { slipId, clientOperationId: id, createdAt: Date.now(), operationId: offer.operationId, quoteRequest,
      confirmRequest: { action: 'CONFIRM', clientOperationId: id, quoteId: offer.quote.quoteId } };
    localStorage.setItem(storageKey(owner.id, record), JSON.stringify(record));
    state.operations[id] = { ...offer, state: 'CONFIRM_PENDING' };
    return offer;
  };
  const previous = save(currentUser, 'slip-one', 'previous-account');
  const next = save(nextOwner, 'next-slip', 'next-account');
  const late = deferred();
  const get = axios.get.getMockImplementation();
  let authenticated = currentUser;
  let denyRecovery = false;
  let previousSignal;
  axios.get.mockImplementation((url, config) => {
    if (url === '/api/auth/currentuser') return denyRecovery
      ? Promise.reject(new Error('auth unavailable')) : Promise.resolve(response({ currentUser: authenticated }));
    if (url.endsWith(previous.operationId)) { previousSignal = config.signal; return late.promise; }
    if (denyRecovery && url.endsWith(next.operationId)) return Promise.reject(httpError(401, 'AUTHENTICATION_REQUIRED'));
    return get(url, config);
  });
  mountAccountApp();
  await screen.findByText('Northern Falcons - Southern Owls');
  await waitFor(() => expect(previousSignal).toBeDefined());
  expect(axios.get.mock.calls.some(([url]) => url.endsWith(next.operationId))).toBe(false);
  authenticated = nextOwner;
  state.bets = [bet({ _id: 'next-bet', slipId: 'next-slip',
    rows: [{ ...bet().rows[0], eventName: 'Next account match' }] })];
  fireEvent.focus(window);
  await screen.findByText('Next account match');
  expect(previousSignal.aborted).toBe(true);
  await act(async () => { late.resolve(response(accepted(previous))); });
  expect(card()).toBeNull();
  expect(card('next-slip')).toHaveTextContent('Remaining stake: 100.00');
  expect(screen.queryByText(/Cash back recorded/)).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  denyRecovery = true;
  fireEvent.click(screen.getByRole('button', { name: 'Check confirmation status' }));
  await screen.findByText(/Log in to view your bets/);
  const lookups = axios.get.mock.calls.filter(([url]) => url.includes('/operations/')).length;
  await advance(CASH_BACK_POLL_MS * 3);
  expect(card('next-slip')).toBeNull();
  expect(axios.get.mock.calls.filter(([url]) => url.includes('/operations/'))).toHaveLength(lookups);
  expect(axios.post).not.toHaveBeenCalled();
});

it('never treats a 202 with an accepted-shaped body as acceptance', async () => {
  installApi();
  mount();
  const confirm = await getOffer();
  axios.post.mockImplementationOnce(async (url, body) => {
    const request = axios.post.mock.calls[0][1];
    return response(accepted(quoted(request)), 202);
  });
  fireEvent.click(confirm);
  expect(await screen.findByRole('alert')).toHaveTextContent('server response could not be verified');
  expect(screen.getByRole('button', { name: 'Get new offer' })).toHaveAttribute('aria-disabled', 'true');
  expect(card()).toHaveTextContent('Remaining stake: 100.00');
});

it('keeps completion feedback and moves focus only when the current filter removes its focused completed card', async () => {
  installApi({ confirm: accepted });
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'CONFIRMED', exact: true }));
  const confirm = await getOffer();
  act(() => confirm.focus());
  fireEvent.click(confirm);
  await screen.findByText(/Full cash back recorded: 100.00/);
  expect(card()).toBeNull();
  expect(screen.getByRole('button', { name: 'CONFIRMED', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(document.activeElement).toBe(document.querySelector('.my-bets-feedback'));
  fireEvent.click(screen.getByRole('button', { name: 'CASH BACK', exact: true }));
  expect(card()).toHaveTextContent('CASH BACK');
  fireEvent.click(within(card()).getByRole('button', { name: /^Bet details/ }));
  expect(card()).toHaveTextContent('Exposure closed by cash back');
  expect(card()).not.toHaveTextContent('Pending result');
  expect(card()).not.toHaveTextContent('Won');
});

it('preserves keyed input, focus, filters, sibling forms and expansion across refresh and another tab revision', async () => {
  const original = bet();
  const state = installApi({ bets: [
    bet({ rows: Array.from({ length: 5 }, (_, index) => ({ ...original.rows[0], _id: `row-${index}`, eventName: index ? `Selection event ${index}` : original.rows[0].eventName, oddsValue: index ? 1 : 3 })) }),
    bet({ _id: 'other-bet', slipId: 'other-slip', rows: [{ ...original.rows[0], _id: 'other-row', eventName: 'Other match' }] }),
  ] });
  mount();
  const confirm = await getOffer({ partial: '40.00' });
  fireEvent.click(screen.getByRole('button', { name: 'Bet details · 5 selections' }));
  const input = within(card()).getByLabelText('Stake to close (Stanbucks)');
  act(() => input.focus());
  const otherCard = card('other-slip');
  fireEvent.click(within(otherCard).getByRole('button', { name: 'Partial stake' }));
  fireEvent.change(within(otherCard).getByLabelText('Stake to close (Stanbucks)'), { target: { value: '12.34' } });
  act(() => input.focus());
  state.bets[0] = { ...state.bets[0], cashBackFinancial: financial({
    revision: 2, remainingStakeMinor: 6000, cumulativeClosedStakeMinor: 4000, cumulativeReturnMinor: 2000,
  }) };
  fireEvent(window, new StorageEvent('storage', { key: storageKey(currentUser.id, { clientOperationId: 'other-tab' }) }));
  await screen.findByText(/This offer is no longer current/);
  expect(confirm).toBeDisabled();
  expect(within(card()).getByLabelText('Stake to close (Stanbucks)')).toBe(input);
  expect(input).toHaveValue(40);
  expect(input).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Hide bet details' })).toHaveAttribute('aria-expanded', 'true');
  expect(within(otherCard).getByLabelText('Stake to close (Stanbucks)')).toHaveValue(12.34);
  expect(within(otherCard).getByRole('button', { name: 'Get cash-back offer' })).toBeEnabled();
});

it('pins a restored offer instead of adopting another tab offer, and keeps the focused amount read-only during its pending consent', async () => {
  const state = installApi();
  const request = { action: 'QUOTE', clientOperationId: 'restored', portion: { mode: 'PARTIAL', stakeMinor: 4000 } };
  const original = quoted(request);
  const record = { slipId: 'slip-one', clientOperationId: 'restored', operationId: original.operationId, createdAt: Date.now(), quoteRequest: request };
  state.operations.restored = original;
  localStorage.setItem(storageKey(currentUser.id, record), JSON.stringify(record));
  mount();
  await screen.findByRole('button', { name: 'Confirm partial cash back' });
  const input = await findRestoredPartialInput(40);
  act(() => input.focus());
  const otherRequest = { action: 'QUOTE', clientOperationId: 'other-tab', portion: { mode: 'PARTIAL', stakeMinor: 2000 } };
  const other = quoted(otherRequest);
  state.operations['other-tab'] = { ...other, state: 'CONFIRM_PENDING' };
  const otherRecord = {
    slipId: 'slip-one', clientOperationId: 'other-tab', operationId: other.operationId, createdAt: Date.now() + 1,
    quoteRequest: otherRequest, confirmRequest: { action: 'CONFIRM', clientOperationId: 'other-tab', quoteId: other.quote.quoteId },
  };
  const key = storageKey(currentUser.id, otherRecord);
  localStorage.setItem(key, JSON.stringify(otherRecord));
  fireEvent(window, new StorageEvent('storage', { key }));
  await screen.findByText(/Confirmation pending/);
  await waitFor(() => expect(card().querySelector('.cash-back-pending-values')).toHaveTextContent('20.00 Stanbucks to close'));
  expect(card().querySelector('.cash-back-offer')).not.toBeInTheDocument();
  expect(card()).toHaveTextContent('Your entered draft is paused');
  expect(input).toHaveFocus();
  expect(input).toHaveAttribute('readonly');
  expect(input).toHaveValue(40);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  axios.get.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Check confirmation status' }));
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith(`/api/bet/slip-one/cash-back/operations/${other.operationId}`, expect.any(Object)));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  state.operations['other-tab'] = accepted(other);
  fireEvent(window, new StorageEvent('storage', { key }));
  await within(card()).findByText(/This offer is no longer current/);
  expect(card().querySelector('.cash-back-offer')).toHaveTextContent('Stake to close40.00');
  expect(input).toHaveFocus();
  expect(input).not.toHaveAttribute('readonly');
  expect(screen.getByRole('button', { name: 'Confirm partial cash back' })).toBeDisabled();
});

it('canonicalizes saved metadata once and does not echo unchanged lookup results between tabs', async () => {
  installApi();
  mount();
  await getOffer();
  const id = axios.post.mock.calls[0][1].clientOperationId;
  const key = storageKey(currentUser.id, { clientOperationId: id });
  const canonical = localStorage.getItem(key);
  const saved = JSON.parse(canonical);
  localStorage.setItem(key, JSON.stringify({
    operationId: saved.operationId, quoteRequest: saved.quoteRequest,
    createdAt: saved.createdAt, clientOperationId: saved.clientOperationId, slipId: saved.slipId,
  }));
  const writes = jest.spyOn(Storage.prototype, 'setItem');
  try {
    fireEvent(window, new StorageEvent('storage', { key }));
    await waitFor(() => expect(localStorage.getItem(key)).toBe(canonical));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm full cash back' })).toBeEnabled());
    expect(writes).toHaveBeenCalledTimes(1);
    const reads = axios.get.mock.calls.length;
    fireEvent.focus(window);
    await waitFor(() => expect(axios.get.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm full cash back' })).toBeEnabled());
    expect(writes).toHaveBeenCalledTimes(1);
  } finally {
    writes.mockRestore();
  }
});

it('preserves multiple owner/slip-keyed drafts and the reviewed identity through details, filtering and reordering', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi({ bets: [bet(), bet({
    _id: 'sibling', slipId: 'sibling-slip', timestamp: '2026-09-23T12:00:00Z',
    rows: [{ ...bet().rows[0], eventName: 'Sibling match' }],
  })] });
  const view = mount();
  await getOffer({ partial: '17.25' });
  const request = copy(axios.post.mock.calls[0][1]);
  fireEvent.click(within(card()).getByRole('button', { name: /^Bet details/ }));
  fireEvent.click(within(card('sibling-slip')).getByRole('button', { name: 'Partial stake' }));
  fireEvent.change(within(card('sibling-slip')).getByLabelText('Stake to close (Stanbucks)'), { target: { value: '9.99' } });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search bets' }), { target: { value: 'Sibling' } });
  expect(card()).toBeNull();
  expect(within(card('sibling-slip')).getByLabelText('Stake to close (Stanbucks)')).toHaveValue(9.99);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  await waitFor(() => expect(within(card()).getByRole('button', { name: 'Confirm partial cash back' })).toBeEnabled());
  expect(within(card()).getByLabelText('Stake to close (Stanbucks)')).toHaveValue(17.25);
  expect(within(card()).getByRole('button', { name: 'Hide bet details' })).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(within(card()).getByRole('button', { name: 'Hide bet details' }));
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'Newest first' }));
  expect([...document.querySelectorAll('.my-bets-card')].map((node) => node.dataset.slipId)).toEqual(['sibling-slip', 'slip-one']);
  fireEvent.click(within(card()).getByRole('button', { name: 'Confirm partial cash back' }));
  expect(axios.post.mock.calls[1][1]).toEqual({
    action: 'CONFIRM', clientOperationId: request.clientOperationId,
    quoteId: state.operations[request.clientOperationId].quote.quoteId,
  });
  expect(within(card('sibling-slip')).getByLabelText('Stake to close (Stanbucks)')).toHaveValue(9.99);
  state.bets = [bet()];
  view.rerender(<MyBets currentUser={{ id: 'new-owner' }} />);
  await waitFor(() => expect(within(card()).getByRole('button', { name: 'Get cash-back offer' })).toBeEnabled());
  expect(within(card()).getByRole('button', { name: 'Full remainder' })).toHaveAttribute('aria-pressed', 'true');
  expect(within(card()).queryByLabelText('Stake to close (Stanbucks)')).not.toBeInTheDocument();
  expect(screen.queryByText(/Confirmation pending/)).not.toBeInTheDocument();
  expect(axios.post).toHaveBeenCalledTimes(2);
});

it('keeps the actual pending confirmation discoverable outside filters past expiry without resetting the view or consent', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi();
  mount();
  fireEvent.click(await getOffer({ partial: '20.00' }));
  const id = axios.post.mock.calls[0][1].clientOperationId;
  const consent = copy(axios.post.mock.calls[1][1]);
  await screen.findByText(/Confirmation pending/);
  fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
  fireEvent.click(screen.getByRole('button', { name: 'WIN', exact: true }));
  expect(card()).toBeNull();
  const pending = screen.getByRole('region', { name: 'Pending cash-back operations outside this view' });
  expect(pending).toHaveTextContent('Northern Falcons - Southern Owls');
  expect(pending).toHaveTextContent('20.00 Stanbucks to close');
  await advance(9000);
  await waitFor(() => expect(within(pending).getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  fireEvent.click(within(pending).getByRole('button', { name: 'Check confirmation status' }));
  await waitFor(() => expect(axios.get).toHaveBeenCalledWith(
    `/api/bet/slip-one/cash-back/operations/${state.operations[id].operationId}`, expect.any(Object),
  ));
  expect(screen.getByRole('button', { name: 'WIN', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/accept')).map(([, body]) => body)).toEqual([consent]);
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  const restored = await findRestoredPartialInput(20);
  expect(restored).toHaveAttribute('readonly');
  expect(screen.queryByRole('region', { name: 'Pending cash-back operations outside this view' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'WIN', exact: true }));
  const pendingAgain = screen.getByRole('region', { name: 'Pending cash-back operations outside this view' });
  const check = within(pendingAgain).getByRole('button', { name: 'Check confirmation status' });
  await waitFor(() => expect(check).toHaveAttribute('aria-disabled', 'false'));
  act(() => check.focus());
  state.operations[id] = accepted(state.operations[id]);
  await advance(CASH_BACK_POLL_MS * 2);
  await screen.findByText(/Partial cash back recorded: 20.00/);
  expect(pendingAgain).not.toBeInTheDocument();
  expect(document.querySelector('.my-bets-feedback')).toHaveFocus();
  expect(screen.getByRole('button', { name: 'WIN', exact: true })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
  expect(card()).toHaveTextContent('Remaining stake: 80.00');
});

it('reconciles an older pending slip beyond the twenty visible cards and names its operation without revealing raw IDs', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const bets = Array.from({ length: 23 }, (_, index) => bet({
    _id: `bet-${index}`, slipId: `slip-${index}`,
    timestamp: new Date(Date.now() - index * 1000).toISOString(),
    rows: [{ ...bet().rows[0], eventName: `Match ${index}` }],
  }));
  const state = installApi({ bets });
  const quoteRequest = { action: 'QUOTE', clientOperationId: 'older-pending', portion: { mode: 'FULL' } };
  const operation = quoted(quoteRequest, { slipId: 'slip-22' });
  state.operations['older-pending'] = { ...operation, state: 'CONFIRM_PENDING' };
  const record = {
    slipId: 'slip-22', clientOperationId: 'older-pending', createdAt: Date.now(), quoteRequest,
    operationId: operation.operationId,
    confirmRequest: { action: 'CONFIRM', clientOperationId: 'older-pending', quoteId: operation.quote.quoteId },
  };
  localStorage.setItem(storageKey(currentUser.id, record), JSON.stringify(record));
  mount();
  await screen.findByText('23 bets found');
  expect(document.querySelectorAll('.my-bets-card')).toHaveLength(20);
  expect(card('slip-22')).toBeNull();
  const pending = screen.getByRole('region', { name: 'Pending cash-back operations outside this view' });
  expect(pending).toHaveTextContent('Match 22');
  await advance(8000);
  expect(pending).toHaveTextContent('Full confirmation pending');
  expect(pending).not.toHaveTextContent(operation.operationId);
  expect(axios.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(() => expect(within(card('slip-22')).getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  expect(document.querySelectorAll('.my-bets-card')).toHaveLength(23);
  expect(screen.queryByRole('region', { name: 'Pending cash-back operations outside this view' })).not.toBeInTheDocument();
});

it('removes expired consent controls without refreshing, and restores keyboard focus to the separate new-offer action', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  installApi();
  mount();
  const confirm = await getOffer();
  const requestButton = screen.getByRole('button', { name: 'Get new offer' });
  act(() => confirm.focus());
  await advance(7001);
  expect(confirm).not.toBeInTheDocument();
  expect(requestButton).toHaveFocus();
  expect(card().querySelector('.cash-back-expired .cash-back-values')).not.toBeVisible();
  expect(axios.post).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Expired offer details' }));
  expect(card().querySelector('.cash-back-expired .cash-back-values')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Confirm full cash back' })).not.toBeInTheDocument();
});

it.each(['lost response', 'known QUOTE_PENDING'])('retains %s quote recovery after settlement, paging and filtering without new admission', async (kind) => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi({ quote: (offer) => ({ ...offer.quote.operation, state: 'QUOTE_PENDING' }) });
  if (kind === 'lost response') axios.post.mockRejectedValueOnce(new Error('initial response lost'));
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry same offer request' })).toHaveAttribute('aria-disabled', 'false'));
  const request = copy(axios.post.mock.calls[0][1]);
  state.bets = [bet({ status: 'LOSS', cashBackFinancial: financial({ revision: 2, status: 'LOSS' }) })];
  fireEvent.click(screen.getByRole('button', { name: 'Refresh bets' }));
  await waitFor(() => expect(card().querySelector('.my-bets-status')).toHaveTextContent('LOSS'));
  expect(within(card()).getByRole('button', { name: 'Retry same offer request' })).toHaveAttribute('aria-disabled', 'false');
  expect(within(card()).queryByRole('button', { name: 'Get new offer' })).not.toBeInTheDocument();
  state.bets.push(...Array.from({ length: 21 }, (_, index) => bet({
    _id: `newer-bet-${index}`, slipId: `newer-slip-${index}`,
    timestamp: new Date(Date.now() + index + 1).toISOString(),
    rows: [{ ...bet().rows[0], eventName: `Newer match ${index}` }],
  })));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh bets' }));
  await waitFor(() => expect(card()).toBeNull());
  expect(document.querySelectorAll('.my-bets-card')).toHaveLength(20);
  const recovery = screen.getByRole('region', { name: 'Pending cash-back operations outside this view' });
  expect(recovery).toHaveTextContent('offer request pending');
  expect(within(recovery).queryByRole('button', { name: 'Check confirmation status' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search bets' }), { target: { value: 'not-a-match' } });
  if (kind === 'lost response') {
    expect(within(recovery).getByRole('alert')).toHaveTextContent('Network failure');
    state.quote = (offer) => ({ ...offer.quote.operation, state: 'UNAVAILABLE', reason: 'BET_NOT_CONFIRMED' });
  } else {
    state.operations[request.clientOperationId] = quoted(request);
  }
  const retry = within(recovery).getByRole('button', { name: 'Retry same offer request' });
  act(() => retry.focus());
  fireEvent.click(retry);
  const feedback = document.querySelector('.my-bets-feedback');
  await waitFor(() => expect(feedback).toHaveTextContent(kind === 'lost response'
    ? 'Cash-back offer request unavailable' : 'Cash-back offer request recovered'));
  expect(feedback).toHaveFocus();
  expect(recovery).not.toBeInTheDocument();
  expect(screen.getByRole('searchbox', { name: 'Search bets' })).toHaveValue('not-a-match');
  const posts = axios.post.mock.calls.filter(([url]) => url.endsWith('/quote')).map(([, body]) => body);
  expect(posts).toEqual(kind === 'lost response' ? [request, request] : [request]);
  expect(axios.post.mock.calls.some(([url]) => url.endsWith('/accept'))).toBe(false);
  const lookups = axios.get.mock.calls.filter(([url]) => url.includes('/operations/')).map(([url]) => url);
  expect(lookups).toEqual(kind === 'lost response' ? [] : [
    `/api/bet/slip-one/cash-back/operations/${state.operations[request.clientOperationId].operationId}`,
  ]);
});

it.each(['review summary', 'unchanged mode', 'outside control'])('keeps visible logical focus when expiry hides the %s region', async (target) => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  installApi();
  mount();
  await getOffer();
  const control = target === 'review summary' ? card().querySelector('.cash-back-review-context summary')
    : screen.getByRole(target === 'unchanged mode' ? 'button' : 'searchbox', {
      name: target === 'unchanged mode' ? 'Full remainder' : 'Search bets',
    });
  act(() => control.focus());
  await advance(7001);
  if (target === 'outside control') expect(control).toHaveFocus();
  else {
    expect(control).toBeInTheDocument();
    expect(control).not.toBeVisible();
    expect(screen.getByRole('button', { name: 'Get new offer' })).toHaveFocus();
  }
  expect(document.activeElement).toBeVisible();
  expect(card().querySelector('.cash-back-expired .cash-back-values')).not.toBeVisible();
  expect(axios.post).toHaveBeenCalledTimes(1);
  expect(axios.post.mock.calls[0][0]).toMatch(/\/quote$/);
});

it('blocks repeated activation keys on request and confirm without suppressing keyboard navigation', async () => {
  installApi();
  mount();
  const confirm = await getOffer();
  const request = screen.getByRole('button', { name: 'Get new offer' });
  for (const control of [request, confirm]) {
    for (const key of ['Enter', ' ']) expect(fireEvent.keyDown(control, { key, repeat: true })).toBe(false);
    for (const key of ['Tab', 'ArrowDown']) expect(fireEvent.keyDown(control, { key, repeat: true })).toBe(true);
  }
  expect(axios.post).toHaveBeenCalledTimes(1);
});

it('retains explicit consent racing an in-flight lookup and sends its exact body once, not a new operation', async () => {
  const state = installApi({ confirm: accepted });
  const { result } = renderHook(() => useMyBets({ ownerId: currentUser.id }));
  await waitFor(() => expect(result.current.bets).toHaveLength(1));
  let id;
  act(() => { id = result.current.requestQuote('slip-one', { mode: 'PARTIAL', stakeMinor: 4000 }); });
  await waitFor(() => expect(result.current.operations[id]?.state).toBe('QUOTED'));
  const lookup = deferred();
  const previousGet = axios.get.getMockImplementation();
  axios.get.mockImplementation((url) => url.includes('/operations/') ? lookup.promise : previousGet(url));
  fireEvent.focus(window);
  await waitFor(() => expect(result.current.network[id]?.busy).toBe(true));
  act(() => result.current.confirm(id));
  const consent = { action: 'CONFIRM', clientOperationId: id, quoteId: state.operations[id].quote.quoteId };
  expect(JSON.parse(localStorage.getItem(storageKey(currentUser.id, { clientOperationId: id }))).confirmRequest).toEqual(consent);
  await act(async () => { lookup.resolve(response(state.operations[id])); });
  await waitFor(() => expect(result.current.operations[id]?.state).toBe('ACCEPTED'));
  const confirmations = axios.post.mock.calls.filter(([url]) => url.endsWith('/accept'));
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0][1]).toEqual(consent);
  expect(result.current.actionErrors['slip-one']).toBeFalsy();
});

it('retains repeated partial histories and cumulative totals after remainder settlement, with no active exposure', async () => {
  const one = accepted(quoted({ action: 'QUOTE', clientOperationId: 'one', portion: { mode: 'PARTIAL', stakeMinor: 2000 } }));
  const two = accepted(quoted({ action: 'QUOTE', clientOperationId: 'two', portion: { mode: 'PARTIAL', stakeMinor: 2000 } },
    { financial: one.receipt.financial, now: Date.now() + 1000 }));
  const state = installApi({ bets: [bet({ status: 'WIN', cashBackFinancial: { ...two.receipt.financial, revision: 4, status: 'WIN' } })] });
  state.history = { items: [two.receipt, one.receipt], nextCursor: null };
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  expect(card()).toHaveTextContent('PARTIAL CASH BACK');
  expect(card()).toHaveTextContent('Remainder stake that settled: 60.00');
  expect(card()).toHaveTextContent('Active exposure: 0.00');
  fireEvent.click(within(card()).getByRole('button', { name: /^Bet details/ }));
  expect(card()).toHaveTextContent('Cumulative closed principal: 40.00');
  expect(card()).not.toHaveTextContent('Possible return on remaining stake:');
  fireEvent.click(screen.getByRole('button', { name: 'Cash-back history' }));
  await screen.findByText('2 receipts loaded. End of available history.');
  expect(screen.getAllByText('Partial cash back', { exact: true })).toHaveLength(2);
  expect(document.body).not.toHaveTextContent('decision-one');
});

it('paginates immutable history on demand and does not call the first page complete', async () => {
  let remaining = financial();
  const entries = Array.from({ length: 21 }, (_, index) => {
    const receipt = accepted(quoted({
      action: 'QUOTE', clientOperationId: `history-${index}`, portion: { mode: 'PARTIAL', stakeMinor: 100 },
    }, { financial: remaining, now: Date.now() + index })).receipt;
    remaining = receipt.financial;
    return receipt;
  }).reverse();
  const state = installApi({ bets: [bet({ cashBackFinancial: remaining })] });
  state.history = { items: entries.slice(0, 20), nextCursor: 'opaque/page+2' };
  state.nextHistory = { items: [entries[20]], nextCursor: null };
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  expect(axios.get.mock.calls.filter(([url]) => url.includes('/history'))).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Cash-back history' }));
  await screen.findByText('20 receipts loaded. Earlier receipts are available.');
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier receipts' }));
  await screen.findByText('21 receipts loaded. End of available history.');
  expect(axios.get).toHaveBeenCalledWith('/api/bet/slip-one/cash-back/history?cursor=opaque%2Fpage%2B2', expect.any(Object));
});

it('preserves the historical keyed-object listing without guessing a different cash-back DTO', async () => {
  installApi();
  axios.get.mockResolvedValueOnce(response({ 'bet-one': bet() }));
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  expect(screen.getByText('1 bets found')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Get cash-back offer' })).toBeEnabled();
});

it.each([401, 403])('revokes cached records on permission failure %s, aborts stale account work and never recovers another owner metadata', async (status) => {
  const state = installApi();
  const onAuthRefresh = jest.fn().mockResolvedValue(undefined);
  const view = mount({ onAuthRefresh });
  await screen.findByText('Northern Falcons - Southern Owls');
  axios.post.mockRejectedValueOnce(httpError(status, 'AUTHENTICATION_REQUIRED'));
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  await screen.findByText(/Your session could not be verified/);
  expect(card()).toBeNull();
  expect(onAuthRefresh).toHaveBeenCalledTimes(1);
  state.bets = [];
  const priorRequests = axios.post.mock.calls.length;
  view.rerender(<MyBets currentUser={{ id: 'other-owner' }} />);
  await screen.findByText('No bets match the active filters.');
  expect(axios.post).toHaveBeenCalledTimes(priorRequests);
  const slow = deferred();
  axios.get.mockImplementationOnce(() => slow.promise);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh bets' }));
  view.rerender(<MyBets currentUser={null} />);
  await act(async () => { slow.resolve(response([bet()])); });
  expect(card()).toBeNull();
  expect(screen.getByText(/Log in to view your bets/)).toBeInTheDocument();
});

it('keeps lookup failures pending rather than inventing rejection or another operation', async () => {
  installApi();
  mount();
  fireEvent.click(await getOffer());
  await screen.findByText(/Confirmation pending/);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Check confirmation status' })).toHaveAttribute('aria-disabled', 'false'));
  const previousGet = axios.get.getMockImplementation();
  axios.get.mockImplementation((url) => url.includes('/operations/')
    ? Promise.reject(httpError(404, 'OPERATION_NOT_FOUND')) : previousGet(url));
  fireEvent.click(screen.getByRole('button', { name: 'Check confirmation status' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(cashBackReason('OPERATION_NOT_FOUND'));
  expect(screen.getByRole('button', { name: 'Get new offer' })).toHaveAttribute('aria-disabled', 'true');
  expect(axios.post.mock.calls.filter(([url]) => url.endsWith('/accept'))).toHaveLength(1);
  expect(screen.queryByText(/Cash back rejected/)).not.toBeInTheDocument();
});

it('shows a confirm facade conflict, then reconciles the same operation before enabling a fresh offer', async () => {
  const state = installApi();
  mount();
  const confirm = await getOffer();
  const id = axios.post.mock.calls[0][1].clientOperationId;
  state.operations[id] = { ...state.operations[id], state: 'UNAVAILABLE', reason: 'MARKET_UNAVAILABLE' };
  axios.post.mockRejectedValueOnce(httpError(409, 'QUOTE_UNAVAILABLE'));
  fireEvent.click(confirm);
  expect(await screen.findByRole('alert')).toHaveTextContent(cashBackReason('QUOTE_UNAVAILABLE'));
  expect(screen.getByRole('button', { name: 'Get new offer' })).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Check confirmation status' }));
  await screen.findByText(`Cash back unavailable. ${cashBackReason('MARKET_UNAVAILABLE')}`);
  expect(screen.getByRole('button', { name: 'Get new offer' })).toBeEnabled();
});

it('makes history failures actionable and restarts an invalid cursor at the first page on reopen', async () => {
  const receipt = accepted(quoted({ action: 'QUOTE', clientOperationId: 'history', portion: { mode: 'PARTIAL', stakeMinor: 100 } })).receipt;
  const state = installApi({ bets: [bet({ cashBackFinancial: receipt.financial })] });
  state.history = { items: [receipt], nextCursor: 'cursor-to-retry' };
  const previousGet = axios.get.getMockImplementation();
  let firstHistory = true;
  let reopening;
  axios.get.mockImplementation((url) => {
    if (url.includes('?cursor=')) return Promise.reject(httpError(400, 'INVALID_CURSOR'));
    if (url.endsWith('/history') && reopening) return reopening.promise;
    if (url.endsWith('/history') && firstHistory) {
      firstHistory = false;
      return Promise.reject(new Error('offline'));
    }
    return previousGet(url);
  });
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Cash-back history' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Cash-back history could not be loaded');
  fireEvent.click(screen.getByRole('button', { name: 'Retry history page' }));
  await screen.findByText('1 receipt loaded. Earlier receipts are available.');
  fireEvent.click(screen.getByRole('button', { name: 'Load earlier receipts' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(cashBackReason('INVALID_CURSOR'));
  expect(screen.getByText('1 receipt loaded.')).toBeInTheDocument();
  expect(screen.queryByText(/Earlier receipts are available|End of available history/)).not.toBeInTheDocument();
  reopening = deferred();
  fireEvent.click(screen.getByRole('button', { name: 'Hide cash-back history' }));
  fireEvent.click(screen.getByRole('button', { name: 'Cash-back history' }));
  await screen.findByText('Loading cash-back history…');
  const history = document.getElementById(screen.getByRole('button', { name: 'Hide cash-back history' }).getAttribute('aria-controls'));
  expect(history.querySelector('ol').children).toHaveLength(1);
  expect(history).toHaveTextContent('Partial cash back');
  expect(history).toHaveTextContent('Closed principal1.00 Stanbucks');
  expect(history).toHaveTextContent('Recorded nominal return0.50 Stanbucks');
  expect(history.querySelector('time')).toHaveAttribute('datetime', receipt.decisionTime);
  expect(screen.queryByRole('heading', { name: 'Recorded cash back' })).not.toBeInTheDocument();
  expect(screen.getByText('1 receipt loaded.')).toBeInTheDocument();
  expect(screen.queryByText(/Earlier receipts are available|End of available history/)).not.toBeInTheDocument();
  await act(async () => { reopening.reject(new Error('offline on reopen')); });
  expect(await screen.findByRole('alert')).toHaveTextContent('Cash-back history could not be loaded');
  expect(screen.queryByText('Loading cash-back history…')).not.toBeInTheDocument();
  expect(history.querySelector('ol').children).toHaveLength(1);
  expect(screen.getByText('1 receipt loaded.')).toBeInTheDocument();
  expect(screen.queryByText(/Earlier receipts are available|End of available history/)).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Retry history page' })).toBeEnabled();
  reopening = null;
  state.history.nextCursor = null;
  fireEvent.click(screen.getByRole('button', { name: 'Retry history page' }));
  await screen.findByText('1 receipt loaded. End of available history.');
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('keeps previous cards and input on refresh failure and displays initial loading/empty/permission states', async () => {
  installApi();
  const view = mount();
  expect(screen.getByText('Loading My Bets…')).toBeInTheDocument();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Partial stake' }));
  const input = screen.getByLabelText('Stake to close (Stanbucks)');
  fireEvent.change(input, { target: { value: '5.25' } });
  axios.get.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh bets' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('My Bets could not be refreshed');
  expect(input).toHaveValue(5.25);
  expect(card()).not.toBeNull();
  view.unmount();
  mount({ currentUser: null });
  expect(screen.getByText(/Log in to view your bets/)).toBeInTheDocument();
});

it('polls only owned pending operations and stops once an offer or final decision is known', async () => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  const state = installApi({ quote: (offer) => ({ ...offer.quote.operation, state: 'QUOTE_PENDING' }) });
  mount();
  await screen.findByText('Northern Falcons - Southern Owls');
  fireEvent.click(screen.getByRole('button', { name: 'Get cash-back offer' }));
  await screen.findByText(/Getting an offer/);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Retry same offer request' })).toHaveAttribute('aria-disabled', 'false'));
  await advance(CASH_BACK_POLL_MS * 2);
  const lookups = () => axios.get.mock.calls.filter(([url]) => url.includes('/operations/')).length;
  expect(lookups()).toBe(1);
  const body = axios.post.mock.calls[0][1];
  state.operations[body.clientOperationId] = quoted(body);
  await advance(CASH_BACK_POLL_MS * 2);
  await screen.findByRole('button', { name: 'Confirm full cash back' });
  const completedLookups = lookups();
  await advance(12000);
  expect(lookups()).toBe(completedLookups);
});
