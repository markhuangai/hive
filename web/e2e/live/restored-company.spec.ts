import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { expect, LiveService, test } from './service';
import { company } from './workflow';

test('a fresh host retains the root review but requires new owner access before work can resume', async ({
  browser,
  page,
  live,
}) => {
  const c = await company(page, live);
  const root = await c.act('Rowan', 'claim', 'NS-1');
  await c.act('Rowan', 'submit', 'NS-1', {
    expectedAttemptId: root.executionAttemptId,
    result: 'Forecast complete',
    evidence: [{ kind: 'note', body: '17 units' }],
  });
  await page.getByText('Account', { exact: true }).click();
  const name = await page.getByTestId('owner-id').innerText();
  const destination = await mkdtemp(join(tmpdir(), 'hive-restored-'));
  const snapshot = join(live.directory, 'snapshot');
  const backup = spawnSync(
    live.binary,
    ['backup', '--data-dir', live.directory, '--output', snapshot],
    { encoding: 'utf8' },
  );
  expect(backup.status, 'online backup completes before the source stops').toBe(0);
  const proof = z.object({ manifestSha256: z.string() }).parse(JSON.parse(backup.stdout));
  await live.stop();
  const restore = spawnSync(live.binary, [
    'restore',
    '--data-dir',
    destination,
    '--input',
    snapshot,
    '--manifest-sha256',
    proof.manifestSha256,
  ]);
  expect(restore.status).toBe(0);
  const password = randomUUID();
  expect(
    spawnSync(live.binary, ['recover-owner', '--data-dir', destination], { input: password })
      .status,
  ).toBe(0);
  const copy = new LiveService(destination);
  copy.url = live.url;
  const fresh = await browser.newPage();
  try {
    await copy.start();
    await page.goto(copy.url);
    await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
    await fresh.goto(copy.url);
    await fresh.getByLabel('Password', { exact: true }).fill(password);
    await fresh.getByRole('button', { name: 'Sign in', exact: true }).click();
    await fresh.getByText('Account', { exact: true }).click();
    await expect(fresh.getByTestId('owner-id')).toHaveText(name);
    await fresh.goto(copy.url + '/owner/tickets/NS-1');
    await expect(fresh.getByText('17 units')).toBeVisible();
    const response = await fresh.request.get(copy.url + '/api/runtime');
    expect(await response.json()).toMatchObject({ paused: true });
    await copy.stop();
    await copy.start();
    await fresh.reload();
    await expect(fresh.getByText('17 units')).toBeVisible();
    expect(await (await fresh.request.get(copy.url + '/api/runtime')).json()).toMatchObject({
      paused: true,
    });
  } finally {
    await fresh.close();
    await copy.stop();
  }
});
