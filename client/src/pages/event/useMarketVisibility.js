import { useEffect, useState } from 'react';
import axios from 'axios';
import { POLL_FALLBACK_MS } from './useLiveEvents';

const isIdList = (value, pattern) => Array.isArray(value) && value.every(id => typeof id === 'string' && pattern.test(id));

export default function useMarketVisibility() {
  const [visibility, setVisibility] = useState();
  useEffect(() => {
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const { data } = await axios.get('/api/backoffice/risk-centre/market-visibility', { timeout: 5000 });
        if (!Number.isSafeInteger(data?.revision) || data.revision < 0
          || !isIdList(data.hiddenMarketTypes, /^(PRE_MATCH|LIVE):[A-Z0-9_]+$/)
          || !isIdList(data.hiddenTemplateIds, /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,95}$/)) throw new Error('Invalid market visibility');
        if (active) setVisibility(data);
      } catch {
        if (active) setVisibility(null);
      } finally {
        pending = false;
      }
    };
    refresh();
    const timer = setInterval(refresh, POLL_FALLBACK_MS);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);
  return visibility;
}
