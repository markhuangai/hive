import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtempDisposable, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { LiveService } from './service';
import { startRunner } from './runner';

test('portal writes a portable provider, retains models after failed discovery and rotates login', async ({
  page,
}) => {
  const home = await mkdtempDisposable(join(tmpdir(), 'portable-web-'));
  const directory = join(home.path, 'config');
  const config = join(directory, 'config.yaml');
  const service = new LiveService(home.path, config);
  const runner = await startRunner();
  const password = randomUUID();
  try {
    await mkdir(directory, { mode: 0o700 });
    await writeFile(config, 'portal:\n  secret: "' + password + '"\n', { mode: 0o600 });
    await service.start({ SSL_CERT_FILE: runner.ca });
    const label = (name: string) => page.getByLabel(name, { exact: true });
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto(service.url);
    await label('Password').fill(password);
    await button('Sign in').click();
    await label('Company name').waitFor();
    const setup = await page.request.post(service.url + '/api/company', {
      headers: { Origin: service.url },
      data: { operationId: randomUUID(), companyName: 'Example', rootManagerName: 'Rowan' },
    });
    expect(setup.ok()).toBe(true);
    await page.goto(service.url + '/owner/settings');
    await label('Provider name').fill('Studio');
    await label('Base URL').fill(runner.url + '/prefix');
    await label('API key').fill(runner.key);
    if (process.getuid?.() !== 0) {
      await chmod(directory, 0o300);
      try {
        await button('Save provider').click();
        await expect(button('Cancel if uncommitted')).toBeVisible();
      } finally {
        await chmod(directory, 0o700);
      }
      await button('Cancel if uncommitted').click();
    } else {
      await button('Save provider').click();
    }
    const select = async () => {
      await page
        .getByRole('combobox', { name: 'Provider', exact: true })
        .selectOption({ label: 'Studio' });
    };
    await select();
    await expect(label('API key')).toHaveValue('');
    expect((await readFile(config, 'utf8')).includes(runner.key)).toBe(true);
    await runner.script([
      { page: { data: [{ id: 'exact-1' }], has_more: false } },
      { page: { data: [{ id: 'exact-1' }, { id: 'exact-2' }], has_more: false } },
      { status: 503 },
    ]);
    const discovery = page.waitForResponse((r) => r.url().endsWith('/api/providers/discover'));
    let releaseCatalog!: () => void;
    const holdCatalog = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const loadingCatalog = page.waitForRequest('**/api/providers');
    await page.route(
      '**/api/providers',
      async (route) => {
        await holdCatalog;
        await route.continue();
      },
      { times: 1 },
    );
    await button('Load models').click();
    expect((await discovery).status()).toBe(200);
    await loadingCatalog;
    try {
      await expect(button('Save provider')).toBeDisabled();
    } finally {
      releaseCatalog();
    }
    await label('exact-1').check();
    await button('Load models').click();
    await expect(label('exact-2')).toBeVisible();
    await expect(label('exact-1')).toBeChecked();
    await button('Save provider').click();
    await expect(button('Load models')).toHaveCount(0);
    await select();
    await button('Load models').click();
    await expect(page.getByRole('alert')).toContainText('provider rejected');
    await expect(label('exact-1')).toBeChecked();
    await button('Remove provider').click();
    await button('Confirm removal').click();
    await expect(page.getByRole('option', { name: 'Studio' })).toHaveCount(0);
    expect((await readFile(config, 'utf8')).includes(runner.key)).toBe(false);
    await service.stop();
    await writeFile(config, (await readFile(config, 'utf8')).replace(password, randomUUID()));
    await service.start();
    await page.reload();
    await expect(button('Sign in')).toBeVisible();
  } finally {
    try {
      await service.stop();
    } finally {
      try {
        await runner.close();
      } finally {
        await home.remove();
      }
    }
  }
});
