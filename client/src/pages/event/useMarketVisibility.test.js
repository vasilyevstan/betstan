import { act, renderHook } from '@testing-library/react';
import axios from 'axios';
import useMarketVisibility from './useMarketVisibility';
import { POLL_FALLBACK_MS } from './useLiveEvents';

jest.mock('axios', () => ({ get: jest.fn() }));

it('refreshes in place, masks bad reads, and restores valid prices without overlapping requests', async () => {
  jest.useFakeTimers();
  const closed = { revision: 14, hiddenMarketTypes: ['PRE_MATCH:CS'], hiddenTemplateIds: [] };
  const open = { ...closed, revision: 15, hiddenMarketTypes: [] };
  let first;
  axios.get.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
    .mockResolvedValueOnce({ data: { ...closed, hiddenMarketTypes: ['CS'] } })
    .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ data: open });
  try {
    const { result, unmount } = renderHook(useMarketVisibility);
    expect(result.current).toBeUndefined();
    await act(async () => { window.dispatchEvent(new Event('focus')); jest.advanceTimersByTime(POLL_FALLBACK_MS); });
    expect(axios.get).toHaveBeenCalledTimes(1);
    await act(async () => { first({ data: closed }); });
    expect(result.current).toEqual(closed);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(result.current).toBeNull();
    await act(async () => { jest.advanceTimersByTime(POLL_FALLBACK_MS); });
    expect(result.current).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(result.current).toEqual(open);
    unmount();
    jest.advanceTimersByTime(POLL_FALLBACK_MS);
    window.dispatchEvent(new Event('focus'));
    expect(axios.get).toHaveBeenCalledTimes(4);
  } finally { jest.useRealTimers(); }
});
