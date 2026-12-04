import React from 'react';

function pointLabel(own, other, tiebreak) {
  if (tiebreak) return own;
  if (own >= 3 && other >= 3 && own > other) return 'AD';
  return ['0', '15', '30', '40'][Math.min(own, 3)];
}

export default function TennisScoreboard({ event }) {
  const score = event.live?.tennisScore;
  if (!Array.isArray(score?.sets)) return <p className="text-secondary">Tennis score unavailable</p>;
  const finished = event.live.phase === 'FULL_TIME';
  return <table className="table table-sm mb-0 align-middle event-tennis-scoreboard">
    <caption className="visually-hidden">{finished ? 'Final tennis score' : 'Live tennis score'} for {event.name}</caption>
    <thead><tr>
      <th scope="col">Player</th>
      {score.sets.map((_, i) => <th scope="col" key={i}>S{i + 1}</th>)}
      {!finished && [['Games', 'G'], score.tiebreak ? ['Tiebreak', 'TB'] : ['Points', 'Pts']].map(([label, short]) =>
        <th key={label} scope="col" aria-label={label}><span>{label}</span><abbr title={label}>{short}</abbr></th>)}
    </tr></thead>
    <tbody>{['home', 'away'].map((side) => {
      const other = side === 'home' ? 'away' : 'home';
      return <tr key={side}>
        <th scope="row">{event[side]}{!finished && score.server === side.toUpperCase() && <small className="d-block text-secondary">Serving</small>}</th>
        {score.sets.map((set, index) => <td key={index}>{set[`${side}Games`]}
          {set.tiebreak && <sup aria-label={`tiebreak points ${set.tiebreak[`${side}Points`]}`}>{set.tiebreak[`${side}Points`]}</sup>}
        </td>)}
        {!finished && <><td>{score[`${side}Games`]}</td><td>{pointLabel(score[`${side}Points`], score[`${other}Points`], score.tiebreak)}</td></>}
      </tr>;
    })}</tbody>
  </table>;
}
