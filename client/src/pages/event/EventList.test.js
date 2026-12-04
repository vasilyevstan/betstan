import React from 'react';
import '@testing-library/jest-dom';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import axios from 'axios';
import EventList, { RETAINED_FINISHED_EVENT_STORAGE_KEY } from './EventList';
import useLiveEvents from './useLiveEvents';
import useMarketVisibility from './useMarketVisibility';
import {
  BET_KIND,
  COUNTDOWN_LIVE_MARKET_TYPE,
  getLiveSelectionKey,
  getPreMatchSelectionKey,
} from '../../liveBettingUtils';

jest.mock('./product/ProductCustomMarkets', () => () => null);

jest.mock('axios', () => ({
  post: jest.fn(),
}));

jest.mock('./useLiveEvents', () => jest.fn());
jest.mock('./useMarketVisibility', () => jest.fn());
const openMarkets = { revision: 13, hiddenMarketTypes: [], hiddenTemplateIds: [] };
beforeEach(() => { useMarketVisibility.mockReturnValue(openMarkets); });

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
};

const buildLiveMarket = ({
  marketId,
  marketType,
  marketVersion,
  quoteVersion,
  status = 'OPEN',
  quoteValidUntil = new Date(Date.now() + 60_000).toISOString(),
  odds = 1.8,
}) => ({
  marketId,
  marketType,
  marketVersion,
  quoteVersion,
  status,
  quoteValidUntil,
  selections: [
    {
      selectionId: 'home',
      side: 'HOME',
      odds,
    },
  ],
});

const liveEvent = {
  eventId: 'live-1',
  name: 'Live Derby',
  time: '2030-01-01T12:00:00.000Z',
  visibility: 'ONLINE',
  status: 'NO_RESULT',
  home: 'Team A',
  away: 'Team B',
  products: [],
  live: {
    sequence: 7,
    occurredAt: '2030-01-01T12:33:00.000Z',
    kickoffAt: '2030-01-01T12:00:00.000Z',
    minute: 33,
    phase: 'FIRST_HALF',
    homeScore: 2,
    awayScore: 1,
    bettingStatus: 'OPEN',
    incidentHistory: [
      { type: 'GOAL', side: 'HOME', minute: 12 },
      { type: 'YELLOW_CARD', side: 'AWAY', minute: 24 },
    ],
    currentMarkets: [
      buildLiveMarket({ marketId: 'market-1', marketType: 'NEXT_CORNER', marketVersion: 1, quoteVersion: 1, odds: 1.8 }),
      buildLiveMarket({ marketId: 'market-2', marketType: 'NEXT_RED_CARD', marketVersion: 1, quoteVersion: 2, status: 'SUSPENDED', odds: 3.2 }),
      buildLiveMarket({ marketId: 'market-3', marketType: 'NEXT_YELLOW_CARD', marketVersion: 1, quoteVersion: 3, quoteValidUntil: '2000-01-01T00:00:00.000Z', odds: 2.4 }),
      buildLiveMarket({ marketId: 'market-4', marketType: 'NEXT_PENALTY', marketVersion: 1, quoteVersion: 4, quoteValidUntil: null, odds: 5.1 }),
      buildLiveMarket({ marketId: 'market-5', marketType: 'HALF_TIME_RESULT', marketVersion: 1, quoteVersion: 5, odds: 1.4 }),
      buildLiveMarket({ marketId: 'market-6', marketType: 'NEXT_CORNER', marketVersion: 2, quoteVersion: 6, odds: 2.1 }),
      buildLiveMarket({ marketId: 'market-7', marketType: 'NEXT_CORNER', marketVersion: 3, quoteVersion: 7, status: 'settled', odds: 9.9 }),
      buildLiveMarket({ marketId: 'market-8', marketType: 'NEXT_CORNER', marketVersion: 4, quoteVersion: 8, status: 'CLOSED', odds: 8.8 }),
      buildLiveMarket({ marketId: 'market-9', marketType: 'NEXT_GOAL_KICK', marketVersion: 1, quoteVersion: 9, odds: 2.7 }),
    ],
  },
};

const preMatchEvent = {
  eventId: 'prematch-1',
  name: 'Pre-match Clash',
  time: '2030-01-02T12:00:00.000Z',
  visibility: 'ONLINE',
  status: 'NO_RESULT',
  products: [
    {
      id: 'product-1',
      type: '1X2',
      name: '1X2',
      odds: [
        { id: 'home', name: 'Team A', value: 1.5 },
        { id: 'draw', name: 'Draw', value: 3.1 },
        { id: 'away', name: 'Team B', value: 2.6 },
      ],
    },
  ],
};

const buildPlacementRaceEvent = () => ({
  ...liveEvent,
  live: {
    ...liveEvent.live,
    currentMarkets: [{
      ...buildLiveMarket({
        marketId: 'placement-race',
        marketType: 'NEXT_CORNER',
        marketVersion: 4,
        quoteVersion: 7,
      }),
      selections: [
        { selectionId: 'home-race', side: 'HOME', odds: 1.8 },
        { selectionId: 'away-race', side: 'AWAY', odds: 2.2 },
      ],
    }],
  },
});

describe('EventList', () => {
  it('hides switched-off football prices on scheduled and countdown cards without hiding fixtures or tennis', () => {
    const footballScore = { id: 'cs', type: 'CS', name: 'Correct Score', odds: [{ id: 'one-zero', name: '1 - 0', value: 7.5 }] };
    const football = { ...preMatchEvent, time: new Date(Date.now() + 3600000).toISOString(), products: [...preMatchEvent.products, footballScore] };
    const countdown = { ...football, eventId: 'imminent', name: 'Imminent match', sport: 'FOOTBALL', time: new Date(Date.now() + 60000).toISOString() };
    const tennis = { ...football, sport: 'TENNIS', eventId: 'court', name: 'Court match',
      products: [{ ...footballScore, id: 'sets', type: 'TENNIS_CORRECT_SET_SCORE', name: 'Correct score (sets)' }] };
    useLiveEvents.mockReturnValue({ events: [football, countdown, tennis, liveEvent], feedState: 'open', isLoading: false });
    useMarketVisibility.mockReturnValue(undefined);
    const { rerender } = render(<EventList uiVariant="v2" />);
    expect(screen.getByText('Loading market availability…')).toBeVisible();
    expect(screen.getAllByRole('article')).toHaveLength(4);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    useMarketVisibility.mockReturnValue({ ...openMarkets, revision: 14, hiddenMarketTypes: ['PRE_MATCH:CS', 'LIVE:NEXT_RED_CARD'] });
    rerender(<EventList uiVariant="v2" />);
    for (const name of [football.name, countdown.name]) {
      const card = within(screen.getByRole('article', { name }));
      expect(card.queryByRole('heading', { name: 'Correct Score' })).not.toBeInTheDocument();
      expect(card.queryByRole('button', { name: /^Select Correct Score / })).not.toBeInTheDocument();
      expect(card.getAllByRole('button', { name: /^Select 1X2 / })[0]).toBeEnabled();
    }
    expect(screen.getByRole('button', { name: /^Select Correct score \(sets\)/ })).toBeEnabled();
    const liveCard = screen.getByRole('article', { name: liveEvent.name });
    expect(liveCard.querySelector('[data-market-type="NEXT_RED_CARD"]')).toBeNull();
    expect(liveCard.querySelector('[data-market-type="NEXT_GOAL_KICK"]')).toBeVisible();
    useMarketVisibility.mockReturnValue(null);
    rerender(<EventList uiVariant="v2" />);
    expect(screen.getByText('Market availability could not be loaded. Retrying…')).toBeVisible();
    expect(screen.getByRole('progressbar', { name: 'Match progress' })).toBeVisible();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    useMarketVisibility.mockReturnValue({ ...openMarkets, revision: 15 });
    rerender(<EventList uiVariant="v2" />);
    expect(screen.getAllByRole('button', { name: 'Select Correct Score 1 - 0 at 7.5' })).toHaveLength(2);
  });

  it('alternates only the pre-match shelf, keeps real start times and routes tennis picks through the normal Slip', async () => {
    const make = (id, sport, hours, products = []) => ({ ...preMatchEvent, eventId: id, name: id, sport, products,
      time: new Date(Date.now() + hours * 3600000).toISOString() });
    const products = [
      { type: 'TENNIS_MATCH_WINNER', id: 'win', name: 'Who will win?', odds: [{ id: 'home', name: 'First player', value: 1.8 }] },
      { type: 'TENNIS_CORRECT_SET_SCORE', id: 'sets', name: 'Correct score (sets)', odds: [{ id: 'two-one', name: '2–1', value: 4.1 }] },
      { type: 'TENNIS_OPENING_GAME_WINNER', id: 'opening', name: 'Opening game winner', odds: [{ id: 'away', name: 'Second player', value: 2.3 }] },
      ...preMatchEvent.products,
    ];
    useLiveEvents.mockReturnValue({ events: [make('F2', undefined, 4), make('T2', 'TENNIS', 3), make('T3', 'TENNIS', 5),
      make('F1', 'FOOTBALL', 2), make('T1', 'TENNIS', 1, products)], feedState: 'open', isLoading: false });
    render(<EventList uiVariant="v2" />);
    const shelf = within(screen.getByRole('region', { name: 'Pre-match' }));
    expect(shelf.getAllByRole('article').map(el => el.getAttribute('aria-label'))).toEqual(['F1', 'T1', 'F2', 'T2', 'T3']);
    for (const name of ['F1', 'F2']) {
      expect(within(shelf.getByRole('article', { name })).getByText('Football')).toBeVisible();
    }
    expect(within(screen.getByRole('complementary', { name: 'Next live event' })).getByText('T1')).toBeInTheDocument();
    const card = within(shelf.getByRole('article', { name: 'T1' }));
    expect(card.getByText('Tennis')).toBeVisible();
    expect(card.getByText('Who will win?')).toBeInTheDocument();
    expect(card.getByText('2–1')).toBeInTheDocument();
    expect(card.queryByText('Draw')).not.toBeInTheDocument();
    fireEvent.click(card.getByRole('button', { name: /Opening game winner Second player/ }));
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', { eventId: 'T1', productId: 'opening', oddsId: 'away' }));
  });

  it('shows all eight live tennis markets, the actual server and a rally-out hitter, without football minute or draw', () => {
    const types = ['MATCH_WINNER', 'CORRECT_SET_SCORE', 'CURRENT_SET_WINNER', 'CURRENT_GAME_WINNER', 'NEXT_GAME_WINNER',
      'NEXT_POINT_WINNER', 'NEXT_OUT', 'DEUCE'];
    const tennis = { ...liveEvent, name: 'Court match', sport: 'TENNIS', eventId: 'court-1', home: 'First player', away: 'Second player',
      live: { phase: 'TENNIS_PLAY', bettingStatus: 'OPEN', currentMarkets: types.map((type, i) => ({
        ...buildLiveMarket({ marketId: `court-${i}`, marketType: `TENNIS_${type}`, marketVersion: 1, quoteVersion: 1 }), targetLabel: 'Set 2, game 3',
      })), incidentHistory: [{ type: 'TENNIS_POINT_WON', winner: 'AWAY', ending: { kind: 'RALLY_OUT', hitter: 'HOME' } }],
      tennisScore: { sets: [{ homeGames: 4, awayGames: 6 }], homeGames: 1, awayGames: 1, homePoints: 4, awayPoints: 3, server: 'AWAY', tiebreak: false } } };
    useLiveEvents.mockReturnValue({ events: [liveEvent, tennis], feedState: 'open', isLoading: false });
    const { rerender } = render(<EventList uiVariant="v2" />);
    const card = within(screen.getByRole('article', { name: tennis.name }));
    expect(card.getAllByRole('button')).toHaveLength(8);
    expect(card.getByRole('table', { name: /Live tennis score/ })).toHaveTextContent('AD');
    expect(card.getByRole('row', { name: /Second player Serving/ })).toBeInTheDocument();
    expect(card.getByText('First player hits out. Point to Second player.')).toBeInTheDocument();
    expect(card.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByRole('article', { name: liveEvent.name })).toBeInTheDocument();

    useLiveEvents.mockReturnValue({ events: [{ ...tennis, live: { ...tennis.live, bettingStatus: 'SUSPENDED', currentMarkets: [] } }],
      feedState: 'open', isLoading: false });
    rerender(<EventList uiVariant="v2" />);
    expect(card.getByText('Prices paused')).toBeVisible();
    expect(card.getByRole('list', { name: 'Tennis live market types' })).toHaveTextContent('Next point winner');
    expect(card.queryByRole('button')).not.toBeInTheDocument();
    useMarketVisibility.mockReturnValue({ ...openMarkets, hiddenMarketTypes: ['LIVE:TENNIS_NEXT_POINT_WINNER'] });
    rerender(<EventList uiVariant="v2" />);
    expect(card.getByRole('list', { name: 'Tennis live market types' })).not.toHaveTextContent('Next point winner');
    expect(card.getByRole('list', { name: 'Tennis live market types' })).toHaveTextContent('Match winner');
  });

  beforeEach(() => {
    axios.post.mockReset();
    axios.post.mockResolvedValue({});
    window.sessionStorage.clear();
  });

  it('renders live events first, shows accessible live markets, disables stale markets, and highlights both boards', async () => {
    useLiveEvents.mockReturnValue({
      events: [preMatchEvent, liveEvent],
      feedState: 'polling',
      isLoading: false,
    });

    const onSelectionPlaced = jest.fn();
    const selectedSelectionKeys = new Set([
      getPreMatchSelectionKey({ eventId: 'prematch-1', productId: 'product-1', oddsId: 'home' }),
      getLiveSelectionKey({ eventId: 'live-1', marketId: 'market-1', marketVersion: 1, selectionId: 'home' }),
    ]);

    render(
      <EventList
        onSelectionPlaced={onSelectionPlaced}
        selectedSelectionKeys={selectedSelectionKeys}
        uiVariant="v2"
      />,
    );

    const articles = screen.getAllByRole('article');
    expect(articles[0]).toHaveAccessibleName('Live Derby');
    expect(articles[1]).toHaveAccessibleName('Pre-match Clash');
    // The single live surface uses the full stage; a sparse pre-match card keeps its bounded width.
    expect(articles[0].parentElement).toHaveClass('col-12');
    expect(articles[0].parentElement).not.toHaveClass('col-xl-8');
    expect(articles[0].parentElement).not.toHaveClass('col-xl-4');
    expect(articles[1].parentElement).toHaveClass('col-12', 'col-xl-8');
    expect(articles[1].parentElement).not.toHaveClass('col-xl-4');
    expect(articles[0].querySelector('.event-market-grid')).toHaveClass('event-market-grid--compact');
    expect(articles[0].querySelectorAll('.event-market-card')).toHaveLength(6);

    expect(screen.getByRole('heading', { name: 'Live now' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Pre-match' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Events', level: 1 })).toBeInTheDocument();
    expect(screen.queryByText('Match desk', { exact: false })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Live now', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Pre-match', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Live Derby', level: 3 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Pre-match Clash', level: 3 })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Kickoff:/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Next live event' })).toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Match progress' })).toHaveAttribute('aria-valuenow', '33');
    expect(screen.getByRole('status')).toHaveTextContent('Live feed reconnecting. Polling fallback is active.');

    const liveSelection = screen.getByRole('button', { name: 'Select Next Corner Kick: Team A at 1.8' });
    const preMatchSelection = screen.getByRole('button', { name: 'Select 1X2 Team A at 1.5' });
    const suspendedSelection = screen.getByRole('button', { name: 'Select Next Red Card: Team A at 3.2' });
    const staleSelection = screen.getByRole('button', { name: 'Select Next Yellow Card: Team A at 2.4' });
    const missingExpirySelection = screen.getByRole('button', { name: 'Select Next Penalty: Team A at 5.1' });

    expect(liveSelection).toHaveClass('product-button--selected');
    expect(preMatchSelection).toHaveClass('product-button--selected');
    expect(liveSelection).toHaveAttribute('aria-pressed', 'true');
    expect(liveSelection.querySelector('.state-mark')).toHaveAttribute('aria-hidden', 'true');
    expect(liveSelection.querySelector('.state-mark')).toBeEmptyDOMElement();
    expect(preMatchSelection).toHaveAttribute('aria-pressed', 'true');
    expect(preMatchSelection.querySelector('.state-mark')).toHaveAttribute('aria-hidden', 'true');
    expect(preMatchSelection.querySelector('.state-mark')).toBeEmptyDOMElement();
    expect(suspendedSelection).toBeDisabled();
    expect(staleSelection).toBeDisabled();
    expect(missingExpirySelection).toBeDisabled();
    expect(screen.getByText('Quote v5')).toBeInTheDocument();
    expect(screen.getByText('Quote v6')).toBeInTheDocument();
    // Terminal (SETTLED/CLOSED, case-insensitively) markets are excluded from the rendered card
    // list entirely -- the count reflects only the 6 non-terminal markets out of the 8 supplied.
    expect(screen.queryByText('Quote v7')).toBeNull();
    expect(screen.queryByText('Quote v8')).toBeNull();
    expect(screen.queryByText('Quote v9')).toBeNull();
    expect(screen.getByText('6 markets')).toBeInTheDocument();

    fireEvent.click(liveSelection);

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'live-1',
      marketId: 'market-1',
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: 'home',
    }));
    await waitFor(() => expect(onSelectionPlaced).toHaveBeenCalledTimes(1));
    // The slip opens its Live tab for a live pick.
    expect(onSelectionPlaced).toHaveBeenCalledWith(BET_KIND.LIVE, 'LIVE:live-1:market-1:1:home');
  });

  it('keeps one Events H1 in loading and empty states', () => {
    useLiveEvents.mockReturnValue({
      events: [],
      feedState: 'connecting',
      isLoading: true,
    });

    const { rerender } = render(<EventList selectedSelectionKeys={new Set()} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Events', level: 1 })).toBeInTheDocument();

    useLiveEvents.mockReturnValue({
      events: [],
      feedState: 'polling',
      isLoading: false,
    });
    rerender(<EventList selectedSelectionKeys={new Set()} />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Events', level: 1 })).toBeInTheDocument();
    expect(screen.getByText('No events are available in the current live window.'))
      .toBeInTheDocument();
  });

  it('shows sanitized adjacent feedback when a live selection placement fails', async () => {
    useLiveEvents.mockReturnValue({
      events: [liveEvent],
      feedState: 'open',
      isLoading: false,
    });
    axios.post.mockRejectedValueOnce(new Error('ECONNRESET from event.internal'));

    render(<EventList selectedSelectionKeys={new Set()} />);
    fireEvent.click(screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team A at 1.8',
    }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Selection could not be added to your slip. Please try again.'
    );
    expect(screen.queryByText(/ECONNRESET|event\.internal/)).toBeNull();
  });

  it('keeps the latest live placement success authoritative when an older request fails later', async () => {
    const olderRequest = createDeferred();
    const latestRequest = createDeferred();
    const onSelectionPlaced = jest.fn();
    axios.post
      .mockReturnValueOnce(olderRequest.promise)
      .mockReturnValueOnce(latestRequest.promise);
    useLiveEvents.mockReturnValue({
      events: [buildPlacementRaceEvent()],
      feedState: 'open',
      isLoading: false,
    });

    render(
      <EventList
        onSelectionPlaced={onSelectionPlaced}
        selectedSelectionKeys={new Set()}
      />,
    );
    const olderSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team A at 1.8',
    });
    const latestSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team B at 2.2',
    });

    fireEvent.click(olderSelection);
    fireEvent.click(latestSelection);
    latestSelection.focus();

    expect(axios.post.mock.calls).toEqual([
      ['/api/event/odds', {
        eventId: 'live-1',
        marketId: 'placement-race',
        marketVersion: 4,
        quoteVersion: 7,
        selectionId: 'home-race',
      }],
      ['/api/event/odds', {
        eventId: 'live-1',
        marketId: 'placement-race',
        marketVersion: 4,
        quoteVersion: 7,
        selectionId: 'away-race',
      }],
    ]);

    await act(async () => {
      olderRequest.reject(new Error('older placement failed'));
      await olderRequest.promise.catch(() => undefined);
    });
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      latestRequest.resolve({ data: {} });
      await latestRequest.promise;
    });
    await waitFor(() => expect(onSelectionPlaced).toHaveBeenCalledTimes(1));
    expect(onSelectionPlaced).toHaveBeenCalledWith(BET_KIND.LIVE, 'LIVE:live-1:placement-race:4:away-race');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team B at 2.2',
    })).toBe(latestSelection);
    expect(latestSelection).toHaveFocus();
  });

  it('keeps the latest live placement failure authoritative when an older request succeeds later', async () => {
    const olderRequest = createDeferred();
    const latestRequest = createDeferred();
    const onSelectionPlaced = jest.fn();
    axios.post
      .mockReturnValueOnce(olderRequest.promise)
      .mockReturnValueOnce(latestRequest.promise);
    useLiveEvents.mockReturnValue({
      events: [buildPlacementRaceEvent()],
      feedState: 'open',
      isLoading: false,
    });

    render(
      <EventList
        onSelectionPlaced={onSelectionPlaced}
        selectedSelectionKeys={new Set()}
      />,
    );
    const olderSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team A at 1.8',
    });
    const latestSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team B at 2.2',
    });

    fireEvent.click(olderSelection);
    fireEvent.click(latestSelection);
    latestSelection.focus();

    await act(async () => {
      latestRequest.reject(new Error('latest placement failed'));
      await latestRequest.promise.catch(() => undefined);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Selection could not be added to your slip. Please try again.'
    );

    await act(async () => {
      olderRequest.resolve({ data: {} });
      await olderRequest.promise;
    });
    await waitFor(() => expect(onSelectionPlaced).toHaveBeenCalledTimes(1));
    expect(onSelectionPlaced).toHaveBeenCalledWith(BET_KIND.LIVE, 'LIVE:live-1:placement-race:4:home-race');
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Selection could not be added to your slip. Please try again.'
    );
    expect(screen.getByRole('button', {
      name: 'Select Next Corner Kick: Team B at 2.2',
    })).toBe(latestSelection);
    expect(latestSelection).toHaveFocus();
  });

  it('renders labelled Second Half Score selections with exact click identity', async () => {
    const scoreMarket = {
      marketId: 'live-1:SECOND_HALF_SCORE',
      marketType: 'SECOND_HALF_SCORE',
      marketVersion: 1,
      quoteVersion: 3,
      status: 'OPEN',
      quoteValidUntil: new Date(Date.now() + 60_000).toISOString(),
      selections: [
        {
          selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_0_0',
          side: 'NONE',
          label: '0 - 0',
          odds: 3.5,
        },
        {
          selectionId: 'live-1:SECOND_HALF_SCORE:1:OTHER',
          side: 'NONE',
          label: 'Other',
          odds: 5.25,
        },
      ],
    };
    useLiveEvents.mockReturnValue({
      events: [{
        ...liveEvent,
        live: {
          ...liveEvent.live,
          currentMarkets: [scoreMarket],
        },
      }],
      feedState: 'open',
      isLoading: false,
    });

    render(
      <EventList
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
      />,
    );

    const marketCard = document.querySelector(
      '[data-market-type="SECOND_HALF_SCORE"]',
    );
    expect(marketCard).not.toHaveClass('event-market-card--score');
    expect(marketCard.querySelector('.event-market-buttons'))
      .toHaveClass('event-market-buttons--score');
    expect(screen.getByText('Second Half Score')).toBeInTheDocument();

    const selection = screen.getByRole('button', {
      name: 'Select Second Half Score: Other at 5.25',
    });
    fireEvent.click(selection);

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'live-1',
      marketId: 'live-1:SECOND_HALF_SCORE',
      marketVersion: 1,
      quoteVersion: 3,
      selectionId: 'live-1:SECOND_HALF_SCORE:1:OTHER',
    }));
  });

  it('renders Second Half Time Result as a regular one-slot market', async () => {
    const resultMarket = {
      marketId: 'live-1:SECOND_HALF_TIME_RESULT',
      marketType: 'SECOND_HALF_TIME_RESULT',
      marketVersion: 1,
      quoteVersion: 3,
      status: 'OPEN',
      quoteValidUntil: new Date(Date.now() + 60_000).toISOString(),
      selections: [
        {
          selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:HOME',
          side: 'HOME',
          odds: 2.25,
        },
        {
          selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:DRAW',
          side: 'DRAW',
          odds: 3.2,
        },
        {
          selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:AWAY',
          side: 'AWAY',
          odds: 2.85,
        },
      ],
    };
    useLiveEvents.mockReturnValue({
      events: [{
        ...liveEvent,
        live: {
          ...liveEvent.live,
          currentMarkets: [resultMarket],
        },
      }],
      feedState: 'open',
      isLoading: false,
    });

    render(
      <EventList
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
      />,
    );

    const marketCard = document.querySelector(
      '[data-market-type="SECOND_HALF_TIME_RESULT"]',
    );
    expect(marketCard).not.toHaveClass('event-market-card--score');
    expect(marketCard.querySelector('.event-market-buttons'))
      .not.toHaveClass('event-market-buttons--score');
    expect(screen.getByText('Second Half Time Result')).toBeInTheDocument();

    const selection = screen.getByRole('button', {
      name: 'Select Second Half Time Result: Draw at 3.2',
    });
    fireEvent.click(selection);

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'live-1',
      marketId: 'live-1:SECOND_HALF_TIME_RESULT',
      marketVersion: 1,
      quoteVersion: 3,
      selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:DRAW',
    }));
  });

  it('shows an explicitly scoped offline event only to the acceptance view', () => {
    useLiveEvents.mockReturnValue({
      events: [{ ...preMatchEvent, visibility: 'OFFLINE' }],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(
      <EventList
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
      />,
    );
    expect(screen.queryByRole('article', { name: preMatchEvent.name })).toBeNull();

    rerender(
      <EventList
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
        visibleOfflineEventIds={new Set([preMatchEvent.eventId])}
      />,
    );
    expect(
      screen.getByRole('article', { name: preMatchEvent.name }),
    ).toBeInTheDocument();
  });

  it.each([['FOOTBALL', 'TENNIS'], ['TENNIS', 'FOOTBALL']])('never promotes a pre-match-only %s fixture to Next live', (sport, otherSport) => {
    const first = { ...preMatchEvent, sport, liveEnabled: false, time: new Date(Date.now() + 3600000).toISOString() };
    const next = { ...preMatchEvent, eventId: 'live-later', name: 'Later live match', sport: otherSport,
      time: new Date(Date.now() + 7200000).toISOString() };
    const feed = { events: [first, next], feedState: 'open', isLoading: false };
    useLiveEvents.mockReturnValue(feed);
    const { rerender } = render(<EventList uiVariant="v2" />);
    expect(screen.getByRole('complementary', { name: 'Next live event' })).toHaveTextContent(next.name);
    useLiveEvents.mockReturnValue({ ...feed, events: [first, { ...next, liveEnabled: false }] });
    rerender(<EventList uiVariant="v2" />);
    expect(screen.queryByRole('complementary', { name: 'Next live event' })).not.toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Pre-match' })).getAllByRole('article')).toHaveLength(2);
  });

  it.each(['v1', 'v2', 'v3'])(
    'shows the earliest scheduled live event when no match is live in %s',
    (uiVariant) => {
      const laterEvent = {
        ...preMatchEvent,
        eventId: 'prematch-later',
        name: 'Later Match',
        time: '2030-01-03T12:00:00.000Z',
      };
      const nextEvent = {
        ...preMatchEvent,
        eventId: 'prematch-next',
        name: 'Next Match',
        time: '2030-01-01T18:30:00.000Z',
      };
      useLiveEvents.mockReturnValue({
        events: [laterEvent, nextEvent],
        feedState: 'open',
        isLoading: false,
      });

      render(
        <EventList
          selectedSelectionKeys={new Set()}
          uiVariant={uiVariant}
        />,
      );

      const heading = screen.getByRole('heading', { name: 'Next live event' });
      const nextLiveCard = heading.closest('aside');
      expect(nextLiveCard).toHaveTextContent('Next Match');
      expect(nextLiveCard).not.toHaveTextContent('Later Match');
      expect(nextLiveCard.querySelector('time')).toHaveAttribute(
        'datetime',
        nextEvent.time,
      );
      expect(nextLiveCard).toHaveTextContent(
        'Pre-kickoff live markets open in the final countdown; '
          + 'in-play markets follow at kickoff.',
      );
    },
  );
});

describe('EventList kickoff countdown', () => {
  const KICKOFF_ISO = '2030-06-01T15:00:00.000Z';
  const KICKOFF_TIME = Date.parse(KICKOFF_ISO);

  const buildCountdownMarket = ({
    marketId,
    marketType,
    status = 'OPEN',
    quoteValidUntil = new Date(KICKOFF_TIME + 5 * 60_000).toISOString(),
    selections,
  }) => ({
    marketId,
    marketType,
    marketVersion: 1,
    quoteVersion: 1,
    status,
    quoteValidUntil,
    selections,
  });

  const kickoffTeamMarket = buildCountdownMarket({
    marketId: 'countdown-market-1',
    marketType: COUNTDOWN_LIVE_MARKET_TYPE.KICKOFF_TEAM,
    selections: [
      { selectionId: 'home', side: 'HOME', odds: 2.1 },
      { selectionId: 'away', side: 'AWAY', odds: 3.4 },
    ],
  });

  const firstMinuteGoalMarket = buildCountdownMarket({
    marketId: 'countdown-market-2',
    marketType: COUNTDOWN_LIVE_MARKET_TYPE.FIRST_MINUTE_GOAL,
    selections: [
      { selectionId: 'yes', side: 'YES', odds: 6.5 },
      { selectionId: 'no', side: 'NO', odds: 1.1 },
    ],
  });

  const buildCountdownEvent = (overrides = {}) => ({
    eventId: 'countdown-1',
    name: 'Countdown Derby',
    time: KICKOFF_ISO,
    visibility: 'ONLINE',
    status: 'NO_RESULT',
    home: 'Team A',
    away: 'Team B',
    products: [],
    live: {
      bettingStatus: 'OPEN',
      currentMarkets: [kickoffTeamMarket, firstMinuteGoalMarket],
    },
    ...overrides,
  });

  beforeEach(() => {
    axios.post.mockReset();
    axios.post.mockResolvedValue({});
    jest.useFakeTimers();
    // The retained-finished-card persistence (sessionStorage) must not leak between tests.
    window.sessionStorage.clear();
  });

  afterEach(() => {
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
    window.sessionStorage.clear();
  });

  it.each(['v1', 'v2', 'v3'])(
    'orders the single Live now section by live state and canonical kickoff in %s',
    (uiVariant) => {
      jest.setSystemTime(Date.parse('2030-06-01T14:55:00.000Z'));

      const buildActiveOrderingEvent = ({
        eventId,
        kickoffAt,
        name,
        time,
      }) => ({
        ...liveEvent,
        eventId,
        name,
        time,
        live: {
          ...liveEvent.live,
          kickoffAt,
          incidentHistory: [],
          currentMarkets: [],
        },
      });
      const buildCountdownOrderingEvent = ({
        eventId,
        kickoffAt,
        name,
        time,
      }) => buildCountdownEvent({
        eventId,
        name,
        time,
        live: {
          bettingStatus: 'OPEN',
          kickoffAt,
          currentMarkets: [],
        },
      });

      const activePrecedence = buildActiveOrderingEvent({
        eventId: 'active-a-precedence',
        name: 'Active Kickoff Precedence',
        time: '2030-06-01T18:00:00.000Z',
        kickoffAt: '2030-06-01T14:50:00.000Z',
      });
      const activeFallback = buildActiveOrderingEvent({
        eventId: 'active-b-fallback',
        name: 'Active Time Fallback',
        time: '2030-06-01T14:50:00.000Z',
        kickoffAt: null,
      });
      const activeLater = buildActiveOrderingEvent({
        eventId: 'active-c-later',
        name: 'Active Later Kickoff',
        time: '2030-06-01T14:52:00.000Z',
        kickoffAt: null,
      });
      const activeUnavailableFirst = buildActiveOrderingEvent({
        eventId: 'active-y-unavailable',
        name: 'Active Unavailable Y',
        time: 'not-an-event-time',
        kickoffAt: null,
      });
      const activeUnavailableSecond = buildActiveOrderingEvent({
        eventId: 'active-z-unavailable',
        name: 'Active Unavailable Z',
        time: '2030-06-01T13:00:00.000Z',
        kickoffAt: 'not-a-kickoff',
      });
      const countdownPrecedence = buildCountdownOrderingEvent({
        eventId: 'countdown-a-precedence',
        name: 'Countdown Kickoff Precedence',
        time: '2030-06-01T15:05:00.000Z',
        kickoffAt: '2030-06-01T15:00:00.000Z',
      });
      const countdownFallback = buildCountdownOrderingEvent({
        eventId: 'countdown-b-fallback',
        name: 'Countdown Time Fallback',
        time: '2030-06-01T15:00:00.000Z',
        kickoffAt: null,
      });
      const countdownLater = buildCountdownOrderingEvent({
        eventId: 'countdown-c-later',
        name: 'Countdown Later Kickoff',
        time: '2030-06-01T15:04:00.000Z',
        kickoffAt: null,
      });

      useLiveEvents.mockReturnValue({
        events: [
          countdownLater,
          activeUnavailableSecond,
          activeLater,
          countdownFallback,
          activeFallback,
          countdownPrecedence,
          activeUnavailableFirst,
          activePrecedence,
        ],
        feedState: 'open',
        isLoading: false,
      });

      render(<EventList selectedSelectionKeys={new Set()} uiVariant={uiVariant} />);

      const liveNowHeadings = screen.getAllByRole('heading', { name: 'Live now' });
      expect(liveNowHeadings).toHaveLength(1);
      const liveNowSection = liveNowHeadings[0].closest('section');
      const orderedCards = within(liveNowSection).getAllByRole('article');
      expect(orderedCards.map((card) => card.getAttribute('aria-label'))).toEqual([
        'Active Kickoff Precedence',
        'Active Time Fallback',
        'Active Later Kickoff',
        'Active Unavailable Y',
        'Active Unavailable Z',
        'Countdown Kickoff Precedence',
        'Countdown Time Fallback',
        'Countdown Later Kickoff',
      ]);

      orderedCards.slice(0, 5).forEach((card) => {
        expect(within(card).getByText('LIVE')).toBeInTheDocument();
      });
      orderedCards.slice(5).forEach((card) => {
        expect(within(card).getByText('KICKOFF SOON')).toBeInTheDocument();
        expect(within(card).getByRole('timer')).toHaveAccessibleName(/^Kickoff countdown:/);
      });
    },
  );

  it('preserves focused and selected live controls while keyed cards reorder on a feed update', async () => {
    jest.setSystemTime(Date.parse('2030-06-01T14:55:00.000Z'));
    const quoteValidUntil = '2030-06-01T16:00:00.000Z';
    const buildActiveEvent = ({
      eventId,
      home,
      kickoffAt,
      name,
      odds,
      quoteVersion,
    }) => ({
      ...liveEvent,
      eventId,
      name,
      time: kickoffAt,
      home,
      away: `${home} Away`,
      live: {
        ...liveEvent.live,
        kickoffAt,
        incidentHistory: [],
        currentMarkets: [buildLiveMarket({
          marketId: 'stable-market',
          marketType: 'NEXT_CORNER',
          marketVersion: 4,
          quoteVersion,
          quoteValidUntil,
          odds,
        })],
      },
    });
    const buildCountdownOrderingEvent = (eventId, name, kickoffAt) => buildCountdownEvent({
      eventId,
      name,
      time: kickoffAt,
      live: {
        bettingStatus: 'OPEN',
        kickoffAt,
        currentMarkets: [],
      },
    });
    const updateKickoff = (event, kickoffAt) => ({
      ...event,
      live: {
        ...event.live,
        kickoffAt,
        ...(typeof event.live.sequence === 'number'
          ? { sequence: event.live.sequence + 1 }
          : {}),
        currentMarkets: event.live.currentMarkets.map((market) => ({
          ...market,
          selections: market.selections.map((selection) => ({ ...selection })),
        })),
      },
    });
    const focusedEvent = buildActiveEvent({
      eventId: 'live-focused',
      name: 'Focused Live Event',
      home: 'Focused Home',
      kickoffAt: '2030-06-01T14:48:00.000Z',
      quoteVersion: 6,
      odds: 2.25,
    });
    const siblingEvent = buildActiveEvent({
      eventId: 'live-sibling',
      name: 'Sibling Live Event',
      home: 'Sibling Home',
      kickoffAt: '2030-06-01T14:50:00.000Z',
      quoteVersion: 7,
      odds: 3.1,
    });
    const countdownOne = buildCountdownOrderingEvent(
      'countdown-one',
      'Countdown One',
      '2030-06-01T15:00:00.000Z',
    );
    const countdownTwo = buildCountdownOrderingEvent(
      'countdown-two',
      'Countdown Two',
      '2030-06-01T15:02:00.000Z',
    );
    const selectedSelectionIdentity = {
      eventId: 'live-focused',
      marketId: 'stable-market',
      marketVersion: 4,
      selectionId: 'home',
    };
    const selectedSelectionKeys = new Set([
      getLiveSelectionKey(selectedSelectionIdentity),
    ]);

    useLiveEvents.mockReturnValue({
      events: [countdownTwo, focusedEvent, countdownOne, siblingEvent],
      feedState: 'open',
      isLoading: false,
    });
    const { rerender } = render(
      <EventList selectedSelectionKeys={selectedSelectionKeys} uiVariant="v2" />,
    );
    const getLiveNowCardNames = () => within(
      screen.getByRole('heading', { name: 'Live now' }).closest('section'),
    ).getAllByRole('article').map((card) => card.getAttribute('aria-label'));

    const focusedSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Focused Home at 2.25',
    });
    const siblingSelection = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Sibling Home at 3.1',
    });
    expect(focusedSelection).toHaveClass('product-button--selected');
    expect(siblingSelection).not.toHaveClass('product-button--selected');
    focusedSelection.focus();
    expect(document.activeElement).toBe(focusedSelection);
    expect(getLiveNowCardNames()).toEqual([
      'Focused Live Event',
      'Sibling Live Event',
      'Countdown One',
      'Countdown Two',
    ]);

    useLiveEvents.mockReturnValue({
      events: [
        updateKickoff(countdownOne, '2030-06-01T15:03:00.000Z'),
        updateKickoff(siblingEvent, '2030-06-01T14:47:00.000Z'),
        countdownTwo,
        updateKickoff(focusedEvent, '2030-06-01T14:53:00.000Z'),
      ],
      feedState: 'open',
      isLoading: false,
    });
    rerender(<EventList selectedSelectionKeys={selectedSelectionKeys} uiVariant="v2" />);

    expect(getLiveNowCardNames()).toEqual([
      'Sibling Live Event',
      'Focused Live Event',
      'Countdown Two',
      'Countdown One',
    ]);

    const focusedSelectionAfterUpdate = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Focused Home at 2.25',
    });
    const siblingSelectionAfterUpdate = screen.getByRole('button', {
      name: 'Select Next Corner Kick: Sibling Home at 3.1',
    });
    expect(focusedSelectionAfterUpdate).toBe(focusedSelection);
    expect(document.activeElement).toBe(focusedSelection);
    expect(focusedSelectionAfterUpdate).toHaveClass('product-button--selected');
    expect(siblingSelectionAfterUpdate).not.toHaveClass('product-button--selected');

    fireEvent.click(focusedSelectionAfterUpdate);

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      quoteVersion: 6,
      ...selectedSelectionIdentity,
    }));
  });

  it('keeps an event out of the live area before T-10 (still a normal pre-match card)', () => {
    jest.setSystemTime(KICKOFF_TIME - 10 * 60_000 - 60_000);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.queryByRole('heading', { name: 'Live now' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Pre-match' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Countdown Derby' })).toBeInTheDocument();
  });

  it('shows the event in the live area with an accessible countdown starting exactly at T-10', () => {
    jest.setSystemTime(KICKOFF_TIME - 10 * 60_000);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.getByRole('heading', { name: 'Starting soon' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Pre-match' })).toBeNull();

    const timer = screen.getByRole('timer');
    const countdownArticle = screen.getByRole('article', { name: 'Countdown Derby' });
    expect(timer).toHaveAccessibleName('Kickoff countdown: 10:00');
    expect(screen.getByText('KICKOFF SOON')).toBeInTheDocument();
    expect(countdownArticle.parentElement).toHaveClass('col-12');
    expect(countdownArticle.querySelector('.event-market-grid')).toHaveClass('event-market-grid--compact');
  });

  it('ticks the countdown down every second without leaking timers', async () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    const { unmount } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.getByRole('timer')).toHaveAccessibleName('Kickoff countdown: 05:00');

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('timer')).toHaveAccessibleName('Kickoff countdown: 04:59');

    await act(async () => {
      jest.advanceTimersByTime(3000);
    });
    expect(screen.getByRole('timer')).toHaveAccessibleName('Kickoff countdown: 04:56');

    const pendingTimersBeforeUnmount = jest.getTimerCount();
    expect(pendingTimersBeforeUnmount).toBeGreaterThan(0);
    unmount();
    expect(jest.getTimerCount()).toBe(pendingTimersBeforeUnmount - 1);
  });

  it('marks the countdown as urgent at one minute but not before it', () => {
    jest.setSystemTime(KICKOFF_TIME - 60_001);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    const { unmount } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('timer')).not.toHaveClass('event-countdown--urgent');
    unmount();

    jest.setSystemTime(KICKOFF_TIME - 60_000);
    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('timer')).toHaveAccessibleName('Kickoff countdown: 01:00');
    expect(screen.getByRole('timer')).toHaveClass('event-countdown--urgent');
  });

  it('renders the two countdown-only markets and routes selections through the existing live-slip mechanism', async () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList onSelectionPlaced={jest.fn()} selectedSelectionKeys={new Set()} uiVariant="v2" />);

    const kickoffTeamButton = screen.getByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' });
    const firstMinuteGoalButton = screen.getByRole('button', { name: 'Select Goal in First Minute: Yes at 6.5' });
    expect(kickoffTeamButton).toBeEnabled();
    expect(firstMinuteGoalButton).toBeEnabled();

    fireEvent.click(firstMinuteGoalButton);

    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'countdown-1',
      marketId: 'countdown-market-2',
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: 'yes',
    }));
  });

  it('renders ordinary pre-match products alongside the new live-slip markets during the countdown, routing each to its own board without remount', async () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    const event = buildCountdownEvent({
      products: [
        {
          id: 'product-1',
          type: '1X2',
          name: '1X2',
          odds: [
            { id: 'home', name: 'Team A', value: 1.5 },
            { id: 'draw', name: 'Draw', value: 3.1 },
            { id: 'away', name: 'Team B', value: 2.6 },
          ],
        },
      ],
    });
    useLiveEvents.mockReturnValue({
      events: [event],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList onSelectionPlaced={jest.fn()} selectedSelectionKeys={new Set()} uiVariant="v2" />);

    // Both product families are visible together on the same countdown card, each with its own
    // existing visual distinction (pre-match badge vs pre-kickoff live-slip section).
    expect(screen.getByText('Pre-match markets')).toBeInTheDocument();
    expect(screen.getByText('Pre-kickoff markets')).toBeInTheDocument();

    const preMatchButton = screen.getByRole('button', {
      name: 'Select 1X2 1: Team A in Countdown Derby at 1.5',
    });
    const kickoffTeamButton = screen.getByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' });
    const firstMinuteGoalButton = screen.getByRole('button', { name: 'Select Goal in First Minute: Yes at 6.5' });
    expect(preMatchButton).toBeEnabled();
    expect(kickoffTeamButton).toBeEnabled();
    expect(firstMinuteGoalButton).toBeEnabled();

    // Selecting the pre-match product routes through the existing Product1X2/ProductsList board...
    fireEvent.click(preMatchButton);
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'countdown-1',
      productId: 'product-1',
      oddsId: 'home',
    }));

    // ...while the new live-slip market routes through the existing generic market/selection board,
    // independently (different request shape, same generic mechanism used by ordinary live markets).
    fireEvent.click(kickoffTeamButton);
    await waitFor(() => expect(axios.post).toHaveBeenCalledWith('/api/event/odds', {
      eventId: 'countdown-1',
      marketId: 'countdown-market-1',
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: 'home',
    }));

    // Neither click unmounted/remounted the card: the same button elements are still present and
    // enabled afterward, proving no state loss from routing to two independent boards.
    expect(screen.getByRole('button', {
      name: 'Select 1X2 1: Team A in Countdown Derby at 1.5',
    })).toBe(preMatchButton);
    expect(screen.getByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' })).toBe(kickoffTeamButton);
  });

  it('excludes a countdown market card entirely once the server closes it (terminal status), even though the client clock is still pre-kickoff', () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    const event = buildCountdownEvent({
      live: {
        bettingStatus: 'OPEN',
        currentMarkets: [
          { ...kickoffTeamMarket, status: 'CLOSED' },
          firstMinuteGoalMarket,
        ],
      },
    });
    useLiveEvents.mockReturnValue({
      events: [event],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    // CLOSED is a terminal market status: the card is dropped entirely rather than shown disabled.
    expect(screen.queryByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' })).toBeNull();
    expect(screen.queryByText('Closed')).toBeNull();
    // The still-open sibling market is unaffected.
    expect(screen.getByRole('button', { name: 'Select Goal in First Minute: Yes at 6.5' })).toBeEnabled();
  });

  it('keeps a suspended (non-terminal) countdown market card visible but disabled', () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    const event = buildCountdownEvent({
      live: {
        bettingStatus: 'OPEN',
        currentMarkets: [
          { ...kickoffTeamMarket, status: 'SUSPENDED' },
          firstMinuteGoalMarket,
        ],
      },
    });
    useLiveEvents.mockReturnValue({
      events: [event],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    const kickoffTeamButton = screen.getByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' });
    expect(kickoffTeamButton).toBeDisabled();
    expect(screen.getByText('Temporarily suspended')).toBeInTheDocument();
  });

  it('keeps a market with an actually unknown, non-terminal status (e.g. SETTLEMENT_PENDING) visible rather than excluding it like a terminal SETTLED/CLOSED market', () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    const event = buildCountdownEvent({
      live: {
        bettingStatus: 'OPEN',
        currentMarkets: [
          { ...kickoffTeamMarket, status: 'SETTLEMENT_PENDING' },
          firstMinuteGoalMarket,
        ],
      },
    });
    useLiveEvents.mockReturnValue({
      events: [event],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    // Unlike a terminal SETTLED/CLOSED market, an unrecognized status is not excluded from the
    // rendered card list -- it stays visible, is treated as not currently selectable (per the
    // existing selectability rule, which only ever allows the exact OPEN status), and is labelled
    // with a clear, non-contradictory "Temporarily unavailable" rather than "Open".
    const kickoffTeamButton = screen.getByRole('button', { name: 'Select Kickoff Team: Team A at 2.1' });
    expect(kickoffTeamButton).toBeInTheDocument();
    expect(kickoffTeamButton).toBeDisabled();
    const kickoffTeamCard = kickoffTeamButton.closest('.event-market-card');
    expect(kickoffTeamCard).toHaveTextContent('Temporarily unavailable');
    // The sibling market genuinely is OPEN, so "Open" legitimately appears elsewhere on the page;
    // it must specifically not appear on *this* unknown-status market's own card.
    expect(kickoffTeamCard).not.toHaveTextContent('Open');
  });

  it('transitions cleanly to the live clock/scoreboard at kickoff based on authoritative server data', () => {
    jest.setSystemTime(KICKOFF_TIME - 30_000);
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent()],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByText('KICKOFF SOON')).toBeInTheDocument();
    expect(screen.queryByText('LIVE')).toBeNull();

    // Server marks the event as live even though, by client clock, it is only just at/near kickoff.
    const liveEvent = buildCountdownEvent({
      live: {
        phase: 'FIRST_HALF',
        kickoffAt: KICKOFF_ISO,
        minute: 0,
        homeScore: 0,
        awayScore: 0,
        bettingStatus: 'OPEN',
        incidentHistory: [],
        currentMarkets: [],
      },
    });
    useLiveEvents.mockReturnValue({
      events: [liveEvent],
      feedState: 'open',
      isLoading: false,
    });
    rerender(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.queryByText('KICKOFF SOON')).toBeNull();
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Match progress' })).toBeInTheDocument();
  });

  it('is backward compatible when the countdown event has no live block or markets yet', () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    useLiveEvents.mockReturnValue({
      events: [{
        eventId: 'countdown-bare',
        name: 'Bare Countdown Event',
        time: KICKOFF_ISO,
        visibility: 'ONLINE',
        status: 'NO_RESULT',
        home: 'Team A',
        away: 'Team B',
        products: [],
      }],
      feedState: 'open',
      isLoading: false,
    });

    expect(() => render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />)).not.toThrow();

    expect(screen.getByRole('heading', { name: 'Starting soon' })).toBeInTheDocument();
    expect(screen.getByText('Pre-kickoff markets opening soon…')).toBeInTheDocument();
  });

  it('retains the most recently finished live event, grouped under Recently finished (not Live now), with its final score and scheduled kickoff time', () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const finishedEvent = {
      eventId: 'finished-1',
      name: 'Finished Match',
      time: KICKOFF_ISO,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 3,
        awayScore: 1,
        bettingStatus: 'SUSPENDED',
        incidentHistoryComplete: true,
        incidentHistory: [
          { id: 'kickoff', type: 'KICK_OFF', minute: 0 },
          { id: 'goal', type: 'GOAL', side: 'HOME', minute: 12 },
          { id: 'yellow', type: 'YELLOW_CARD', side: 'AWAY', minute: 30 },
          { id: 'full-time', type: 'FULL_TIME', minute: 90 },
        ],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [finishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.queryByRole('heading', { name: 'Live now' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Recently finished' })).toBeInTheDocument();
    expect(screen.getByText('FULL-TIME')).toBeInTheDocument();
    const finishedCard = screen.getByRole('article', { name: 'Finished Match' });
    expect(finishedCard).toHaveTextContent('3');
    expect(finishedCard).toHaveTextContent('1');
    expect(finishedCard.parentElement).toHaveClass('col-12');
    expect(finishedCard.parentElement).not.toHaveClass('col-xl-8');
    expect(finishedCard.parentElement).not.toHaveClass('col-xl-4');
    expect(finishedCard.querySelector('time')).toHaveAttribute('datetime', KICKOFF_ISO);
    expect(finishedCard).toHaveTextContent('Key moments');
    expect(finishedCard.querySelector('.event-incidents')).toHaveTextContent("12' Team A goal");
    const timeline = finishedCard.querySelector('details');
    expect(timeline).not.toHaveAttribute('open');
    expect(screen.getByText('Full timeline (4)')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Full timeline (4)'));
    expect(timeline).toHaveAttribute('open');
    expect(Array.from(timeline.querySelectorAll('li')).map((item) => item.textContent)).toEqual([
      'Kick-off',
      "12' Team A goal",
      "30' Team B yellow card",
      'Full-time',
    ]);
  });

  it('keeps showing the retained finished card even after the server stops returning that event', async () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const finishedEvent = {
      eventId: 'finished-2',
      name: 'Finished Match Two',
      time: KICKOFF_ISO,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 0,
        awayScore: 0,
        bettingStatus: 'SUSPENDED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [finishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('article', { name: 'Finished Match Two' })).toBeInTheDocument();

    useLiveEvents.mockReturnValue({
      events: [],
      feedState: 'open',
      isLoading: false,
    });
    await act(async () => {
      rerender(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    });

    expect(screen.getByRole('article', { name: 'Finished Match Two' })).toBeInTheDocument();
    expect(screen.getByText('FULL-TIME')).toBeInTheDocument();
  });

  it.each(['FOOTBALL', 'TENNIS'])('retires the previous final when the next %s countdown starts', async (sport) => {
    const finishedEvent = {
      eventId: 'finished-3',
      name: 'Finished Match Three',
      time: KICKOFF_ISO,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 2,
        awayScore: 2,
        bettingStatus: 'SUSPENDED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    useLiveEvents.mockReturnValue({
      events: [finishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('article', { name: 'Finished Match Three' })).toBeInTheDocument();

    const nextKickoffIso = new Date(KICKOFF_TIME + 3 * 60 * 60 * 1000).toISOString();
    const incomingCountdownEvent = buildCountdownEvent({
      eventId: 'countdown-next',
      name: 'Next Countdown Match',
      sport,
      time: nextKickoffIso,
    });
    useLiveEvents.mockReturnValue({
      events: [finishedEvent, incomingCountdownEvent],
      feedState: 'open',
      isLoading: false,
    });
    // Advance the fake clock and let `useNow`'s own interval fire so the component
    // recomputes bucketing against the new "now", the same way it would in the browser.
    await act(async () => {
      jest.setSystemTime(KICKOFF_TIME + 3 * 60 * 60 * 1000 - 5 * 60_000);
      jest.advanceTimersByTime(1000);
    });
    rerender(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.queryByRole('article', { name: 'Finished Match Three' })).toBeNull();
    expect(screen.getByRole('article', { name: 'Next Countdown Match' })).toBeInTheDocument();
    expect(screen.getByText(sport === 'TENNIS' ? 'FIRST SERVE SOON' : 'KICKOFF SOON')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Recently finished' })).not.toBeInTheDocument();
    if (sport === 'TENNIS') {
      const guide = within(screen.getByRole('list', { name: 'Tennis live market types' }));
      expect(guide.getAllByRole('listitem')).toHaveLength(8);
      expect(guide.queryByRole('button')).not.toBeInTheDocument();
    }
    // The retained card was replaced, so its persisted snapshot must not linger either.
    expect(window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY)).toBeNull();
    const newFinal = { ...incomingCountdownEvent, live: { phase: 'FULL_TIME', occurredAt: nextKickoffIso,
      kickoffAt: nextKickoffIso, currentMarkets: [], incidentHistory: [] } };
    useLiveEvents.mockReturnValue({ events: [finishedEvent, newFinal], feedState: 'open', isLoading: false });
    rerender(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    const recent = within(screen.getByRole('region', { name: 'Recently finished' }));
    expect(recent.getAllByRole('article')).toHaveLength(1);
    expect(recent.getByRole('article', { name: newFinal.name })).toBeVisible();
    useLiveEvents.mockReturnValue({ events: [finishedEvent], feedState: 'open', isLoading: false });
    rerender(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(recent.queryByRole('article', { name: finishedEvent.name })).not.toBeInTheDocument();
  });

  it('rehydrates the retained finished card from sessionStorage after a refresh/reconnect remounts the component', async () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const finishedEvent = {
      eventId: 'finished-refresh',
      name: 'Finished Match Refresh',
      time: KICKOFF_ISO,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 4,
        awayScore: 2,
        bettingStatus: 'SUSPENDED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [finishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    const { unmount } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('article', { name: 'Finished Match Refresh' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY)).not.toBeNull();

    // Simulate a full page refresh/reconnect: the component tree is torn down and a brand new one
    // mounts, and by that point the backend's EventResultListener has already flipped the event to
    // OFFLINE so the public feed no longer returns it at all.
    unmount();
    useLiveEvents.mockReturnValue({
      events: [],
      feedState: 'open',
      isLoading: false,
    });
    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.getByRole('article', { name: 'Finished Match Refresh' })).toBeInTheDocument();
    expect(screen.getByText('FULL-TIME')).toBeInTheDocument();
  });

  it('does not resurrect a stale retained finished card on remount once the next event is already live (past its own T-10 countdown)', async () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const finishedEvent = {
      eventId: 'finished-stale',
      name: 'Finished Match Stale',
      time: KICKOFF_ISO,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 1,
        awayScore: 1,
        bettingStatus: 'SUSPENDED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [finishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    const { unmount } = render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
    expect(screen.getByRole('article', { name: 'Finished Match Stale' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY)).not.toBeNull();

    // Simulate a full page refresh/reconnect that lands well after the next event's own T-10
    // countdown has *already* elapsed into a genuinely in-progress match -- i.e. the client never
    // observes that event's countdown window at all, only its already-live snapshot. The server
    // retired the previous finished event as soon as that next event's own PRE_MATCH snapshot
    // landed (well before it went live), so the public feed here never returns the stale card.
    unmount();
    const nextKickoffIso = new Date(KICKOFF_TIME + 3 * 60 * 60 * 1000).toISOString();
    const alreadyLiveEvent = {
      eventId: 'already-live-next',
      name: 'Already Live Next Match',
      time: nextKickoffIso,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team C',
      away: 'Team D',
      products: [],
      live: {
        sequence: 12,
        occurredAt: new Date(KICKOFF_TIME + 3 * 60 * 60 * 1000 + 20 * 60_000).toISOString(),
        kickoffAt: nextKickoffIso,
        minute: 20,
        phase: 'FIRST_HALF',
        homeScore: 0,
        awayScore: 0,
        bettingStatus: 'OPEN',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [alreadyLiveEvent],
      feedState: 'open',
      isLoading: false,
    });
    await act(async () => {
      jest.setSystemTime(KICKOFF_TIME + 3 * 60 * 60 * 1000 + 20 * 60_000);
      render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);
      jest.advanceTimersByTime(1000);
    });

    expect(screen.queryByRole('article', { name: 'Finished Match Stale' })).toBeNull();
    expect(screen.getByRole('article', { name: 'Already Live Next Match' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY)).toBeNull();
  });

  it('clears a retained finished card once its acceptance-view authorization is revoked', async () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const offlineFinishedEvent = {
      eventId: 'finished-offline',
      name: 'Finished Offline Match',
      time: KICKOFF_ISO,
      visibility: 'OFFLINE',
      status: 'NO_RESULT',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 1,
        awayScore: 1,
        bettingStatus: 'SUSPENDED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    useLiveEvents.mockReturnValue({
      events: [offlineFinishedEvent],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(<EventList
      selectedSelectionKeys={new Set()}
      uiVariant="v2"
      visibleOfflineEventIds={new Set(['finished-offline'])}
    />);
    expect(screen.getByRole('article', { name: 'Finished Offline Match' })).toBeInTheDocument();

    await act(async () => {
      rerender(<EventList
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
        visibleOfflineEventIds={new Set()}
      />);
    });

    expect(screen.queryByRole('article', { name: 'Finished Offline Match' })).toBeNull();
    expect(window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY)).toBeNull();
  });

  it('does not render or erase a retained OFFLINE event before scoped authorization resolves', async () => {
    jest.setSystemTime(KICKOFF_TIME + 2 * 60 * 60 * 1000);
    const offlineFinishedEvent = {
      eventId: 'finished-auth-pending',
      name: 'Pending Authorization Match',
      time: KICKOFF_ISO,
      visibility: 'OFFLINE',
      status: 'RESULTED',
      home: 'Team A',
      away: 'Team B',
      products: [],
      live: {
        phase: 'FULL_TIME',
        kickoffAt: KICKOFF_ISO,
        occurredAt: '2030-06-01T16:48:00.000Z',
        homeScore: 2,
        awayScore: 0,
        bettingStatus: 'CLOSED',
        incidentHistory: [],
        currentMarkets: [],
      },
    };
    window.sessionStorage.setItem(
      RETAINED_FINISHED_EVENT_STORAGE_KEY,
      JSON.stringify(offlineFinishedEvent),
    );
    useLiveEvents.mockReturnValue({
      events: [],
      feedState: 'open',
      isLoading: false,
    });

    const { rerender } = render(<EventList
      isScopedAccessResolved={false}
      selectedSelectionKeys={new Set()}
      uiVariant="v2"
      visibleOfflineEventIds={new Set()}
    />);

    expect(screen.queryByRole('article', { name: offlineFinishedEvent.name })).toBeNull();
    expect(JSON.parse(
      window.sessionStorage.getItem(RETAINED_FINISHED_EVENT_STORAGE_KEY),
    )).toMatchObject({ eventId: offlineFinishedEvent.eventId });

    await act(async () => {
      rerender(<EventList
        isScopedAccessResolved
        selectedSelectionKeys={new Set()}
        uiVariant="v2"
        visibleOfflineEventIds={new Set([offlineFinishedEvent.eventId])}
      />);
    });

    expect(screen.getByRole('article', { name: offlineFinishedEvent.name }))
      .toBeInTheDocument();
  });

  it('suppresses the "Next live event" banner while a countdown event occupies the upper live area', () => {
    jest.setSystemTime(KICKOFF_TIME - 5 * 60_000);
    const laterPreMatchEvent = {
      eventId: 'prematch-later',
      name: 'Later Pre-match Fixture',
      time: new Date(KICKOFF_TIME + 4 * 60 * 60 * 1000).toISOString(),
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'Team C',
      away: 'Team D',
      products: [],
    };
    useLiveEvents.mockReturnValue({
      events: [buildCountdownEvent(), laterPreMatchEvent],
      feedState: 'open',
      isLoading: false,
    });

    render(<EventList selectedSelectionKeys={new Set()} uiVariant="v2" />);

    expect(screen.getByText('KICKOFF SOON')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Next live event' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Pre-match' })).toBeInTheDocument();
    expect(screen.getByRole('article', { name: 'Later Pre-match Fixture' })).toBeInTheDocument();
  });
});
