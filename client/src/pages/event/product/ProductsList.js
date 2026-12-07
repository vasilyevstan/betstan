import React from 'react';
import Product1X2 from './Product1X2';
import ProductCS from './ProductCS';
import ProductCustomMarkets from './ProductCustomMarkets';

const HandleProducts = ({
  away,
  eventId,
  eventName,
  hiddenMarketTypes = [],
  hiddenTemplateIds,
  home,
  onSelectionPlaced,
  products,
  resulted,
  selectedSelectionKeys,
  sport = 'FOOTBALL',
  uiVariant,
}) => (
  <>{(products ?? []).map((product) => {
    if (hiddenMarketTypes.includes(`PRE_MATCH:${product.type}`)) return null;
    if (sport === 'FOOTBALL' && product.type === '1X2') {
      return <Product1X2
        away={away}
        eventId={eventId}
        eventName={eventName}
        home={home}
        key={product.id}
        onSelectionPlaced={onSelectionPlaced}
        product={product}
        resulted={resulted}
        selectedSelectionKeys={selectedSelectionKeys}
        uiVariant={uiVariant}
      />;
    }

    if ((sport === 'FOOTBALL' && product.type === 'CS') || (sport === 'TENNIS'
      && ['TENNIS_MATCH_WINNER', 'TENNIS_CORRECT_SET_SCORE', 'TENNIS_OPENING_GAME_WINNER'].includes(product.type))) {
      return <ProductCS
        away={away}
        eventId={eventId}
        home={home}
        key={product.id}
        onSelectionPlaced={onSelectionPlaced}
        product={product}
        resulted={resulted}
        selectedSelectionKeys={selectedSelectionKeys}
        uiVariant={uiVariant}
      />;
    }

    return null;
  })}
  <ProductCustomMarkets
    eventId={eventId}
    eventName={eventName}
    hiddenTemplateIds={hiddenTemplateIds}
    onSelectionPlaced={onSelectionPlaced}
    resulted={resulted}
    selectedSelectionKeys={selectedSelectionKeys}
    uiVariant={uiVariant}
  /></>
);

export default HandleProducts;
