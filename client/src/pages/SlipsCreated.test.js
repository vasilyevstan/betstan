import React, { createRef, StrictMode } from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import axios from 'axios';
import SlipsCreated from './SlipsCreated';

jest.mock('axios', () => ({ get: jest.fn() }));

const generatedAt = '2026-09-10T00:15:00.000Z';
const dates = Array.from({ length: 14 }, (_, index) => (
  new Date(Date.UTC(2026, 7, 28 + index)).toISOString().slice(0, 10)
));
const day = dates[13];
const createSummary = (loggedIn = 2, anonymous = 3) => ({
  generatedAt,
  dates: [...dates],
  series: [
    { loginState: 'logged_in', values: dates.map((_, index) => index === 13 ? loggedIn : 0) },
    { loginState: 'anonymous', values: dates.map((_, index) => index === 13 ? anonymous : 0) },
  ],
});
const createHourly = (date = day, loggedIn = 2, anonymous = 3) => ({
  generatedAt,
  date,
  hours: Array.from({ length: 24 }, (_, hour) => (
    `${date}T${String(hour).padStart(2, '0')}:00:00.000Z`
  )),
  series: [
    { loginState: 'logged_in', values: Array.from({ length: 24 }, (_, hour) => hour === 0 ? loggedIn : 0) },
    { loginState: 'anonymous', values: Array.from({ length: 24 }, (_, hour) => hour === 0 ? anonymous : 0) },
  ],
});
const deferred = () => {
  let resolve;
  const promise = new Promise((accept) => { resolve = accept; });
  return { promise, resolve };
};
const currentDay = () => screen.findByRole('button', { name: /^Slips created, 2026-09-10 UTC/ });
const valuesIn = (element) => [...element.querySelectorAll('data')].map((value) => value.textContent);
const hourlyValues = () => screen.findByRole('list', { name: 'Slips created hourly UTC values' });

beforeEach(() => axios.get.mockReset());

it('stacks the groups on the total scale and exposes exact tooltip and button counts', async () => {
  axios.get.mockResolvedValue({ data: createSummary() });
  render(<SlipsCreated />);
  const button = await currentDay();
  const card = button.closest('article');
  expect(valuesIn(button)).toEqual(['3', '2']);
  expect(button).toHaveTextContent('3 / 2');
  expect(button).toHaveAccessibleName('Slips created, 2026-09-10 UTC, Total 5, Logged in 2, Anonymous 3');
  expect(within(button).getByLabelText('Anonymous 3, Logged in 2')).toBeInTheDocument();
  expect(screen.getByRole('list', { name: 'Slip creation groups' })).toHaveTextContent('AnonymousLogged in');
  const loggedIn = card.querySelectorAll('.telemetry-selection__segment--logged-in')[13];
  const anonymous = card.querySelectorAll('.telemetry-selection__segment--anonymous')[13];
  expect(Number(loggedIn.getAttribute('height'))).toBeCloseTo(36.8);
  expect(Number(anonymous.getAttribute('height'))).toBeCloseTo(55.2);
  expect(Number(anonymous.getAttribute('y')) + Number(anonymous.getAttribute('height')))
    .toBeCloseTo(Number(loggedIn.getAttribute('y')));
  fireEvent.mouseEnter(loggedIn.parentElement);
  expect(valuesIn(screen.getByRole('tooltip', { hidden: true }))).toEqual(['5', '2', '3']);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(screen.queryByRole('tooltip', { hidden: true })).not.toBeInTheDocument();
});

it.each([
  [0, 4],
  [4, 0],
  [0, 0],
  [Number.MAX_SAFE_INTEGER - 1, 1],
])('keeps exact counts and truly zero-height segments for %s logged in and %s anonymous', async (loggedIn, anonymous) => {
  axios.get.mockResolvedValue({ data: createSummary(loggedIn, anonymous) });
  render(<SlipsCreated />);
  const button = await currentDay();
  expect(valuesIn(button)).toEqual([String(anonymous), String(loggedIn)]);
  const card = button.closest('article');
  for (const [selector, count] of [
    ['.telemetry-selection__segment--logged-in', loggedIn],
    ['.telemetry-selection__segment--anonymous', anonymous],
  ]) {
    const height = Number(card.querySelectorAll(selector)[13].getAttribute('height'));
    if (count === 0) expect(height).toBe(0);
    else expect(height).toBeGreaterThan(0);
  }
});

it.each([
  ['extra identity field', (summary) => ({ ...summary, userId: 'not-allowed' })],
  ['reversed groups', (summary) => ({ ...summary, series: [...summary.series].reverse() })],
  ['noncanonical time', (summary) => ({ ...summary, generatedAt: '2026-09-10T00:15:00Z' })],
  ['broken UTC inventory', (summary) => ({
    ...summary, dates: summary.dates.map((date, index) => index === 1 ? '2026-08-30' : date),
  })],
  ['unsafe total', () => createSummary(Number.MAX_SAFE_INTEGER, 1)],
  ['negative count', () => createSummary(-1, 2)],
])('rejects %s without fabricating a zero chart', async (_, mutate) => {
  axios.get.mockResolvedValue({ data: mutate(createSummary()) });
  render(<SlipsCreated />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Slip creation data is unavailable');
  expect(screen.queryByRole('list', { name: 'Slips created daily values' })).not.toBeInTheDocument();
  expect(document.querySelector('.telemetry-selection__segment--logged-in')).toBeNull();
});

it('recovers from an unavailable endpoint through Retry', async () => {
  axios.get.mockRejectedValueOnce({ response: { status: 404 } })
    .mockResolvedValueOnce({ data: createSummary() });
  render(<SlipsCreated />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Other telemetry is unchanged');
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(valuesIn(await currentDay())).toEqual(['3', '2']);
  expect(axios.get).toHaveBeenCalledTimes(2);
});

it('preserves the legacy logged-in graph and drill-down when the breakdown endpoint is absent', async () => {
  axios.get.mockRejectedValue({ response: { status: 404 } });
  const onOpen = jest.fn();
  const ref = createRef();
  render(<SlipsCreated ref={ref} legacy={{
    dates,
    metric: { metric: 'SLIP_CREATED', values: dates.map((_, index) => index === 13 ? 9 : 0) },
    metricIndex: 2,
    label: 'Slips created',
    record: { mode: 'overview' },
    serverDay: day,
    generatedAt,
    onOpen,
    onBack: jest.fn(),
  }} />);
  expect(await screen.findByText(/anonymous breakdown is unavailable/)).toBeInTheDocument();
  const button = screen.getByRole('button', { name: /Slips created, 2026-09-10 UTC, 9/ });
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledWith('SLIP_CREATED', day);
  axios.get.mockRejectedValue({ response: { status: 503 } });
  await act(async () => { expect(await ref.current.refresh()).toBe('failed'); });
  expect(screen.getByRole('alert')).toHaveTextContent('Showing legacy logged-in data');
  expect(screen.getByRole('button', { name: /Slips created, 2026-09-10 UTC, 9/ })).toBeInTheDocument();
});

it('retains the accepted overview when refresh fails and reports failure to its parent', async () => {
  const ref = createRef();
  axios.get.mockResolvedValueOnce({ data: createSummary() })
    .mockRejectedValueOnce({ response: { status: 503 } });
  render(<SlipsCreated ref={ref} />);
  await currentDay();
  let outcome;
  await act(async () => { outcome = await ref.current.refresh(); });
  expect(outcome).toBe('failed');
  expect(screen.getByRole('alert')).toHaveTextContent('Showing the last accepted snapshot');
  expect(valuesIn(await currentDay())).toEqual(['3', '2']);
});

it('refreshes independent daily/hourly snapshots and restores the originating button focus', async () => {
  const ref = createRef();
  let refreshed = false;
  axios.get.mockImplementation((url) => Promise.resolve({
    data: url.endsWith('/summary')
      ? createSummary(...(refreshed ? [10, 20] : [2, 3]))
      : createHourly(day, ...(refreshed ? [3, 4] : [1, 1])),
  }));
  render(<SlipsCreated ref={ref} />);
  const button = await currentDay();
  act(() => button.focus());
  fireEvent.click(button);
  let list = await hourlyValues();
  expect(valuesIn(list.querySelector('li'))).toEqual(['1', '1']);
  expect(within(list.querySelector('li')).getByLabelText('Anonymous 1, Logged in 1')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Back to 14 days' })).toHaveFocus();
  refreshed = true;
  await act(async () => { expect(await ref.current.refresh()).toBe('success'); });
  list = await hourlyValues();
  expect(list.querySelectorAll('li')).toHaveLength(24);
  expect(valuesIn(list.querySelector('li'))).toEqual(['4', '3']);
  fireEvent.click(screen.getByRole('button', { name: 'Back to 14 days' }));
  const origin = await currentDay();
  expect(valuesIn(origin)).toEqual(['20', '10']);
  expect(origin).toHaveFocus();
});

it('rejects a wrong-day hourly response and keeps Back available', async () => {
  axios.get.mockResolvedValueOnce({ data: createSummary() })
    .mockResolvedValueOnce({ data: createHourly(dates[0]) });
  render(<SlipsCreated />);
  fireEvent.click(await currentDay());
  expect(await screen.findByRole('alert')).toHaveTextContent('Hourly data is unavailable');
  expect(screen.queryByRole('list', { name: 'Slips created hourly UTC values' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Back to 14 days' }));
  expect(valuesIn(await currentDay())).toEqual(['3', '2']);
});

it('does not let an aborted request or its finally replace a reopened same-day request', async () => {
  const first = deferred();
  const reopened = deferred();
  axios.get.mockResolvedValueOnce({ data: createSummary() })
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(reopened.promise);
  render(<SlipsCreated />);
  fireEvent.click(await currentDay());
  fireEvent.click(screen.getByRole('button', { name: 'Back to 14 days' }));
  fireEvent.click(await currentDay());
  expect(axios.get.mock.calls[1][1].signal.aborted).toBe(true);
  await act(async () => { first.resolve({ data: createHourly(day, 999, 999) }); });
  expect(screen.getByRole('status')).toHaveTextContent('Loading hourly data');
  expect(axios.get.mock.calls[2][1].signal.aborted).toBe(false);
  await act(async () => { reopened.resolve({ data: createHourly() }); });
  expect(valuesIn((await hourlyValues()).querySelector('li'))).toEqual(['3', '2']);
});

it('ignores the aborted initial summary when StrictMode restarts its effect', async () => {
  const first = deferred();
  axios.get.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: createSummary() });
  render(<StrictMode><SlipsCreated /></StrictMode>);
  await currentDay();
  expect(axios.get.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => { first.resolve({ data: createSummary(50, 50) }); });
  expect(valuesIn(await currentDay())).toEqual(['3', '2']);
});
