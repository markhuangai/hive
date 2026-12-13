import { expect, test, type Page } from '@playwright/test';
import {
  addProfile,
  exportDiagnostics,
  financeWork,
  link,
  setTicketMessageCount,
  startCompany,
} from './organization-helpers';

function person(page: Page, name: string) {
  return page.getByRole('group', { name, exact: true });
}

test('Northstar shows live work in the tree and reporting lines and restores keyboard focus', async ({
  page,
}) => {
  await page.goto('/sample/teams');
  const root = person(page, 'Mira Chen');
  await expect(root).toBeVisible();
  await expect(root.getByText('Working', { exact: true })).toBeVisible();
  await expect(root).toContainText('NS-1');
  await expect(root).toContainText('Prepare the autumn release launch checklist.');
  await expect(root).toContainText('Replied on NS-1');
  await expect(root.locator('time')).toHaveAttribute('datetime', /T/);
  const ben = person(page, 'Ben');
  await expect(ben).toHaveCount(0);
  const toggle = person(page, 'Maya').getByRole('button', { name: /reports/ });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(ben).toContainText('Idle');
  await expect(ben).toContainText('No activity yet');
  await expect(ben).toContainText('0 of 2 working');
  await expect(person(page, 'Dana')).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  expect(
    await root
      .locator('.status-dot')
      .evaluate((dot) => getComputedStyle(dot, '::after').animationIterationCount),
  ).toBe('1');
  await toggle.focus();
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(ben).toHaveCount(0);
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await link(page, 'Ben').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Ben', exact: true })).toBeVisible();
  await page.goBack();
  await expect(link(page, 'Ben')).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  await expect(root).toContainText('Working');
  await expect(ben).toContainText('0 of 2 working');
  await expect(ben).toContainText('Reports to Maya');
  await expect(
    page.getByRole('list', { name: 'Reporting lines' }).getByRole('listitem'),
  ).toHaveCount(8);
});

test('a second tab updates the waiting agent, next actor and replica count after each commit', async ({
  page,
  context,
}) => {
  test.slow();
  const consoleReads: string[] = [];
  page.on('console', (message) => {
    if (message.text().startsWith('Hive organization.status ')) consoleReads.push(message.text());
  });
  await page.goto('/sample/teams');
  const toggle = person(page, 'Maya').getByRole('button', { name: /reports/ });
  await toggle.click();
  const ben = person(page, 'Ben');
  await expect(ben).toContainText('Idle');
  const origin = await context.newPage();
  await origin.goto('/sample/tickets/NS-1');
  const mira = origin.getByRole('radio', { name: 'Mira Chen (Root manager)' });
  const manager = origin.getByLabel('Team manager');
  const sme = origin.getByLabel('Subject-matter expert');
  const button = (name: string) => origin.getByRole('button', { name, exact: true });
  await mira.check();
  await origin.getByLabel('Written result').fill('Checklist ready');
  await origin.getByLabel('Evidence note').fill('Release approved');
  await button('Submit for review').click();
  await expect(origin.getByTestId('ticket-state')).toHaveText('In Review');
  await origin.goto('/sample/tickets/NS-2');
  await mira.check();
  await button('Claim NS-2').click();
  await origin.getByLabel('Work title', { exact: true }).fill('Customer audit');
  await origin.getByLabel('Desired outcome', { exact: true }).fill('Review onboarding');
  await origin.getByRole('radio', { name: /Avery.*Sales/ }).check();
  await button('Delegate ticket').click();
  await expect(origin.getByTestId('ticket-assignee')).toHaveText('Avery');
  await manager.selectOption({ label: 'Avery · Sales' });
  await button('Claim NS-2').click();
  const form = origin.getByRole('form', { name: 'Child deliverable' });
  await form.getByLabel('Receiving team').selectOption({ label: 'Finance · FIN · Maya' });
  await form.getByLabel('Child title').fill('Enterprise forecast');
  await form.getByLabel('Child desired outcome').fill('Check the renewal margin');
  await button('Create child deliverable').click();
  await link(origin, 'Child deliverable FIN-1').click();
  await manager.selectOption({ label: 'Maya · Finance' });
  await button('Claim FIN-1').click();
  await origin.getByRole('radio', { name: /Ben.*Invoices/ }).check();
  await button('Delegate ticket').click();
  await expect(origin.getByTestId('ticket-assignee')).toHaveText('Ben');
  await expect(ben).toContainText('Ready');
  await expect(ben).toContainText('1 queued');
  await sme.selectOption({ label: 'Ben · Finance' });
  await button('Claim FIN-1').click();
  await expect(ben).toContainText('Working');
  await expect(ben).toContainText('1 of 2 working');
  await expect(ben).toContainText('FIN-1 Enterprise forecast');
  await expect(ben).toContainText('Claimed FIN-1');
  await expect(toggle).toBeFocused();
  await origin.getByLabel('Search colleagues').fill('Elena');
  await origin
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Elena/ })
    .click();
  await origin.getByLabel('Question for colleague').fill('Can we renew?');
  await button('Request Question').click();
  await expect(ben).toContainText('Waiting');
  await expect(ben).toContainText('Maya next');
  await expect(ben).toContainText('0 of 2 working');
  await manager.selectOption({ label: 'Maya · Finance' });
  await button('Dispatch Question').click();
  await expect(ben).toContainText('Question LEG-1 · Elena next');
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  await expect(ben).toContainText('Question LEG-1 · Elena next');
  await link(origin, 'Blocking Question LEG-1').click();
  await manager.selectOption({ label: 'Elena · Legal' });
  await button('Claim LEG-1').click();
  await origin.getByLabel('Written answer').fill('PRIVATE-LEGAL-DRAFT');
  await button('Submit for review').click();
  await expect(ben).toContainText('Mira Chen next');
  await expect(person(page, 'Elena')).toContainText('Review LEG-1');
  await expect(page.getByRole('main')).not.toContainText('PRIVATE-LEGAL-DRAFT');
  await mira.check();
  await button('Start review').click();
  await expect(person(page, 'Mira Chen')).toContainText('Working');
  await button('Approve').click();
  await expect(ben).toContainText('Ready');
  await link(origin, 'Parent FIN-1').click();
  await expect(origin.getByTestId('ticket-state')).toHaveText('To Do');
  await sme.selectOption({ label: 'Ben · Finance' });
  await button('Claim FIN-1').click();
  await expect(ben).toContainText('1 of 2 working');
  await link(page, 'Ben').click();
  await expect(page.getByRole('region', { name: 'Now', exact: true })).toContainText('FIN-1');
  await expect(page.getByRole('region', { name: 'Next', exact: true })).toContainText(
    'No ready tickets',
  );
  await link(origin, 'Back to Maya’s board').click();
  await expect(origin.getByRole('region', { name: 'In Progress', exact: true })).toContainText(
    'FIN-1',
  );
  const saved = await exportDiagnostics(page);
  expect(saved).toMatchObject({
    workspaceKind: 'sample',
    capacity: 500,
    droppedCount: 0,
    firstRetainedSequence: 1,
  });
  const changes = saved.events.filter((row) =>
    ['claimed', 'requested', 'dispatched', 'submitted', 'approved'].includes(row.outcome),
  );
  const reads = saved.events.filter(
    (row) => row.event === 'organization.status' && row.sourceOperationId,
  );
  for (const outcome of ['claimed', 'requested', 'dispatched', 'submitted', 'approved']) {
    const change = changes.findLast((event) => event.outcome === outcome);
    if (!change) throw Error(`Missing ${outcome}`);
    const trace = reads.filter((row) => row.sourceOperationId === change.operationId);
    expect(trace.map((event) => event.outcome)).toEqual(['started', 'evaluated', 'loaded']);
    expect(new Set(trace.map((event) => event.operationId)).size).toBe(1);
    expect(trace[1]).toMatchObject({
      level: 'info',
      stage: 'order',
      decisionPart: 0,
      decisionParts: 1,
    });
    expect(consoleReads.some((message) => message.includes(change.operationId))).toBe(true);
  }
  const decisions = reads.flatMap((row) => row.statusDecisions ?? []);
  expect(decisions).toContainEqual(
    expect.objectContaining({
      item: 'blocker',
      kind: 'question',
      questionTicketId: expect.any(String),
    }),
  );
  expect(decisions).toContainEqual(
    expect.objectContaining({ item: 'active', work: 'review', key: 'LEG-1' }),
  );
  expect(decisions).toContainEqual(
    expect.objectContaining({ item: 'queued', work: 'assignment', key: 'FIN-1', position: 1 }),
  );
  expect(JSON.stringify([saved, consoleReads])).not.toMatch(
    /PRIVATE-|Enterprise forecast|Can we renew|Mira Chen|Elena|Checklist ready/,
  );
  await origin.close();
});

test('changed reporting lines refresh the matching workspace without losing the active view', async ({
  page,
  context,
}) => {
  await startCompany(page);
  await link(page, 'Teams').click();
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  const sample = await context.newPage();
  await sample.goto('/sample/teams');
  await expect(person(sample, 'Mira Chen')).toContainText('Working');
  const edit = await context.newPage();
  await edit.goto('/owner/teams');
  await addProfile(edit, 'Tori', 'Rowan', 'Operations');
  await addProfile(edit, 'Casey', 'Tori');
  await expect(person(page, 'Casey')).toContainText('Reports to Tori');
  await link(edit, 'Casey').click();
  await edit.getByLabel('Direct manager').selectOption({ label: 'Rowan' });
  await edit.getByLabel('Scale', { exact: true }).fill('3');
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(person(page, 'Casey')).toContainText('Reports to Rowan');
  await expect(person(page, 'Casey')).toContainText('0 of 3 working');
  await expect(person(sample, 'Casey')).toHaveCount(0);
  await expect(person(sample, 'Mira Chen')).toContainText('Working');
  const sampleLog = await exportDiagnostics(sample, 'sample.json');
  expect(
    sampleLog.events.filter((row) => row.event === 'organization.status' && row.sourceOperationId),
  ).toHaveLength(0);
  await link(page, 'Casey').click();
  await expect(page.getByRole('heading', { name: 'Casey' })).toBeVisible();
  await page.goBack();
  await expect(link(page, 'Casey')).toBeFocused();
  await expect(page.getByRole('list', { name: 'Reporting lines' })).toBeVisible();
});

test('a browser without broadcasting shows a reload notice and still loads the tree', async ({
  page,
}) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'BroadcastChannel');
  });
  await page.goto('/sample/teams');
  await expect(person(page, 'Mira Chen')).toContainText('Working');
  await expect(
    page.getByText('Live updates are off. Reload to refresh.', { exact: true }),
  ).toBeVisible();
  await link(page, 'Mira Chen').click();
  await expect(page.getByRole('region', { name: 'Now' })).toContainText('NS-1');
  const log = await exportDiagnostics(page);
  expect(log.events.filter((row) => row.reason === 'live-unavailable')).toMatchObject([
    { level: 'warn', errorType: 'Unsupported' },
  ]);
});

test('org status diagnostics identify an invalid active row without reporting Idle', async ({
  page,
}) => {
  await startCompany(page, 'PRIVATE-CUSTOMER-REQUEST');
  await setTicketMessageCount(page, 'AR-1', 0);
  const error = page.waitForEvent(
    'console',
    (message) =>
      message.type() === 'error' && message.text().startsWith('Hive organization.status failed'),
  );
  await link(page, 'Teams').click();
  await expect(person(page, 'Rowan')).toContainText('Status unavailable');
  await expect(page.getByRole('alert')).toContainText('Reload to try again');
  expect((await error).text()).toContain('InvalidStoredData');
  const log = await exportDiagnostics(page);
  expect(
    log.events.find((row) => row.event === 'organization.status' && row.level === 'error'),
  ).toMatchObject({
    stage: 'validate',
    attemptedOperation: 'org-read',
    outcome: 'failed',
    errorType: 'InvalidStoredData',
  });
  expect(JSON.stringify(log)).not.toContain('PRIVATE-CUSTOMER-REQUEST');
  await setTicketMessageCount(page, 'AR-1', 1);
  await page.reload();
  await expect(person(page, 'Rowan')).toContainText('Ready');
});

test('org status diagnostics identify draining while a profile edit stays intact', async ({
  page,
  context,
}) => {
  test.slow();
  await financeWork(page, ['Ben', 'Ben']);
  const profile = await context.newPage();
  await profile.goto('/owner/teams');
  await profile.getByRole('button', { name: 'Reporting lines' }).click();
  await link(profile, 'Ben').click();
  await profile.getByLabel('Scale', { exact: true }).fill('1');
  await page.getByLabel('Subject-matter expert').selectOption({ label: 'Ben · Finance' });
  for (const key of ['FIN-1', 'FIN-2']) {
    await page.getByRole('button', { name: `Claim ${key}`, exact: true }).click();
    await expect(profile.getByRole('region', { name: 'Now', exact: true })).toContainText(key);
  }
  await expect(profile.getByLabel('Scale', { exact: true })).toHaveValue('1');
  await profile.getByRole('button', { name: 'Save changes' }).click();
  await expect(profile.getByRole('status')).toHaveText('Changes saved.');
  await link(page, 'Teams').click();
  await page.getByRole('button', { name: 'Reporting lines' }).click();
  await expect(person(page, 'Ben')).toContainText('2 of 1 working · draining');
  const log = await exportDiagnostics(page);
  const drain = log.events.find((event) => event.reason === 'scale-draining');
  expect(drain).toMatchObject({
    level: 'warn',
    stage: 'capacity',
    targetCapacity: 1,
    activeCapacity: 2,
    draining: true,
  });
  expect(drain?.statusDecisions).toMatchObject([
    { item: 'active', key: 'FIN-1' },
    { item: 'active', key: 'FIN-2' },
  ]);
  expect(JSON.stringify(log)).not.toContain('PRIVATE-');
});
