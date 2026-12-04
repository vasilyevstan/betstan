import React, { useLayoutEffect, useRef, useState } from 'react';
import axios from 'axios';

const wins = ['6-0', '6-1', '6-2', '6-3', '6-4', '7-5', '7-6'];
const scoreGroups = [wins, wins.map(score => score.split('-').reverse().join('-'))];
const scoreKey = s => `${s.homeGames}-${s.awayGames}`;
const setLabel = s => `${scoreKey(s)}${s.tiebreak ? ` (${s.tiebreak.homePoints}-${s.tiebreak.awayPoints})` : ''}`;
const isTiebreak = score => score === '7-6' || score === '6-7';
const homeWon = score => wins.includes(score);
const fromDraft = ({ score, points = '' }) => {
  if (!scoreGroups.some(group => group.includes(score))) return null;
  const [homeGames, awayGames] = score.split('-').map(Number);
  if (!isTiebreak(score)) return { homeGames, awayGames };
  if (!/^\d+$/.test(points)) return null;
  const loser = Number(points), winner = Math.max(7, loser + 2);
  if (!Number.isSafeInteger(winner)) return null;
  return { homeGames, awayGames, tiebreak: homeGames > awayGames
    ? { homePoints: winner, awayPoints: loser } : { homePoints: loser, awayPoints: winner } };
};
const sameSet = (a, b) => a && b && a.homeGames === b.homeGames && a.awayGames === b.awayGames
  && a.tiebreak?.homePoints === b.tiebreak?.homePoints && a.tiebreak?.awayPoints === b.tiebreak?.awayPoints;
const recordedSet = raw => {
  if (!raw) return null;
  const score = scoreKey(raw);
  if (!isTiebreak(score) && raw.tiebreak !== undefined) return null;
  const set = fromDraft({ score, points: raw.tiebreak?.[homeWon(score) ? 'awayPoints' : 'homePoints'] });
  return sameSet(set, raw) ? set : null;
};
const labels = {
  PENDING: 'Waiting for Gamecenter.', ACCEPTED: 'Gamecenter accepted this score.',
  STALE: 'The match advanced. Check the updated sets before saving again.', REJECTED: 'Gamecenter rejected this score.',
};
const button = 'btn backoffice-control backoffice-action';

export default function TennisResultForm({ event, createRequestId, disabled }) {
  const [{ confirmed, drafts, revision, conflict }, setEntry] = useState({
    confirmed: [], drafts: [], revision: null, conflict: false,
  });
  const [receipt, setReceipt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reading = useRef(false);
  const attempt = useRef(null);
  const form = useRef(null);
  const restoreFocus = useRef(false);
  const latest = receipt ?? event.resultRequest;
  const active = latest?.disposition === 'PENDING' || latest?.disposition === 'ACCEPTED';
  const locked = event.status === 'RESULTED';
  const rows = [0, 1, 2].map(i => confirmed[i] ? { score: scoreKey(confirmed[i]) } : drafts[i] ?? { score: '' });
  const split = rows[0].score && rows[1].score && homeWon(rows[0].score) !== homeWon(rows[1].score);
  const visible = rows.slice(0, split ? 3 : 2);
  const sets = visible.map((row, i) => confirmed[i] ?? fromDraft(row));
  const canSave = revision !== null && sets.every(Boolean) && confirmed.length < visible.length;

  useLayoutEffect(() => {
    if (restoreFocus.current && document.activeElement === document.body) form.current?.querySelector('select:not(:disabled)')?.focus();
    restoreFocus.current = false;
  }, [confirmed]);

  const loadScore = async () => {
    if (reading.current) return;
    reading.current = true;
    setError('');
    try {
      const { data } = await axios.get(`/api/event/events/${encodeURIComponent(event.eventId)}/markets`);
      const info = data?.event;
      const next = Array.isArray(info?.completedSets) && info.completedSets.length <= 3 ? info.completedSets.map(recordedSet) : null;
      if (info?.eventId !== event.eventId || info.sport !== 'TENNIS' || info.status !== 'NO_RESULT' ||
        info.home !== event.home || info.away !== event.away || !Number.isSafeInteger(info.resultRevision) || info.resultRevision < 0 ||
        !next || !next.every(Boolean) || confirmed.some((set, i) => !sameSet(set, next[i])) ||
        (next.length === 3 && homeWon(scoreKey(next[0])) === homeWon(scoreKey(next[1])))) {
        throw new Error('Current score unavailable.');
      }
      restoreFocus.current = form.current?.contains(document.activeElement);
      setEntry(current => {
        const contradictsDraft = next.some((set, i) => {
          const draft = current.drafts[i];
          return draft?.score && (draft.score !== scoreKey(set) ||
            (draft.points !== undefined && draft.points !== '' && !sameSet(fromDraft(draft), set)));
        });
        return { confirmed: next, revision: info.resultRevision, drafts: contradictsDraft ? [] : current.drafts, conflict: contradictsDraft };
      });
    } catch (e) {
      setError(e.response?.data?.message || 'Could not load the current score. Try again.');
    } finally { reading.current = false; }
  };
  const startEditing = () => { if (revision === null && !reading.current && !error) void loadScore(); };
  const invalidateRevision = () => setEntry(current => ({ ...current, revision: null }));
  const edit = (index, next) => {
    startEditing();
    setEntry(current => {
      const list = [...current.drafts];
      if (index < 2 && next.score !== list[index]?.score) list[2] = undefined;
      list[index] = next;
      return { ...current, drafts: list, conflict: false };
    });
  };
  const receive = (response, id) => {
    const r = response?.data?.resultRequest;
    if (r?.eventId !== event.eventId || r.requestId !== id || !Object.hasOwn(labels, r.disposition)) {
      throw new Error('Could not confirm the result. Retry the same request.');
    }
    attempt.current = null;
    setReceipt(r);
    invalidateRevision();
    if (r.disposition === 'STALE' || r.disposition === 'REJECTED') void loadScore();
  };
  const run = async task => {
    setBusy(true); setError('');
    try { await task(); } catch (e) { setError(e.response?.data?.message || e.message || 'Could not confirm the result. Try again.'); }
    finally { setBusy(false); }
  };
  const submit = e => {
    e.preventDefault();
    if (busy || disabled || !canSave) return;
    if (!attempt.current) attempt.current = {
      sport: 'TENNIS', eventId: event.eventId, requestId: createRequestId(), expectedRevision: revision, sets,
    };
    const payload = attempt.current;
    void run(async () => {
      try { receive(await axios.post('/api/backoffice/result', payload), payload.requestId); }
      catch (err) {
        if ([400, 404, 409].includes(err.response?.status)) { attempt.current = null; invalidateRevision(); }
        throw err;
      }
    });
  };
  return <section aria-label={`Tennis result for ${event.name}`}>
    {locked && <p>Final sets: {event.tennisResult?.sets?.map(setLabel).join(', ') || 'Score unavailable'}</p>}
    {latest && <p role="status">{labels[latest.disposition]} {latest.reason || ''}</p>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!locked && latest?.disposition === 'PENDING' && <button type="button" className={button} disabled={disabled || busy}
      onClick={() => run(async () => receive(await axios.get(`/api/backoffice/result/${encodeURIComponent(event.eventId)}/${encodeURIComponent(latest.requestId)}`), latest.requestId))}>
      Check status</button>}
    {!locked && !active && <form ref={form} onSubmit={submit} onFocus={startEditing} aria-label={`Final sets for ${event.name}`}>
      <p className="backoffice-help mt-0 mb-1" id={`set-order-${event.eventId}`}>Games per set, {event.home} first.</p>
      {conflict && confirmed.length < visible.length && <p role="status">The recorded score differs from your entry. Enter the remaining sets.</p>}
      <div className="backoffice-tennis-sets">
        {visible.map((row, i) => <div className="backoffice-field" key={i}>
          <label className="form-label" htmlFor={`set-${event.eventId}-${i}`}>Set {i + 1}{confirmed[i] ? ' (recorded)' : ''}</label>
          {confirmed[i] ? <output id={`set-${event.eventId}-${i}`}>{setLabel(confirmed[i])}</output> : <>
            <select id={`set-${event.eventId}-${i}`} className="form-select backoffice-control" required value={row.score}
              aria-describedby={`set-order-${event.eventId}`} disabled={disabled || busy || Boolean(attempt.current)}
              onChange={e => edit(i, { score: e.target.value })}>
              <option value="">Score</option>
              {scoreGroups.map((group, side) => <optgroup key={side} label={`${side ? event.away : event.home} wins`}>
                {group.map(score => <option key={score} value={score}>{score.replace('-', '–')}</option>)}
              </optgroup>)}
            </select>
            {isTiebreak(row.score) && <>
              <label className="form-label" htmlFor={`tb-${event.eventId}-${i}`}>{homeWon(row.score) ? event.away : event.home}’s tiebreak points</label>
              <input id={`tb-${event.eventId}-${i}`} className="form-control backoffice-control" type="number" inputMode="numeric" min="0" step="1" required
                aria-label={`${homeWon(row.score) ? event.away : event.home}’s tiebreak points for set ${i + 1}`}
                disabled={disabled || busy || Boolean(attempt.current)} value={row.points ?? ''}
                onChange={e => edit(i, { ...row, points: e.target.value })} />
            </>}
          </>}
        </div>)}
        {error && revision === null ? <button className={button} type="button" disabled={disabled || busy} onClick={loadScore}>Reload score</button>
          : <button className={`${button} backoffice-action--primary`} type="submit"
            disabled={disabled || busy || !canSave}>
            {busy ? 'Saving...' : attempt.current ? 'Retry save' : 'Save final result'}
          </button>}
      </div>
    </form>}
  </section>;
}
