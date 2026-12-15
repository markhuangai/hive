import { expect } from './service';
import { company } from './workflow';
import { runtimeTest } from './providers';

runtimeTest(
  'price an exact alias, preview a catalog model, override, refresh and restore its rates',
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
    async function open(name: string) {
      await button('Model pricing for ' + name).click();
      await page.getByLabel('Model ID or alias').fill('same-alias');
    }
    await open('East');
    await page.getByLabel('Catalog provider ID').fill('vendor');
    await page.getByLabel('Catalog model ID').fill('actual-model');
    await button('Look up price').click();
    await expect(page.getByText(/Preview.*2.*15/)).toBeVisible();
    await button('Save catalog price').click();
    const east = page.getByRole('article').filter({ has: button('Edit East') });
    const west = page.getByRole('article').filter({ has: button('Edit West') });
    await expect(east).toContainText('same-alias · models.dev');
    await open('East');
    await page.getByLabel('Input price', { exact: true }).fill('1.5');
    await page.getByLabel('Output price', { exact: true }).fill('3');
    await button('Save custom price').click();
    await expect(east).toContainText('same-alias · override');
    await open('West');
    await page.getByLabel('Input price', { exact: true }).fill('0');
    await page.getByLabel('Output price', { exact: true }).fill('0');
    await button('Save custom price').click();
    await expect(west).toContainText('same-alias · manual');
    await live.stop();
    await live.start();
    await page.reload();
    await expect(east).toContainText('same-alias · override');
    await expect(west).toContainText('same-alias · manual');
    await open('East');
    await page.getByLabel('Catalog model ID').fill('unknown');
    await button('Look up price').click();
    await expect(page.getByText(/No catalog price/)).toBeVisible();
    await expect(east).toContainText('same-alias · override');
    await button('Restore catalog price').click();
    await expect(east).toContainText('same-alias · models.dev');
    await expect(west).toContainText('same-alias · manual');
    expect(await runner.calls()).toHaveLength(0);
  },
);
