import { expect, inject, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { Access } from './Access';

declare module 'vitest' {
  interface ProvidedContext {
    enrollmentCode: string;
  }
}

test('React owner access uses real HTTP sessions and credential persistence', async () => {
  const password = '密码密码密码';
  await render(<Access />);
  await expect.element(page.getByRole('heading', { name: 'Enroll owner' })).toBeVisible();
  await page.getByLabelText('Enrollment code').fill(inject('enrollmentCode'));
  await page.getByLabelText('Password', { exact: true }).fill('short');
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Use a password of 12 to 256 UTF-8 bytes.');
  await page.getByLabelText('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Enroll owner', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
  await page.getByLabelText('Password', { exact: true }).fill('Wrong password for test');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('The password was not accepted.');
  await page.getByLabelText('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Your Hive' })).toBeVisible();
  await page.getByRole('button', { name: 'Create credential' }).click();
  await expect.element(page.getByLabelText('MCP credential', { exact: true })).toBeVisible();
  const token = document.querySelector<HTMLTextAreaElement>('#mcp-credential')?.value;
  expect(token?.length).toBe(43);
  await page.getByRole('button', { name: 'Revoke credential' }).click();
  await expect.element(page.getByRole('button', { name: 'Create credential' })).toBeVisible();
  await page.getByRole('button', { name: 'Reconnect' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('State confirmed by Hive.');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect.element(page.getByRole('heading', { name: 'Sign in to Hive' })).toBeVisible();
});
