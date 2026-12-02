import React, { useEffect, useRef, useState } from 'react';
import axios from 'axios';
import { BET_KIND } from '../../../liveBettingUtils';
import { createMarketRequestId, formatMarketOdds, marketError } from '../../../marketUi';

const choiceId = ({ origin, marketId, outcomeKey }) => `${origin}:${marketId}:${outcomeKey}`;

export default function TennisPrematchBuilder({ catalog, onSelectionPlaced }) {
  const [picked, setPicked] = useState([]);
  const [review, setReview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const active = useRef(true);
  const acting = useRef(false);
  const eventId = catalog.event.eventId;
  const choices = [
    ...(catalog.standardSelections ?? []).filter(s => s.pricingMethod === 'SCORE_MODEL'),
    ...(catalog.markets ?? []).filter(m => m.builderEligible && m.configuration.availability === 'OPEN')
      .flatMap(({ configuration }) => configuration.template.definition.outcomes.map(outcome => ({
        origin: 'TEMPLATE', marketId: configuration.marketId, outcomeKey: outcome.key, quoteRevision: configuration.revision,
        marketName: configuration.template.definition.name, label: outcome.label,
      }))),
  ];
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useEffect(() => {
    if (!review) return undefined;
    const timer = setTimeout(() => {
      setReview(null);
      setNotice('That price expired. Get a new price to add these picks.');
    }, Math.max(0, Date.parse(review.quote.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [review]);

  const run = async action => {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setNotice('');
    try { await action(); }
    catch (error) {
      if (active.current) {
        setReview(null);
        setNotice(error.response?.status === 401 ? 'Log in to add a Bet Builder to your slip.' : marketError(error));
      }
    } finally { acting.current = false; if (active.current) setBusy(false); }
  };
  const price = () => run(async () => {
    const selections = choices.filter(s => picked.includes(choiceId(s)))
      .map(({ origin, marketId, outcomeKey, quoteRevision }) => ({ origin, marketId, outcomeKey, quoteRevision }));
    const { data: boards } = await axios.get('/api/slip/boards');
    const board = boards?.PRE_MATCH;
    if (board && (board.status !== 'DRAFT' || !Number.isSafeInteger(board.boardRevision) || !board.boardFingerprint)) {
      throw new Error('Your pre-match slip is being reviewed. Try again when it finishes.');
    }
    const { data: quote } = await axios.post(`/api/event/events/${encodeURIComponent(eventId)}/market-quotes`, {
      kind: 'BUILDER', requestId: createMarketRequestId(), selections,
    });
    if (!quote || quote.eventId !== eventId || quote.kind !== 'BUILDER' || quote.sport !== 'TENNIS'
      || !quote.quoteId || !(quote.odds > 1) || !(Date.parse(quote.expiresAt) > Date.now())) {
      throw new Error('No current price for these picks. Request a new price.');
    }
    if (active.current) setReview({ quote, revision: board?.boardRevision ?? null, fingerprint: board?.boardFingerprint ?? null,
      replace: Boolean(board?.rows?.some(row => row.eventId === eventId)) });
  });
  const add = () => run(async () => {
    if (!review || Date.parse(review.quote.expiresAt) <= Date.now()) throw new Error('That price expired. Get a new price.');
    await axios.post('/api/slip/market-selection', { quoteId: review.quote.quoteId,
      expectedBoardRevision: review.revision, expectedBoardFingerprint: review.fingerprint, replaceEventSelections: review.replace });
    if (active.current) {
      setPicked([]); setReview(null); setNotice('Bet Builder added to your pre-match slip.');
      onSelectionPlaced?.(BET_KIND.PRE_MATCH);
    }
  });
  if (choices.length < 2) return null;
  return <details className="product-block product-block--custom">
    <summary className="fw-semibold product-block__title">Bet Builder</summary>
    <fieldset disabled={busy} className="border-0 p-0 mt-2">
      <legend className="fs-6">Choose 2–10 pre-match picks</legend>
      {choices.map(s => {
        const key = choiceId(s), checked = picked.includes(key);
        return <label key={key} className="d-flex align-items-center gap-2 py-2">
          <input type="checkbox" checked={checked} disabled={!checked && picked.length >= 10} onChange={() => {
            setReview(null); setNotice(''); setPicked(previous => checked ? previous.filter(k => k !== key) : [...previous, key]);
          }} />
          {s.marketName}: {s.label}
        </label>;
      })}
      {review ? <>
        <p role="status">Combined odds: <strong>{formatMarketOdds(review.quote.odds)}</strong></p>
        {review.replace && <p>This will replace the selections for this match in your pre-match slip.</p>}
        <button type="button" className="btn btn-shell" onClick={add}>
          {review.replace ? 'Replace with Bet Builder' : 'Add Bet Builder to slip'}
        </button>
      </> : <button type="button" className="btn btn-shell" disabled={picked.length < 2} onClick={price}>Get combined odds</button>}
    </fieldset>
    {notice && <p role="status" className="selection-feedback">{notice}</p>}
  </details>;
}
