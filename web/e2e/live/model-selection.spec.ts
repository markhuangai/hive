import { expect } from './service';
import { company } from './workflow';
import { runtimeTest } from './providers';

runtimeTest(
  'relay connections keep endpoint and model support without pricing',
  async ({ page, live, runner }) => {
    await company(page, live);
    await page.goto(live.url + '/owner/settings');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    for (const name of ['East', 'West']) {
      await button('New connection').click();
      await page.getByLabel('Connection name').fill(name);
      await page.getByLabel('API protocol').selectOption('responses');
      await page.getByLabel('Base URL').fill(runner.url + '/' + name + '/v1');
      await button('Save connection').click();
      await expect(button('Edit ' + name)).toBeVisible();
    }
    await expect(page.getByRole('button', { name: /Model pricing|Look up price/ })).toHaveCount(0);
    await button('Model support for East').click();
    await page.getByLabel('Model ID or alias').fill('same-alias');
    await page.getByLabel('high', { exact: true }).check();
    await button('Save model support').click();
    await expect(page.getByLabel('Model ID or alias')).toHaveCount(0);
    const catalog = await page.request.get(live.url + '/api/providers');
    expect(await catalog.json()).not.toHaveProperty('prices');
    await live.stop();
    await live.start();
    await page.reload();
    await button('Edit West').click();
    await expect(page.getByLabel('Base URL')).toHaveValue(runner.url + '/West/v1');
    await button('Cancel').click();
    await button('Model support for East').click();
    await page.getByLabel('Model ID or alias').fill('same-alias');
    await expect(page.getByLabel('high', { exact: true })).toBeChecked();
    expect(await runner.calls()).toHaveLength(0);
  },
);
