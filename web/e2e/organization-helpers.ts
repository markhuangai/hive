import { expect, type Page } from '@playwright/test';
export const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
export async function addProfile(page: Page, name: string, manager: string, team?: string) {
  await page.getByRole('button', { name: team ? 'New team' : 'Add SME' }).click();
  if (team) await page.getByLabel('Team name').fill(team);
  await page.getByLabel('Agent name').fill(name);
  await page.getByLabel('Direct manager').selectOption({ label: manager });
  await page.getByLabel('Role instructions').fill(`Handle ${team ?? 'accounting'} requests.`);
  await page
    .getByLabel('Responsibilities')
    .fill(team ?? `Invoices, ${name === 'Ben' ? 'tax' : 'payroll'}`);
  await page.getByRole('button', { name: team ? 'Create team' : 'Create SME' }).click();
  await expect(link(page, name)).toBeVisible();
}
