export const riskMarketName = (id, name) => id === 'LIVE:TENNIS_NEXT_OUT' ? 'Next rally out (hitter)' : name;

export const riskRuleNames = {
  MIN_STAKE: 'Minimum stake', MAX_STAKE: 'Maximum stake', DELAY_MS: 'Acceptance delay',
  MIN_ODDS: 'Minimum odds', MAX_ODDS: 'Maximum odds', MAX_RETURN: 'Maximum return',
  MAX_LEGS: 'Maximum selections', MAX_EVENTS: 'Maximum events', MAX_BUILDER_SELECTIONS: 'Maximum Builder selections',
  DENY: 'Block bets', MAX_SUBMISSIONS: 'Bet frequency', MAX_TURNOVER: 'Turnover limit',
  MAX_OPEN_STAKE: 'Open stake limit', MAX_OPEN_RETURN: 'Open return limit',
  MAX_OPERATOR_EXPOSURE: 'Operator exposure limit', MAX_CUSTOMER_LOSS: 'Customer loss limit',
  REPEAT_BET_COOLDOWN_MS: 'Repeat bet cooldown', PRE_KICKOFF_CUTOFF_MS: 'Pre-match betting cutoff',
  MAX_QUOTE_AGE_MS: 'Maximum quote age', MAX_NET_WIN: 'Maximum net win',
};
