import { readFile } from 'node:fs/promises';
import { test, expect } from '@playwright/test';
import { z } from 'zod';

test('the executable alone serves sign-in, scripts, styles and authenticated identity', async ({
  page,
  request,
}) => {
  const path = process.env.HIVE_PACKAGE_FIXTURE;
  if (!path) throw new Error('Packaged service fixture required');
  const fixture = z
    .object({ url: z.url(), password: z.string(), ownerId: z.uuid() })
    .parse(JSON.parse(await readFile(path, 'utf8')) as unknown);
  const external: string[] = [];
  const fonts: string[] = [];
  page.on('response', (response) => {
    if (response.request().resourceType() === 'font')
      fonts.push(response.headers()['content-type'] ?? '');
  });
  page.on('request', (request) => {
    if (!request.url().startsWith(fixture.url)) external.push(new URL(request.url()).origin);
  });
  await page.goto(`${fixture.url}/sign-in`);
  await expect(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill(fixture.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Account', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await expect(page.getByTestId('owner-id')).toHaveText(fixture.ownerId);
  await page.reload();
  await page.getByText('Account', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await expect(page.getByTestId('owner-id')).toHaveText(fixture.ownerId);
  await page.evaluate(() => document.fonts.ready);
  expect(fonts).toContain('font/woff2');
  expect(external.length).toBe(0);
  for (const path of ['/api/missing', '/assets/missing.js', '/mcp/missing']) {
    const response = await request.get(`${fixture.url}${path}`);
    expect(response.ok()).toBe(false);
    expect(response.headers()['content-type'] ?? '').not.toContain('text/html');
  }
});
