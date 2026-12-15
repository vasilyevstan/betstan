const { test, expect } = require('@playwright/test');
const { writeFile } = require('node:fs/promises');
const { installFakeEventSource } = require('./support/fakeEventSource');
const {
  BET_KIND,
  createBackofficeEvents,
  createLiveBettingMockState,
  installAppApiMocks,
} = require('./support/mockAppApi');

const getBoard = (page, betKind) => page.locator(`section[aria-labelledby="slip-board-title-${betKind}"]`);

// The Slip shows one board at a time (the other panel stays mounted but hidden), and role queries
// skip hidden panels: select a kind's tab before acting on or asserting about its board.
const openSlipTab = async (page, betKind) => {
  const tab = page.getByRole('tab', { name: betKind === BET_KIND.LIVE ? /^Live\b/ : /^Pre-match\b/ });
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
};

const trackClientIssues = (page) => {
  const pageErrors = [];
  const apiFailures = [];

  page.on('pageerror', (error) => {
    pageErrors.push(error.message);
  });
  page.on('requestfailed', (request) => {
    if (request.url().includes('/api/')) {
      apiFailures.push(`${request.method()} ${new URL(request.url()).pathname}`);
    }
  });

  return { apiFailures, pageErrors };
};

// Dense sections retain the Bootstrap 1/2/3-column breakpoints. A single live/countdown/finished
// surface uses the full event stage so its regions can compact horizontally.
const REPRESENTATIVE_VIEWPORTS = [
  {
    label: '1600px',
    width: 1600,
    height: 1000,
    expectedColumns: 3,
    expectedCorrectScoreRows: [5, 5],
  },
  {
    label: '768px',
    width: 768,
    height: 1000,
    expectedColumns: 2,
    expectedCorrectScoreRows: [5, 5],
  },
  {
    label: '390px',
    width: 390,
    height: 844,
    expectedColumns: 1,
    expectedCorrectScoreRows: [2, 2, 2, 2, 2],
  },
];
const UI_VARIANTS = ['v1', 'v2', 'v3'];
const THEMES = ['dark', 'light'];

const createPopulatedBackofficeState = () => {
  const state = createLiveBettingMockState();
  state.backofficeEvents = createBackofficeEvents();
  state.backofficeActions = {};
  return state;
};

const createEventThroughBackoffice = async (page, state, label) => {
  const home = `${label} Home`;
  const away = `${label} Away`;
  const createdEvent = {
    eventId: 'backoffice-created',
    name: `${home} - ${away}`,
    home,
    away,
    time: '2030-01-01T12:15:00.000Z',
    status: 'NO_RESULT',
    visibility: 'ONLINE',
  };
  state.backofficeActions.new_event = {
    status: 201,
    body: { event: createdEvent },
    nextEvents: [...state.backofficeEvents, createdEvent],
  };

  await page.getByLabel('Home team').fill(home);
  await page.getByLabel('Away team').fill(away);
  await page.getByRole('button', { name: 'Create' }).click();

  await expect.poll(
    () => state.requestCount('POST /api/backoffice/new_event')
  ).toBe(1);
  const createRequest = state.requests.find(
    ({ key }) => key === 'POST /api/backoffice/new_event'
  );
  expect(createRequest?.body).toEqual({
    home,
    away,
    kickoffDelaySeconds: 15 * 60,
    requestId: expect.any(String),
  });
  await expect(page.locator('.alert[role="status"]')).toContainText(
    `${home} - ${away} was created.`
  );
  await expect(page.getByRole('article', { name: createdEvent.name })).toBeVisible();
  await expect.poll(() => state.requestCount('GET /api/backoffice')).toBe(2);
};

const getBackofficeLayout = (page) => page.locator('.backoffice-board').evaluate((board) => {
  const bounds = (element) => {
    const rect = element.getBoundingClientRect();
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
  };
  const overlaps = (left, right) => (
    left.left < right.right && right.left < left.right
    && left.top < right.bottom && right.top < left.bottom
  );
  const cardElements = Array.from(board.querySelectorAll('.backoffice-event'));
  const cardBounds = cardElements.map(bounds);
  const cards = cardElements.map((card, index) => {
    const cardBox = cardBounds[index];
    const identity = bounds(card.querySelector('.backoffice-event__identity'));
    const controls = bounds(card.querySelector('.backoffice-event__controls'));
    const scoreRow = bounds(card.querySelector('.backoffice-scores'));
    const homeScoreInput = bounds(card.querySelector('input[id^="backoffice-home-result-"]'));
    const awayScoreInput = bounds(card.querySelector('input[id^="backoffice-away-result-"]'));
    const saveResultButton = bounds(card.querySelector('button[type="submit"]'));
    const visibilityButton = bounds(card.querySelector('button[type="button"]'));
    const marketsLink = bounds(card.querySelector('a.backoffice-action'));
    const inputs = [homeScoreInput, awayScoreInput];
    const name = card.querySelector('.backoffice-event__name');
    const range = document.createRange();
    range.selectNodeContents(name);
    const nameBox = bounds(name);
    return {
      height: cardBox.height,
      width: cardBox.width,
      identityBounds: identity,
      controlsBounds: controls,
      scoreRowBounds: scoreRow,
      homeScoreInputBounds: homeScoreInput,
      awayScoreInputBounds: awayScoreInput,
      saveResultButtonBounds: saveResultButton,
      visibilityButtonBounds: visibilityButton,
      marketsLinkBounds: marketsLink,
      scoreWidth: homeScoreInput.width,
      scoreWidthDifference: Math.abs(homeScoreInput.width - awayScoreInput.width),
      scoreTopDifference: Math.abs(homeScoreInput.top - awayScoreInput.top),
      scoreLeft: homeScoreInput.left - cardBox.left,
      regionCollision: overlaps(identity, controls),
      identityPrecedesControls: identity.bottom <= controls.top || identity.right <= controls.left,
      actionCollision: [[saveResultButton, visibilityButton], [saveResultButton, marketsLink], [visibilityButton, marketsLink]]
        .some(([first, second]) => overlaps(first, second)),
      scoreActionCollision: inputs.some((input) => (
        overlaps(input, saveResultButton) || overlaps(input, visibilityButton) || overlaps(input, marketsLink)
      )),
      fullNameFits: Array.from(range.getClientRects()).every((rect) => (
        rect.left >= nameBox.left - 1 && rect.right <= nameBox.right + 1
        && rect.top >= nameBox.top - 1 && rect.bottom <= nameBox.bottom + 1
      )),
    };
  });
  const siblingCardIntersections = [];
  for (let firstIndex = 0; firstIndex < cardBounds.length; firstIndex += 1) {
    for (let secondIndex = firstIndex + 1; secondIndex < cardBounds.length; secondIndex += 1) {
      if (overlaps(cardBounds[firstIndex], cardBounds[secondIndex])) {
        siblingCardIntersections.push([firstIndex, secondIndex]);
      }
    }
  }
  const targets = Array.from(board.querySelectorAll('input, select, button, a.backoffice-action')).map(bounds);

  // Resolve computed colors (including color-mix) and alpha-composite local
  // surfaces. This checks rendered text/boundaries, not just token spelling.
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext('2d');
  const rgba = (color) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    return [red, green, blue, alpha / 255];
  };
  const blend = (foreground, background) => {
    const alpha = foreground[3] + background[3] * (1 - foreground[3]);
    return [
      ...foreground.slice(0, 3).map((channel, index) => (
        alpha ? (channel * foreground[3] + background[index] * background[3] * (1 - foreground[3])) / alpha : 0
      )),
      alpha,
    ];
  };
  const background = (element) => {
    let color = [0, 0, 0, 0];
    for (let ancestor = element; ancestor && color[3] < 1; ancestor = ancestor.parentElement) {
      color = blend(color, rgba(getComputedStyle(ancestor).backgroundColor));
    }
    return blend(color, [255, 255, 255, 1]);
  };
  const luminance = (color) => color.slice(0, 3).map((channel) => {
    const normalized = channel / 255;
    return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
  }).reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0);
  const contrast = (a, b) => {
    const values = [luminance(a), luminance(b)];
    return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
  };
  const texts = Array.from(board.querySelectorAll(
    '.backoffice-event__name, .backoffice-kickoff, .backoffice-state, .form-label, .backoffice-help, .backoffice-results-heading span, .backoffice-control:not(:disabled)'
  ));
  const enabledControls = Array.from(board.querySelectorAll('.backoffice-control:not(:disabled)'));
  const focused = board.querySelector(':focus');
  return {
    cards,
    siblingCardIntersections,
    boardWidth: bounds(board).width,
    horizontalCards: bounds(board).width >= 42 * parseFloat(getComputedStyle(document.documentElement).fontSize),
    documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    overflowingComponents: Array.from(board.querySelectorAll(
      '.backoffice-event, .backoffice-event__body, .backoffice-event__identity, .backoffice-event__controls, .backoffice-event__actions, .backoffice-field, .backoffice-discovery, .backoffice-feedback, .backoffice-state'
    )).filter((element) => element.scrollWidth > element.clientWidth + 1).map((element) => element.className),
    minTargetWidth: Math.min(...targets.map((target) => target.width)),
    minTargetHeight: Math.min(...targets.map((target) => target.height)),
    minTextContrast: Math.min(...texts.map((element) => contrast(rgba(getComputedStyle(element).color), background(element)))),
    minBoundaryContrast: Math.min(...enabledControls.map((element) => contrast(
      rgba(getComputedStyle(element).borderTopColor), background(element.parentElement)
    ))),
    focus: focused ? {
      outlineWidth: parseFloat(getComputedStyle(focused).outlineWidth),
      outlineStyle: getComputedStyle(focused).outlineStyle,
      contrast: contrast(rgba(getComputedStyle(focused).outlineColor), background(focused.parentElement)),
    } : null,
  };
});

// Result row above the action row; the action row shares the result grid's outer edges.
const expectBackofficeControlAlignment = (card, horizontal) => {
  const alignedWithinOnePixel = (first, second, relationship) => {
    expect(Math.abs(first - second), relationship).toBeLessThanOrEqual(1);
  };
  const home = card.homeScoreInputBounds;
  const away = card.awayScoreInputBounds;
  const save = card.saveResultButtonBounds;
  const visibility = card.visibilityButtonBounds;
  const markets = card.marketsLinkBounds;

  alignedWithinOnePixel(card.scoreRowBounds.left, card.controlsBounds.left, 'score row and controls left edges');
  alignedWithinOnePixel(card.scoreRowBounds.right, card.controlsBounds.right, 'score row and controls right edges');
  alignedWithinOnePixel(home.left, visibility.left, 'Home and Visibility left edges');
  alignedWithinOnePixel(save.right, markets.right, 'Save and Markets right edges');
  alignedWithinOnePixel(visibility.top, markets.top, 'Visibility and Markets top edges');
  alignedWithinOnePixel(visibility.bottom, markets.bottom, 'Visibility and Markets bottom edges');
  expect(save.bottom).toBeLessThanOrEqual(visibility.top);
  if (horizontal) {
    alignedWithinOnePixel(home.bottom, save.bottom, 'Home and Save bottom edges');
    alignedWithinOnePixel(save.left, markets.left, 'Save and Markets left edges');
  } else {
    alignedWithinOnePixel(home.left, save.left, 'Home and Save left edges');
    alignedWithinOnePixel(away.right, markets.right, 'Away and Markets right edges');
    expect(home.bottom).toBeLessThanOrEqual(save.top);
  }
};

const getTokenContrastMetrics = (locator, {
  backgroundToken,
  foregroundToken,
  surfaceSelector,
}) => locator.evaluate((element, options) => {
  const parseColor = (value) => {
    const normalized = value.trim();
    if (normalized.startsWith('#')) {
      const hex = normalized.slice(1);
      const expanded = hex.length === 3
        ? hex.split('').map((digit) => `${digit}${digit}`).join('')
        : hex;
      return [0, 2, 4].map((offset) => parseInt(expanded.slice(offset, offset + 2), 16));
    }

    const components = normalized.match(/[\d.]+/g);
    return components?.slice(0, 3).map(Number) ?? [];
  };
  const luminance = (rgb) => {
    const channels = rgb.map((channel) => {
      const normalized = channel / 255;
      return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    });
    return (0.2126 * channels[0]) + (0.7152 * channels[1]) + (0.0722 * channels[2]);
  };
  const contrast = (foreground, background) => {
    const foregroundLuminance = luminance(foreground);
    const backgroundLuminance = luminance(background);
    return (Math.max(foregroundLuminance, backgroundLuminance) + 0.05)
      / (Math.min(foregroundLuminance, backgroundLuminance) + 0.05);
  };

  const style = getComputedStyle(element);
  const surface = options.surfaceSelector
    ? element.closest(options.surfaceSelector)
    : element;
  const surfaceStyle = getComputedStyle(surface);
  const actualForeground = parseColor(style.color);
  const tokenForeground = parseColor(style.getPropertyValue(options.foregroundToken));
  const tokenBackground = parseColor(
    surfaceStyle.getPropertyValue(options.backgroundToken)
  );
  const bounds = element.getBoundingClientRect();

  return {
    contrast: contrast(tokenForeground, tokenBackground),
    height: bounds.height,
    usesForegroundToken: actualForeground.every(
      (channel, index) => channel === tokenForeground[index]
    ),
    width: bounds.width,
  };
}, { backgroundToken, foregroundToken, surfaceSelector });

// Ten distinct, plausible score/price pairs backing the Correct Score fixture below, shared
// between the fixture builder and the test assertions so they can never drift apart.
const CORRECT_SCORE_OPTIONS = [
  ['0 - 0', '11.08'], ['0 - 1', '8.74'], ['0 - 2', '16.27'], ['1 - 0', '10'],
  ['1 - 1', '7.3'], ['1 - 2', '10.65'], ['2 - 0', '19.23'], ['2 - 1', '14.04'],
  ['2 - 2', '20.49'], ['3 - 1', '23.33'],
];

const buildPreMatchProducts = (eventId, home, away) => [
  {
    id: `${eventId}-1x2`,
    type: '1X2',
    name: '1X2',
    odds: [
      { id: `${eventId}-home`, name: home, value: 1.9 },
      { id: `${eventId}-draw`, name: 'Draw', value: 3.1 },
      { id: `${eventId}-away`, name: away, value: 2.2 },
    ],
  },
  {
    id: `${eventId}-correct-score`,
    type: 'CS',
    name: 'Correct Score',
    odds: CORRECT_SCORE_OPTIONS.map(([name, value], index) => ({
      id: `${eventId}-cs-${index}`,
      name,
      value: Number(value),
    })),
  },
];

// Counts how many of the "Pre-match" section's sibling cards share the same top offset as the
// first one, i.e. how many columns the current viewport lays out in the first row.
const getPreMatchColumnCount = (page) => page.evaluate(() => {
  const heading = Array.from(document.querySelectorAll('h2'))
    .find((candidate) => candidate.textContent.trim() === 'Pre-match');
  const section = heading?.closest('section');
  const cards = Array.from(section?.querySelectorAll(':scope > .row > [class*="col-"]') ?? []);
  if (cards.length === 0) {
    return 0;
  }
  const firstTop = cards[0].getBoundingClientRect().top;
  return cards.filter((card) => Math.abs(card.getBoundingClientRect().top - firstTop) < 2).length;
});

const getSectionCardMetrics = (page, title) => page.evaluate((sectionTitle) => {
  const heading = Array.from(document.querySelectorAll('h2'))
    .find((candidate) => candidate.textContent.trim() === sectionTitle);
  const row = heading?.closest('section')?.querySelector(':scope > .row');
  const card = row?.querySelector(':scope > [class*="col-"]');
  if (!row || !card) {
    return null;
  }

  const rowBox = row.getBoundingClientRect();
  const cardBox = card.getBoundingClientRect();
  return {
    widthRatio: cardBox.width / rowBox.width,
    leftGap: cardBox.left - rowBox.left,
    rightGap: rowBox.right - cardBox.right,
  };
}, title);

const getLabelledButtonAlignment = (page, eventName) => page.evaluate((name) => {
  const card = Array.from(document.querySelectorAll('article[aria-label]'))
    .find((candidate) => candidate.getAttribute('aria-label') === name);
  const buttons = Array.from(card?.querySelectorAll('.product-1x2-grid .product-button--labelled') ?? []);

  return {
    buttonBottoms: buttons.map((button) => button.getBoundingClientRect().bottom),
    buttonHeights: buttons.map((button) => button.getBoundingClientRect().height),
    buttonTops: buttons.map((button) => button.getBoundingClientRect().top),
    buttonWidths: buttons.map((button) => button.getBoundingClientRect().width),
    valueBottoms: buttons.map((button) => (
      button.querySelector('.product-button__value')?.getBoundingClientRect().bottom
    )),
  };
}, eventName);

const getPreMatchRowBaselines = (page) => page.evaluate(() => {
  const heading = Array.from(document.querySelectorAll('h2'))
    .find((candidate) => candidate.textContent.trim() === 'Pre-match');
  const cards = Array.from(
    heading?.closest('section')?.querySelectorAll(':scope > .row > [class*="col-"] article') ?? [],
  );
  if (cards.length === 0) {
    return null;
  }
  const firstTop = cards[0].getBoundingClientRect().top;
  const firstRow = cards.filter(
    (card) => Math.abs(card.getBoundingClientRect().top - firstTop) < 2,
  );
  const topFor = (card, selector) => card.querySelector(selector)?.getBoundingClientRect().top;

  return {
    correctScoreTitleTops: firstRow.map((card) => topFor(card, '.product-block--cs .product-block__title')),
    oddsValueTops: firstRow.map((card) => topFor(card, '.product-block--1x2 .product-button__value')),
    oneXTwoTitleTops: firstRow.map((card) => topFor(card, '.product-block--1x2 .product-block__title')),
  };
});

const getCompactLiveGeometry = (page) => page.evaluate(() => {
  const liveHeading = Array.from(document.querySelectorAll('h2'))
    .find((candidate) => candidate.textContent.trim() === 'Starting soon');
  const preMatchHeading = Array.from(document.querySelectorAll('h2'))
    .find((candidate) => candidate.textContent.trim() === 'Pre-match');
  const liveCard = liveHeading?.closest('section')?.querySelector('article');
  const liveBody = liveCard?.querySelector('.event-card__live-body');
  const preMatchCards = Array.from(
    preMatchHeading?.closest('section')?.querySelectorAll(':scope > .row > [class*="col-"] article') ?? [],
  );
  if (!liveCard || !liveBody || preMatchCards.length === 0) {
    return null;
  }

  const firstPreMatchTop = preMatchCards[0].getBoundingClientRect().top;
  const firstPreMatchRow = preMatchCards.filter(
    (card) => Math.abs(card.getBoundingClientRect().top - firstPreMatchTop) < 2,
  );
  const regions = Array.from(liveBody.children).map((region) => {
    const bounds = region.getBoundingClientRect();
    return {
      bottom: bounds.bottom,
      left: bounds.left,
      right: bounds.right,
      top: bounds.top,
    };
  });
  const marketCards = Array.from(liveCard.querySelectorAll('.event-market-card'));
  const marketBounds = marketCards.map((card) => card.getBoundingClientRect());
  const firstMarketTop = marketBounds[0]?.top;
  const firstMarketRow = marketBounds.filter((bounds) => Math.abs(bounds.top - firstMarketTop) < 2);
  const marketButtonTops = marketCards.map(
    (card) => card.querySelector('.event-market-buttons')?.getBoundingClientRect().top ?? null,
  );
  const countdown = liveCard.querySelector('.event-countdown')?.getBoundingClientRect();
  const countdownSectionTitleTops = [
    liveCard.querySelector('.event-card__countdown-products > .event-card__section-title'),
    liveCard.querySelector('.event-card__countdown-markets > .event-card__section-title'),
  ].map((title) => title?.getBoundingClientRect().top ?? null);
  const statuses = Array.from(liveCard.querySelectorAll('.event-market-status')).map((status) => {
    const style = getComputedStyle(status);
    return {
      overflowWrap: style.overflowWrap,
      overflows: status.scrollWidth > status.clientWidth + 1,
      wordBreak: style.wordBreak,
    };
  });

  return {
    hasParallelRegions: regions.some((region, index) => regions
      .slice(index + 1)
      .some((other) => (
        Math.abs(region.left - other.left) > 2
        && Math.max(region.top, other.top) < Math.min(region.bottom, other.bottom)
      ))),
    liveHeight: liveCard.getBoundingClientRect().height,
    countdownRatio: countdown ? countdown.width / countdown.height : null,
    countdownSectionTitleTops,
    marketButtonTops,
    marketFirstRowCount: firstMarketRow.length,
    marketFirstRowHeightSpread: firstMarketRow.length > 0
      ? Math.max(...firstMarketRow.map((bounds) => bounds.height))
        - Math.min(...firstMarketRow.map((bounds) => bounds.height))
      : 0,
    preMatchRowHeight: Math.max(
      ...firstPreMatchRow.map((card) => card.getBoundingClientRect().height),
    ),
    regions,
    visualRegionOrderMatchesDom: regions
      .map((region, index) => ({ ...region, index }))
      .sort((first, second) => (
        Math.abs(first.top - second.top) >= 2
          ? first.top - second.top
          : first.left - second.left
      ))
      .every((region, visualIndex) => region.index === visualIndex),
    statuses,
  };
});

const getCorrectScoreGeometry = async (article) => {
  const buttons = article.locator('.product-cs-grid > *');
  return buttons.evaluateAll((elements) => {
    const rows = new Map();
    const sizes = [];
    for (const button of elements) {
      const bounds = button.getBoundingClientRect();
      const valueBounds = button.querySelector('.product-button__value')?.getBoundingClientRect();
      const top = Math.round(bounds.top);
      rows.set(top, (rows.get(top) ?? 0) + 1);
      sizes.push({
        height: bounds.height,
        valueFits: Boolean(
          valueBounds
          && valueBounds.left >= bounds.left
          && valueBounds.right <= bounds.right
        ),
        width: bounds.width,
      });
    }
    return { rowSizes: [...rows.values()], sizes };
  });
};

const getLiveMarketGridGeometry = async (article) => (
  article.locator('.event-market-grid--compact').evaluate((grid) => ({
    cards: Array.from(grid.querySelectorAll(':scope > .event-market-card')).map((card) => {
      const bounds = card.getBoundingClientRect();
      const style = getComputedStyle(card);
      return {
        gridColumnEnd: style.gridColumnEnd,
        gridColumnStart: style.gridColumnStart,
        width: bounds.width,
      };
    }),
    columns: getComputedStyle(grid).gridTemplateColumns
      .split(' ')
      .filter(Boolean)
      .length,
  }))
);

const getCountdownProductsGeometry = async (article) => (
  article.locator('.event-card__countdown-products').evaluate((container) => {
    const title = container.querySelector(':scope > .event-card__section-title');
    const titleBounds = title?.getBoundingClientRect();
    const productBounds = Array.from(container.querySelectorAll(':scope > .product-block'))
      .map((product) => product.getBoundingClientRect());
    const productLeft = Math.min(...productBounds.map((bounds) => bounds.left));

    return {
      headingAlignedWithProductDeck: Boolean(
        titleBounds && Math.abs(titleBounds.left - productLeft) < 1
      ),
      hasRedundantBetKindBadge: Boolean(
        container.querySelector(':scope > .event-card__badges, :scope > .event-card__section-header .event-card__badges')
      ),
    };
  })
);

const hasIntersectingElements = (page, selector) => page.evaluate((cardSelector) => {
  const boxes = Array.from(document.querySelectorAll(cardSelector)).map((element) => element.getBoundingClientRect());
  const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return boxes.some((box, index) => boxes.some((other, otherIndex) => otherIndex !== index && intersects(box, other)));
}, selector);

const hasDocumentHorizontalOverflow = (page) => page.evaluate(() => (
  document.documentElement.scrollWidth > window.innerWidth
));

// Container-level clipping check: a document-level overflow check alone would miss an element
// whose *own* content overflows its own box (e.g. a market/product card whose internal grid is
// wider than the card itself) while the outer page still happens to fit the viewport. Every
// matched element's own `scrollWidth` must not exceed its `clientWidth` (a 1px tolerance absorbs
// subpixel rounding).
const hasInternalOverflow = (page, selector) => page.evaluate((cardSelector) => (
  Array.from(document.querySelectorAll(cardSelector)).some((element) => element.scrollWidth > element.clientWidth + 1)
), selector);

const getMobileEventIntegrity = (page, eventName) => page.evaluate((name) => {
  const article = Array.from(document.querySelectorAll('article[aria-label]'))
    .find((candidate) => candidate.getAttribute('aria-label') === name);
  const stage = document.querySelector('.event-stage');
  const box = (element) => {
    const bounds = element.getBoundingClientRect();
    return {
      bottom: bounds.bottom,
      height: bounds.height,
      left: bounds.left,
      right: bounds.right,
      top: bounds.top,
      width: bounds.width,
    };
  };
  const intersects = (left, right) => (
    left.left < right.right - 0.5
    && right.left < left.right - 0.5
    && left.top < right.bottom - 0.5
    && right.top < left.bottom - 0.5
  );
  const containerSelector = [
    '.event-stage',
    '.event-group',
    '.event-card',
    '.event-card > .card-body',
    '.event-market-grid',
    '.event-market-card',
    '.event-market-card > .card-body',
    '.event-market-buttons',
    '.event-market-button',
    '.product-block',
    '.product-1x2-grid',
    '.product-cs-grid',
  ].join(', ');
  const overflowingContainers = Array.from(document.querySelectorAll(containerSelector))
    .filter((element) => element.scrollWidth > element.clientWidth + 1)
    .map((element) => element.className);
  const controls = Array.from(stage.querySelectorAll('button'))
    .filter((element) => element.checkVisibility())
    .map(box);
  const siblingIntersections = [];
  for (const group of document.querySelectorAll(
    '.event-group > .row, .event-market-grid, .event-market-buttons, .product-1x2-grid, .product-cs-grid'
  )) {
    const children = Array.from(group.children)
      .filter((element) => element.checkVisibility())
      .map((element) => ({ element, bounds: box(element) }));
    children.forEach((left, index) => children.slice(index + 1).forEach((right) => {
      if (intersects(left.bounds, right.bounds)) {
        siblingIntersections.push(`${left.element.className} <> ${right.element.className}`);
      }
    }));
  }
  const articleBounds = box(article);
  const textFailures = Array.from(article.querySelectorAll(
    'h3, h4, h5, p, time, .event-card__badge, .event-scoreboard__teams > span, .event-scoreboard__score > span, .event-market-meta > span, .event-market-status, .product-button__label, .product-button__value, .event-market-button > span, .event-market-button > strong'
  )).filter((element) => element.checkVisibility() && element.textContent.trim())
    .filter((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return Array.from(range.getClientRects()).some((bounds) => (
        bounds.width <= 0
        || bounds.height <= 0
        || bounds.left < articleBounds.left - 1
        || bounds.right > articleBounds.right + 1
        || bounds.top < articleBounds.top - 1
        || bounds.bottom > articleBounds.bottom + 1
      ));
    }).map((element) => `${element.className || element.tagName}: ${element.textContent.trim()}`);

  return {
    controls,
    documentOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    overflowingContainers,
    siblingIntersections,
    stageOverflow: stage.scrollWidth - stage.clientWidth,
    textFailures,
  };
}, eventName);

const getEventTypographyMetrics = (page) => page.evaluate(() => {
  const measure = (selector) => Array.from(document.querySelectorAll(selector))
    .filter((element) => element.checkVisibility())
    .map((element) => {
      const style = getComputedStyle(element);
      const fontSize = Number.parseFloat(style.fontSize);
      return {
        className: element.className || element.tagName,
        fontSize,
        lineHeight: style.lineHeight === 'normal'
          ? fontSize * 1.2
          : Number.parseFloat(style.lineHeight),
        text: element.textContent.trim(),
      };
    });
  const supporting = measure([
    '.event-card__badge',
    '.event-market-meta',
    '.event-market-status',
    '.event-scoreboard__teams',
    '.event-progress__labels',
    '.event-card__section-title',
    '.slip-board__title',
    '.slip-board__meta',
    '.slip-row-card__meta',
    '.slip-row-card__selection',
    '.stat-row--header > *',
  ].join(', '));
  const actionable = measure([
    '.presentation-option',
    '.app-nav-link',
    '.product-button__label',
    '.event-market-button',
    '.slip-action-primary',
    '.slip-action-secondary',
  ].join(', '));
  const score = measure('.event-scoreboard__score')[0];
  const numeric = Array.from(document.querySelectorAll([
    '.event-scoreboard__score',
    '.product-button__value',
    '.event-market-button strong',
    '.stat-row__wager',
    '.slip-row-card__odds',
    '.slip-board__summary',
    '.slip-board__actions input',
  ].join(', '))).filter((element) => element.checkVisibility()).map((element) => ({
    className: element.className || element.tagName,
    fontVariantNumeric: getComputedStyle(element).fontVariantNumeric,
  }));

  return { actionable, numeric, score, supporting };
});

const buildSiblingPreMatchEvent = (eventId, home, away, time) => ({
  eventId,
  name: `${home} - ${away}`,
  time,
  visibility: 'ONLINE',
  status: 'NO_RESULT',
  home,
  away,
  products: buildPreMatchProducts(eventId, home, away),
});

/** Fixture shared by the responsive event/market layout matrix: one countdown event carrying an
 * OPEN, a SUSPENDED, and a terminal SETTLED market (to exercise terminal-exclusion/suspended-
 * visibility together with layout), plus three plain pre-match siblings (to exercise the 3/2/1
 * column behavior with enough cards to fill a full row at the widest breakpoint). */
const buildResponsiveLayoutState = () => {
  const state = createLiveBettingMockState();
  const kickoffTime = Date.now() + 5 * 60_000;
  const kickoffAt = new Date(kickoffTime).toISOString();
  const quoteValidUntil = new Date(kickoffTime + 60_000).toISOString();
  const laterTime = new Date(kickoffTime + 6 * 60 * 60 * 1000).toISOString();

  state.events = [
    {
      eventId: 'countdown-1',
      name: 'South Henriton - Pfefferberg',
      time: kickoffAt,
      visibility: 'ONLINE',
      status: 'NO_RESULT',
      home: 'South Henriton',
      away: 'Pfefferberg',
      products: buildPreMatchProducts(
        'countdown-1',
        'South Henriton',
        'Pfefferberg',
      ),
      live: {
        kickoffAt,
        bettingStatus: 'OPEN',
        currentMarkets: [
          {
            marketId: 'kickoff-team',
            marketType: 'KICKOFF_TEAM',
            marketVersion: 1,
            quoteVersion: 1,
            status: 'OPEN',
            quoteValidUntil,
            selections: [
              { selectionId: 'home', side: 'HOME', odds: 1.85 },
              { selectionId: 'away', side: 'AWAY', odds: 2.05 },
            ],
          },
          {
            marketId: 'first-minute-goal',
            marketType: 'FIRST_MINUTE_GOAL',
            marketVersion: 1,
            quoteVersion: 1,
            status: 'SUSPENDED',
            quoteValidUntil,
            selections: [
              { selectionId: 'yes', side: 'YES', odds: 6.5 },
              { selectionId: 'no', side: 'NO', odds: 1.1 },
            ],
          },
          {
            // Terminal (SETTLED) markets are excluded from the rendered card list entirely.
            marketId: 'half-time-result',
            marketType: 'HALF_TIME_RESULT',
            marketVersion: 1,
            quoteVersion: 1,
            status: 'SETTLED',
            quoteValidUntil,
            selections: [
              { selectionId: 'home', side: 'HOME', odds: 2.2 },
            ],
          },
        ],
      },
    },
    buildSiblingPreMatchEvent('sibling-1', 'North Christopherborough United', 'Eastwick', laterTime),
    buildSiblingPreMatchEvent('sibling-2', 'Westfall', 'Southmoor', laterTime),
    buildSiblingPreMatchEvent('sibling-3', 'Ridgeport', 'Lakeview', laterTime),
  ];

  return state;
};

const buildCorrectScoreEvent = (eventId, home, away, time) => ({
  eventId,
  name: `${home} - ${away}`,
  time,
  visibility: 'ONLINE',
  status: 'NO_RESULT',
  home,
  away,
  products: buildPreMatchProducts(eventId, home, away),
});

/** Fixture for one sparse or three dense pre-match Correct Score boards. */
const buildCorrectScoreLayoutState = (eventCount = 1) => {
  const state = createLiveBettingMockState();
  const laterTime = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  const events = [
    buildCorrectScoreEvent('correct-score-1', 'Millhaven', 'Oakbridge', laterTime),
    buildCorrectScoreEvent('correct-score-2', 'Northpoint', 'Westhaven', laterTime),
    buildCorrectScoreEvent('correct-score-3', 'Southfield', 'Eastmoor', laterTime),
  ];
  state.events = events.slice(0, eventCount);

  return state;
};

test('live betting main page flow is deterministic without a backend', async ({ page }) => {
  const state = createLiveBettingMockState();
  const liveFeed = await installFakeEventSource(page);
  // A legacy bet whose stored `oddsName`/`winningSelection` is a raw internal live-selection
  // identifier (rather than an already human-readable label) -- exercises the My Bets defensive
  // normalization (`formatLegacyLiveSelectionLabel`) end-to-end.
  const legacyRawIdentifier = 'live-1:NEXT_CORNER:1:HOME';
  state.bets.push({
    _id: 'bet-legacy-live-identifier',
    slipId: 'legacy-live-identifier-1',
    status: 'WIN',
    wager: 4,
    timestamp: '2030-01-01T09:00:00.000Z',
    betKind: BET_KIND.LIVE,
    rows: [{
      _id: 'row-legacy-live-identifier',
      eventId: 'live-1',
      eventName: 'Raptors - Sharks',
      oddsId: 'legacy-oid',
      oddsValue: 1.8,
      oddsName: legacyRawIdentifier,
      productName: '',
      marketType: 'NEXT_CORNER',
      marketId: 'market-corner',
      marketVersion: 1,
      quoteVersion: 1,
      selectionId: 'home',
      side: 'HOME',
      timestamp: '2030-01-01T09:00:00.000Z',
      eventTime: '2030-01-01T12:00:00.000Z',
      betKind: BET_KIND.LIVE,
      status: 'WIN',
      winningSelection: legacyRawIdentifier,
    }],
  });
  await installAppApiMocks(page, state);
  const diagnostics = trackClientIssues(page);

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/?ui=v2', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  const liveArticle = page.getByRole('article', { name: state.fixtures.liveEventName });
  const preMatchArticle = page.getByRole('article', { name: state.fixtures.preMatchEventName });
  const liveBoard = getBoard(page, BET_KIND.LIVE);
  const preMatchBoard = getBoard(page, BET_KIND.PRE_MATCH);
  const articles = page.getByRole('article');

  await expect(page.getByRole('heading', { name: 'Live now' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Pre-match' })).toBeVisible();
  await expect(articles.nth(0)).toHaveAttribute('aria-label', state.fixtures.liveEventName);
  await expect(articles.nth(1)).toHaveAttribute('aria-label', state.fixtures.preMatchEventName);
  await expect(liveArticle.getByLabel('Score Raptors 1, Sharks 0')).toBeVisible();
  await expect(liveArticle.getByText("11' Sharks yellow card")).toBeVisible();
  // The fixture's Kickoff Team and Goal in First Minute markets are SETTLED (terminal): they are
  // excluded from the rendered card list entirely, leaving the 5 still-active markets.
  await expect(liveArticle.getByText('5 markets')).toBeVisible();
  await expect(liveArticle.locator('.event-market-card')).toHaveCount(5);
  await expect(liveArticle.getByText('Next Corner Kick', { exact: true })).toBeVisible();
  await expect(liveArticle.getByText('Next Yellow Card', { exact: true })).toBeVisible();
  await expect(liveArticle.getByText('Next Red Card', { exact: true })).toBeVisible();
  await expect(liveArticle.getByText('Next Penalty', { exact: true })).toBeVisible();
  await expect(liveArticle.getByText('Half Time Result', { exact: true })).toBeVisible();
  await expect(liveArticle.getByText('Kickoff Team', { exact: true })).toHaveCount(0);
  await expect(liveArticle.getByText('Goal in First Minute', { exact: true })).toHaveCount(0);
  await expect(preMatchArticle.getByRole('button', { name: state.fixtures.preMatchSelectionLabel })).toBeVisible();
  // A single live card uses the full event stage; the sparse pre-match card remains bounded.
  await expect(liveArticle.locator('..')).not.toHaveClass(/col-xl-8/);
  await expect(preMatchArticle.locator('..')).toHaveClass(/col-xl-8/);
  const liveBounds = await liveArticle.boundingBox();
  const preMatchBounds = await preMatchArticle.boundingBox();
  const marketCardBoxes = await liveArticle.locator('.event-market-card').evaluateAll((cards) => (
    cards.map((card) => card.getBoundingClientRect()).map(({ x, y, width, height }) => ({ x, y, width, height }))
  ));
  const boxesIntersect = (a, b) => (
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  );
  const hasIntersectingMarketCards = marketCardBoxes.some((box, index) => (
    marketCardBoxes.some((other, otherIndex) => otherIndex !== index && boxesIntersect(box, other))
  ));
  expect(liveBounds.width).toBeGreaterThan(preMatchBounds.width * 1.4);
  expect(hasIntersectingMarketCards).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.getByRole('button', { name: state.fixtures.preMatchSelectionLabel }).click();
  await expect(preMatchBoard.locator('.slip-row-card__selection')).toHaveText('Draw');
  // Jump-on-add: the Slip opens the tab of the kind that was just picked.
  await expect(page.getByRole('tab', { name: /^Pre-match\b/ })).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('button', { name: state.fixtures.liveInitialSelectionLabel }).click();
  await expect(liveBoard.locator('.slip-row-card__selection')).toHaveText('Raptors');
  await expect(page.getByRole('tab', { name: /^Live\b/ })).toHaveAttribute('aria-selected', 'true');
  await expect(preMatchBoard.locator('.bet-kind-badge')).toContainText('Pre-match');
  await expect(liveBoard.locator('.bet-kind-badge')).toContainText('Live');
  await expect(page.getByRole('button', { name: state.fixtures.preMatchSelectionLabel })).toHaveClass(/product-button--selected/);
  await expect(page.getByRole('button', { name: state.fixtures.liveInitialSelectionLabel })).toHaveClass(/product-button--selected/);

  await openSlipTab(page, BET_KIND.PRE_MATCH);
  await page.getByLabel('Wager for PRE-MATCH SLIP').fill('14');
  await openSlipTab(page, BET_KIND.LIVE);
  await page.getByLabel('Wager for LIVE SLIP').fill('9');
  await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toHaveValue('14');
  await expect(page.getByLabel('Wager for LIVE SLIP')).toHaveValue('9');

  state.applyLiveSnapshot(state.snapshots.sequence2);
  await liveFeed.emitSnapshot(state.snapshots.sequence2);
  await expect(liveArticle.getByLabel('Score Raptors 1, Sharks 1')).toBeVisible();
  await expect(liveArticle.getByText("18' Sharks goal")).toBeVisible();
  await expect(liveArticle.getByText("11' Sharks yellow card")).toHaveCount(0);
  await expect(page.getByRole('button', { name: state.fixtures.liveUpdatedAwaySelectionLabel })).toBeVisible();
  await expect(page.getByRole('button', { name: state.fixtures.liveUpdatedHomeSelectionLabel })).toBeVisible();

  await liveFeed.emitSnapshot(state.snapshots.sequence2Ignored);
  await liveFeed.emitSnapshot(state.snapshots.sequence1Ignored);
  await expect(liveArticle.getByLabel('Score Raptors 1, Sharks 1')).toBeVisible();
  await expect(page.getByRole('button', { name: state.fixtures.liveUpdatedAwaySelectionLabel })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Select Next Corner Kick: Sharks at 9.9' })).toHaveCount(0);

  await page.getByRole('button', { name: state.fixtures.liveUpdatedAwaySelectionLabel }).click();
  await expect(liveBoard.locator('.slip-row-card__selection')).toHaveText('Sharks');
  await expect(preMatchBoard.locator('.slip-row-card__selection')).toHaveText('Draw');
  await expect(page.getByRole('button', { name: state.fixtures.preMatchSelectionLabel })).toHaveClass(/product-button--selected/);
  await expect(page.getByRole('button', { name: state.fixtures.liveUpdatedAwaySelectionLabel })).toHaveClass(/product-button--selected/);
  await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toHaveValue('14');
  await expect(page.getByLabel('Wager for LIVE SLIP')).toHaveValue('9');

  await liveBoard.getByRole('button', { name: 'BET!' }).click();
  await expect.poll(() => state.submissions.length).toBe(1);
  expect(state.getLastSubmission()).toMatchObject({
    betKind: BET_KIND.LIVE,
    slipId: 'live-draft-1',
    wager: 9,
    placementAttemptId: expect.any(String),
    expectedBoardRevision: 2,
    expectedBoardFingerprint: 'live-draft-1-fingerprint-2',
  });
  expect(state.getLastSubmission().rows.map((row) => row.betKind)).toEqual([BET_KIND.LIVE]);
  await expect(liveBoard.getByRole('button', { name: 'Awaiting review…' })).toBeDisabled();
  await expect(page.getByLabel('Wager for LIVE SLIP')).toBeDisabled();
  await openSlipTab(page, BET_KIND.PRE_MATCH);
  await expect(preMatchBoard.getByRole('button', { name: 'BET!' })).toBeEnabled();
  await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toBeEnabled();

  await page.reload({ waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();
  // Both boards have rows after the reload, so the Slip starts on Pre-match.
  await expect(page.getByRole('tab', { name: /^Pre-match\b/ })).toHaveAttribute('aria-selected', 'true');
  await openSlipTab(page, BET_KIND.LIVE);
  await expect(liveBoard.getByRole('button', { name: 'Awaiting review…' })).toBeDisabled();
  await expect(page.getByLabel('Wager for LIVE SLIP')).toBeDisabled();
  await expect(preMatchBoard.locator('.slip-row-card__selection')).toHaveText('Draw');
  await expect.poll(async () => (await liveFeed.getMetrics()).created).toBe(2);
  await expect.poll(async () => (await liveFeed.getMetrics()).closed).toBe(1);
  await expect.poll(async () => (await liveFeed.getMetrics()).open).toBe(1);

  const boardsBeforeDecline = state.requestCount('GET /api/slip/boards');
  state.applyModerationDecline();
  await liveFeed.emitSnapshot(state.snapshots.sequence3);
  await expect.poll(() => state.requestCount('GET /api/slip/boards'), { timeout: 5000 }).toBeGreaterThan(boardsBeforeDecline);
  await expect(liveBoard.getByText('Declined: Quote changed')).toBeVisible();
  await expect(liveBoard.getByText('Current quote 2.35')).toBeVisible();
  await expect(liveBoard.getByText('Quote v3')).toBeVisible();
  await expect(page.getByLabel('Wager for LIVE SLIP')).toBeEnabled();
  await expect(page.getByRole('button', { name: state.fixtures.liveReplacementSelectionLabel })).toBeVisible();
  await expect(preMatchBoard.locator('.slip-row-card__selection')).toHaveText('Draw');
  await openSlipTab(page, BET_KIND.PRE_MATCH);
  await expect(preMatchBoard.getByRole('button', { name: 'BET!' })).toBeEnabled();
  await openSlipTab(page, BET_KIND.LIVE);

  await page.getByLabel('Wager for LIVE SLIP').fill('13');
  await page.getByRole('button', { name: state.fixtures.liveReplacementSelectionLabel }).click();
  await expect(liveBoard.locator('.slip-row-card__odds')).toHaveText('2.35');
  await expect(page.getByLabel('Wager for LIVE SLIP')).toHaveValue('13');
  await liveBoard.getByRole('button', { name: 'BET!' }).click();
  await expect.poll(() => state.submissions.length).toBe(2);
  expect(state.getLastSubmission()).toMatchObject({
    betKind: BET_KIND.LIVE,
    slipId: 'live-draft-2',
    wager: 13,
    placementAttemptId: expect.any(String),
    expectedBoardRevision: 2,
    expectedBoardFingerprint: 'live-draft-2-fingerprint-2',
    rows: [
      expect.objectContaining({
        quoteVersion: 3,
        oddsValue: 2.35,
      }),
    ],
  });
  await expect(liveBoard.getByRole('button', { name: 'Awaiting review…' })).toBeDisabled();

  await page.getByRole('link', { name: 'My bets' }).click();
  const main = page.locator('main');
  const declinedCard = main.locator('.my-bets-card').filter({ hasText: 'Declined: Quote changed' }).first();
  const preMatchHistoryCard = main.locator('.my-bets-card').filter({ hasText: 'Historic Derby' }).first();
  const legacyIdentifierCard = main.locator('.my-bets-card[data-slip-id="legacy-live-identifier-1"]');

  await expect(declinedCard).toContainText('Live');
  await declinedCard.getByRole('button', { name: /^Bet details/ }).click();
  await legacyIdentifierCard.getByRole('button', { name: /^Bet details/ }).click();
  await expect(declinedCard).toContainText('Void · Manual void');
  await expect(preMatchHistoryCard).toContainText('Pre-match');
  // The raw stored identifier is never rendered verbatim -- it is normalized into a readable
  // "<market>: <side>" label derived from the row's own structured live fields.
  await expect(legacyIdentifierCard).toContainText('Next Corner Kick: Raptors');
  await expect(legacyIdentifierCard).toContainText('Won · Winner: Next Corner Kick: Raptors');
  await expect(page.getByText(legacyRawIdentifier, { exact: false })).toHaveCount(0);

  const betTypeFilters = page.getByRole('group', { name: 'Filter bets by type' });
  await page.getByRole('button', { name: 'Filters', exact: true }).click();
  await betTypeFilters.getByRole('button', { name: 'LIVE' }).click();
  await expect(declinedCard).toBeVisible();
  await expect(legacyIdentifierCard).toBeVisible();
  await expect(preMatchHistoryCard).toHaveCount(0);
  await expect(betTypeFilters.getByRole('button', { name: 'LIVE' }))
    .toHaveAttribute('aria-pressed', 'true');

  await betTypeFilters.getByRole('button', { name: 'PRE-MATCH' }).click();
  await expect(main.locator('.my-bets-card').filter({ hasText: 'Historic Derby' })).toBeVisible();
  await expect(main.locator('.my-bets-card').filter({ hasText: 'Declined: Quote changed' })).toHaveCount(0);

  await betTypeFilters.getByRole('button', { name: 'ALL TYPES' }).click();
  await expect(main.locator('.my-bets-card').filter({ hasText: 'Declined: Quote changed' })).toBeVisible();
  await expect(main.locator('.my-bets-card').filter({ hasText: 'Historic Derby' })).toBeVisible();
  await expect.poll(async () => (await liveFeed.getMetrics()).open).toBe(0);
  await expect.poll(async () => (await liveFeed.getMetrics()).closed).toBe(2);

  expect(state.unhandledRequests).toEqual([]);
  expect(diagnostics.pageErrors).toEqual([]);
  expect(diagnostics.apiFailures).toEqual([]);
});

test('Backoffice discovery preserves hidden drafts, stable controls, and the independent slip', async ({ page }) => {
  const state = createPopulatedBackofficeState();
  state.selectSelection({ eventId: 'prematch-1', productId: 'prematch-1x2', oddsId: 'draw' });
  const diagnostics = trackClientIssues(page);
  await installAppApiMocks(page, state);
  await page.goto('/backoffice?ui=v1&theme=dark');
  const main = page.getByRole('main');
  await expect(main.getByText('Showing 5 of 5 events')).toBeVisible();
  await expect(page.locator('.app-shell__sidebar')).toHaveCount(2);
  await expect(page.getByText('Top Player', { exact: true })).toBeVisible();
  const wager = page.getByLabel('Wager for PRE-MATCH SLIP');
  await wager.fill('17');
  await expect(main.getByLabel('Final result', { exact: true })).toHaveValue('ALL');
  await expect(main.getByLabel('Visibility', { exact: true })).toHaveValue('ALL');
  await expect(main.locator('.backoffice-event__name')).toHaveText(state.backofficeEvents.map((event) => event.name));

  const first = main.getByRole('article', { name: 'Northport - Lakewood', exact: true });
  const home = first.getByRole('spinbutton', { name: 'Home score for Northport in Northport - Lakewood' });
  await home.fill('7');
  await first.getByRole('spinbutton', { name: 'Away score for Lakewood in Northport - Lakewood' }).fill('0');
  await home.evaluate((element) => { window.__backofficeOriginalInput = element; });
  await main.getByLabel('Home team', { exact: true }).fill('Draft Home');
  await main.getByLabel('Away team', { exact: true }).fill('Draft Away');
  const search = main.getByRole('searchbox', { name: 'Search events' });
  await search.fill('  nOrThPoRt  ');
  await expect(main.getByText('Showing 2 of 5 events')).toBeVisible();
  expect(await home.evaluate((element) => element === window.__backofficeOriginalInput)).toBe(true);
  await expect(search).toBeFocused();
  await search.fill('Bayside');
  await expect(first).toHaveCount(0);
  await main.getByLabel('Final result', { exact: true }).selectOption('NO_RESULT');
  await main.getByLabel('Visibility', { exact: true }).selectOption('OFFLINE');
  await expect(main.getByText('Showing 1 of 5 events')).toBeVisible();
  await main.getByLabel('Final result', { exact: true }).selectOption('RESULTED');
  await expect(main.getByText(/No events match these filters/)).toBeVisible();
  await expect(main.getByText('No events are available yet.')).toHaveCount(0);
  await main.getByRole('button', { name: 'Clear filters' }).click();
  await expect(main.getByRole('button', { name: 'Clear filters' })).toBeFocused();
  await expect(home).toHaveValue('7');
  await expect(first.getByRole('spinbutton', { name: /Away score/ })).toHaveValue('0');
  await expect(main.getByLabel('Home team', { exact: true })).toHaveValue('Draft Home');
  await expect(main.getByLabel('Away team', { exact: true })).toHaveValue('Draft Away');
  await expect(wager).toHaveValue('17');
  await search.fill('backoffice-open');
  await expect(main.getByRole('article')).toHaveCount(0);
  await search.fill('');
  await expect(main.getByRole('article', { name: 'Willow - Birch' })).toContainText('Final result: Unknown');
  await expect(main.getByRole('article', { name: 'Willow - Birch' })).toContainText('Visibility: Unknown');
  await expect(main.getByRole('article', { name: 'Willow - Birch' })).toContainText('Kickoff time unavailable');
  expect(state.requestCount('GET /api/backoffice')).toBe(1);
  expect(state.requests.filter(({ key }) => key.startsWith('POST /api/backoffice'))).toEqual([]);
  expect(diagnostics.pageErrors).toEqual([]);
  expect(diagnostics.apiFailures).toEqual([]);
  expect(state.unhandledRequests).toEqual([]);
});

test('Backoffice accepts a final result with persistent 202 feedback and guarded lost-focus recovery', async ({ page }) => {
  const state = createPopulatedBackofficeState();
  state.selectSelection({ eventId: 'prematch-1', productId: 'prematch-1x2', oddsId: 'draw' });
  const recorded = { ...state.backofficeEvents[0], status: 'RESULTED', homeResult: 3, awayResult: 0 };
  const refreshed = state.backofficeEvents.map((event) => event.eventId === recorded.eventId ? recorded : event);
  let releaseResult;
  state.backofficeActions.result = {
    status: 202,
    body: { event: recorded, message: 'Final result saved for Northport - Lakewood; publication is retrying. Downstream settlement is not yet confirmed.' },
    nextEvents: refreshed,
    wait: new Promise((resolve) => { releaseResult = resolve; }),
  };
  await installAppApiMocks(page, state);
  await page.goto('/backoffice?ui=v1&theme=dark');
  const main = page.getByRole('main');
  await expect(main.getByText('Showing 5 of 5 events')).toBeVisible();
  const wager = page.getByLabel('Wager for PRE-MATCH SLIP');
  await wager.fill('19');
  const sibling = main.getByRole('article', { name: 'Bayside - Hillcrest' });
  await sibling.getByRole('spinbutton', { name: /Home score/ }).fill('8');
  await main.getByLabel('Final result', { exact: true }).selectOption('NO_RESULT');
  const first = main.getByRole('article', { name: recorded.name, exact: true });
  await first.getByRole('spinbutton', { name: /Home score/ }).fill('3');
  await first.getByRole('spinbutton', { name: /Away score/ }).fill('0');
  const save = first.getByRole('button', { name: `Save final result for ${recorded.name}` });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(save).toHaveText('Saving...');
  await expect(main.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  for (const control of await main.locator('.backoffice-event input, .backoffice-event button').all()) {
    await expect(control).toBeDisabled();
  }
  await expect(main.getByRole('searchbox')).toBeEnabled();
  releaseResult();
  await expect(first).toHaveCount(0);
  await expect(main.getByRole('heading', { name: 'Events Showing 2 of 5 events' })).toBeFocused();
  await expect(main.locator('.backoffice-feedback [role="status"]')).toHaveText(
    'Final result saved for Northport - Lakewood; publication is retrying. Downstream settlement is not yet confirmed.'
  );
  await expect(main.locator('.backoffice-feedback [role="status"]')).toHaveClass(/alert-warning/);
  expect(state.requests.find(({ key }) => key === 'POST /api/backoffice/result').body)
    .toEqual({ eventId: 'backoffice-open', homeResult: 3, awayResult: 0 });
  expect(state.requestCount('GET /api/backoffice')).toBe(2);
  await expect(main.getByLabel('Final result', { exact: true })).toHaveValue('NO_RESULT');
  // Existing successful-action GET reseeding is intentionally not redesigned.
  await expect(sibling.getByRole('spinbutton', { name: /Home score/ })).toHaveValue('');
  await main.getByRole('button', { name: 'Clear filters' }).click();
  await expect(first.getByRole('spinbutton', { name: /Home score/ })).toHaveValue('3');
  await expect(first.getByRole('spinbutton', { name: /Away score/ })).toHaveValue('0');
  await expect(first.getByRole('spinbutton', { name: /Home score/ })).toBeDisabled();
  await expect(save).toBeDisabled();
  const offline = { ...recorded, visibility: 'OFFLINE' };
  state.backofficeActions.event_visibility = {
    body: { eventId: offline.eventId, visibility: 'OFFLINE' },
    nextEvents: refreshed.map((event) => event.eventId === offline.eventId ? offline : event),
  };
  await first.getByRole('button', { name: `Take offline for ${recorded.name}` }).click();
  await expect(first.getByRole('button', { name: `Make online for ${recorded.name}` })).toBeEnabled();
  await expect(first).toContainText('Visibility: Offline');
  expect(state.requests.find(({ key }) => key === 'POST /api/backoffice/event_visibility').body)
    .toEqual({ eventId: 'backoffice-open', visibility: 'OFFLINE' });
  await expect(wager).toHaveValue('19');
});

test('Backoffice refresh does not steal focus moved during a visibility request', async ({ page }) => {
  const state = createPopulatedBackofficeState();
  const offline = { ...state.backofficeEvents[0], visibility: 'OFFLINE' };
  let releaseVisibility;
  state.backofficeActions.event_visibility = {
    body: { eventId: offline.eventId, visibility: 'OFFLINE' },
    nextEvents: state.backofficeEvents.map((event) => event.eventId === offline.eventId ? offline : event),
    wait: new Promise((resolve) => { releaseVisibility = resolve; }),
  };
  await installAppApiMocks(page, state);
  await page.goto('/backoffice?ui=v2&theme=light');
  const main = page.getByRole('main');
  await expect(main.getByText('Showing 5 of 5 events')).toBeVisible();
  await main.getByLabel('Visibility', { exact: true }).selectOption('ONLINE');
  const first = main.getByRole('article', { name: offline.name, exact: true });
  await first.getByRole('spinbutton', { name: /Home score/ }).fill('100');
  await expect(first.getByRole('spinbutton', { name: /Away score/ })).toHaveValue('');
  const changeVisibility = first.getByRole('button', { name: `Take offline for ${offline.name}` });
  const idleBounds = await changeVisibility.boundingBox();
  await changeVisibility.focus();
  await page.keyboard.press('Enter');
  await expect(changeVisibility).toHaveText('Changing...');
  expect((await changeVisibility.boundingBox()).width).toBe(idleBounds.width);
  expect(state.requestCount('POST /api/backoffice/result')).toBe(0);
  await main.getByRole('searchbox').focus();
  releaseVisibility();
  await expect(first).toHaveCount(0);
  await expect(main.getByRole('searchbox')).toBeFocused();
  await expect(main.getByText('Showing 1 of 5 events')).toBeVisible();
  await expect(main.locator('.backoffice-feedback')).toContainText(`Visibility changed for ${offline.name}.`);
});

test('Backoffice keeps a complete conflict error visible when filters hide its event', async ({ page }) => {
  const state = createPopulatedBackofficeState();
  const message = 'Event already has a different result. Reload the catalog and check the recorded scores before retrying; no replacement final result was accepted.';
  state.backofficeActions.result = { status: 409, body: { message } };
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/backoffice?ui=v1&theme=dark');
  const main = page.getByRole('main');
  const first = main.getByRole('article', { name: 'Northport - Lakewood', exact: true });
  await first.getByRole('spinbutton', { name: /Home score/ }).fill('1');
  await first.getByRole('spinbutton', { name: /Away score/ }).fill('0');
  await first.getByRole('spinbutton', { name: /Away score/ }).press('Enter');
  await expect(main.getByRole('alert')).toHaveText(message);
  await main.getByRole('searchbox').fill('not a matching team');
  await expect(first).toHaveCount(0);
  await expect(main.getByRole('alert')).toHaveText(message);
  await expect(main.locator('.backoffice-feedback [role="status"]')).toHaveCount(0);
  expect(state.requestCount('GET /api/backoffice')).toBe(1);
  expect(await main.getByRole('alert').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
});

test('Backoffice distinguishes loading, empty and load failure on the routed surface', async ({ page }) => {
  const state = createPopulatedBackofficeState();
  let releaseRead;
  state.backofficeReadResponse = { body: [], wait: new Promise((resolve) => { releaseRead = resolve; }) };
  await installAppApiMocks(page, state);
  await page.goto('/backoffice?ui=v1&theme=dark');
  const main = page.getByRole('main');
  await expect(main.getByText('Loading Backoffice events...')).toBeVisible();
  await expect(main.getByText(/Showing \d+ of/)).toHaveCount(0);
  await expect(main.getByRole('searchbox')).toBeVisible();
  await main.getByRole('searchbox').fill('Northport');
  releaseRead();
  await expect(main.getByText('Showing 0 of 0 events')).toBeVisible();
  await expect(main.getByText('No events are available yet.')).toBeVisible();
  await expect(main.getByText(/No events match/)).toHaveCount(0);
  state.backofficeReadResponse = { status: 503, body: { message: 'Catalog temporarily unavailable' } };
  await page.reload();
  await expect(main.getByRole('alert')).toHaveText('Unable to load Backoffice events.');
  await expect(main.getByText(/Showing \d+ of|No events are available/)).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Create', exact: true })).toBeEnabled();
});

for (const [width, theme] of [[390, 'dark'], [1440, 'light']]) {
  test(`tennis score entry without review at ${width}px`, async ({ page }, testInfo) => {
    const state = createPopulatedBackofficeState();
    const court = { ...state.backofficeEvents[0], sport: 'TENNIS', home: 'Fran Reed', away: 'Alex Lin', name: 'Fran Reed - Alex Lin' };
    state.backofficeEvents = [court];
    await installAppApiMocks(page, state);
    await page.route(`**/api/event/events/${court.eventId}/markets`, route => route.fulfill({
      json: { event: { ...court, resultRevision: 12, completedSets: [{ homeGames: 6, awayGames: 3 }] } },
    }));
    let saved;
    await page.route('**/api/backoffice/result', route => {
      saved = route.request().postDataJSON();
      return route.fulfill({ status: 202, json: { resultRequest: { ...saved, disposition: 'PENDING' } } });
    });
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`/backoffice?theme=${theme}`);
    const card = page.getByRole('article', { name: court.name });
    const second = card.getByLabel('Set 2', { exact: true });
    const save = card.getByRole('button', { name: 'Save final result' });
    const [set1, set2, action] = await Promise.all([card.getByLabel('Set 1', { exact: true }).boundingBox(),
      second.boundingBox(), save.boundingBox()]);
    expect(Math.abs(set1.width - set2.width)).toBeLessThanOrEqual(1);
    if (width === 1440) {
      expect(action.x).toBeGreaterThanOrEqual(set2.x + set2.width);
      expect(Math.abs(action.y - set2.y)).toBeLessThanOrEqual(1);
    } else {
      expect(action.y).toBeGreaterThanOrEqual(set2.y + set2.height);
      expect(Math.abs(action.x + action.width - set2.x - set2.width)).toBeLessThanOrEqual(1);
    }
    await card.screenshot({ path: testInfo.outputPath('tennis-score-initial.png') });
    await card.getByLabel('Set 1', { exact: true }).focus();
    await expect(card.getByLabel('Set 1 (recorded)')).toHaveText('6-3');
    await expect(second).toBeFocused();
    await second.selectOption('6-7');
    const points = card.getByLabel('Fran Reed’s tiebreak points for set 2');
    await points.fill('6');
    await expect(points).toBeFocused();
    expect(await points.evaluate(input => {
      const style = getComputedStyle(input);
      return input.getBoundingClientRect().top - input.labels[0].getBoundingClientRect().bottom
        - parseFloat(style.outlineWidth) - parseFloat(style.outlineOffset);
    })).toBeGreaterThanOrEqual(2);
    await card.getByLabel('Set 3', { exact: true }).selectOption('7-5');
    await expect(card.getByRole('button', { name: 'Save final result' })).toBeEnabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await card.screenshot({ path: testInfo.outputPath('tennis-score-entry.png') });
    await card.getByRole('button', { name: 'Save final result' }).click();
    await expect(card.getByText('Waiting for Gamecenter.')).toBeVisible();
    expect(saved).toMatchObject({ eventId: court.eventId, expectedRevision: 12,
      sets: [{ homeGames: 6, awayGames: 3 }, { homeGames: 6, awayGames: 7, tiebreak: { homePoints: 6, awayPoints: 8 } },
        { homeGames: 7, awayGames: 5 }] });
  });
}

// Representative existing-variant coverage, not a Cartesian screenshot matrix.
for (const scenario of [
  { width: 1440, height: 1000, ui: 'v1', theme: 'dark' },
  { width: 768, height: 1000, ui: 'v2', theme: 'light' },
  { width: 390, height: 844, ui: 'v1', theme: 'dark' },
  { width: 320, height: 844, ui: 'v2', theme: 'light' },
  { width: 1440, height: 1000, ui: 'v3', theme: 'light' },
]) {
  test(`Backoffice compact cards align and wrap (${scenario.width}px ${scenario.ui} ${scenario.theme})`, async ({ page }, testInfo) => {
    const state = createPopulatedBackofficeState();
    state.currentUser = null;
    await installAppApiMocks(page, state);
    // Measure settled theme colors, not Bootstrap's initial dark-to-light transition.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await page.goto(`/backoffice?ui=${scenario.ui}&theme=${scenario.theme}`);
    const main = page.getByRole('main');
    await expect(main.getByText('Showing 5 of 5 events')).toBeVisible();
    const longEvent = state.backofficeEvents[2];
    expect(longEvent.home.length).toBe(80);
    expect(longEvent.away.length).toBe(80);
    await expect(main.getByRole('heading', { name: longEvent.name, exact: true })).toHaveText(longEvent.name);
    const first = main.getByRole('article', { name: 'Northport - Lakewood', exact: true });
    await expect(first.locator('time')).toHaveAttribute('datetime', '2030-01-01T12:00:00.000Z');
    await expect(first.locator('time')).toContainText('January 1st, 2030');
    await first.getByRole('spinbutton').first().fill('99');
    await page.keyboard.press('Tab');
    await expect(first.getByRole('spinbutton').nth(1)).toBeFocused();
    await first.getByRole('spinbutton').nth(1).fill('99');
    await page.keyboard.press('Tab');
    await expect(first.getByRole('button', { name: /Save final result/ })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(first.getByRole('button', { name: /Take offline/ })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(first.getByRole('link', { name: 'Markets for Northport - Lakewood', exact: true })).toBeFocused();
    await main.getByLabel('Sport', { exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Home team', { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Away team', { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Event mode', { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(main.getByLabel('Cash back', { exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(main.getByRole('button', { name: 'Create', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(main.getByRole('searchbox')).toBeFocused();
    const metrics = await getBackofficeLayout(page);
    expect(metrics.documentOverflow).toBeLessThanOrEqual(1);
    expect(metrics.overflowingComponents).toEqual([]);
    expect(metrics.siblingCardIntersections).toEqual([]);
    expect(metrics.minTargetHeight).toBeGreaterThanOrEqual(44);
    expect(metrics.minTargetWidth).toBeGreaterThanOrEqual(44);
    expect(metrics.minTextContrast).toBeGreaterThanOrEqual(4.5);
    expect(metrics.minBoundaryContrast).toBeGreaterThanOrEqual(3);
    expect(metrics.focus.outlineStyle).toBe('solid');
    expect(metrics.focus.outlineWidth).toBeGreaterThanOrEqual(3);
    expect(metrics.focus.contrast).toBeGreaterThanOrEqual(3);
    for (const card of metrics.cards) {
      expect(Math.abs(card.width - metrics.boardWidth)).toBeLessThanOrEqual(1);
      expect(card.scoreWidthDifference).toBeLessThanOrEqual(1);
      expect(card.scoreTopDifference).toBeLessThanOrEqual(1);
      expectBackofficeControlAlignment(card, metrics.horizontalCards);
      expect(card.regionCollision).toBe(false);
      expect(card.identityPrecedesControls).toBe(true);
      expect(card.actionCollision).toBe(false);
      expect(card.scoreActionCollision).toBe(false);
      expect(card.fullNameFits).toBe(true);
      if (metrics.horizontalCards) {
        expect(card.identityBounds.right).toBeLessThanOrEqual(card.controlsBounds.left);
        expect(Math.abs(
          (card.identityBounds.top + card.identityBounds.bottom) / 2
          - (card.controlsBounds.top + card.controlsBounds.bottom) / 2
        )).toBeLessThanOrEqual(1);
      } else {
        expect(card.identityBounds.bottom).toBeLessThanOrEqual(card.controlsBounds.top);
        expect(Math.abs(card.identityBounds.left - card.controlsBounds.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(card.identityBounds.right - card.controlsBounds.right)).toBeLessThanOrEqual(1);
      }
    }
    // Includes the event-mode/cash-back state row and the cash-back action.
    expect(metrics.cards[0].height).toBeLessThanOrEqual(metrics.horizontalCards ? 220 : 420);
    expect(Math.max(...metrics.cards.map((card) => card.scoreLeft)) - Math.min(...metrics.cards.map((card) => card.scoreLeft)))
      .toBeLessThanOrEqual(1);
    const metricsPath = testInfo.outputPath('backoffice-layout-metrics.json');
    const screenshotPath = testInfo.outputPath('backoffice-layout.png');
    await writeFile(metricsPath, JSON.stringify(metrics, null, 2));
    await page.screenshot({ path: screenshotPath, fullPage: true });
    await testInfo.attach('backoffice-layout-metrics', { path: metricsPath, contentType: 'application/json' });
    await testInfo.attach('backoffice-layout', { path: screenshotPath, contentType: 'image/png' });
    console.info(`Backoffice ${scenario.width}px ${scenario.ui} ${scenario.theme}: ${JSON.stringify(metrics)}`);

    // A bounded 200% text-size check on the primary desktop reference.
    if (scenario.width === 1440 && scenario.ui === 'v1') {
      await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      const zoomed = await getBackofficeLayout(page);
      expect(zoomed.documentOverflow).toBeLessThanOrEqual(1);
      expect(zoomed.overflowingComponents).toEqual([]);
      expect(zoomed.siblingCardIntersections).toEqual([]);
      expect(zoomed.cards.every((card) => (
        card.fullNameFits
        && card.identityPrecedesControls
        && !card.regionCollision
        && !card.actionCollision
        && !card.scoreActionCollision
      ))).toBe(true);
      for (const card of zoomed.cards) {
        expectBackofficeControlAlignment(card, zoomed.horizontalCards);
      }
      const zoomMetricsPath = testInfo.outputPath('backoffice-200-percent-text-metrics.json');
      await writeFile(zoomMetricsPath, JSON.stringify(zoomed, null, 2));
      await testInfo.attach('backoffice-200-percent-text-metrics', { path: zoomMetricsPath, contentType: 'application/json' });
    }
  });
}

for (const uiVariant of UI_VARIANTS) {
  for (const theme of THEMES) {
    test(`anonymous visitors can use Backoffice in ${uiVariant} ${theme}`, async ({ page }) => {
      const state = createPopulatedBackofficeState();
      state.currentUser = null;
      const liveFeed = await installFakeEventSource(page);
      await installAppApiMocks(page, state);
      await page.emulateMedia({ reducedMotion: 'reduce' });

      await page.goto(`/?ui=${uiVariant}&theme=${theme}`, { waitUntil: 'domcontentloaded' });
      await liveFeed.waitForSource();
      await liveFeed.openAll();

      const navigationToggle = page.getByRole('button', { name: 'Toggle navigation' });
      if (await navigationToggle.isVisible()) {
        await navigationToggle.click();
        await expect(navigationToggle).toHaveAttribute('aria-expanded', 'true');
      }
      const backofficeLink = page.getByRole('link', { name: 'Backoffice' });
      const backofficeLabel = backofficeLink.locator('.app-nav-link__label');
      await expect(backofficeLink).toBeVisible();
      await expect(backofficeLink).toContainText('Backoffice');
      const navigationMetrics = await getTokenContrastMetrics(backofficeLabel, {
        backgroundToken: '--surface-soft',
        foregroundToken: '--text-main',
        surfaceSelector: 'a',
      });
      expect(navigationMetrics.usesForegroundToken).toBe(true);
      expect(navigationMetrics.contrast).toBeGreaterThanOrEqual(4.5);
      expect(navigationMetrics.width).toBeGreaterThan(40);
      expect(navigationMetrics.height).toBeGreaterThan(8);

      await backofficeLink.click();
      if (await navigationToggle.isVisible()) {
        await expect(navigationToggle).toHaveAttribute('aria-expanded', 'false');
        await expect(page.locator('#betstan-navbar')).toBeHidden();
      }
      await expect(page).toHaveURL(
        new RegExp(`/backoffice\\?ui=${uiVariant}&theme=${theme}$`)
      );
      await expect(page.getByRole('heading', { name: 'Backoffice' })).toBeVisible();
      await expect(page.getByText('Create new event')).toBeVisible();
      await expect(page.getByLabel('Home team')).toBeVisible();
      await expect(page.getByLabel('Away team')).toBeVisible();
      await expect(page.getByRole('article', { name: 'Northport - Lakewood', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Take offline for Northport - Lakewood' })).toBeEnabled();
      expect(state.requestCounts['GET /api/backoffice']).toBe(1);
      await createEventThroughBackoffice(
        page,
        state,
        `Anonymous ${uiVariant} ${theme}`
      );
    });
  }

  for (const [authLabel, currentUser] of [
    ['ordinary users', { email: 'user@example.com', role: 'USER' }],
    ['legacy roleless users', { email: 'legacy@example.com' }],
    ['administrators', { email: 'admin@example.com', role: 'ADMIN' }],
  ]) {
    test(`${authLabel} can use Backoffice in ${uiVariant}`, async ({ page }) => {
      const state = createPopulatedBackofficeState();
      state.currentUser = currentUser;
      const liveFeed = await installFakeEventSource(page);
      await installAppApiMocks(page, state);

      await page.goto(`/?ui=${uiVariant}&theme=dark`, { waitUntil: 'domcontentloaded' });
      await liveFeed.waitForSource();
      await liveFeed.openAll();

      const navigationToggle = page.getByRole('button', { name: 'Toggle navigation' });
      if (await navigationToggle.isVisible()) {
        await navigationToggle.click();
        await expect(navigationToggle).toHaveAttribute('aria-expanded', 'true');
      }
      const backofficeLink = page.getByRole('link', { name: 'Backoffice' });
      await expect(backofficeLink).toBeVisible();
      await expect(backofficeLink).toContainText('Backoffice');
      await backofficeLink.click();
      if (await navigationToggle.isVisible()) {
        await expect(navigationToggle).toHaveAttribute('aria-expanded', 'false');
        await expect(page.locator('#betstan-navbar')).toBeHidden();
      }
      await expect(page).toHaveURL(new RegExp(`/backoffice\\?ui=${uiVariant}&theme=dark$`));
      await expect(page.getByText('Create new event')).toBeVisible();
      await expect(page.getByRole('article', { name: 'Northport - Lakewood', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Save final result for Northport - Lakewood' })).toBeEnabled();
      expect(state.requestCounts['GET /api/backoffice']).toBe(1);
      await createEventThroughBackoffice(page, state, `${authLabel} ${uiVariant}`);
    });
  }
}

for (const uiVariant of UI_VARIANTS) {
  for (const theme of THEMES) {
    for (const viewport of REPRESENTATIVE_VIEWPORTS) {
      test(`event/market layout stays responsive (${viewport.expectedColumns}-column), aligned, and unclipped (ui=${uiVariant}, theme=${theme}, ${viewport.label})`, async ({ page }) => {
        const state = buildResponsiveLayoutState();
        if (viewport.width >= 1200) {
          state.events[0].live.currentMarkets[1].status = 'OPEN';
        }
        const liveFeed = await installFakeEventSource(page);
        await installAppApiMocks(page, state);

        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto(`/?ui=${uiVariant}&theme=${theme}`, { waitUntil: 'domcontentloaded' });
        await liveFeed.waitForSource();
        await liveFeed.openAll();

        const countdownArticle = page.getByRole('article', { name: 'South Henriton - Pfefferberg' });
        const marketCards = countdownArticle.locator('.event-market-card');

        await expect(page.getByRole('timer')).toBeVisible();
        await expect(countdownArticle.locator('..')).toHaveClass(/col-12/);
        await expect(countdownArticle.locator('..')).not.toHaveClass(/col-xl-8/);
        await expect(countdownArticle.locator('..')).not.toHaveClass(/col-xl-4/);
        // The SETTLED market is terminal and excluded entirely; only the two still-active markets remain.
        await expect(marketCards).toHaveCount(2);
        const kickoffTeamButton = page.getByRole('button', { name: 'Select Kickoff Team: South Henriton at 1.85' });
        const suspendedButton = page.getByRole('button', { name: 'Select Goal in First Minute: Yes at 6.5' });
        await expect(kickoffTeamButton).toBeEnabled();
        if (viewport.width >= 1200) {
          await expect(suspendedButton).toBeEnabled();
          await expect(countdownArticle.getByText('Temporarily suspended')).toHaveCount(0);
        } else {
          await expect(suspendedButton).toBeDisabled();
          await expect(countdownArticle.getByText('Temporarily suspended')).toBeVisible();
        }
        await expect(countdownArticle.getByText('Half Time Result', { exact: true })).toHaveCount(0);

        await expect.poll(() => getPreMatchColumnCount(page)).toBe(viewport.expectedColumns);

        const liveSectionMetrics = await getSectionCardMetrics(page, 'Starting soon');
        expect(liveSectionMetrics).not.toBeNull();
        expect(liveSectionMetrics.widthRatio).toBeGreaterThan(0.95);
        expect(Math.abs(liveSectionMetrics.leftGap - liveSectionMetrics.rightGap)).toBeLessThan(2);

        const labelledButtonAlignment = await getLabelledButtonAlignment(
          page,
          'North Christopherborough United - Eastwick',
        );
        expect(labelledButtonAlignment.buttonTops).toHaveLength(3);
        expect(Math.max(...labelledButtonAlignment.buttonTops) - Math.min(...labelledButtonAlignment.buttonTops))
          .toBeLessThan(1);
        expect(Math.max(...labelledButtonAlignment.buttonBottoms) - Math.min(...labelledButtonAlignment.buttonBottoms))
          .toBeLessThan(1);
        expect(labelledButtonAlignment.buttonHeights.every((height) => height >= 44)).toBe(true);
        expect(Math.max(...labelledButtonAlignment.valueBottoms) - Math.min(...labelledButtonAlignment.valueBottoms))
          .toBeLessThan(1);

        const semanticLabels = await countdownArticle
          .locator('.product-block--1x2 .product-button__label')
          .allTextContents();
        expect(semanticLabels).toEqual(['1', 'X', '2']);
        await expect(countdownArticle.getByRole('button', {
          name: 'Select 1X2 1: South Henriton in South Henriton - Pfefferberg at 1.9',
        })).toBeVisible();

        const countdownCorrectScoreGeometry = await getCorrectScoreGeometry(countdownArticle);
        expect(countdownCorrectScoreGeometry.rowSizes).toEqual(
          viewport.width >= 768 ? [5, 5] : [2, 2, 2, 2, 2],
        );
        expect(countdownCorrectScoreGeometry.sizes.every(
          ({ height, width }) => height >= 44 && width >= 44,
        )).toBe(true);
        expect(countdownCorrectScoreGeometry.sizes.every(({ valueFits }) => valueFits)).toBe(true);

        const countdownProductsGeometry = await getCountdownProductsGeometry(countdownArticle);
        expect(countdownProductsGeometry.headingAlignedWithProductDeck).toBe(true);
        expect(countdownProductsGeometry.hasRedundantBetKindBadge).toBe(false);

        const baselines = await getPreMatchRowBaselines(page);
        expect(baselines).not.toBeNull();
        for (const values of Object.values(baselines)) {
          expect(values.every(Number.isFinite)).toBe(true);
          expect(Math.max(...values) - Math.min(...values)).toBeLessThan(2);
        }

        const compactGeometry = await getCompactLiveGeometry(page);
        expect(compactGeometry).not.toBeNull();
        if (viewport.width >= 768) {
          expect(compactGeometry.liveHeight)
            .toBeLessThanOrEqual(compactGeometry.preMatchRowHeight + 8);
          expect(compactGeometry.regions.length).toBe(3);
          expect(compactGeometry.hasParallelRegions).toBe(true);
          expect(compactGeometry.visualRegionOrderMatchesDom).toBe(true);
        }
        if (viewport.width >= 1200) {
          expect(compactGeometry.marketFirstRowCount).toBe(2);
          expect(compactGeometry.marketFirstRowHeightSpread).toBeLessThan(2);
          expect(compactGeometry.countdownSectionTitleTops.every(Number.isFinite)).toBe(true);
          expect(
            Math.max(...compactGeometry.countdownSectionTitleTops)
              - Math.min(...compactGeometry.countdownSectionTitleTops),
          ).toBeLessThan(2);
          expect(compactGeometry.marketButtonTops.every(Number.isFinite)).toBe(true);
          expect(
            Math.max(...compactGeometry.marketButtonTops)
              - Math.min(...compactGeometry.marketButtonTops),
          ).toBeLessThan(2);
        }
        expect(compactGeometry.countdownRatio).toBeGreaterThanOrEqual(1.9);
        expect(compactGeometry.statuses.every(({ overflows }) => !overflows)).toBe(true);
        expect(compactGeometry.statuses.every(
          ({ overflowWrap, wordBreak }) => overflowWrap === 'normal' && wordBreak === 'normal',
        )).toBe(true);

        expect(await hasIntersectingElements(page, '.event-card')).toBe(false);
        expect(await hasIntersectingElements(page, '.event-market-card')).toBe(false);
        expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
        expect(await hasInternalOverflow(page, '.event-card')).toBe(false);
        expect(await hasInternalOverflow(page, '.event-market-grid')).toBe(false);
        expect(await hasInternalOverflow(page, '.product-block--1x2')).toBe(false);
        expect(await hasInternalOverflow(
          page,
          '.event-card--countdown .product-cs-grid',
        )).toBe(false);
        expect(await hasIntersectingElements(
          page,
          '.event-card--countdown .product-cs-grid > *',
        )).toBe(false);

        const [liveSlipState, preMatchSlipState] = await Promise.all([
          getBoard(page, BET_KIND.LIVE).evaluate((board) => {
            const style = getComputedStyle(board);
            return {
              backgroundColor: style.backgroundColor,
              backgroundImage: style.backgroundImage,
              railColor: style.borderInlineStartColor,
              railWidth: parseFloat(style.borderInlineStartWidth),
            };
          }),
          getBoard(page, BET_KIND.PRE_MATCH).evaluate((board) => {
            const style = getComputedStyle(board);
            return {
              backgroundColor: style.backgroundColor,
              backgroundImage: style.backgroundImage,
              railColor: style.borderInlineStartColor,
              railWidth: parseFloat(style.borderInlineStartWidth),
            };
          }),
        ]);
        expect(liveSlipState.backgroundImage).toBe('none');
        expect(preMatchSlipState.backgroundImage).toBe('none');
        expect(liveSlipState.backgroundColor).toBe(preMatchSlipState.backgroundColor);
        expect(liveSlipState.railWidth).toBeGreaterThanOrEqual(3);
        expect(preMatchSlipState.railWidth).toBeGreaterThanOrEqual(3);
        expect(liveSlipState.railColor).not.toBe(preMatchSlipState.railColor);
        // One board shows at a time: each kind's board badge is visible once its tab is open.
        await openSlipTab(page, BET_KIND.LIVE);
        await expect(getBoard(page, BET_KIND.LIVE).getByText('Live', { exact: true })).toBeVisible();
        await openSlipTab(page, BET_KIND.PRE_MATCH);
        await expect(getBoard(page, BET_KIND.PRE_MATCH).getByText('Pre-match', { exact: true })).toBeVisible();

        // Native button semantics remain intact after the layout-only correction.
        await kickoffTeamButton.focus();
        await expect(kickoffTeamButton).toBeFocused();
        await expect(suspendedButton).not.toBeFocused();
      });
    }
  }
}

test('mixed pre-match cards share a width and tennis countdown fills its odds rows without offering a live price', async ({ page }, testInfo) => {
  const state = createLiveBettingMockState();
  const time = new Date(Date.now() + 5 * 60000).toISOString();
  const odds = labels => labels.map((name, i) => ({ id: `pick-${i}`, name, value: 2 }));
  const event = { eventId: 'court-countdown', name: 'First player - Second player', home: 'First player', away: 'Second player',
    time, status: 'NO_RESULT', sport: 'TENNIS', visibility: 'ONLINE',
    products: [
      { id: 'win', type: 'TENNIS_MATCH_WINNER', name: 'Who will win?', odds: odds(['First player', 'Second player']) },
      { id: 'sets', type: 'TENNIS_CORRECT_SET_SCORE', name: 'Correct score (sets)', odds: ['2_0', '2_1', '1_2', '0_2']
        .map(score => ({ id: `sets_SETS_${score}`, outcomeKey: `SETS_${score}`, name: score.replace('_', '–'), value: 2 })) },
      { id: 'game', type: 'TENNIS_OPENING_GAME_WINNER', name: 'Opening game winner', odds: odds(['First player', 'Second player']) },
    ], live: { phase: 'PRE_MATCH', kickoffAt: time, bettingStatus: 'CLOSED', currentMarkets: [] } };
  const football = state.events.find(item => item.eventId === 'prematch-1');
  const scheduled = { ...event, eventId: 'court-scheduled', time: football.time, live: undefined };
  state.events = [event, football, scheduled];
  const feed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  for (const [width, height, theme] of [[1600, 1000, 'dark'], [768, 1000, 'light'], [390, 844, 'dark']]) {
    await page.setViewportSize({ width, height });
    await page.goto(`/?ui=v2&theme=${theme}`);
    await feed.waitForSource();
    await feed.openAll();
    const shelf = page.getByRole('region', { name: 'Pre-match', exact: true });
    const footballCard = shelf.getByRole('article', { name: football.name });
    const tennisCard = shelf.getByRole('article', { name: scheduled.name });
    await expect(tennisCard.getByRole('button')).toHaveCount(8);
    await expect(footballCard.getByRole('button')).toHaveCount(3);
    const [footballBox, tennisBox] = await Promise.all([footballCard.boundingBox(), tennisCard.boundingBox()]);
    expect(Math.abs(footballBox.width - tennisBox.width)).toBeLessThanOrEqual(1);
    const tennisRows = await tennisCard.locator('.product-tennis-grid').evaluateAll(grids => grids.map(grid => {
      const buttons = [...grid.querySelectorAll('button')].map(button => button.getBoundingClientRect());
      return buttons.every((box, i) => box.height >= 44 && (i % 2 === 0 ||
        (box.top === buttons[i - 1].top && Math.abs(box.right - grid.getBoundingClientRect().right) <= 1)));
    }));
    expect(tennisRows).toEqual([true, true, true]);
    await expect(tennisCard.getByRole('button', { name: /Correct score \(sets\) Second player 2–1 at 2/ })).toBeVisible();
    if (width === 1600) await shelf.screenshot({ path: testInfo.outputPath('mixed-pre-match.png') });
    const card = page.getByRole('region', { name: 'Starting soon' }).getByRole('article', { name: event.name });
    await expect(card.getByText('Tennis', { exact: true })).toBeVisible();
    const guide = card.locator('.event-card__countdown-markets');
    await expect(guide.getByText('Next point winner', { exact: true })).toBeVisible();
    await expect(guide.getByRole('listitem')).toHaveCount(8);
    await expect(guide.getByRole('button')).toHaveCount(0);
    await expect(card.getByText('Bet Builder', { exact: true })).toHaveCount(0);
    const layout = await card.evaluate(el => {
      const rect = node => node.getBoundingClientRect();
      const products = rect(el.querySelector('.event-card__countdown-products'));
      const live = rect(el.querySelector('.event-card__countdown-markets'));
      const grids = [...el.querySelectorAll('.product-tennis-grid')];
      return {
        fillsRows: grids.length === 3 && grids.every(grid => {
          const buttons = [...grid.querySelectorAll('button')].map(rect);
          return buttons.length >= 2 && buttons[0].top === buttons[1].top &&
            Math.abs(buttons[1].right - rect(grid).right) <= 1 && buttons.every(b => b.height >= 44);
        }),
        beside: live.left >= products.right && Math.abs(live.top - products.top) <= 2,
        below: live.top >= products.bottom,
        timerGap: rect(el.querySelector('[role="timer"]')).top - rect(el.querySelector('.card-subtitle')).bottom,
        fits: el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    });
    expect(layout.fillsRows).toBe(true);
    expect(layout.fits).toBe(true);
    expect(width === 1600 ? layout.beside : layout.below).toBe(true);
    if (width === 390) expect(layout.timerGap).toBeLessThan(24);
  }
});

test('paired live cards contain long tennis names and group only the remaining set scores', async ({ page }, testInfo) => {
  const state = createLiveBettingMockState();
  const football = state.events.find(event => event.live);
  const home = 'MontgomerySutherland';
  const away = 'Alex Lin';
  const name = `${home} - ${away}`;
  const feed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  for (const [width, completed, rows] of [[390, 2, [2]], [768, 2, [2]], [1440, 0, [2, 2]], [390, 1, [3]], [320, 2, [2]]]) {
    const labels = [['2–0', '2–1', '1–2', '0–2'], ['2–0', '2–1', '1–2'], ['2–1', '1–2']][completed];
    const sets = [{ homeGames: 6, awayGames: 4 }, { homeGames: 6, awayGames: 7, tiebreak: { homePoints: 5, awayPoints: 7 } }].slice(0, completed);
    state.events = [football, { ...football, eventId: 'live-court', sport: 'TENNIS', home, away, name,
      live: { ...football.live, phase: 'TENNIS_PLAY', incidentHistory: [], tennisScore: {
        sets, homeGames: width === 320 ? 6 : 1, awayGames: width === 320 ? 6 : 1,
        homePoints: width === 320 ? 11 : 0, awayPoints: width === 320 ? 10 : 0, tiebreak: width === 320, server: 'HOME',
      }, currentMarkets: [{ ...football.live.currentMarkets[0], marketType: 'TENNIS_CORRECT_SET_SCORE', marketId: 'court-sets',
        selections: labels.map(label => ({ selectionId: `court-sets:1:SETS_${label.replace('–', '_')}`, side: 'NONE', label, odds: 2.45 })) }] } }];
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/?theme=${width === 390 ? 'dark' : 'light'}`);
    await feed.waitForSource();
    await feed.openAll();
    const card = page.getByRole('article', { name, exact: true });
    const table = card.getByRole('table', { name: `Live tennis score for ${name}` });
    await expect(card.getByText('1 market', { exact: true })).toBeVisible();
    await expect(table.getByRole('rowheader', { name: `${home} Serving` })).toBeVisible();
    const [frame, score, peer] = await Promise.all([card.boundingBox(), table.boundingBox(),
      page.getByRole('article', { name: football.name, exact: true }).boundingBox()]);
    expect(Math.abs(frame.width - peer.width)).toBeLessThanOrEqual(1);
    expect(score.x + score.width, `scoreboard right edge at ${width}px`).toBeLessThanOrEqual(frame.x + frame.width);
    expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
    if (width <= 768) {
      const subtitle = await card.locator('.card-subtitle').boundingBox();
      expect(score.y - subtitle.y - subtitle.height).toBeLessThan(24);
    }
    const buttons = card.locator('[data-market-type="TENNIS_CORRECT_SET_SCORE"] button');
    await expect(buttons).toHaveCount(labels.length);
    await expect(buttons.filter({ hasText: `${away} 2–1` })).toHaveCount(1);
    const sizes = await buttons.evaluateAll(nodes => nodes.map(node => {
      const { top, width, height } = node.getBoundingClientRect();
      return { top, width, height };
    }));
    expect(sizes.every(box => box.width >= 44 && box.height >= 44)).toBe(true);
    expect([...new Set(sizes.map(box => box.top))].map(y => sizes.filter(box => box.top === y).length)).toEqual(rows);
    if (width === 390 && completed === 2) await card.screenshot({ path: testInfo.outputPath('live-tennis-decider.png') });
    if (width === 320) {
      await page.evaluate(() => { document.documentElement.style.fontSize = '125%'; });
      const [enlarged, article] = await Promise.all([table.boundingBox(), card.boundingBox()]);
      expect(enlarged.x + enlarged.width, 'large text at 320px').toBeLessThanOrEqual(article.x + article.width);
      await expect(table.getByRole('columnheader', { name: 'Tiebreak' }).getByText('TB', { exact: true })).toBeVisible();
      expect(await table.locator('thead th').evaluateAll(cells => cells.every(cell => {
        const range = document.createRange();
        range.selectNodeContents(cell.querySelector('abbr') || cell);
        return new Set([...range.getClientRects()].map(box => box.top)).size === 1;
      }))).toBe(true);
      await table.screenshot({ path: testInfo.outputPath('live-tennis-large-text.png') });
    }
  }
});

test('a paused market keeps its name readable and wraps the long status below it', async ({ page }, testInfo) => {
  const state = createLiveBettingMockState();
  const football = state.events.find(event => event.live);
  const market = football.live.currentMarkets[0];
  const name = 'Kai Lane - Jules Nash';
  const types = ['TENNIS_MATCH_WINNER', 'TENNIS_CORRECT_SET_SCORE', 'TENNIS_CURRENT_SET_WINNER', 'TENNIS_CURRENT_GAME_WINNER',
    'TENNIS_NEXT_GAME_WINNER', 'TENNIS_NEXT_POINT_WINNER', 'TENNIS_NEXT_OUT', 'TENNIS_DEUCE'];
  state.events = [football, { ...football, eventId: 'paused-court', sport: 'TENNIS', home: 'Kai Lane', away: 'Jules Nash', name,
    live: { ...football.live, phase: 'TENNIS_PLAY', bettingStatus: 'SUSPENDED', incidentHistory: [],
      tennisScore: { sets: [], homeGames: 0, awayGames: 0, homePoints: 0, awayPoints: 2, tiebreak: false, server: 'AWAY' },
      currentMarkets: types.map((marketType, index) => ({ ...market, marketType, marketId: `paused-${index}`,
        selections: market.selections.map(selection => ({ ...selection, selectionId: `paused-${index}:${selection.selectionId}` })) })) } }];
  const feed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);
  for (const [width, height] of [[1280, 900], [1600, 1000], [768, 1000], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto('/?theme=dark');
    await feed.waitForSource();
    await feed.openAll();
    const card = page.getByRole('article', { name, exact: true });
    await expect(card.getByText('Prices paused', { exact: true })).toBeVisible();
    await expect(card.getByText('Temporarily suspended', { exact: true })).toHaveCount(types.length);
    await expect(card.getByText(/^Last quote v/)).toHaveCount(types.length);
    await expect(card.getByText(/^(Open$|Valid until |No expiry$)/)).toHaveCount(0);
    await expect(card.locator('.event-market-buttons button:enabled')).toHaveCount(0);
    const headers = await card.locator('.event-market-card__header').evaluateAll(nodes => nodes.map(node => ({
      header: node.getBoundingClientRect().width,
      name: node.querySelector('.event-market-card__name').getBoundingClientRect().width,
      overflows: node.scrollWidth > node.clientWidth + 1,
    })));
    expect(headers).toHaveLength(types.length);
    for (const header of headers) {
      expect(header.name, `${width}px market name width`).toBeGreaterThanOrEqual(Math.min(header.header, 72) - 1);
      expect(header.overflows, `${width}px header overflow`).toBe(false);
    }
    expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
    if (width === 1280 || width === 390) await card.screenshot({ path: testInfo.outputPath(`paused-markets-${width}.png`) });
  }
  state.events[1].live.bettingStatus = 'OPEN';
  for (const width of [600, 900, 1200, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/?theme=dark');
    await feed.waitForSource();
    await feed.openAll();
    await expect(page.getByRole('article', { name, exact: true }).getByText('8 markets', { exact: true })).toBeVisible();
    await expect(page.getByRole('article', { name, exact: true }).getByText(/^Last quote v/)).toHaveCount(0);
    for (const article of [name, 'Raptors - Sharks']) {
      const beside = await page.getByRole('article', { name: article, exact: true }).locator('.event-market-card__header')
        .evaluateAll(nodes => nodes.map(node => {
          const label = node.querySelector('.event-market-card__name').getBoundingClientRect();
          return node.querySelector('.event-market-status').getBoundingClientRect().top < label.bottom;
        }));
      expect(beside.length, `${article} markets`).toBeGreaterThan(0);
      expect(beside.every(Boolean), `${width}px ${article}: OPEN stays beside the market name`).toBe(true);
    }
  }
});

test('countdown product controls stay balanced through live-card layout transitions', async ({ page }) => {
  const state = buildResponsiveLayoutState();
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 720, height: 1000 });
  await page.goto('/?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  const countdownArticle = page.getByRole('article', { name: 'South Henriton - Pfefferberg' });
  for (const width of [720, 736, 968, 984, 1000]) {
    await page.setViewportSize({ width, height: 1000 });

    const correctScoreGeometry = await getCorrectScoreGeometry(countdownArticle);
    expect(new Set(correctScoreGeometry.rowSizes).size, `${width}px balanced rows`).toBe(1);
    expect([2, 5], `${width}px supported row width`).toContain(
      correctScoreGeometry.rowSizes[0],
    );
    expect(correctScoreGeometry.sizes.every(
      ({ height, width: controlWidth }) => height >= 44 && controlWidth >= 44,
    ), `${width}px touch targets`).toBe(true);
    expect(
      correctScoreGeometry.sizes.every(({ valueFits }) => valueFits),
      `${width}px price bounds`,
    ).toBe(true);

    const productGeometry = await getCountdownProductsGeometry(countdownArticle);
    expect(productGeometry.headingAlignedWithProductDeck, `${width}px shared heading`).toBe(true);
    expect(productGeometry.hasRedundantBetKindBadge, `${width}px redundant badge`).toBe(false);
    expect(await hasInternalOverflow(
      page,
      '.event-card--countdown .product-cs-grid',
    ), `${width}px internal overflow`).toBe(false);
    expect(await hasIntersectingElements(
      page,
      '.event-card--countdown .product-cs-grid > *',
    ), `${width}px control collisions`).toBe(false);

    if (width >= 768) {
      const compactGeometry = await getCompactLiveGeometry(page);
      expect(
        compactGeometry.liveHeight,
        `${width}px comparative height`,
      ).toBeLessThanOrEqual(compactGeometry.preMatchRowHeight + 8);
    }
  }
});

test('every live product occupies one grid slot at desktop, tablet, and mobile widths', async ({ page }) => {
  const state = createLiveBettingMockState();
  const liveEvent = state.events.find(({ eventId }) => eventId === 'live-1');
  const otherMarkets = liveEvent.live.currentMarkets
    .filter(({ marketType }) => marketType.startsWith('NEXT_'))
    .slice(0, 2);
  const legacyScoreMarket = {
    marketId: 'live-1:SECOND_HALF_SCORE',
    marketType: 'SECOND_HALF_SCORE',
    marketVersion: 1,
    quoteVersion: 1,
    status: 'OPEN',
    quoteValidUntil: '2030-01-01T13:00:00.000Z',
    selections: [
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_0_0',
        side: 'NONE',
        odds: 3.5,
        label: '0 - 0',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_0_1',
        side: 'NONE',
        odds: 4.2,
        label: '0 - 1',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_0_2',
        side: 'NONE',
        odds: 7.5,
        label: '0 - 2',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_1_0',
        side: 'NONE',
        odds: 3.8,
        label: '1 - 0',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_1_1',
        side: 'NONE',
        odds: 4.6,
        label: '1 - 1',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_1_2',
        side: 'NONE',
        odds: 8.1,
        label: '1 - 2',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_2_0',
        side: 'NONE',
        odds: 6.8,
        label: '2 - 0',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_2_1',
        side: 'NONE',
        odds: 7.2,
        label: '2 - 1',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:SCORE_2_2',
        side: 'NONE',
        odds: 11,
        label: '2 - 2',
      },
      {
        selectionId: 'live-1:SECOND_HALF_SCORE:1:OTHER',
        side: 'NONE',
        odds: 5.25,
        label: 'Other',
      },
    ],
  };
  liveEvent.live.currentMarkets = [{
    marketId: 'live-1:SECOND_HALF_TIME_RESULT',
    marketType: 'SECOND_HALF_TIME_RESULT',
    marketVersion: 1,
    quoteVersion: 1,
    status: 'OPEN',
    quoteValidUntil: '2030-01-01T13:00:00.000Z',
    selections: [
      { selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:HOME', side: 'HOME', odds: 2.35 },
      { selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:DRAW', side: 'DRAW', odds: 3.15 },
      { selectionId: 'live-1:SECOND_HALF_TIME_RESULT:1:AWAY', side: 'AWAY', odds: 2.75 },
    ],
  }, legacyScoreMarket, ...otherMarkets];
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  const article = page.getByRole('article', { name: 'Raptors - Sharks' });
  const resultCard = article.locator(
    '[data-market-type="SECOND_HALF_TIME_RESULT"]',
  );
  const legacyScoreCard = article.locator(
    '[data-market-type="SECOND_HALF_SCORE"]',
  );
  await expect(resultCard.getByText('Second Half Time Result', { exact: true }))
    .toBeVisible();
  await expect(resultCard.locator('.event-market-button')).toHaveCount(3);
  await expect(legacyScoreCard.locator('.event-market-button')).toHaveCount(10);

  for (const viewport of [
    { width: 1600, height: 1000 },
    { width: 768, height: 1000 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    const geometry = await getLiveMarketGridGeometry(article);
    expect(geometry.cards).toHaveLength(4);
    expect(geometry.columns).toBeGreaterThanOrEqual(1);
    expect(geometry.cards.every(
      ({ gridColumnEnd, gridColumnStart }) => (
        gridColumnStart === 'auto' && gridColumnEnd === 'auto'
      ),
    ), `${viewport.width}px one-slot placement`).toBe(true);
    expect(
      Math.max(...geometry.cards.map(({ width }) => width))
      - Math.min(...geometry.cards.map(({ width }) => width)),
      `${viewport.width}px equal slot width`,
    ).toBeLessThanOrEqual(2);

    const resultButtons = await resultCard.locator('.event-market-button')
      .evaluateAll((buttons) => buttons.map((button) => {
        const bounds = button.getBoundingClientRect();
        return { height: bounds.height, width: bounds.width };
      }));
    expect(resultButtons.every(
      ({ height, width }) => height >= 44 && width >= 44,
    ), `${viewport.width}px touch targets`).toBe(true);
    const legacyButtons = await legacyScoreCard.locator('.event-market-button')
      .evaluateAll((buttons) => buttons.map((button) => {
        const bounds = button.getBoundingClientRect();
        return { height: bounds.height, width: bounds.width };
      }));
    expect(legacyButtons.every(
      ({ height, width }) => height >= 44 && width >= 44,
    ), `${viewport.width}px legacy touch targets`).toBe(true);
    expect(await hasInternalOverflow(
      page,
      '[data-market-type="SECOND_HALF_TIME_RESULT"]',
    ), `${viewport.width}px market overflow`).toBe(false);
    expect(await hasInternalOverflow(
      page,
      '[data-market-type="SECOND_HALF_SCORE"]',
    ), `${viewport.width}px legacy market overflow`).toBe(false);
  }
});

test('two-card live and pre-match sections fill balanced rows and stack on mobile', async ({ page }) => {
  const state = buildResponsiveLayoutState();
  const secondCountdown = JSON.parse(JSON.stringify(state.events[0]));
  secondCountdown.eventId = 'countdown-2';
  secondCountdown.name = 'Northbridge - Southport';
  secondCountdown.home = 'Northbridge';
  secondCountdown.away = 'Southport';
  state.events = [
    state.events[0],
    secondCountdown,
    state.events[1],
    state.events[2],
  ];
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/?ui=v3&theme=dark', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  for (const title of ['Starting soon', 'Pre-match']) {
    const cardMetrics = await page.evaluate((sectionTitle) => {
      const heading = Array.from(document.querySelectorAll('h2'))
        .find((candidate) => candidate.textContent.trim() === sectionTitle);
      const row = heading?.closest('section')?.querySelector(':scope > .row');
      const cards = Array.from(row?.querySelectorAll(':scope > [class*="col-"]') ?? []);
      return cards.map((card) => {
        const bounds = card.getBoundingClientRect();
        return {
          className: card.className,
          height: bounds.height,
          top: bounds.top,
          widthRatio: bounds.width / row.getBoundingClientRect().width,
        };
      });
    }, title);
    expect(cardMetrics).toHaveLength(2);
    expect(cardMetrics.every(({ className }) => className.includes('col-md-6'))).toBe(true);
    expect(cardMetrics.every(({ widthRatio }) => widthRatio > 0.48 && widthRatio < 0.52)).toBe(true);
    expect(Math.abs(cardMetrics[0].top - cardMetrics[1].top)).toBeLessThan(2);
    expect(Math.abs(cardMetrics[0].height - cardMetrics[1].height)).toBeLessThan(2);
  }

  await page.setViewportSize({ width: 390, height: 844 });
  for (const title of ['Starting soon', 'Pre-match']) {
    const cardMetrics = await page.evaluate((sectionTitle) => {
      const heading = Array.from(document.querySelectorAll('h2'))
        .find((candidate) => candidate.textContent.trim() === sectionTitle);
      const row = heading?.closest('section')?.querySelector(':scope > .row');
      const cards = Array.from(row?.querySelectorAll(':scope > [class*="col-"]') ?? []);
      return cards.map((card) => {
        const bounds = card.getBoundingClientRect();
        return {
          top: bounds.top,
          widthRatio: bounds.width / row.getBoundingClientRect().width,
        };
      });
    }, title);
    expect(cardMetrics).toHaveLength(2);
    expect(cardMetrics.every(({ widthRatio }) => widthRatio > 0.92)).toBe(true);
    expect(Math.abs(cardMetrics[0].top - cardMetrics[1].top)).toBeGreaterThan(2);
  }
});

test('malformed legacy 1X2 data keeps a balanced, identity-safe fallback board', async ({ page }) => {
  const state = buildResponsiveLayoutState();
  const event = state.events[1];
  const product = event.products.find(({ type }) => type === '1X2');
  product.odds[1].id = product.odds[0].id;
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  const article = page.getByRole('article', { name: event.name });
  await expect(article.getByRole('button', {
    name: `Select 1X2 ${event.home} at 1.9`,
  })).toBeVisible();
  await expect(article.getByRole('button', {
    name: 'Select 1X2 Draw at 3.1',
  })).toBeVisible();
  await expect(article.getByRole('button', {
    name: `Select 1X2 ${event.away} at 2.2`,
  })).toBeVisible();
  await expect(article.locator('.product-1x2-grid > div')).toHaveCount(3);

  const alignment = await getLabelledButtonAlignment(page, event.name);
  expect(Math.max(...alignment.buttonWidths) - Math.min(...alignment.buttonWidths))
    .toBeLessThan(2);
  expect(Math.max(...alignment.valueBottoms) - Math.min(...alignment.valueBottoms))
    .toBeLessThan(2);
  expect(alignment.buttonHeights.every((height) => height >= 44)).toBe(true);
});

test('collapsed countdown stays within two-card pre-match row budgets', async ({ page }) => {
  const state = buildResponsiveLayoutState();
  const countdown = state.events[0];
  const preMatchEvents = state.events.slice(1);
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  state.events = [countdown, ...preMatchEvents.slice(0, 2)];
  for (const viewport of [
    { width: 1600, height: 1000 },
    { width: 768, height: 1000 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/?ui=v2&theme=dark', { waitUntil: 'domcontentloaded' });
    await liveFeed.waitForSource();
    await liveFeed.openAll();

    const geometry = await getCompactLiveGeometry(page);
    expect(geometry).not.toBeNull();
    expect(
      geometry.liveHeight,
      `two-card pre-match row at ${viewport.width}px`,
    ).toBeLessThanOrEqual(geometry.preMatchRowHeight + 8);
  }
});

for (const uiVariant of UI_VARIANTS) {
  for (const theme of THEMES) {
    for (const viewport of REPRESENTATIVE_VIEWPORTS) {
      test(`pre-match Correct Score board stays balanced and unclipped (ui=${uiVariant}, theme=${theme}, ${viewport.label})`, async ({ page }) => {
        const state = buildCorrectScoreLayoutState();
        const liveFeed = await installFakeEventSource(page);
        await installAppApiMocks(page, state);

        await page.setViewportSize({ width: viewport.width, height: viewport.height });
        await page.goto(`/?ui=${uiVariant}&theme=${theme}`, { waitUntil: 'domcontentloaded' });
        await liveFeed.waitForSource();
        await liveFeed.openAll();

        const article = page.getByRole('article', { name: 'Millhaven - Oakbridge' });

        await expect(article).toBeVisible();
        for (const [score, price] of CORRECT_SCORE_OPTIONS) {
          const button = article.getByRole('button', { name: `Select Correct Score ${score} at ${price}` });
          await expect(button).toBeVisible();
          await expect(button).toContainText(score);
          await expect(button).toContainText(price);
        }
        expect(await article.locator('.product-cs-grid .product-button__label').allTextContents())
          .toEqual(CORRECT_SCORE_OPTIONS.map(([score]) => score));
        expect(await article.locator('.product-block__title').evaluateAll((titles) => (
          titles.map((title) => getComputedStyle(title).textAlign)
        ))).toEqual(['center', 'center']);

        const correctScoreGeometry = await getCorrectScoreGeometry(article);
        expect(correctScoreGeometry.rowSizes).toEqual(viewport.expectedCorrectScoreRows);
        expect(correctScoreGeometry.sizes.every(
          ({ height, width }) => height >= 44 && width >= 44
        )).toBe(true);
        expect(correctScoreGeometry.sizes.every(({ valueFits }) => valueFits)).toBe(true);

        expect(await hasIntersectingElements(page, '.product-cs-grid > *')).toBe(false);
        expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
        expect(await hasInternalOverflow(page, '.event-card')).toBe(false);
        expect(await hasInternalOverflow(page, '.product-cs-grid')).toBe(false);
        expect(await hasInternalOverflow(page, '.product-block--1x2')).toBe(false);
      });
    }
  }
}

for (const uiVariant of UI_VARIANTS) {
  test(`dense Correct Score cards preserve touch targets with container reflow (ui=${uiVariant})`, async ({ page }) => {
    const state = buildCorrectScoreLayoutState(3);
    const liveFeed = await installFakeEventSource(page);
    await installAppApiMocks(page, state);

    await page.setViewportSize({ width: 1200, height: 1000 });
    await page.goto(`/?ui=${uiVariant}&theme=dark`, { waitUntil: 'domcontentloaded' });
    await liveFeed.waitForSource();
    await liveFeed.openAll();

    await expect.poll(() => getPreMatchColumnCount(page)).toBe(3);
    const article = page.getByRole('article', { name: 'Millhaven - Oakbridge' });
    const geometry = await getCorrectScoreGeometry(article);
    expect(geometry.rowSizes).toEqual([2, 2, 2, 2, 2]);
    expect(geometry.sizes.every(
      ({ height, width }) => height >= 44 && width >= 44
    )).toBe(true);
    expect(geometry.sizes.every(({ valueFits }) => valueFits)).toBe(true);
    expect(await hasInternalOverflow(page, '.product-cs-grid')).toBe(false);
    expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
  });
}

test('Correct Score controls stay touch-safe at a narrow mobile width', async ({ page }) => {
  const state = buildCorrectScoreLayoutState();
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto('/?ui=v3&theme=light', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  const article = page.getByRole('article', { name: 'Millhaven - Oakbridge' });
  const geometry = await getCorrectScoreGeometry(article);
  expect(geometry.rowSizes).toEqual([2, 2, 2, 2, 2]);
  expect(geometry.sizes.every(
    ({ height, width }) => height >= 44 && width >= 44
  )).toBe(true);
  expect(geometry.sizes.every(({ valueFits }) => valueFits)).toBe(true);
  expect(await hasInternalOverflow(page, '.product-cs-grid')).toBe(false);
  expect(await hasDocumentHorizontalOverflow(page)).toBe(false);
});

test('live betting layout stays usable on a mobile v3 viewport', async ({ page }) => {
  const state = createLiveBettingMockState();
  const liveFeed = await installFakeEventSource(page);
  await installAppApiMocks(page, state);

  state.selectSelection({
    eventId: 'prematch-1',
    productId: 'prematch-1x2',
    oddsId: 'draw',
  });
  state.selectSelection({
    eventId: 'live-1',
    marketId: 'market-corner',
    marketVersion: 1,
    quoteVersion: 1,
    selectionId: 'home',
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?ui=v3&theme=light', { waitUntil: 'domcontentloaded' });
  await liveFeed.waitForSource();
  await liveFeed.openAll();

  await expect(page.getByRole('article', { name: state.fixtures.liveEventName })).toBeVisible();
  await expect(page.getByRole('article', { name: state.fixtures.preMatchEventName })).toBeVisible();
  // Both boards have rows, so the Slip starts on Pre-match and the Live board is one tab away.
  await expect(getBoard(page, BET_KIND.PRE_MATCH)).toBeVisible();
  await expect(getBoard(page, BET_KIND.LIVE)).toBeHidden();
  await openSlipTab(page, BET_KIND.LIVE);
  await expect(getBoard(page, BET_KIND.LIVE)).toBeVisible();
  await expect(getBoard(page, BET_KIND.PRE_MATCH)).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('mobile long-name Events keep typography floors, tabular numbers, and collision-free controls in every profile and theme', async ({ page }) => {
  const state = createLiveBettingMockState();
  const liveFeed = await installFakeEventSource(page);
  const liveEvent = state.events.find(({ eventId }) => eventId === 'live-1');
  const longHome = 'Raptors Athletic Club with an Exceptionally Long Home Name';
  const longAway = 'Sharks Borough United with an Exceptionally Long Away Name';
  const longEventName = `${longHome} - ${longAway}`;
  liveEvent.home = longHome;
  liveEvent.away = longAway;
  liveEvent.name = longEventName;
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 390, height: 844 });

  for (const uiVariant of UI_VARIANTS) {
    for (const theme of THEMES) {
      await page.goto(`/?ui=${uiVariant}&theme=${theme}`, { waitUntil: 'domcontentloaded' });
      await liveFeed.waitForSource();
      await liveFeed.openAll();

      const longArticle = page.getByRole('article', { name: longEventName });
      await expect(longArticle).toBeVisible();
      await expect(longArticle.getByRole('heading', { name: longEventName })).toHaveText(longEventName);
      if (await page.getByLabel('Wager for PRE-MATCH SLIP').count() === 0) {
        await page.getByRole('button', { name: state.fixtures.preMatchSelectionLabel }).click();
      }
      await expect(page.getByLabel('Wager for PRE-MATCH SLIP')).toBeVisible();

      const integrity = await getMobileEventIntegrity(page, longEventName);
      expect(integrity.documentOverflow).toBeLessThanOrEqual(1);
      expect(integrity.stageOverflow).toBeLessThanOrEqual(1);
      expect(integrity.overflowingContainers).toEqual([]);
      expect(integrity.siblingIntersections).toEqual([]);
      expect(integrity.textFailures).toEqual([]);
      expect(integrity.controls.length).toBeGreaterThan(0);
      expect(integrity.controls.every(({ height, width }) => height >= 44 && width >= 44)).toBe(true);
      expect(integrity.controls.every(({ left, right }) => left >= -1 && right <= 391)).toBe(true);

      const typography = await getEventTypographyMetrics(page);
      expect(typography.supporting.length).toBeGreaterThan(0);
      expect(typography.supporting.filter(({ fontSize, lineHeight }) => (
        fontSize < 12 || lineHeight < 16
      ))).toEqual([]);
      expect(typography.actionable.length).toBeGreaterThan(0);
      expect(typography.actionable.filter(({ fontSize, lineHeight }) => (
        fontSize < 13 || lineHeight < 16
      ))).toEqual([]);
      expect(typography.score.fontSize).toBeGreaterThanOrEqual(27);
      expect(typography.score.fontSize).toBeLessThanOrEqual(29);
      expect(typography.score.lineHeight).toBeGreaterThanOrEqual(31);
      expect(typography.score.lineHeight).toBeLessThanOrEqual(33);
      expect(typography.numeric.length).toBeGreaterThan(0);
      expect(typography.numeric.every(({ fontVariantNumeric }) => (
        fontVariantNumeric.includes('tabular-nums')
      ))).toBe(true);
    }
  }
});

test('a recently finished event groups under "Recently finished" (not "Live now") with its scheduled kickoff time, across representative widths', async ({ page }) => {
  const state = createLiveBettingMockState();
  const liveFeed = await installFakeEventSource(page);
  const kickoffAt = '2030-06-01T15:00:00.000Z';

  state.events = [{
    eventId: 'finished-1',
    name: 'Riverton - Fairhaven',
    time: kickoffAt,
    visibility: 'ONLINE',
    status: 'NO_RESULT',
    home: 'Riverton',
    away: 'Fairhaven',
    products: [],
    live: {
      phase: 'FULL_TIME',
      kickoffAt,
      occurredAt: '2030-06-01T16:48:00.000Z',
      homeScore: 2,
      awayScore: 1,
      bettingStatus: 'SUSPENDED',
      incidentHistoryComplete: true,
      incidentHistory: [
        { id: 'kickoff', type: 'KICK_OFF', minute: 0 },
        { id: 'first-minute', type: 'FIRST_MINUTE_ELAPSED', minute: 1 },
        { id: 'early-goal', type: 'GOAL', side: 'HOME', minute: 17 },
        { id: 'half-time', type: 'HALF_TIME', minute: 45 },
        { id: 'penalty-scored', type: 'PENALTY_SCORED', side: 'AWAY', minute: 63 },
        {
          id: 'penalty-goal',
          relatedIncidentId: 'penalty-scored',
          type: 'GOAL',
          side: 'AWAY',
          minute: 63,
        },
        { id: 'winner', type: 'GOAL', side: 'HOME', minute: 84 },
        { id: 'added-time', type: 'ADDED_TIME_ANNOUNCED', minute: 90, addedTime: 4 },
        { id: 'full-time', type: 'FULL_TIME', minute: 90, addedTime: 4 },
      ],
      currentMarkets: [],
    },
  }];
  await installAppApiMocks(page, state);

  for (const viewport of [{ width: 1600, height: 1000 }, { width: 768, height: 1000 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    await page.goto('/?ui=v2', { waitUntil: 'domcontentloaded' });
    await liveFeed.waitForSource();
    await liveFeed.openAll();

    await expect(page.getByRole('heading', { name: 'Live now' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Recently finished' })).toBeVisible();
    const finishedArticle = page.getByRole('article', { name: 'Riverton - Fairhaven' });
    await expect(finishedArticle).toBeVisible();
    await expect(finishedArticle.getByText('FULL-TIME', { exact: true })).toBeVisible();
    await expect(finishedArticle.locator('time')).toHaveAttribute('datetime', kickoffAt);
    await expect(finishedArticle.locator('..')).not.toHaveClass(/col-xl-8/);
    const keyMoments = finishedArticle.locator('.event-card__finished-timeline > .event-incidents');
    await expect(keyMoments.getByText("17' Riverton goal")).toBeVisible();
    await expect(keyMoments.getByText("63' Fairhaven penalty scored")).toBeVisible();
    await expect(keyMoments.getByText("84' Riverton goal")).toBeVisible();
    await expect(finishedArticle.getByText('Full timeline (7)')).toBeVisible();
    const details = finishedArticle.locator('details');
    await expect(details).not.toHaveAttribute('open', '');
    await details.locator('summary').click();
    await expect(details).toHaveAttribute('open', '');
    expect(await details.locator('li').allTextContents()).toEqual([
      'Kick-off',
      "17' Riverton goal",
      'Half-time',
      "63' Fairhaven penalty scored",
      "84' Riverton goal",
      'Added time +4',
      'Full-time',
    ]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});
