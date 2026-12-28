import { expect, type Locator, type Page } from '@playwright/test';

export async function checkPointerFeedback(
  page: Page,
  target: Locator,
  lift: number,
  scale: number,
  reduced: boolean,
  animated = target,
) {
  const state = () =>
    animated.evaluate((node) => {
      const style = getComputedStyle(node);
      const properties = style.transitionProperty.split(', ');
      const durations = style.transitionDuration.split(', ');
      return {
        translate: style.translate,
        transform: style.transform,
        hover: durations[properties.indexOf('translate')],
        press: durations[properties.indexOf('transform')],
      };
    });
  const rest = { translate: 'none', transform: 'none' };
  const timing = { hover: '0.15s', press: '0.12s' };
  await target.hover();
  await expect
    .poll(state)
    .toMatchObject(
      reduced ? rest : { ...timing, translate: '0px -' + String(lift) + 'px', transform: 'none' },
    );
  await page.mouse.down();
  try {
    const factor = String(scale);
    await expect.poll(state).toMatchObject(
      reduced
        ? rest
        : {
            ...timing,
            translate: 'none',
            transform: 'matrix(' + factor + ', 0, 0, ' + factor + ', 0, 0)',
          },
    );
  } finally {
    await page.mouse.move(1, 1);
    await page.mouse.up();
  }
  await expect.poll(state).toMatchObject(reduced ? rest : { ...timing, ...rest });
}
