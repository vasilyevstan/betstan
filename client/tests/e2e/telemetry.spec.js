const { test, expect } = require('@playwright/test');
const { installFakeEventSource } = require('./support/fakeEventSource');
const { createShellMockState, createTelemetryHourly, installAppApiMocks } = require('./support/mockAppApi');

const UI_VARIANTS = ['v1', 'v2', 'v3'];
const THEMES = ['dark', 'light'];
const VIEWPORTS = [
  { width: 1600, height: 1000, metricColumns: 2, healthColumns: 5 },
  { width: 768, height: 1000, metricColumns: 1, healthColumns: 2 },
  { width: 390, height: 844, metricColumns: 1, healthColumns: 1 },
];

const columnCount = (locator) => locator.evaluate((element) => (
  getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length
));

const expectNoScrollOverflow = async (locator, label) => {
  const failures = await locator.evaluateAll((elements) => elements
    .map((element) => ({
      className: element.className?.baseVal || element.className || element.tagName,
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }))
    .filter(({ clientWidth, scrollWidth }) => scrollWidth > clientWidth));

  expect(failures, `${label} must not overflow horizontally`).toEqual([]);
};

const expectSiblingBoxesDoNotIntersect = async (locator, label) => {
  const intersections = await locator.evaluateAll((elements) => {
    const boxes = elements.map((element, index) => {
      const rect = element.getBoundingClientRect();
      return {
        index,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      };
    });
    const overlaps = [];

    for (let first = 0; first < boxes.length; first += 1) {
      for (let second = first + 1; second < boxes.length; second += 1) {
        const a = boxes[first];
        const b = boxes[second];
        if (
          a.left < b.right
          && a.right > b.left
          && a.top < b.bottom
          && a.bottom > b.top
        ) {
          overlaps.push([a.index, b.index]);
        }
      }
    }
    return overlaps;
  });

  expect(intersections, `${label} boxes must not intersect`).toEqual([]);
};

const expectMetricContentsInsideCards = async (cards) => {
  const failures = await cards.evaluateAll(async (elements) => {
    const epsilon = 0.75;
    const selector = [
      '.telemetry-metric__header',
      '.telemetry-metric__day',
      '.telemetry-metric__graph',
      '.telemetry-metric__viewport',
    ].join(',');

    const failures = elements.flatMap((card, cardIndex) => {
      const cardRect = card.getBoundingClientRect();
      return [...card.querySelectorAll(selector)].flatMap((child, childIndex) => {
        const childRect = child.getBoundingClientRect();
        const isInside = (
          childRect.left >= cardRect.left - epsilon
          && childRect.right <= cardRect.right + epsilon
          && childRect.top >= cardRect.top - epsilon
          && childRect.bottom <= cardRect.bottom + epsilon
        );
        return isInside ? [] : [{
          cardIndex,
          childIndex,
          className: child.className?.baseVal || child.className || child.tagName,
        }];
      });
    });
    for (const [cardIndex, card] of elements.entries()) {
      const viewport = card.querySelector('.telemetry-metric__viewport');
      const savedTop = viewport.scrollTop;
      // Check every text fragment by moving ONLY the internal viewport. This
      // does not auto-scroll or focus controls during the immediate-focus tests.
      for (const child of viewport.querySelectorAll('.telemetry-metric__pair, .telemetry-metric__generated, .telemetry-notice')) {
        const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          if (!walker.currentNode.textContent.trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(walker.currentNode);
          const startScroll = viewport.scrollTop;
          for (const rect of range.getClientRects()) {
            const frame = viewport.getBoundingClientRect();
            viewport.scrollTop = rect.top - frame.top + startScroll - 6;
            const delta = startScroll - viewport.scrollTop;
            if (rect.left < frame.left + viewport.clientLeft - epsilon
              || rect.right > frame.left + viewport.clientLeft + viewport.clientWidth + epsilon
              || rect.top + delta < frame.top + viewport.clientTop - epsilon
              || rect.bottom + delta > frame.top + viewport.clientTop + viewport.clientHeight + epsilon) {
              failures.push({ cardIndex, className: child.className, kind: 'unreachable-text' });
            }
          }
        }
      }
      viewport.scrollTop = savedTop;
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return failures;
  });

  expect(failures, 'header/plot/viewport must fit the card and all scroll content must be reachable').toEqual([]);
};

const expectRequiredLabelsNotClipped = async (page) => {
  const failures = await page.locator([
    '#telemetry-page-heading',
    '#telemetry-health-heading',
    '#telemetry-activity-heading',
    '.telemetry-page__generated',
    '.telemetry-health__service',
    '.telemetry-health__status > span:last-child',
    '.telemetry-metric__heading',
    '.telemetry-metric__day',
    '.telemetry-metric__generated',
    '.telemetry-metric__action',
    '.telemetry-metric .telemetry-notice p',
    '.telemetry-metric .telemetry-notice[role="status"]',
    '.telemetry-metric__date',
    '.telemetry-metric__value',
    '.app-nav-link__label:not(.visually-hidden)',
    '.user-chip__name',
  ].join(',')).evaluateAll((elements) => {
    const epsilon = 0.75;
    return elements.flatMap((element, index) => {
      const elementRect = element.getBoundingClientRect();
      if (elementRect.width === 0 || elementRect.height === 0) {
        return [];
      }

      const range = document.createRange();
      range.selectNodeContents(element);
      const textRect = range.getBoundingClientRect();
      const container = element.closest(
        '.telemetry-metric__pair, .telemetry-metric__generated, .telemetry-notice, .telemetry-metric, .telemetry-health__item, .telemetry-page, .app-navbar'
      );
      const containerRect = container?.getBoundingClientRect();
      const style = getComputedStyle(element);
      const hasOwnOverflow = (
        (element.clientWidth > 0 && element.scrollWidth > element.clientWidth)
        || (element.clientHeight > 0 && element.scrollHeight > element.clientHeight)
      );
      const textEscapesContainer = containerRect && (
        textRect.left < containerRect.left - epsilon
        || textRect.right > containerRect.right + epsilon
        || textRect.top < containerRect.top - epsilon
        || textRect.bottom > containerRect.bottom + epsilon
      );
      const clipsByStyle = (
        ['hidden', 'clip'].includes(style.overflow)
        || ['hidden', 'clip'].includes(style.overflowX)
        || ['hidden', 'clip'].includes(style.overflowY)
      ) && hasOwnOverflow;

      return hasOwnOverflow || textEscapesContainer || clipsByStyle
        ? [{
            index,
            className: element.className || element.id || element.tagName,
            hasOwnOverflow,
            textEscapesContainer,
          }]
        : [];
    });
  });

  expect(failures, 'required Telemetry and navigation labels must not be clipped').toEqual([]);
};

const expectNavigationFits = async (page, checkAllLinks = false) => {
  await openCollapsedNavigation(page);
  const navbar = page.locator('.app-navbar');
  const backoffice = page.getByRole('link', { name: 'Backoffice', exact: true });
  const telemetry = page.getByRole('link', { name: 'Telemetry', exact: true });
  await expect(backoffice).toBeVisible();
  await expect(telemetry).toBeVisible();

  const failures = await page.locator(
    checkAllLinks
      ? '.app-navbar a:visible, .app-navbar button:visible'
      : '.navbar-nav .nav-item > a[title="Backoffice"]:visible, .navbar-nav .nav-item > a[title="Telemetry"]:visible'
  ).evaluateAll((links) => {
    const navbarRect = links[0]?.closest('.app-navbar')?.getBoundingClientRect();
    const boxes = links.map((link, index) => {
      const rect = link.getBoundingClientRect();
      return {
        index,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
      };
    });
    const issues = [];
    const epsilon = 0.75;

    boxes.forEach((box) => {
      if (
        !navbarRect
        || box.left < navbarRect.left - epsilon
        || box.right > navbarRect.right + epsilon
        || box.top < navbarRect.top - epsilon
        || box.bottom > navbarRect.bottom + epsilon
      ) {
        issues.push({ type: 'outside-navbar', index: box.index });
      }
    });

    for (let first = 0; first < boxes.length; first += 1) {
      for (let second = first + 1; second < boxes.length; second += 1) {
        const a = boxes[first];
        const b = boxes[second];
        if (
          a.left < b.right
          && a.right > b.left
          && a.top < b.bottom
          && a.bottom > b.top
        ) {
          issues.push({ type: 'intersection', indexes: [a.index, b.index] });
        }
      }
    }

    return issues;
  });

  expect(failures, 'navigation links must remain separate and inside the navbar').toEqual([]);
  await expectNoScrollOverflow(navbar, 'navbar');
};

const getContrastEvidence = (page) => page.evaluate(() => {
  const parseColor = (value) => {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'transparent') {
      return [0, 0, 0, 0];
    }

    if (/^#[0-9a-f]{6}$/.test(normalized)) {
      return [...[1, 3, 5].map((start) => parseInt(normalized.slice(start, start + 2), 16)), 1];
    }

    if (normalized.startsWith('color(srgb')) {
      const values = normalized.match(/[-+]?(?:\d*\.)?\d+/g)?.map(Number) || [];
      return [
        (values[0] || 0) * 255,
        (values[1] || 0) * 255,
        (values[2] || 0) * 255,
        values[3] ?? 1,
      ];
    }

    const values = normalized.match(/[-+]?(?:\d*\.)?\d+/g)?.map(Number) || [];
    return [
      values[0] || 0,
      values[1] || 0,
      values[2] || 0,
      values[3] ?? 1,
    ];
  };
  const composite = (foreground, background) => {
    const alpha = foreground[3] + (background[3] * (1 - foreground[3]));
    if (alpha === 0) {
      return [0, 0, 0, 0];
    }
    return [
      ((foreground[0] * foreground[3])
        + (background[0] * background[3] * (1 - foreground[3]))) / alpha,
      ((foreground[1] * foreground[3])
        + (background[1] * background[3] * (1 - foreground[3]))) / alpha,
      ((foreground[2] * foreground[3])
        + (background[2] * background[3] * (1 - foreground[3]))) / alpha,
      alpha,
    ];
  };
  const effectiveBackground = (element) => {
    let current = element;
    let result = [0, 0, 0, 0];
    while (current) {
      result = composite(result, parseColor(getComputedStyle(current).backgroundColor));
      if (result[3] >= 0.999) {
        break;
      }
      current = current.parentElement;
    }
    return result[3] < 1 ? composite(result, [255, 255, 255, 1]) : result;
  };
  const luminance = (color) => {
    const channels = color.slice(0, 3).map((channel) => {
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
  const ratiosFor = (selector, property, backgroundSelector) => (
    [...document.querySelectorAll(selector)].map((element) => {
      const foreground = parseColor(getComputedStyle(element)[property]);
      const backgroundElement = backgroundSelector
        ? element.closest(backgroundSelector)
        : element;
      const background = effectiveBackground(backgroundElement);
      return contrast(
        foreground[3] < 1 ? composite(foreground, background) : foreground,
        background
      );
    })
  );

  const refresh = document.querySelector('.telemetry-page :focus-visible') || document.querySelector('.telemetry-refresh');
  const refreshStyle = getComputedStyle(refresh);
  const focusBackground = effectiveBackground(refresh.parentElement);
  const outline = parseColor(refreshStyle.outlineColor);
  const tokens = getComputedStyle(document.documentElement);

  return {
    focus: {
      ratio: contrast(outline, focusBackground),
      style: refreshStyle.outlineStyle,
      width: refreshStyle.outlineWidth,
    },
    graphs: ratiosFor('.telemetry-metric__bar', 'fill'),
    neutralBars: [...document.querySelectorAll('.telemetry-metric__bar')].every((bar) => (
      getComputedStyle(bar).fill === getComputedStyle(bar).color
    )),
    accent: parseColor(tokens.getPropertyValue('--accent')),
    positive: parseColor(tokens.getPropertyValue('--positive')),
    healthyBorders: [...document.querySelectorAll('.telemetry-health__item:has(.telemetry-health__status--healthy)')]
      .map((item) => parseColor(getComputedStyle(item).borderInlineStartColor)),
    healthyIndicators: [...document.querySelectorAll('.telemetry-health__status--healthy .telemetry-health__indicator')]
      .map((indicator) => parseColor(getComputedStyle(indicator).backgroundColor)),
    successBorders: [...document.querySelectorAll('.telemetry-notice--success')]
      .map((notice) => parseColor(getComputedStyle(notice).borderColor)),
    indicators: ratiosFor(
      '.telemetry-health__indicator',
      'backgroundColor',
      '.telemetry-health__status'
    ),
    statusText: ratiosFor('.telemetry-health__status > span:last-child', 'color'),
    tooltipText: ratiosFor('.telemetry-metric__tooltip time, .telemetry-metric__tooltip data', 'color'),
    detailText: ratiosFor('.telemetry-metric__day, .telemetry-metric__generated, .telemetry-metric__action', 'color'),
    pairText: ratiosFor('.telemetry-metric__values .telemetry-metric__date, .telemetry-metric__values .telemetry-metric__value', 'color'),
  };
});

const expectTooltipContents = async (tooltip, bucket, count) => {
  const label = bucket.length === 10 ? `${bucket} UTC` : `${bucket.slice(11, 16)} UTC`;
  await expect(tooltip).toBeVisible();
  await expect(tooltip.locator('time')).toHaveCount(1);
  await expect(tooltip.locator('data')).toHaveCount(1);
  await expect(tooltip.locator('time')).toBeVisible();
  await expect(tooltip.locator('data')).toBeVisible();
  await expect(tooltip.locator('time')).toHaveText(label);
  await expect(tooltip.locator('time')).toHaveAttribute('datetime', bucket);
  await expect(tooltip.locator('data')).toHaveText(String(count));
  await expect(tooltip.locator('data')).toHaveAttribute('value', String(count));
  await expect(tooltip).toHaveText(`${label}${count}`);
  if (bucket.length !== 10) {
    await expect(tooltip).not.toHaveAccessibleName(/\d{4}-\d{2}-\d{2}/);
    await expect(tooltip).not.toHaveAccessibleDescription(/\d{4}-\d{2}-\d{2}/);
  }
  await expect(tooltip).not.toHaveAttribute('title');
  await expect(tooltip.locator('[title], [aria-label], [aria-labelledby], [aria-describedby]')).toHaveCount(0);
};

const expectTooltipGeometry = async (page, card, trigger, bucket, count, interaction = 'pointer') => {
  const isDaily = bucket.length === 10;
  if (interaction !== 'already-focused') await trigger.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  if (interaction === 'focus') {
    await page.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
  }
  // Playwright may scroll a trigger clear of the sticky navbar on hover.
  // Measure document coordinates so scrolling is not misreported as layout shift.
  const documentBox = (element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height, scrollX, scrollY };
  };
  const before = await card.evaluate(documentBox);
  if (interaction === 'pointer') {
    // Locator.hover may scroll before delivering the pointer. Measure app-induced
    // scrolling from native entry, before React's mouse handler, not that setup.
    await trigger.evaluate((element) => {
      element.telemetryScrollAtPointerEntry = null;
      element.addEventListener('pointerover', () => {
        element.telemetryScrollAtPointerEntry = { scrollX, scrollY };
      }, { once: true });
    });
    await trigger.hover();
  }
  else if (interaction === 'focus') await trigger.focus();
  const tooltip = card.getByRole('tooltip');
  await expectTooltipContents(tooltip, bucket, count);
  const listTime = card.locator(`.telemetry-metric__values time[datetime="${bucket}"]`);
  await expect(listTime).toHaveText(isDaily ? bucket : bucket.slice(11, 16));
  if (isDaily) {
    await expect(listTime.locator('xpath=..')).toHaveAccessibleName(new RegExp(`${bucket} UTC`));
  } else {
    await expect(card.locator('.telemetry-metric__day time')).toHaveText(bucket.slice(0, 10));
  }
  const evidence = await tooltip.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const cardBox = element.closest('.telemetry-metric').getBoundingClientRect();
    const headerBottom = document.querySelector('.app-navbar').getBoundingClientRect().bottom;
    const controls = [...element.closest('.telemetry-metric').querySelectorAll('button:focus, .telemetry-metric__viewport:focus, .telemetry-metric__action')];
    const lines = [...element.querySelectorAll('time, data')].map((line) => {
      const lineBox = line.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(line);
      const text = range.getBoundingClientRect();
      return {
        tag: line.tagName,
        left: lineBox.left, right: lineBox.right, top: lineBox.top, bottom: lineBox.bottom,
        textLeft: text.left, textRight: text.right, textTop: text.top, textBottom: text.bottom,
        scrollWidth: line.scrollWidth, clientWidth: line.clientWidth,
      };
    });
    return {
      left: box.left, top: box.top, right: box.right, bottom: box.bottom,
      minLeft: Math.max(0, cardBox.left), maxRight: Math.min(innerWidth, cardBox.right),
      minTop: Math.max(headerBottom, cardBox.top), maxBottom: Math.min(innerHeight, cardBox.bottom),
      pointerEvents: style.pointerEvents,
      rows: style.gridTemplateRows.split(' ').map(Number.parseFloat),
      innerTop: box.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop),
      innerBottom: box.bottom - parseFloat(style.borderBottomWidth) - parseFloat(style.paddingBottom),
      scrollWidth: element.scrollWidth, clientWidth: element.clientWidth, lines,
      controlOverlaps: controls.filter((control) => {
        const other = control.getBoundingClientRect();
        return box.left < other.right && box.right > other.left && box.top < other.bottom && box.bottom > other.top;
      }).length,
    };
  });
  expect(evidence.left).toBeGreaterThanOrEqual(evidence.minLeft - 0.75);
  expect(evidence.right).toBeLessThanOrEqual(evidence.maxRight + 0.75);
  expect(evidence.top).toBeGreaterThanOrEqual(evidence.minTop - 0.75);
  expect(evidence.bottom).toBeLessThanOrEqual(evidence.maxBottom + 0.75);
  expect(evidence.controlOverlaps).toBe(0);
  expect(evidence.pointerEvents).toBe('none');
  expect(evidence.scrollWidth).toBeLessThanOrEqual(evidence.clientWidth);
  expect(evidence.lines.map((line) => line.tag)).toEqual(['TIME', 'DATA']);
  expect(evidence.rows).toHaveLength(2);
  for (const [index, row] of evidence.rows.entries()) {
    expect(row).toBeGreaterThan(0);
    expect(Math.abs(row - (evidence.lines[index].bottom - evidence.lines[index].top))).toBeLessThanOrEqual(0.75);
  }
  // Both modes have two occupied rows, with no reserved empty content.
  expect(Math.abs(evidence.lines[0].top - evidence.innerTop)).toBeLessThanOrEqual(0.75);
  expect(Math.abs(evidence.lines[evidence.lines.length - 1].bottom - evidence.innerBottom)).toBeLessThanOrEqual(0.75);
  for (const line of evidence.lines) {
    expect(line.left).toBeGreaterThanOrEqual(evidence.left - 0.75);
    expect(line.right).toBeLessThanOrEqual(evidence.right + 0.75);
    expect(line.top).toBeGreaterThanOrEqual(evidence.top - 0.75);
    expect(line.bottom).toBeLessThanOrEqual(evidence.bottom + 0.75);
    expect(line.textLeft).toBeGreaterThanOrEqual(line.left - 0.75);
    expect(line.textRight).toBeLessThanOrEqual(line.right + 0.75);
    expect(line.textTop).toBeGreaterThanOrEqual(line.top - 0.75);
    expect(line.textBottom).toBeLessThanOrEqual(line.bottom + 0.75);
    expect(line.scrollWidth).toBeLessThanOrEqual(line.clientWidth);
    expect(Math.abs((line.textLeft + line.textRight) / 2 - (evidence.left + evidence.right) / 2)).toBeLessThanOrEqual(0.75);
  }
  expect(evidence.lines[0].bottom).toBeLessThanOrEqual(evidence.lines[1].top);
  const after = await card.evaluate(documentBox);
  for (const dimension of ['x', 'y', 'width', 'height']) {
    expect(Math.abs(before[dimension] - after[dimension])).toBeLessThanOrEqual(0.75);
  }
  const contrast = await getContrastEvidence(page);
  expect(contrast.tooltipText.length).toBeGreaterThanOrEqual(2);
  expect(Math.min(...contrast.tooltipText)).toBeGreaterThanOrEqual(4.5);
  const scrollAtEntry = interaction === 'pointer'
    ? await trigger.evaluate((element) => element.telemetryScrollAtPointerEntry)
    : before;
  expect(scrollAtEntry).not.toBeNull();
  const scrollDelta = Math.max(Math.abs(scrollAtEntry.scrollX - after.scrollX), Math.abs(scrollAtEntry.scrollY - after.scrollY));
  if (interaction === 'pointer') expect(scrollDelta).toBeLessThanOrEqual(0.75);
  return {
    evidence, contrast: Math.min(...contrast.tooltipText),
    layoutDelta: Math.max(...['x', 'y', 'width', 'height'].map((dimension) => Math.abs(before[dimension] - after[dimension]))),
    scrollDelta,
  };
};

const expectTooltipTransitAndEscape = async (page, card, bar, bucket, count) => {
  const tooltip = card.getByRole('tooltip');
  const tipBox = await tooltip.boundingBox();
  const barBox = await bar.boundingBox();
  const x = Math.max(tipBox.x + 1, Math.min(tipBox.x + tipBox.width - 1, barBox.x + barBox.width / 2));
  const above = tipBox.y + tipBox.height <= barBox.y;
  const startY = above ? barBox.y + 1 : barBox.y + barBox.height - 1;
  const endY = above ? tipBox.y + tipBox.height - 1 : tipBox.y + 1;
  await page.mouse.move(barBox.x + barBox.width / 2, startY);
  await tooltip.evaluate((element) => { window.telemetryObservedTooltip = element; });
  for (let step = 1; step <= 12; step += 1) {
    await page.mouse.move(x, startY + (endY - startY) * step / 12);
    await expect(tooltip).toBeVisible();
    expect(await tooltip.evaluate((element) => element === window.telemetryObservedTooltip)).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);
  await page.mouse.move(x, endY);
  await expect(tooltip).toHaveCount(0);
  await page.mouse.move(0, 0);
  await bar.hover();
  await expectTooltipContents(tooltip, bucket, count);
};

const expectMixedState = async (page) => {
  const cards = page.locator('.telemetry-metric');
  const first = cards.nth(0);
  const lastDate = first.locator('.telemetry-metric__date-button').last();
  const name = await lastDate.getAttribute('aria-label');
  await lastDate.focus();
  await page.keyboard.press('Space');
  const back = first.getByRole('button', { name: 'Back to 14 days' });
  await expect(back).toBeFocused();
  await expect(first.locator('rect')).toHaveCount(24);
  await expect(first.getByText(/In progress/)).toBeVisible();
  await expect(cards.nth(1).locator('rect')).toHaveCount(14);
  await expect(first.locator('ol button')).toHaveCount(0);
  await expect(page.locator('.telemetry-metric__values .telemetry-metric__pair')).toHaveCount(150);
  await expectMetricContentsInsideCards(cards);
  await expectSiblingBoxesDoNotIntersect(cards, 'mixed metric cards');
  await expectRequiredLabelsNotClipped(page);
  await expectNoScrollOverflow(page.locator('html'), 'mixed document');
  const targets = await page.locator('.telemetry-metric button').evaluateAll((elements) => (
    elements.map((element) => {
      const box = element.getBoundingClientRect();
      return { width: box.width, height: box.height };
    })
  ));
  expect(Math.min(...targets.map((box) => box.width))).toBeGreaterThanOrEqual(44);
  expect(Math.min(...targets.map((box) => box.height))).toBeGreaterThanOrEqual(44);
  const contrast = await getContrastEvidence(page);
  expect(Math.min(...contrast.detailText)).toBeGreaterThanOrEqual(4.5);
  expect(Math.min(...contrast.pairText)).toBeGreaterThanOrEqual(4.5);
  expect(contrast.focus.ratio).toBeGreaterThanOrEqual(3);
  expect(contrast.focus.width).toBe('3px');
  await expectTooltipGeometry(page, first, first.locator('rect').first(), '2026-09-10T00:00:00.000Z', 1);
  const hourly = await expectTooltipGeometry(page, first, first.locator('rect').last(), '2026-09-10T23:00:00.000Z', 0);
  await back.press('Enter');
  await expect(first.getByRole('button', { name, exact: true })).toBeFocused();
  await expect(first.locator('rect')).toHaveCount(14);
  return hourly;
};

// A single immediate read after native activation: no polling or test-side scroll
// may turn an offscreen focus destination into a passing visibility assertion.
const expectImmediateFocusVisible = async (page, name, transition) => {
  const evidence = await page.evaluate(() => {
    const element = document.activeElement;
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    const ring = parseFloat(style.outlineWidth) + Math.max(0, parseFloat(style.outlineOffset));
    const viewport = element.closest('.telemetry-metric__viewport');
    const frame = viewport?.getBoundingClientRect();
    return {
      name: element.getAttribute('aria-label') || element.textContent.trim(),
      focusVisible: element.matches(':focus-visible'),
      outlineStyle: style.outlineStyle,
      outlineWidth: parseFloat(style.outlineWidth),
      left: box.left - ring, right: box.right + ring,
      top: box.top - ring, bottom: box.bottom + ring,
      headerBottom: document.querySelector('.app-navbar').getBoundingClientRect().bottom,
      viewportWidth: innerWidth, viewportHeight: innerHeight,
      innerViewport: frame ? {
        left: frame.left + viewport.clientLeft, right: frame.left + viewport.clientLeft + viewport.clientWidth,
        top: frame.top + viewport.clientTop, bottom: frame.top + viewport.clientTop + viewport.clientHeight,
        scrollTop: viewport.scrollTop,
      } : null,
    };
  });
  console.log(`Immediate ${transition} focus: ${JSON.stringify(evidence)}`);
  expect(evidence.name).toBe(name);
  expect(evidence.focusVisible).toBe(true);
  expect(evidence.outlineStyle).toBe('solid');
  expect(evidence.outlineWidth).toBe(3);
  expect(evidence.top).toBeGreaterThanOrEqual(evidence.headerBottom - 0.75);
  expect(evidence.bottom).toBeLessThanOrEqual(evidence.viewportHeight + 0.75);
  expect(evidence.left).toBeGreaterThanOrEqual(-0.75);
  expect(evidence.right).toBeLessThanOrEqual(evidence.viewportWidth + 0.75);
  if (evidence.innerViewport) {
    expect(evidence.top).toBeGreaterThanOrEqual(evidence.innerViewport.top - 0.75);
    expect(evidence.bottom).toBeLessThanOrEqual(evidence.innerViewport.bottom + 0.75);
    expect(evidence.left).toBeGreaterThanOrEqual(evidence.innerViewport.left - 0.75);
    expect(evidence.right).toBeLessThanOrEqual(evidence.innerViewport.right + 0.75);
  }
};

const expectOwnPairGeometry = async (card, viewport, mode, expectedCounts) => {
  const evidence = await card.evaluate((element) => {
    const epsilon = 0.75;
    const pairs = [...element.querySelectorAll('.telemetry-metric__values .telemetry-metric__pair')];
    const rows = [];
    const containmentFailures = [];
    const intersections = [];
    const counts = [];
    const times = [];
    const splitIntegers = [];
    const viewport = element.querySelector('.telemetry-metric__viewport');
    const controls = pairs.map((pair, index) => {
      const control = pair.querySelector('button') || pair;
      const box = control.getBoundingClientRect();
      const pairBox = pair.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(control.querySelector('data'));
      const valueBaseline = range.getClientRects()[0].bottom;
      counts.push(control.querySelector('data').textContent);
      times.push(control.querySelector('time').getAttribute('datetime'));
      if (element.querySelector('.telemetry-metric__values--hourly')) {
        // Sum the actual tabular-glyph fragments. CSS font shorthand can be
        // empty with font-variant-numeric, silently leaving canvas at 10px.
        const fragments = [...range.getClientRects()];
        const wholeWidth = fragments.reduce((width, rect) => width + rect.width, 0);
        const available = viewport.clientWidth
          - parseFloat(getComputedStyle(viewport).paddingLeft) - parseFloat(getComputedStyle(viewport).paddingRight)
          - parseFloat(getComputedStyle(pair).paddingLeft) - parseFloat(getComputedStyle(pair).paddingRight) - 2;
        if (wholeWidth <= available + epsilon && fragments.length !== 1) splitIntegers.push(index);
      }
      const inside = (child, parent) => (
        child.left >= parent.left - epsilon && child.right <= parent.right + epsilon
        && child.top >= parent.top - epsilon && child.bottom <= parent.bottom + epsilon
      );
      if (!inside(box, pairBox)) containmentFailures.push({ index, kind: 'control-in-pair' });
      for (const child of control.querySelectorAll('time, data')) {
        range.selectNodeContents(child);
        if (!inside(child.getBoundingClientRect(), box)
          || [...range.getClientRects()].some((textBox) => !inside(textBox, box))) {
          containmentFailures.push({ index, kind: child.tagName });
        }
      }
      let row = rows.find((entry) => Math.abs(entry.top - pairBox.top) <= epsilon);
      if (!row) {
        row = { top: pairBox.top, controls: [] };
        rows.push(row);
      }
      row.controls.push({ left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, valueBaseline });
      return { box, pairBox };
    });
    for (let a = 0; a < controls.length; a += 1) {
      for (let b = a + 1; b < controls.length; b += 1) {
        for (const kind of ['box', 'pairBox']) {
          const first = controls[a][kind];
          const second = controls[b][kind];
          if (first.left < second.right - epsilon && first.right > second.left + epsilon
            && first.top < second.bottom - epsilon && first.bottom > second.top + epsilon) {
            intersections.push({ a, b, kind });
          }
        }
      }
    }
    const spread = (key) => Math.max(...rows.map((row) => {
      const values = row.controls.map((control) => control[key]);
      return Math.max(...values) - Math.min(...values);
    }));
    const body = element.querySelector('.card-body');
    const bodyBox = body.getBoundingClientRect();
    const bodyStyle = getComputedStyle(body);
    const contentLeft = bodyBox.left + parseFloat(bodyStyle.paddingLeft);
    const contentWidth = bodyBox.width - parseFloat(bodyStyle.paddingLeft) - parseFloat(bodyStyle.paddingRight);
    const plot = element.querySelector('svg').getBoundingClientRect();
    const columnEdgeSpread = Math.max(...rows[0].controls.map((_, index) => {
      const column = rows.flatMap((row) => row.controls[index] ? [row.controls[index]] : []);
      return Math.max(...['left', 'right'].map((edge) => (
        Math.max(...column.map((control) => control[edge])) - Math.min(...column.map((control) => control[edge]))
      )));
    }));
    const containers = [
      document.documentElement, element, body,
      ...element.querySelectorAll('.telemetry-metric__figure, .telemetry-metric__viewport, .telemetry-metric__values, .telemetry-metric__pair, button'),
    ];
    return {
      count: pairs.length, counts, times, splitIntegers, containmentFailures, intersections,
      rowTopSpread: spread('top'), rowBottomSpread: spread('bottom'),
      rowWidthSpread: spread('width'), valueBaselineSpread: spread('valueBaseline'),
      columnEdgeSpread, columns: rows[0].controls.length, cardWidth: element.getBoundingClientRect().width,
      plotWidth: plot.width, contentWidth, plotOffset: plot.left - contentLeft,
      overflow: containers.filter((container) => container.scrollWidth > container.clientWidth)
        .map((container) => ({ className: container.className, scrollWidth: container.scrollWidth, clientWidth: container.clientWidth })),
    };
  });
  console.log(`Own-pair geometry ${viewport}/${mode}: ${JSON.stringify({ ...evidence, counts: undefined, times: undefined })}`);
  expect(evidence.counts).toEqual(expectedCounts.map(String));
  expect(evidence.containmentFailures).toEqual([]);
  expect(evidence.intersections).toEqual([]);
  expect(evidence.overflow).toEqual([]);
  for (const key of ['rowTopSpread', 'rowBottomSpread', 'rowWidthSpread', 'valueBaselineSpread', 'columnEdgeSpread']) {
    expect(evidence[key], key).toBeLessThanOrEqual(0.75);
  }
  if (mode === 'hourly') {
    expect(evidence.splitIntegers).toEqual([]);
    expect(evidence.times).toEqual(Array.from({ length: 24 }, (_, hour) => (
      `${evidence.times[0].slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00.000Z`
    )));
  }
  await expectMetricContentsInsideCards(card);
  expect(Math.abs(evidence.plotWidth - evidence.contentWidth)).toBeLessThanOrEqual(0.75);
  expect(Math.abs(evidence.plotOffset)).toBeLessThanOrEqual(0.75);
  return evidence;
};

const expectStableCardStates = async (page, state, label, ordinaryDesktop = false) => {
  // Only the unrelated page-level refresh banner is removed from normal flow.
  // Local freshness, status, Retry and all values remain visible/reachable.
  const chrome = await page.addStyleTag({ content: `
    .telemetry-page > .telemetry-notice {
      position: absolute; inset-block-start: 0; inset-inline-end: 0; pointer-events: none;
    }
  ` });
  const original = state.telemetrySummary;
  const cards = page.locator('.telemetry-metric');
  const first = cards.first();
  const second = cards.nth(1);
  const day = original.dates[0];
  const key = `MAIN_PAGE_VISIT/${day}`;
  const refresh = page.getByRole('button', { name: 'Refresh', exact: true });
  const measure = () => cards.evaluateAll((elements) => {
    const columns = getComputedStyle(elements[0].parentElement).gridTemplateColumns.split(' ').length;
    return {
      heights: elements.map((element) => element.getBoundingClientRect().height),
      followingRowY: elements[columns].getBoundingClientRect().top + scrollY,
      slots: [...elements[0].querySelectorAll('.telemetry-metric__header, svg, .telemetry-metric__viewport')]
        .map((element) => element.getBoundingClientRect().height),
    };
  });
  const baseline = await measure();
  const samples = [];
  const check = async (phase) => {
    const sample = await measure();
    const heightDelta = Math.max(...sample.heights.map((height, index) => Math.abs(height - baseline.heights[index])));
    const followingRowDelta = Math.abs(sample.followingRowY - baseline.followingRowY);
    expect(heightDelta, `${label}/${phase} card heights`).toBeLessThanOrEqual(1);
    expect(followingRowDelta, `${label}/${phase} following document row`).toBeLessThanOrEqual(1);
    sample.slots.forEach((height, index) => expect(Math.abs(height - baseline.slots[index])).toBeLessThanOrEqual(1));
    samples.push({ phase, height: sample.heights[0], heightDelta, followingRowDelta });
  };
  const hold = (body, status = 200) => {
    let release;
    state.telemetryHourlyResponses[key] = { body, status, wait: new Promise((resolve) => { release = resolve; }) };
    return () => release();
  };
  const detail = {
    ...createTelemetryHourly('MAIN_PAGE_VISIT', day, original),
    generatedAt: '2026-09-10T01:23:00.000Z',
    values: Array.from({ length: 24 }, (_, hour) => hour + 1),
  };
  // Spacious density intentionally adds card padding while retaining the same
  // bounded frame and state geometry as Standard/Compact.
  if (ordinaryDesktop) expect(baseline.heights[0]).toBeLessThanOrEqual(425);
  await check('daily');
  const releaseError = hold({ error: 'Telemetry temporarily unavailable' }, 503);
  await first.locator('.telemetry-metric__date-button').first().press('Enter');
  await expect(first.getByRole('status')).toHaveText('Loading hourly data...');
  await expect(first.locator('svg')).toHaveCount(1);
  await expect(first.locator('rect')).toHaveCount(0);
  await expect(first.locator('.telemetry-metric__generated')).toHaveCount(0);
  await check('initial-loading');
  releaseError();
  await expect(first.getByRole('alert')).toContainText('Hourly data is unavailable');
  await check('initial-error');
  await expectMetricContentsInsideCards(first);
  const releaseReady = hold(detail);
  await first.getByRole('button', { name: 'Retry' }).press('Enter');
  await expectImmediateFocusVisible(page, 'Back to 14 days', `${label} Retry`);
  await check('retry-loading');
  releaseReady();
  await expect(first.locator('.telemetry-metric__values data')).toHaveCount(24);
  await expect(first.locator('.telemetry-metric__generated time')).toHaveAttribute('datetime', detail.generatedAt);
  await check('ready');
  if (ordinaryDesktop) {
    const viewport = first.locator('.telemetry-metric__viewport');
    const region = first.getByRole('region', { name: new RegExp(`${day} UTC`) });
    await expect(region).toHaveAttribute('tabindex', '0');
    await expectMetricContentsInsideCards(first);
    const scrollFrame = await viewport.evaluate((element) => {
      element.scrollTop = 0;
      return {
        clientHeight: element.clientHeight,
        overflow: element.scrollHeight - element.clientHeight,
      };
    });
    expect(scrollFrame.overflow, `${label} bounded hourly scroll`).toBeLessThanOrEqual(
      scrollFrame.clientHeight
    );
    if (scrollFrame.overflow > 1) {
      await region.focus();
      await expect(region).toBeFocused();
      await page.keyboard.press('PageDown');
      await expect.poll(() => region.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(0);
    }
    const reachability = await viewport.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
      const frame = element.getBoundingClientRect();
      const last = element.lastElementChild?.getBoundingClientRect();
      const result = {
        lastContentVisible: Boolean(last)
          && last.bottom <= frame.top + element.clientTop + element.clientHeight + 1,
        maximumScroll: element.scrollTop,
        overflow: element.scrollHeight - element.clientHeight,
      };
      element.scrollTop = 0;
      return result;
    });
    expect(Math.abs(reachability.maximumScroll - reachability.overflow)).toBeLessThanOrEqual(1);
    expect(reachability.lastContentVisible).toBe(true);
  }
  await second.locator('.telemetry-metric__date-button').first().press('Enter');
  await expect(second.locator('rect')).toHaveCount(24);
  await expect(first.locator('.telemetry-metric__day time')).toHaveAttribute('datetime', day);
  await check('independent-sibling-ready');
  const releaseRetained = hold({ error: 'Telemetry temporarily unavailable' }, 503);
  await refresh.click();
  await expect(first.getByRole('status')).toContainText('Showing the last accepted snapshot');
  await expect(first.locator('.telemetry-metric__values data')).toHaveText(detail.values.map(String));
  await check('retained-loading');
  releaseRetained();
  await expect(first.getByRole('alert')).toContainText('Showing the last accepted hourly snapshot');
  await expect(refresh).toBeEnabled();
  await check('retained-error');
  await expectMetricContentsInsideCards(first);
  const releaseRetry = hold(detail);
  await first.getByRole('button', { name: 'Retry' }).press('Enter');
  await expectImmediateFocusVisible(page, 'Back to 14 days', `${label} retained Retry`);
  await check('retained-retry');
  releaseRetry();
  await expect(first.getByRole('status')).toHaveCount(0);
  for (const count of [0, Number.MAX_SAFE_INTEGER]) {
    state.telemetrySummary = {
      ...original, metrics: original.metrics.map((metric) => ({ ...metric, values: Array(14).fill(count) })),
    };
    state.telemetryHourlyResponses[key] = { body: { ...detail, values: Array(24).fill(count) } };
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(first.locator('.telemetry-metric__values data')).toHaveText(Array(24).fill(String(count)));
    await check(count === 0 ? 'zero-refresh' : 'MAX_SAFE-refresh');
    await expectMetricContentsInsideCards(cards);
    if (count === Number.MAX_SAFE_INTEGER) {
      await expectOwnPairGeometry(first, label, 'hourly', Array(24).fill(count));
    }
  }
  const region = first.getByRole('region', { name: new RegExp(`${day} UTC`) });
  await expect(region).toHaveAttribute('tabindex', '0');
  await region.focus();
  const scrollBefore = await region.evaluate((element) => element.scrollTop);
  await page.keyboard.press('PageDown');
  await expect.poll(() => region.evaluate((element) => element.scrollTop)).toBeGreaterThan(scrollBefore);
  expect(await region.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
  const regionContrast = await getContrastEvidence(page);
  expect(regionContrast.focus.width).toBe('3px');
  expect(regionContrast.focus.ratio).toBeGreaterThanOrEqual(3);
  expect(Math.min(...regionContrast.pairText, ...regionContrast.detailText)).toBeGreaterThanOrEqual(4.5);
  expect(Math.min(...regionContrast.graphs)).toBeGreaterThanOrEqual(3);
  await expect(first.locator('.telemetry-metric__values [tabindex], .telemetry-metric__values button')).toHaveCount(0);
  await expectRequiredLabelsNotClipped(cards);
  state.telemetrySummary = {
    ...state.telemetrySummary,
    generatedAt: '2026-09-11T00:15:00.000Z',
    dates: [...original.dates.slice(1), '2026-09-11'],
  };
  state.telemetryHourlyResponses[key] = { status: 400, body: { error: 'Invalid request' } };
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await expect(first.getByRole('alert')).toContainText('no longer available');
  await expect(first.getByRole('button', { name: 'Retry' })).toHaveCount(0);
  await expect(first.locator('.telemetry-metric__values data')).toHaveText(Array(24).fill(String(Number.MAX_SAFE_INTEGER)));
  await check('expired-retained');
  await expectMetricContentsInsideCards(first);
  await first.getByRole('button', { name: 'Back to 14 days' }).press('Enter');
  await expect(first.getByRole('heading')).toBeFocused();
  await check('expired-Back-heading');
  const latestDay = state.telemetrySummary.dates[13];
  const latestKey = `MAIN_PAGE_VISIT/${latestDay}`;
  state.telemetryHourlyResponses[latestKey] = {
    body: { ...createTelemetryHourly('MAIN_PAGE_VISIT', latestDay, state.telemetrySummary), values: Array(24).fill(Number.MAX_SAFE_INTEGER) },
  };
  await first.locator('.telemetry-metric__date-button').last().press('Enter');
  await expect(first.locator('rect')).toHaveCount(24);
  await check('latest-day-ready');
  await first.locator('.telemetry-metric__viewport').evaluate((element) => { element.scrollTop = 0; });
  await first.getByRole('button', { name: 'Back to 14 days' }).press('Enter');
  await expectImmediateFocusVisible(page, `Main page visits, ${latestDay} UTC, ${Number.MAX_SAFE_INTEGER}`, `${label} scrolled Back`);
  expect(await first.locator('.telemetry-metric__viewport').evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await check('Back-reveals-origin');
  await second.getByRole('button', { name: 'Back to 14 days' }).press('Enter');
  await check('independent-sibling-Back');
  state.telemetrySummary = original;
  delete state.telemetryHourlyResponses[key];
  delete state.telemetryHourlyResponses[latestKey];
  await refresh.click();
  await expect(refresh).toBeEnabled();
  await check('restored-overview');
  await chrome.evaluate((element) => element.remove());
  await test.info().attach(`stable-frame-${label}`, {
    body: Buffer.from(JSON.stringify({
      label, baseline, samples,
      scrollRegionFocusContrast: regionContrast.focus.ratio,
      textContrast: Math.min(...regionContrast.pairText, ...regionContrast.detailText),
      graphContrast: Math.min(...regionContrast.graphs),
    })),
    contentType: 'application/json',
  });
  console.log(`Stable frame ${label}: ${JSON.stringify({
    heights: baseline.heights, plot: baseline.slots[1], viewport: baseline.slots[2],
    phases: samples.length,
    maxHeightDelta: Math.max(...samples.map((sample) => sample.heightDelta)),
    maxFollowingRowDelta: Math.max(...samples.map((sample) => sample.followingRowDelta)),
  })}`);
};

const openCollapsedNavigation = async (page) => {
  const toggler = page.getByRole('button', { name: 'Toggle navigation' });
  if (await toggler.isVisible() && await toggler.getAttribute('aria-expanded') === 'false') {
    await toggler.click();
    await expect(toggler).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#betstan-navbar')).toHaveClass(/show/);
  }
};

const expectContrast = async (page) => {
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await page.keyboard.press('Tab');
  await refresh.focus();
  await expect(refresh).toBeFocused();

  const evidence = await getContrastEvidence(page);
  expect(evidence.statusText).toHaveLength(10);
  expect(Math.min(...evidence.statusText)).toBeGreaterThanOrEqual(4.5);
  expect(evidence.indicators).toHaveLength(10);
  expect(Math.min(...evidence.indicators)).toBeGreaterThanOrEqual(3);
  expect(evidence.accent[2]).toBeGreaterThan(evidence.accent[1]);
  expect(evidence.accent[2]).toBeGreaterThan(evidence.accent[0]);
  expect(evidence.healthyBorders).toHaveLength(4);
  expect(evidence.healthyIndicators).toHaveLength(4);
  evidence.healthyBorders.forEach((border) => expect(border).toEqual(evidence.accent));
  evidence.healthyIndicators.forEach((indicator) => expect(indicator).toEqual(evidence.positive));
  expect(evidence.graphs).toHaveLength(126);
  expect(Math.min(...evidence.graphs)).toBeGreaterThanOrEqual(3);
  expect(evidence.focus.width).toBe('3px');
  expect(evidence.focus.style).toBe('solid');
  expect(evidence.focus.ratio).toBeGreaterThanOrEqual(3);
  expect(Math.min(...evidence.pairText)).toBeGreaterThanOrEqual(4.5);
};

const expectTelemetryLayout = async (page, viewport) => {
  await expect(page.getByRole('heading', {
    name: 'Telemetry and service health',
    level: 1,
  })).toBeVisible();
  await expect(page.locator('.telemetry-metric')).toHaveCount(10);
  await expect(page.locator('.telemetry-health__item')).toHaveCount(10);
  await expect(page.locator('.telemetry-metric__values .telemetry-metric__pair')).toHaveCount(140);
  await expect(page.locator('.scoreboard')).toHaveCount(0);
  await expect(page.locator('.slip-boards')).toHaveCount(0);

  expect(await columnCount(page.locator('.telemetry-metrics'))).toBe(viewport.metricColumns);
  expect(await columnCount(page.locator('.telemetry-health'))).toBe(viewport.healthColumns);

  await expectNoScrollOverflow(page.locator('html'), 'document');
  await expectNoScrollOverflow(page.locator([
    '.telemetry-page',
    '.telemetry-section',
    '.telemetry-health',
    '.telemetry-metrics',
    '.telemetry-metric',
    '.telemetry-metric__figure',
    '.telemetry-metric__values',
  ].join(',')), 'Telemetry containers');
  await expectSiblingBoxesDoNotIntersect(page.locator('.telemetry-health__item'), 'health card');
  await expectSiblingBoxesDoNotIntersect(page.locator('.telemetry-metric'), 'metric card');
  await expectMetricContentsInsideCards(page.locator('.telemetry-metric'));
  await expectRequiredLabelsNotClipped(page);
  await expectContrast(page);
  expect((await getContrastEvidence(page)).neutralBars).toBe(true);
};

const expectRefreshFocusAfterSuccessAndFailure = async (page, state) => {
  const refresh = page.getByRole('button', { name: 'Refresh' });
  const validSummary = state.telemetrySummary;

  await refresh.click();
  await expect(page.locator('.telemetry-page > [role="status"].telemetry-notice--success'))
    .toHaveText('Telemetry refreshed.');
  await expect(refresh).toBeFocused();
  const { successBorders } = await getContrastEvidence(page);
  expect(successBorders).toHaveLength(1);
  expect(successBorders[0][2]).toBeGreaterThan(successBorders[0][1]);
  expect(successBorders[0][2]).toBeGreaterThan(successBorders[0][0]);

  state.telemetrySummary = {};
  await refresh.click();
  await expect(page.locator('.telemetry-page > [role="alert"]')).toHaveText(
    `Refresh failed. Showing data generated at ${validSummary.generatedAt}.`
  );
  await expect(refresh).toBeFocused();
  state.telemetrySummary = validSummary;
};

test('Slips created stacks compact anonymous / logged-in counts and UTC drill-down', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/telemetry?ui=v2&theme=dark');
  const card = page.locator('.telemetry-metric--stacked');
  await expect(card.locator('.telemetry-metric__date-button')).toHaveCount(14);
  const button = card.locator('.telemetry-metric__date-button').last();
  await expect(button.locator('data')).toHaveText(['28', '14']);
  await expect(button).toContainText('28 / 14');
  await expect(button).toHaveAccessibleName(/Total 42, Logged in 14, Anonymous 28/);
  expect(await card.locator('.telemetry-metric__viewport').evaluate(
    (element) => element.scrollHeight - element.clientHeight
  )).toBeLessThanOrEqual(1);
  const paint = await card.evaluate((element) => {
    const anonymous = [...element.querySelectorAll('.telemetry-selection__segment--anonymous')].at(-1);
    const logged = [...element.querySelectorAll('.telemetry-selection__segment--logged-in')].at(-1);
    return {
      loggedInHeight: Number(logged.getAttribute('height')),
      anonymousHeight: Number(anonymous.getAttribute('height')),
      loggedInFill: getComputedStyle(logged).fill,
      anonymousFill: getComputedStyle(anonymous).fill,
      anonymousStroke: getComputedStyle(anonymous).stroke,
      anonymousSwatch: getComputedStyle(element.querySelector('.telemetry-selection__swatch--anonymous')).backgroundColor,
      loggedInSwatch: getComputedStyle(element.querySelector('.telemetry-selection__swatch--logged-in')).backgroundColor,
      text: getComputedStyle(element.querySelector('.telemetry-selection__coverage')).color,
      height: element.getBoundingClientRect().height,
      otherHeight: element.parentElement.querySelector('.telemetry-metric:not(.telemetry-metric--stacked)').getBoundingClientRect().height,
    };
  });
  expect(paint.loggedInHeight).toBeCloseTo(92 / 3);
  expect(paint.anonymousHeight).toBeCloseTo(184 / 3);
  expect(paint.loggedInFill).toBe(paint.text);
  expect(paint.anonymousStroke).toBe(paint.text);
  expect(paint.anonymousFill).not.toBe(paint.loggedInFill);
  expect(paint.anonymousFill).not.toContain('url(');
  expect(paint.anonymousFill).toBe(paint.anonymousSwatch);
  expect(paint.loggedInFill).toBe(paint.loggedInSwatch);
  expect(paint.height - paint.otherHeight).toBeLessThan(80);
  await card.screenshot({ path: testInfo.outputPath('slips-created-desktop-dark.png') });

  await button.scrollIntoViewIfNeeded();
  await page.mouse.move(0, 0);
  await page.evaluate(() => new Promise((resolve) => {
    document.activeElement?.blur();
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  await button.focus();
  await expect(card.getByRole('tooltip')).toBeVisible();
  await expect(card.getByRole('tooltip').locator('data')).toHaveText(['42', '14', '28']);
  await page.keyboard.press('Escape');
  await expect(card.getByRole('tooltip')).toHaveCount(0);
  await button.press('Enter');
  const list = card.getByRole('list', { name: 'Slips created hourly UTC values' });
  await expect(list.locator('li')).toHaveCount(24);
  await expect(list.locator('li').first().locator('data')).toHaveText(['2', '1']);
  await expect(list.locator('li').last().locator('data')).toHaveText(['1', '0']);
  await expect(card.getByRole('button', { name: 'Back to 14 days' })).toBeFocused();
  await expect(card.getByText(/In progress/)).toBeVisible();
  await card.screenshot({ path: testInfo.outputPath('slips-created-hourly-desktop-dark.png') });
  await card.getByRole('button', { name: 'Back to 14 days' }).click();
  await expect(card.locator('.telemetry-metric__date-button').last()).toBeFocused();
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(0);
});

test('Slips created phone values fit anonymous-only, zero and large-count data', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const [loggedIn, anonymous, scenario] of [
    [0, 4, 'anonymous-only'],
    [0, 0, 'zero'],
    [Number.MAX_SAFE_INTEGER - 1, 1, 'large'],
  ]) {
    state.oddsSelectionSummary.series[0].values = state.oddsSelectionSummary.dates
      .map((_, index) => index === 13 ? loggedIn : 0);
    state.oddsSelectionSummary.series[1].values = state.oddsSelectionSummary.dates
      .map((_, index) => index === 13 ? anonymous : 0);
    await page.goto('/telemetry?ui=v3&theme=light');
    const card = page.locator('.telemetry-metric--stacked');
    await expect(card.locator('.telemetry-metric__date-button')).toHaveCount(14);
    const button = card.locator('.telemetry-metric__date-button').last();
    await expect(button.locator('data')).toHaveText([String(anonymous), String(loggedIn)]);
    if (loggedIn === 0) {
      await expect(card.locator('.telemetry-selection__segment--logged-in').last()).toHaveAttribute('height', '0');
    }
    if (anonymous === 0) {
      await expect(card.locator('.telemetry-selection__segment--anonymous').last()).toHaveAttribute('height', '0');
    }
    if (scenario !== 'large') {
      expect(await card.locator('.telemetry-metric__viewport').evaluate(
        (element) => element.scrollHeight - element.clientHeight
      )).toBeLessThanOrEqual(1);
    }
    await expectNoScrollOverflow(page.locator('html'), `odds selections ${scenario} document`);
    await expectNoScrollOverflow(card.locator('.telemetry-metric__values, .telemetry-metric__date-button'),
      `odds selections ${scenario} values`);
    await expectMetricContentsInsideCards(card);
    await expectRequiredLabelsNotClipped(card);
    await button.scrollIntoViewIfNeeded();
    await page.mouse.move(0, 0);
    await page.evaluate(() => new Promise((resolve) => {
      document.activeElement?.blur();
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    }));
    expect(await page.locator('.skip-link').evaluate(
      (element) => element.getBoundingClientRect().bottom
    )).toBeLessThanOrEqual(0);
    await card.screenshot({
      path: testInfo.outputPath(`slips-created-phone-light-${scenario}.png`),
      // Chromium includes off-viewport fixed elements in tall element captures.
      style: '.skip-link:not(:focus) { visibility: hidden; }',
    });
    if (scenario === 'large') {
      const date = state.oddsSelectionSummary.dates[13];
      state.oddsSelectionHourlyResponses[date] = { body: {
        generatedAt: state.oddsSelectionSummary.generatedAt,
        date,
        hours: Array.from({ length: 24 }, (_, hour) => (
          `${date}T${String(hour).padStart(2, '0')}:00:00.000Z`
        )),
        series: [
          { loginState: 'logged_in', values: Array.from({ length: 24 }, (_, hour) => hour === 0 ? loggedIn : 0) },
          { loginState: 'anonymous', values: Array.from({ length: 24 }, (_, hour) => hour === 0 ? anonymous : 0) },
        ],
      } };
      await button.click();
      const list = card.getByRole('list', { name: 'Slips created hourly UTC values' });
      await expect(list.locator('li')).toHaveCount(24);
      await expect(list.locator('li').first().locator('data')).toHaveText([
        String(anonymous), String(loggedIn),
      ]);
      await expectNoScrollOverflow(list, 'large hourly odds selections');
      await expectRequiredLabelsNotClipped(card);
    }
  }
});

test('Slips created preserves legacy logged-in data on an older telemetry service', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  state.oddsSelectionSummaryResponse = { status: 404, body: { error: 'Not found' } };
  await installAppApiMocks(page, state);
  await page.goto('/telemetry?ui=v1&theme=light');
  const card = page.locator('.telemetry-metric').filter({
    has: page.getByRole('heading', { name: 'Slips created', level: 3 }),
  });
  await expect(card.getByText(/anonymous breakdown is unavailable/)).toBeVisible();
  await expect(card.locator('.telemetry-metric__date-button')).toHaveCount(14);
  await card.locator('.telemetry-metric__date-button').last().click();
  await expect(card.locator('.telemetry-metric__pair')).toHaveCount(24);
  await expect(card.getByRole('button', { name: 'Back to 14 days' })).toBeVisible();
});

test('Slips created failures stay isolated and refresh notices preserve card geometry', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 1280, height: 1000 });
  state.oddsSelectionSummaryResponse = { status: 503, body: { error: 'Unavailable' } };
  await page.goto('/telemetry?ui=v1&theme=light');
  let card = page.locator('.telemetry-metric').filter({
    has: page.getByRole('heading', { name: 'Slips created', level: 3 }),
  });
  await expect(card.getByRole('alert')).toHaveText(/Slip creation data is unavailable/);
  await expect(card.locator('svg')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Slips created', level: 3 })).toBeVisible();
  await expect(page.locator('.telemetry-health__item')).toHaveCount(10);
  await expect(page.locator('.telemetry-metric__pair')).toHaveCount(126);
  state.oddsSelectionSummaryResponse = undefined;
  await card.getByRole('button', { name: 'Retry' }).click();
  card = page.locator('.telemetry-metric--stacked');
  await expect(card.locator('.telemetry-metric__date-button')).toHaveCount(14);
  const before = await card.boundingBox();
  let release;
  state.oddsSelectionSummaryResponse = {
    status: 503,
    body: { error: 'Unavailable' },
    wait: new Promise((resolve) => { release = resolve; }),
  };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText(/Refreshing slips created overview/);
  expect((await card.boundingBox()).height).toBeCloseTo(before.height);
  release();
  await expect(card.getByRole('alert')).toHaveText(/Showing the last accepted snapshot/);
  await expect(page.getByText(/Refresh failed for some telemetry data/)).toBeVisible();
  expect((await card.boundingBox()).height).toBeCloseTo(before.height);
  await expect(card.locator('.telemetry-metric__date-button').last().locator('data'))
    .toHaveText(['28', '14']);
  await expect(page.getByRole('heading', { name: 'Slips created', level: 3 })).toBeVisible();
});

test('live betting health is truthful and fits desktop and mobile', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  const game = state.telemetrySummary.health.find(entry => entry.service === 'gamemaster');
  await installAppApiMocks(page, state);
  for (const width of [1280, 390]) {
    for (const theme of THEMES) {
      game.status = 'green';
      game.liveBettingEnabled = false;
      await page.setViewportSize({ width, height: 844 });
      await page.goto(`/telemetry?ui=v1&theme=${theme}`);
      const card = page.locator('.telemetry-health__item').filter({ hasText: 'Game master' });
      await expect(card.getByText('Live betting off')).toBeVisible();
      await expect(card.locator('.telemetry-health__status--degraded')).toHaveCount(1);
      await expectNoScrollOverflow(page.locator('html'), 'telemetry document');
      await expectNoScrollOverflow(page.locator('.telemetry-health__item'), 'health cards');
      await page.getByRole('region', { name: 'Service health', exact: true })
        .screenshot({ path: testInfo.outputPath(`live-off-${width}-${theme}.png`) });
      game.liveBettingEnabled = true;
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect(card.getByText('Healthy', { exact: true })).toBeVisible();
      game.status = 'red';
      await page.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect(card.getByText('Unavailable', { exact: true })).toBeVisible();
    }
  }
});

for (const uiVariant of UI_VARIANTS) {
  for (const theme of THEMES) {
    test(`Telemetry fits ${uiVariant} ${theme} across desktop, tablet, and mobile`, async ({ page }, testInfo) => {
      await installFakeEventSource(page);
      const state = createShellMockState();
      await installAppApiMocks(page, state);

      for (const viewport of VIEWPORTS) {
        await page.setViewportSize(viewport);
        await page.goto(
          `/telemetry?ui=${uiVariant}&theme=${theme}`,
          { waitUntil: 'domcontentloaded' }
        );

        await expect(page.getByRole('heading', { name: 'Service health', level: 2 }))
          .toBeVisible();
        expect(state.requestCount('POST /api/telemetry/page-view')).toBe(0);
        await openCollapsedNavigation(page);

        const telemetryLink = page.getByRole('link', { name: 'Telemetry', exact: true });
        const backofficeLink = page.getByRole('link', { name: 'Backoffice', exact: true });
        await expect(telemetryLink).toHaveAttribute('aria-current', 'page');
        await expect(telemetryLink).toHaveAttribute(
          'href',
          `/telemetry?ui=${uiVariant}&theme=${theme}`
        );
        expect(await telemetryLink.locator('xpath=ancestor::li').evaluate(
          (item) => item.previousElementSibling?.textContent.trim()
        )).toBe(await backofficeLink.textContent());

        await expectNavigationFits(page);
        await expectTelemetryLayout(page, viewport);
        await page.screenshot({
          path: testInfo.outputPath(`telemetry-${uiVariant}-${theme}-${viewport.width}.png`),
          fullPage: true,
        });

        if (viewport.width === 1600) {
          await expectRefreshFocusAfterSuccessAndFailure(page, state);
        }
        await expectStableCardStates(page, state, `${uiVariant}/${theme}/${viewport.width}`, viewport.width === 1600);
        // Reuse this layout matrix, not a second screenshot matrix.
        const hourly = await expectMixedState(page);
        expect((await getContrastEvidence(page)).neutralBars).toBe(true);
        const card = page.locator('.telemetry-metric').first();
        const measured = await expectTooltipGeometry(
          page, card, card.locator('rect').last(), state.telemetrySummary.dates[13], state.telemetrySummary.metrics[0].values[13]
        );
        if (viewport.width === 768) {
          const bar = card.locator('rect').last();
          const barBox = await bar.boundingBox();
          const { evidence } = measured;
          // Re-measure the same Back → tallest-bar state without requiring
          // natural above: the two-row daily tooltip can use the bounded fallback.
          expect(evidence.top).toBeGreaterThanOrEqual(evidence.minTop + 8 - 0.75);
          expect(evidence.bottom).toBeLessThanOrEqual(evidence.maxBottom - 8 + 0.75);
          expect(measured.scrollDelta).toBeLessThanOrEqual(0.75);
          const scrollBeforeTransit = await page.evaluate(() => scrollY);
          await expectTooltipTransitAndEscape(page, card, bar,
            state.telemetrySummary.dates[13], state.telemetrySummary.metrics[0].values[13]);
          expect(Math.abs(await page.evaluate(() => scrollY) - scrollBeforeTransit)).toBeLessThanOrEqual(0.75);
          // Activate the actual SVG bar, never the overlay or a forwarded event.
          const overlapTop = Math.max(barBox.y, evidence.top);
          const overlapBottom = Math.min(barBox.y + barBox.height, evidence.bottom);
          const point = {
            x: barBox.x + barBox.width / 2,
            y: overlapTop < overlapBottom ? (overlapTop + overlapBottom) / 2 : barBox.y + barBox.height / 2,
          };
          expect(await bar.evaluate((element, point) => document.elementFromPoint(point.x, point.y) === element, point)).toBe(true);
          const key = `GET /api/telemetry/metrics/MAIN_PAGE_VISIT/days/${state.telemetrySummary.dates[13]}`;
          const requestsBeforeClick = state.requestCount(key);
          await page.mouse.click(point.x, point.y);
          await expect(card.locator('rect')).toHaveCount(24);
          expect(state.requestCount(key)).toBe(requestsBeforeClick + 1);
          console.log(`Daily bucket placement ${uiVariant}/${theme}/768: bar ${barBox.y.toFixed(2)}–${(barBox.y + barBox.height).toFixed(2)}; tooltip ${evidence.top.toFixed(2)}–${evidence.bottom.toFixed(2)}; protected-control collisions ${evidence.controlOverlaps}; 12-step transit/Escape/reentry and actual bar click passed.`);
        }
        console.log(`Telemetry ${uiVariant}/${theme}/${viewport.width} daily/hourly: ${JSON.stringify(
          [measured, hourly].map(({ evidence, contrast, layoutDelta, scrollDelta }) => ({
            rows: evidence.rows,
            bounds: [evidence.left, evidence.top, evidence.right, evidence.bottom],
            controlOverlaps: evidence.controlOverlaps,
            contrast: Number(contrast.toFixed(2)), layoutDelta, scrollDelta,
          }))
        )}`);
      }
    });
  }
}

test('compact frame remains stable at breakpoints, intermediate widths and 200% text with long titles', async ({ page }) => {
  test.setTimeout(120000);
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  for (const scenario of [
    { width: 1199 }, { width: 1201 }, { width: 960 }, { width: 1366 },
    { width: 390, textZoom: true }, { width: 1600, textZoom: true },
  ]) {
    await page.setViewportSize({ width: scenario.width, height: 1000 });
    await page.goto('/telemetry?ui=v2&theme=light');
    await expect(page.locator('.telemetry-metric')).toHaveCount(10);
    await expect(page.locator('.telemetry-metric--stacked .telemetry-metric__pair')).toHaveCount(14);
    if (scenario.textZoom) {
      // Hold the unrelated raster wordmark's geometry constant. Its rem-based
      // width otherwise overflows the shell before any local card is involved.
      await page.locator('.app-navbar .brand-wordmark').evaluateAll((elements) => {
        elements.forEach((element) => { element.style.width = `${element.getBoundingClientRect().width}px`; });
      });
      await page.addStyleTag({ content: 'html { font-size: 200%; }' });
      await page.locator('.telemetry-metric__heading').evaluateAll((elements) => {
        elements.forEach((element) => { element.textContent += ' — extended telemetry diagnostic activity identity'; });
      });
    }
    const label = `${scenario.width}/${scenario.textZoom ? '200%-text-long-titles' : 'normal-text'}`;
    await expectStableCardStates(page, state, label);
    await expectMetricContentsInsideCards(page.locator('.telemetry-metric'));
    await expectRequiredLabelsNotClipped(page.locator('.telemetry-metrics'));
    await expectNoScrollOverflow(page.locator('html'), label);
  }
});

test.describe('compact frame at 200% zoom-equivalent viewport', () => {
  // 1600x1000 physical pixels at 200%: 800x500 CSS px. Text enlargement is
  // independently exercised above, rather than mistaking DPR alone for zoom.
  test.use({ viewport: { width: 800, height: 500 }, deviceScaleFactor: 2 });
  test('keeps local states and scrolled focus stable in the reduced CSS viewport', async ({ page }) => {
    await installFakeEventSource(page);
    const state = createShellMockState();
    await installAppApiMocks(page, state);
    await page.goto('/telemetry?ui=v3&theme=dark');
    await expect(page.locator('.telemetry-metric')).toHaveCount(10);
    await expect(page.locator('.telemetry-metric--stacked .telemetry-metric__pair')).toHaveCount(14);
    await expectStableCardStates(page, state, '800x500-css/200%-zoom-equivalent');
    await expectMetricContentsInsideCards(page.locator('.telemetry-metric'));
    await expectRequiredLabelsNotClipped(page.locator('.telemetry-metrics'));
    await expectNoScrollOverflow(page.locator('html'), '200% zoom-equivalent document');
  });
});

test('authenticated expanded navbar fits at 1000px', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  state.currentUser = {
    id: 'telemetry-user',
    email: 'telemetry-user@example.com',
    role: 'USER',
  };
  await installAppApiMocks(page, state);

  await page.setViewportSize({ width: 1000, height: 1000 });
  await page.goto('/telemetry?ui=v2&theme=light', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Service health', level: 2 })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Toggle navigation' })).toBeHidden();
  await expect(page.locator('.app-navbar__content')).toBeVisible();
  await expect(page.getByText('telemetry-user', { exact: true })).toBeVisible();
  expect((await page.locator('.app-navbar').boundingBox()).height).toBeLessThanOrEqual(72);
  await expectNavigationFits(page, true);
  await expectRequiredLabelsNotClipped(page);
  await expectNoScrollOverflow(page.locator('html'), 'authenticated 1000px document');
});

test('static route aliases share layout, navigation, and page-view identity', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 1600, height: 1000 });

  await page.goto('/telemetry/?ui=v1&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', {
    name: 'Telemetry and service health',
    level: 1,
  })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Telemetry', exact: true }))
    .toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.scoreboard')).toHaveCount(0);
  await expect(page.locator('.slip-boards')).toHaveCount(0);
  expect(state.requestCount('GET /api/telemetry/summary')).toBe(1);
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(0);

  await page.getByRole('link', { name: 'Telemetry', exact: true }).click();
  await expect(page).toHaveURL(/\/telemetry\?ui=v1&theme=dark$/);
  expect(state.requestCount('GET /api/telemetry/summary')).toBe(1);

  await page.goto('/Telemetry?ui=v1&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', {
    name: 'Telemetry and service health',
    level: 1,
  })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Telemetry', exact: true }))
    .toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.scoreboard')).toHaveCount(0);
  await expect(page.locator('.slip-boards')).toHaveCount(0);
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(0);

  await page.goto('/backoffice/?ui=v1&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Backoffice', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Backoffice', exact: true }))
    .toHaveAttribute('aria-current', 'page');
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(1);
  expect(state.requests.filter(({ key }) => key === 'POST /api/telemetry/page-view'))
    .toEqual([{
      key: 'POST /api/telemetry/page-view',
      body: { page: 'admin' },
    }]);

  await page.getByRole('link', { name: 'Backoffice', exact: true }).click();
  await expect(page).toHaveURL(/\/backoffice\?ui=v1&theme=dark$/);
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(1);

  await page.goto('/telemetry/details?ui=v1&theme=dark', { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Telemetry and service health' }))
    .toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Telemetry', exact: true }))
    .not.toHaveAttribute('aria-current');
  await expect(page.locator('.scoreboard')).toHaveCount(1);
  await expect(page.locator('.slip-boards')).toHaveCount(1);
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(1);
});

test('exact tooltip date/time bucket identity and amount in both modes preserve hover transit, Escape and native SVG actions', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  state.telemetrySummary.metrics[0].values[0] = 0;
  state.telemetrySummary.metrics[0].values[7] = Number.MAX_SAFE_INTEGER;
  state.telemetrySummary.metrics[0].values[13] = 123456789;
  const hourly = {
    ...createTelemetryHourly('MAIN_PAGE_VISIT', '2026-08-28'),
    values: Array.from({ length: 24 }, (_, hour) => (
      hour === 7 ? Number.MAX_SAFE_INTEGER : hour === 23 ? 0 : hour * 3
    )),
  };
  state.telemetryHourlyResponses['MAIN_PAGE_VISIT/2026-08-28'] = { body: hourly };
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/telemetry?ui=v3&theme=dark');
  const cards = page.locator('.telemetry-metric');
  await expect(cards).toHaveCount(10);
  for (let index = 0; index < 10; index += 1) {
    if (index === 2) continue;
    await expectTooltipGeometry(page, cards.nth(index), cards.nth(index).locator('rect').first(),
      state.telemetrySummary.dates[0], state.telemetrySummary.metrics[index].values[0]);
  }
  const first = cards.first();
  for (let index = 0; index < 14; index += 1) {
    await expectTooltipGeometry(page, first, first.locator('rect').nth(index),
      state.telemetrySummary.dates[index], state.telemetrySummary.metrics[0].values[index]);
  }
  for (let index = 0; index < 14; index += 1) {
    const button = first.locator('.telemetry-metric__values button').nth(index);
    await expectTooltipGeometry(page, first, button,
      state.telemetrySummary.dates[index], state.telemetrySummary.metrics[0].values[index], 'focus');
    await expect(button).toBeFocused();
    await expect(first.locator('.telemetry-metric__values data')).toHaveCount(14);
    await expect(first.locator('.telemetry-metric__values data')).toHaveText(state.telemetrySummary.metrics[0].values.map(String));
  }
  for (const index of [0, 7, 13]) {
    const bar = first.locator('rect').nth(index);
    await expectTooltipGeometry(page, first, bar, state.telemetrySummary.dates[index], state.telemetrySummary.metrics[0].values[index]);
    await expectTooltipTransitAndEscape(page, first, bar, state.telemetrySummary.dates[index], state.telemetrySummary.metrics[0].values[index]);
  }
  const bar = first.locator('rect').first();
  const focused = cards.nth(1).locator('button').first();
  await focused.focus();
  await bar.click();
  await expect(first.locator('rect')).toHaveCount(24);
  await expect(focused).toBeFocused();
  await expect(first.getByRole('tooltip')).toHaveCount(0);
  for (let hour = 0; hour < 24; hour += 1) {
    await expectTooltipGeometry(page, first, first.locator('rect').nth(hour), hourly.hours[hour], hourly.values[hour]);
    await expect(first.locator('.telemetry-metric__values data')).toHaveCount(24);
    await expect(first.locator('.telemetry-metric__values data')).toHaveText(hourly.values.map(String));
  }
  const detailKey = 'GET /api/telemetry/metrics/MAIN_PAGE_VISIT/days/2026-08-28';
  await first.locator('rect').last().click();
  expect(state.requestCount(detailKey)).toBe(1);
  await page.mouse.wheel(0, 70);
  await expect(first.getByRole('tooltip')).toHaveCount(0);
  await expectTooltipGeometry(page, first, first.locator('rect').last(), hourly.hours[23], 0);
  await page.setViewportSize({ width: 1500, height: 1000 });
  await expect(first.getByRole('tooltip')).toHaveCount(0);
  expect(state.requestCount('POST /api/telemetry/page-view')).toBe(0);
  console.log('Tooltip evidence: all 8 cards; UTC date plus amount for 14 daily buckets by pointer and native focus; hourly UTC start plus amount for 24 buckets; exact datetime/count attributes and later generatedAt; no hourly tooltip calendar-date text/name/description; no tooltip title in either mode; external date context retained; two occupied rows in BOTH modes; zero/MAX_SAFE_INTEGER/edges; transit/Escape/reentry/scroll/resize/native SVG focus retained.');
});

test('mobile focus fallback, loading/error Back, partial Refresh and later-open focus retention', async ({ page }) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  await installAppApiMocks(page, state);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/telemetry?ui=v2&theme=light');
  const first = page.locator('.telemetry-metric').first();
  const origin = first.locator('.telemetry-metric__date-button').last();
  await origin.evaluate((element) => {
    const card = element.closest('.telemetry-metric');
    const graph = card.querySelector('svg');
    const graphBottom = graph.getBoundingClientRect().bottom + window.scrollY;
    // The mobile header scrolls away. Move the graph above the viewport while
    // keeping the later date controls visible, forcing the bounded button fallback.
    window.scrollTo({
      top: graphBottom + 8,
      behavior: 'instant',
    });
  });
  // Even an instant scroll dispatches its scroll event on a subsequent frame.
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
  await expect.poll(() => first.locator('svg').evaluate((element) => (
    element.getBoundingClientRect().bottom
  ))).toBeLessThan(0);
  const viewportPlacement = await first.locator('svg').evaluate((element) => ({
    graphBottom: element.getBoundingClientRect().bottom,
    headerBottom: document.querySelector('.app-navbar')?.getBoundingClientRect().bottom || 0,
    headerPosition: getComputedStyle(document.querySelector('.app-navbar')).position,
    viewportHeight: window.innerHeight,
  }));
  expect(viewportPlacement.headerPosition).toBe('static');
  expect(viewportPlacement.headerBottom).toBeLessThanOrEqual(0);
  expect(viewportPlacement.graphBottom).toBeLessThan(0);
  const originBeforeFocus = await origin.boundingBox();
  expect(originBeforeFocus.y).toBeGreaterThanOrEqual(0);
  expect(originBeforeFocus.y + originBeforeFocus.height)
    .toBeLessThanOrEqual(viewportPlacement.viewportHeight);
  await origin.focus();
  await expectTooltipGeometry(page, first, origin, '2026-09-10', 14, 'already-focused');
  const fallback = await first.getByRole('tooltip').boundingBox();
  const buttonBox = await origin.boundingBox();
  expect(fallback.y + fallback.height).toBeLessThanOrEqual(buttonBox.y - 5);
  expect(fallback.y).toBeGreaterThan(0);
  const contrast = await getContrastEvidence(page);
  expect(contrast.focus.ratio).toBeGreaterThanOrEqual(3);
  expect(Math.min(...contrast.tooltipText)).toBeGreaterThanOrEqual(4.5);
  await page.keyboard.press('Escape');
  await expect(first.getByRole('tooltip')).toHaveCount(0);
  await origin.blur();
  await origin.focus();
  await expectTooltipContents(first.getByRole('tooltip'), '2026-09-10', 14);

  let release;
  const key = 'MAIN_PAGE_VISIT/2026-09-10';
  state.telemetryHourlyResponses[key] = {
    wait: new Promise((resolve) => { release = resolve; }),
    status: 503, body: { error: 'Telemetry temporarily unavailable' },
  };
  await origin.press('Enter');
  await expectImmediateFocusVisible(page, 'Back to 14 days', 'daily activation');
  const back = first.getByRole('button', { name: 'Back to 14 days' });
  await expect(back).toBeFocused();
  await expect(first.getByRole('status')).toHaveText('Loading hourly data...');
  release();
  await expect(first.getByRole('alert')).toContainText('Hourly data is unavailable');
  await expect(back).toBeFocused();
  state.telemetryHourlyResponses[key] = {
    wait: new Promise((resolve) => { release = resolve; }),
    body: createTelemetryHourly('MAIN_PAGE_VISIT', '2026-09-10'),
  };
  await first.getByRole('button', { name: 'Retry' }).press('Enter');
  await expectImmediateFocusVisible(page, 'Back to 14 days', 'Retry');
  await expect(back).toBeFocused();
  const second = page.locator('.telemetry-metric').nth(1);
  const other = second.locator('.telemetry-metric__date-button').first();
  await other.focus();
  release();
  await expect(first.locator('rect')).toHaveCount(24);
  await expect(other).toBeFocused();

  let releaseOverview;
  let releaseDetail;
  state.telemetrySummaryResponse = { wait: new Promise((resolve) => { releaseOverview = resolve; }) };
  state.telemetryHourlyResponses[key] = {
    wait: new Promise((resolve) => { releaseDetail = resolve; }),
    status: 429, body: { error: 'Too many requests' },
  };
  const refresh = page.getByRole('button', { name: 'Refresh' });
  await refresh.click();
  await expect(refresh).toBeDisabled();
  const otherKey = 'ADMIN_PAGE_VISIT/2026-08-28';
  let releaseLater;
  state.telemetryHourlyResponses[otherKey] = {
    wait: new Promise((resolve) => { releaseLater = resolve; }),
    body: createTelemetryHourly('ADMIN_PAGE_VISIT', '2026-08-28'),
  };
  await other.press('Space');
  const otherBack = second.getByRole('button', { name: 'Back to 14 days' });
  await expect(otherBack).toBeFocused();
  releaseOverview();
  await expect(refresh).toBeDisabled();
  releaseDetail();
  await expect(refresh).toBeEnabled();
  await expect(page.getByText(/Refresh failed for some telemetry data/)).toBeVisible();
  await expect(first.locator('rect')).toHaveCount(24);
  await expect(second.getByRole('status')).toContainText('Loading hourly');
  await expect(otherBack).toBeFocused();
  releaseLater();
  await expect(second.locator('rect')).toHaveCount(24);
  await expect(otherBack).toBeFocused();
  await expectMetricContentsInsideCards(page.locator('.telemetry-metric'));
  await expectNoScrollOverflow(page.locator('html'), 'mobile mixed failure');
  await back.press('Enter');
  await expectImmediateFocusVisible(page, 'Main page visits, 2026-09-10 UTC, 14', 'Back');
  console.log(`Mobile focus fallback measured; text contrast ${Math.min(...contrast.tooltipText).toFixed(2)}, focus ${contrast.focus.ratio.toFixed(2)}; network/batch completion retained sibling focus.`);
});

test('mixed-count pair geometry and both-mode date/time bucket and amount tooltips stay contained at target widths', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  const counts = [0, 7, Number.MAX_SAFE_INTEGER];
  const dailyCounts = Array.from({ length: 14 }, (_, index) => counts[index % counts.length]);
  const hourlyCounts = Array.from({ length: 24 }, (_, index) => counts[index % counts.length]);
  state.telemetrySummary.metrics[0].values = dailyCounts;
  state.telemetryHourlyResponses['MAIN_PAGE_VISIT/2026-08-28'] = {
    body: {
      ...createTelemetryHourly('MAIN_PAGE_VISIT', '2026-08-28'),
      values: hourlyCounts,
    },
  };
  await installAppApiMocks(page, state);
  const captures = [];
  for (const width of [320, 390, 768, 1600]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/telemetry?ui=v2&theme=light');
    const card = page.locator('.telemetry-metric').first();
    await expect(card.locator('.telemetry-metric__values data')).toHaveCount(14);
    const daily = await expectOwnPairGeometry(card, width, 'daily', dailyCounts);
    await expectTooltipGeometry(page, card, card.locator('rect').first(), '2026-08-28', 0);
    await expectTooltipGeometry(page, card, card.locator('rect').nth(2), '2026-08-30', Number.MAX_SAFE_INTEGER);
    await card.locator('.telemetry-metric__date-button').first().press('Enter');
    await expect(card.locator('.telemetry-metric__values data')).toHaveCount(24);
    const hourly = await expectOwnPairGeometry(card, width, 'hourly', hourlyCounts);
    captures.push({ width, daily, hourly });
    await expectTooltipGeometry(page, card, card.locator('rect').first(), '2026-08-28T00:00:00.000Z', 0);
    await expectTooltipGeometry(page, card, card.locator('rect').last(), '2026-08-28T23:00:00.000Z', Number.MAX_SAFE_INTEGER);
  }
  await testInfo.attach('activity-hourly-mixed-count-geometry', {
    contentType: 'application/json', body: Buffer.from(JSON.stringify({ evidence: 'Rendered HTTP mocks', captures }, null, 2)),
  });
});

test('ordinary hourly values use dense equal tracks at screenshot and intermediate card widths', async ({ page }, testInfo) => {
  await installFakeEventSource(page);
  const state = createShellMockState();
  const counts = Array.from({ length: 24 }, (_, index) => [0, 7, 2, 1][index % 4]);
  state.telemetryHourlyResponses['MAIN_PAGE_VISIT/2026-08-28'] = {
    body: { ...createTelemetryHourly('MAIN_PAGE_VISIT', '2026-08-28'), values: counts },
  };
  await installAppApiMocks(page, state);
  const captures = [];
  for (const width of [1660, 1366, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/telemetry?ui=v2&theme=light');
    const card = page.locator('.telemetry-metric').first();
    await card.locator('.telemetry-metric__date-button').first().press('Enter');
    await expect(card.locator('.telemetry-metric__values data')).toHaveCount(24);
    const geometry = await expectOwnPairGeometry(card, width, 'hourly', counts);
    captures.push({ width, geometry });
    if (width === 1660) {
      expect(geometry.cardWidth).toBeGreaterThanOrEqual(780);
      expect(geometry.cardWidth).toBeLessThanOrEqual(840);
      expect(geometry.columns).toBeGreaterThanOrEqual(8);
    }
    await testInfo.attach(`activity-hourly-${width}`, { contentType: 'image/png', body: await card.screenshot() });
  }
  await testInfo.attach('activity-hourly-ordinary-geometry', {
    contentType: 'application/json', body: Buffer.from(JSON.stringify({ evidence: 'Rendered HTTP mocks', captures }, null, 2)),
  });
});

test.describe('Telemetry native touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('44px date targets open hourly and Back restores daily', async ({ page }) => {
    await installFakeEventSource(page);
    const state = createShellMockState();
    await installAppApiMocks(page, state);
    await page.goto('/telemetry?ui=v1&theme=light');
    const card = page.locator('.telemetry-metric').first();
    const date = card.locator('.telemetry-metric__date-button').first();
    const box = await date.boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await date.tap();
    await expect(card.locator('rect')).toHaveCount(24);
    const back = card.getByRole('button', { name: 'Back to 14 days' });
    const backBox = await back.boundingBox();
    expect(backBox.width).toBeGreaterThanOrEqual(44);
    expect(backBox.height).toBeGreaterThanOrEqual(44);
    await back.tap();
    await expect(card.locator('rect')).toHaveCount(14);
    expect(state.requestCount('GET /api/telemetry/summary')).toBe(1);
  });
});
