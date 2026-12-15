import { useEffect, useState } from 'react';

export const MAINTENANCE_POLL_MS = 30 * 1000;

// The client image serves {"maintenance":false}; the release write fence answers
// the same path with {"maintenance":true}. Unreadable answers keep the last state.
const readMaintenance = async () => {
  const response = await window.fetch('/maintenance.json', { cache: 'no-store' });
  if (!response.ok) return null;
  const body = await response.json();
  return typeof body?.maintenance === 'boolean' ? body.maintenance : null;
};

const useMaintenanceNotice = () => {
  const [maintenance, setMaintenance] = useState(false);

  useEffect(() => {
    if (typeof window.fetch !== 'function') return undefined;
    let sequence = 0;
    const check = () => {
      if (document.visibilityState === 'hidden') return;
      const request = ++sequence;
      readMaintenance()
        .then((value) => {
          if (request === sequence && value !== null) setMaintenance(value);
        })
        .catch(() => undefined);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') check();
    };
    check();
    const timer = window.setInterval(check, MAINTENANCE_POLL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      sequence += 1;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return maintenance;
};

export default useMaintenanceNotice;
