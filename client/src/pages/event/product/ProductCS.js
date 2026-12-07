import React, { useRef, useState } from 'react';
import axios from 'axios';
import { BET_KIND, formatTennisSetScore, getPreMatchSelectionKey } from '../../../liveBettingUtils';

const PLACEMENT_ERROR = 'Selection could not be added to your slip. Please try again.';

const HandleCS = ({ away, eventId, home, onSelectionPlaced, product, resulted, selectedSelectionKeys, uiVariant }) => {
  const [placementError, setPlacementError] = useState('');
  const placementAttemptSequence = useRef(0);

  const handleClick = async (productId, oddsId, selectionKey) => {
    const attemptSequence = ++placementAttemptSequence.current;
    setPlacementError('');
    try {
      await axios.post('/api/event/odds', { eventId, productId, oddsId });
      if (attemptSequence === placementAttemptSequence.current) {
        setPlacementError('');
      }
      onSelectionPlaced?.(BET_KIND.PRE_MATCH, selectionKey);
    } catch {
      if (attemptSequence === placementAttemptSequence.current) {
        setPlacementError(PLACEMENT_ERROR);
      }
    }
  };

  return <div className="product-block product-block--cs">
    <h4 className="fw-semibold mb-2 product-block__title">{product.name}</h4>
    <div className={product.type?.startsWith('TENNIS_') ? 'product-tennis-grid' : 'product-cs-grid'}>
      {(product.odds ?? []).map((option) => {
        const selectionKey = getPreMatchSelectionKey({ eventId, productId: product.id, oddsId: option.id });
        const isSelected = selectionKey ? selectedSelectionKeys?.has(selectionKey) : false;
        const selectedClass = isSelected ? ' product-button--selected' : '';
        const label = (product.type === 'TENNIS_CORRECT_SET_SCORE'
          && formatTennisSetScore(option.outcomeKey ?? option.id, home, away)) || option.name;

        return <button
          key={option.id}
          aria-label={`Select ${product.name} ${label} at ${option.value}`}
          aria-pressed={Boolean(isSelected)}
          className={`btn product-button product-button--${uiVariant ?? 'v1'} product-button--labelled${selectedClass}${resulted ? ' disabled' : ''}`}
          disabled={resulted}
          type="button"
          onClick={() => handleClick(product.id, option.id, selectionKey)}
        >
          {isSelected ? <span className="state-mark" aria-hidden="true" /> : null}
          <span className="product-button__label">{label}</span>
          <strong className="product-button__value">{option.value}</strong>
        </button>;
      })}
    </div>
    {placementError ? (
      <p className="selection-feedback" role="alert">{placementError}</p>
    ) : null}
  </div>;
};

export default HandleCS;
