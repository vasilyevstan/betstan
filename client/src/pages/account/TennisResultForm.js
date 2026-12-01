import React, { useRef, useState } from 'react';
import axios from 'axios';

const setLabel = s => `${s.homeGames}-${s.awayGames}${s.tiebreak ? ` (${s.tiebreak.homePoints}-${s.tiebreak.awayPoints})` : ''}`;
const parseSets = value => {
  const scores = value.trim().split(/\s*,\s*/);
  if (scores.length < 2 || scores.length > 3) throw new Error('Enter two or three sets, separated by commas.');
  let home = 0, away = 0;
  const sets = scores.map(s => {
    const m = /^([0-7])\s*[-–]\s*([0-7])(?:\s*\((\d+)\s*[-–]\s*(\d+)\))?$/.exec(s);
    if (!m || Math.max(home, away) === 2) throw new Error('Check the set order. Stop when one player has won two sets.');
    const homeGames = Number(m[1]), awayGames = Number(m[2]), high = Math.max(homeGames, awayGames), low = Math.min(homeGames, awayGames);
    const result = { homeGames, awayGames };
    if (high === 7 && low === 6) {
      const h = Number(m[3]), a = Number(m[4]);
      if (!Number.isSafeInteger(h) || !Number.isSafeInteger(a) || Math.max(h, a) !== Math.max(7, Math.min(h, a) + 2)
        || (h > a) !== (homeGames > awayGames)) throw new Error('Add the tiebreak points after each 7-6 or 6-7 set, for example 7-6 (8-6).');
      result.tiebreak = { homePoints: h, awayPoints: a };
    } else if (m[3] || !((high === 6 && low <= 4) || (high === 7 && low === 5))) {
      throw new Error('Enter a completed set, such as 6-4, 7-5 or 7-6 (7-4).');
    }
    if (homeGames > awayGames) home++; else away++;
    return result;
  });
  if (Math.max(home, away) !== 2) throw new Error('The deciding set is missing. One player must win two sets.');
  return sets;
};

const labels = {
  PENDING: 'Waiting for Gamecenter.', ACCEPTED: 'Gamecenter accepted this score.',
  STALE: 'The match advanced. Review the current score before submitting again.', REJECTED: 'Gamecenter rejected this score.',
};

export default function TennisResultForm({ event, createRequestId, disabled }) {
  const [authority, setAuthority] = useState(null);
  const [text, setText] = useState('');
  const [receipt, setReceipt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const attempt = useRef(null);
  const latest = receipt ?? event.resultRequest;
  const active = latest?.disposition === 'PENDING' || latest?.disposition === 'ACCEPTED';
  const locked = event.status === 'RESULTED';
  const refresh = async task => {
    setBusy(true); setError('');
    try { await task(); } catch (e) { setError(e.response?.data?.message || e.message || 'Unable to load the result. Try again.'); }
    finally { setBusy(false); }
  };
  const review = () => refresh(async () => {
    const response = await axios.get(`/api/event/events/${encodeURIComponent(event.eventId)}/markets`);
    const info = response.data.event;
    if (info?.eventId !== event.eventId || info.sport !== 'TENNIS' || info.status !== 'NO_RESULT' ||
      !Number.isSafeInteger(info.resultRevision) || info.resultRevision < 0 || !Array.isArray(info.completedSets)) {
      throw new Error('The current tennis score is unavailable. Refresh before entering a result.');
    }
    setAuthority(info); setText(current => current || info.completedSets.map(setLabel).join(', ')); attempt.current = null;
  });
  const receive = (response, id) => {
    const r = response?.data?.resultRequest;
    if (r?.eventId !== event.eventId || r.requestId !== id || !Object.hasOwn(labels, r.disposition)) {
      throw new Error('The result request could not be confirmed. Retry to check the same request.');
    }
    setReceipt(r); setAuthority(null);
  };
  const submit = e => {
    e.preventDefault();
    refresh(async () => {
      const sets = parseSets(text);
      if (!attempt.current) attempt.current = createRequestId();
      const id = attempt.current;
      receive(await axios.post('/api/backoffice/result', {
        sport: 'TENNIS', eventId: event.eventId, requestId: id, expectedRevision: authority.resultRevision, sets,
      }), id);
    });
  };
  const button = 'btn backoffice-control backoffice-action';
  return <section aria-label={`Tennis result for ${event.name}`}>
    {locked && <p>Final sets: {event.tennisResult?.sets?.map(setLabel).join(', ') || 'Score unavailable'}</p>}
    {latest && <p role="status">{labels[latest.disposition]} {latest.reason || ''}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!locked && !authority && !active && <button className={button} disabled={disabled || busy} onClick={review}>Review and enter result</button>}
    {!locked && latest?.disposition === 'PENDING' && <button className={button} disabled={disabled || busy}
      onClick={() => refresh(async () => receive(await axios.get(`/api/backoffice/result/${encodeURIComponent(event.eventId)}/${encodeURIComponent(latest.requestId)}`), latest.requestId))}>
      Check result request</button>}
    {authority && !locked && !active && <form onSubmit={submit} aria-label={`Final sets for ${event.name}`}>
      <label className="form-label" htmlFor={`sets-${event.eventId}`}>Final sets · {event.home} first</label>
      <input id={`sets-${event.eventId}`} className="form-control backoffice-control" value={text} required maxLength={120}
        aria-describedby={`sets-help-${event.eventId}`} disabled={disabled || busy}
        onChange={e => { setText(e.target.value); setError(''); attempt.current = null; }} />
      <p className="backoffice-help" id={`sets-help-${event.eventId}`}>Enter sets in order, for example 4-6, 7-6 (7-5), 6-3.
        {' '}Confirmed sets: {authority.completedSets.map(setLabel).join(', ') || 'none'}.</p>
      <button className={`${button} backoffice-action--primary`} type="submit" disabled={disabled || busy}>Submit result request</button>
    </form>}
  </section>;
}
