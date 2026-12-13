import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanup, render } from 'vitest-browser-react';
import { App } from '../App';
import { openWorkspaceStore, type WorkspaceStore } from './store';
import { DATABASE_NAMES, openHiveDatabase, type WorkspaceKind } from './database';
import { newOperationId } from '../features/tickets/ticket';

const stores = new Map<WorkspaceKind, WorkspaceStore>();
const openings = new Map<WorkspaceKind, ReturnType<typeof openWorkspaceStore>>();
const originalPath = window.location.pathname;

async function closeTrackedStores() {
  await Promise.allSettled(openings.values());
  for (const store of stores.values()) store.close();
  stores.clear();
}

async function openTracked(kind: WorkspaceKind, gate?: Promise<void>) {
  const existing = stores.get(kind);
  if (existing) return { status: 'opened' as const, store: existing };
  const pending = openings.get(kind);
  if (pending) return pending;
  const opening = (async () => {
    await gate;
    const result = await openWorkspaceStore(kind);
    if (result.status === 'opened') stores.set(kind, result.store);
    return result;
  })();
  openings.set(kind, opening);
  try {
    return await opening;
  } finally {
    openings.delete(kind);
  }
}

afterEach(async () => {
  await cleanup();
  await closeTrackedStores();
  await Promise.all(
    Object.values(DATABASE_NAMES).map(
      (name) =>
        new Promise<void>((accept, reject) => {
          const request = indexedDB.deleteDatabase(name);
          request.onsuccess = () => {
            accept();
          };
          request.onerror = () => {
            reject(request.error ?? new Error('IndexedDB delete failed'));
          };
          request.onblocked = () => {
            reject(new Error('Database still open after cleanup'));
          };
        }),
    ),
  );
  window.history.replaceState({}, '', originalPath);
});

async function mount(path = '/') {
  window.history.replaceState({}, '', path);
  return render(<App openWorkspace={openTracked} />);
}

test('teardown waits for a delayed native database open and closes its connection', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const opening = openTracked('owner', gate);
  const closing = closeTrackedStores();
  release();
  expect((await opening).status).toBe('opened');
  await closing;
  expect(stores.size).toBe(0);
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DATABASE_NAMES.owner);
    request.onsuccess = () => {
      resolve();
    };
    request.onerror = () => {
      reject(request.error ?? Error('delete failed'));
    };
    request.onblocked = () => {
      reject(Error('late open left a database connection'));
    };
  });
});

const link = (name: string) => page.getByRole('link', { name, exact: true });

async function savedRecords(kind: WorkspaceKind) {
  const db = await openHiveDatabase(kind, () => undefined);
  try {
    return {
      workspace: await db.getAll('workspace'),
      companies: await db.getAll('companies'),
      agents: await db.getAll('agents'),
      boards: await db.getAll('boards'),
      prefixes: await db.getAll('prefixes'),
      counters: await db.getAll('ticketCounters'),
      tickets: await db.getAll('tickets'),
      messages: await db.getAll('ticketMessages'),
      activities: await db.getAll('ticketActivities'),
      operations: await db.getAll('operations'),
      revisions: await db.getAll('ticketRevisions'),
      blockers: await db.getAll('ticketBlockers'),
      assistance: await db.getAll('assistanceRequests'),
      deliveries: await db.getAll('ticketDeliveries'),
      clarifications: await db.getAll('ticketClarifications'),
    };
  } finally {
    db.close();
  }
}

async function company() {
  await mount();
  await page.getByLabelText('Company name').fill('Atlas Research');
  await page.getByLabelText('Root manager name').fill('Rowan');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Atlas Research', exact: true }))
    .toBeVisible();
}

async function add(name: string, manager: string, team?: string) {
  await page.getByRole('button', { name: team ? 'New team' : 'Add SME' }).click();
  if (team) await page.getByLabelText('Team name').fill(team);
  await page.getByLabelText('Agent name').fill(name);
  await page.getByLabelText('Direct manager').selectOptions(manager);
  await page.getByLabelText('Role instructions').fill(`Handle ${team ?? 'accounting'} requests`);
  await page.getByLabelText('Responsibilities').fill('Accounting, operations');
  await page.getByRole('button', { name: team ? 'Create team' : 'Create SME' }).click();
  await expect.element(link(name)).toBeVisible();
}

test('native IndexedDB setup, chat, ticket navigation, history and reload preserve one workspace', async () => {
  await company();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabelText('Message to Rowan').fill('Prepare annual accounts');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect.element(link('Open AR-1')).toBeVisible();
  await link('Open AR-1').click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await page.getByRole('tab', { name: 'History' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Written result').fill('Annual accounts reconciled');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Add at least one supporting evidence link or note.');
  await page.getByLabelText('Evidence note').fill('Verified the ledger');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('In Review');
  await page.getByRole('radio', { name: 'Owner', exact: true }).click();
  await link('Reviews').click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await link('AR-1').click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await link('Reviews').click();
  await expect.element(page.getByText('No queued reviews', { exact: true })).toBeVisible();
  await cleanup();
  await mount('/owner/tickets/AR-1');
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  const store = stores.get('owner');
  if (!store) throw new Error('Missing persisted workspace');
  const reopened = await store.reopen();
  expect(reopened.status).toBe('reopened');
});

test('real organization edits update directory, team tree and named agent work', async () => {
  await company();
  await link('Teams').click();
  await add('Maya', 'Rowan', 'Finance');
  await add('Ben', 'Maya');
  await add('Dana', 'Maya', 'Billing');
  await page.getByRole('button', { name: 'Reporting lines', exact: true }).click();
  await expect.element(page.getByRole('list', { name: 'Reporting lines' })).toBeVisible();
  await link('Agents').click();

  await link('Ben').click();
  await expect.element(page.getByRole('heading', { name: 'Ben', exact: true })).toBeVisible();
  await page.getByLabelText('Scale', { exact: true }).fill('2');
  await page.getByLabelText('Responsibilities').fill('Tax and payroll');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Changes saved.');
  const profile = window.location.pathname;
  await cleanup();
  await mount(profile);
  await expect.element(page.getByLabelText('Scale', { exact: true })).toHaveValue(2);
  await expect.element(page.getByLabelText('Responsibilities')).toHaveValue('Tax and payroll');
  await page.getByRole('button', { name: 'Dark mode', exact: true }).click();
  expect(document.documentElement.dataset.theme).toBe('dark');
  await page.getByRole('button', { name: 'Light mode', exact: true }).click();
  expect(document.documentElement.dataset.theme).toBe('light');
});

test('sample boards, reviews, questions and clarifications stay separate from owner setup', async () => {
  await mount('/sample');
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  await link('Teams').click();
  await expect.element(page.getByRole('heading', { name: 'Teams', exact: true })).toBeVisible();
  await link('Agents').click();
  await link('Ben').click();
  await expect.element(page.getByRole('heading', { name: 'Ben', exact: true })).toBeVisible();
  await cleanup();
  await mount('/sample/tickets/NS-1');
  await expect.element(page.getByTestId('ticket-state')).toBeVisible();
  for (const name of ['Overview', 'Conversation', 'History'])
    await page.getByRole('tab', { name }).click();
  await link('Reviews').click();
  await cleanup();
  await mount('/');
  await expect.element(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
  expect(stores.get('sample')).toBeDefined();
  expect((await stores.get('owner')?.reopen())?.status).toBe('setup-required');
});

async function navigate(path: string) {
  window.history.pushState({}, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
  await expect.element(page.getByTestId('ticket-state')).toBeVisible();
}

test('native browser child Work, dual blockers, owner escalation and Question approval resume the same ticket', async () => {
  await company();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  await page.getByLabelText('Message to Rowan').fill('Prepare Q4 enterprise deal');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect.element(link('Open AR-1')).toBeVisible();
  await page.getByRole('button', { name: 'Close chat drawer' }).click();
  await link('Teams').click();
  await add('Avery', 'Rowan', 'Sales');
  await add('Maya', 'Rowan', 'Finance');
  await add('Elena', 'Rowan', 'Legal');
  await add('Ben', 'Maya');
  await navigate('/owner/tickets/AR-1');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await page.getByLabelText('Work title', { exact: true }).fill('Q4 deal');
  await page.getByLabelText('Desired outcome', { exact: true }).fill('Close Q4 deal');
  await page.getByRole('radio', { name: /Avery.*Sales/ }).click();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect.element(page.getByTestId('ticket-assignee')).toHaveTextContent('Avery');
  await page.getByLabelText('Team manager').selectOptions('Avery · Sales');
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  const child = page.getByRole('form', { name: 'Child deliverable' });
  await child.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect.element(child.getByRole('alert')).toBeVisible();
  await child.getByLabelText('Receiving team').selectOptions('Finance · FIN · Maya');
  await child.getByLabelText('Child title').fill('Q4 forecast');
  await child.getByLabelText('Child desired outcome').fill('Build revenue forecast');
  await child.getByLabelText('Child acceptance criteria (optional)').fill('Cover annual renewals');
  await child.getByRole('button', { name: 'Create child deliverable' }).click();
  await link('Child deliverable FIN-1').click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabelText('Clarification route').selectOptions('brief');
  await page.getByLabelText('Blocking (wait for direction)').click();
  await page.getByLabelText('Blocking (wait for direction)').click();
  await page.getByLabelText('Clarification question').fill('Should forecast include renewals?');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Waiting');
  await page.getByLabelText('Team manager').selectOptions('Avery · Sales');
  await page.getByLabelText('Clarification direction').fill('Include annual renewals');
  await page.getByRole('button', { name: 'Record direction' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('To Do');
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByRole('radio', { name: /Ben/ }).click();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await page.getByLabelText('Subject-matter expert').selectOptions('Ben · Finance');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabelText('Search colleagues').fill('Elena');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Elena/ })
    .click();
  await page.getByLabelText('Question for colleague').fill('Is the indemnification cap approved?');
  await page.getByRole('button', { name: 'Request Question' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Waiting');
  await page.getByLabelText('Clarification route').selectOptions('escalation');
  await page.getByLabelText('Clarification question').fill('Discount exceeds our authority');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await expect.element(page.getByText('Waiting on (2)', { exact: true })).toBeVisible();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await link('Reviews').click();
  await page.getByRole('button', { name: 'Dispatch Question' }).click();
  await navigate('/owner/tickets/FIN-1');
  await page.getByRole('button', { name: 'Escalate to Rowan' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Escalate to Owner' }).click();
  await page.getByRole('radio', { name: 'Owner', exact: true }).click();
  await page.getByRole('button', { name: 'Root chat', exact: true }).click();
  await page.getByRole('button', { name: /AR-2/ }).click();
  await page.getByLabelText('Reply as Owner').fill('Approved 20 percent discount');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Link owner reply to FIN-1' }).click();
  await link('FIN-1').click();
  await expect.element(page.getByText('Waiting on (1)', { exact: true })).toBeVisible();
  await link('Agents').click();
  await link('Ben').click();
  await expect
    .element(page.getByRole('region', { name: 'Waiting' }).getByRole('link', { name: 'FIN-1' }))
    .toBeVisible();
  await navigate('/owner/tickets/LEG-1');
  await page.getByLabelText('Team manager').selectOptions('Elena · Legal');
  await page.getByRole('button', { name: 'Claim LEG-1', exact: true }).click();
  await page
    .getByLabelText('Written answer')
    .fill('Indemnification cap approved at twice the fees');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await link('Parent FIN-1').click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('To Do');
  await page.getByLabelText('Subject-matter expert').selectOptions('Ben · Finance');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabelText('Written result').fill('Forecast complete');
  await page.getByLabelText('Evidence URL').fill('https://example.org/forecast');
  await page.getByLabelText('Link label').fill('Forecast ledger');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByLabelText('Alignment feedback').fill('Break out renewals');
  await page.getByRole('button', { name: 'Request changes', exact: true }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('To Do');
  await page.getByLabelText('Subject-matter expert').selectOptions('Ben · Finance');
  await page.getByRole('button', { name: 'Claim FIN-1', exact: true }).click();
  await page.getByLabelText('Written result').fill('Forecast including renewals');
  await page.getByLabelText('Evidence note').fill('Renewals verified');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  for (const name of ['History', 'Conversation', 'Overview'])
    await page.getByRole('tab', { name }).click();
}, 60_000);

test('native drawer chat, claim, review, keyboard navigation and workspace switching retain persisted state', async () => {
  await company();
  await page.getByRole('button', { name: 'Talk to Rowan' }).click();
  const chat = page.getByRole('region', { name: 'Talk to Rowan' });
  await chat.getByLabelText('Message to Rowan').fill('Audit deployment checklist');
  await chat.getByRole('button', { name: 'Send request' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await chat.getByLabelText('Follow-up as Rowan').fill('Include staging?');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect.element(chat.getByRole('alert')).toBeVisible();
  await chat.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await expect.element(chat.getByText('Include staging?', { exact: true })).toBeVisible();
  await page.getByRole('radio', { name: 'Owner', exact: true }).click();
  await chat.getByLabelText('Reply as Owner').fill('Include staging and production');
  await chat.getByRole('button', { name: 'Send reply' }).click();
  await chat.getByRole('button', { name: 'Close chat drawer' }).click();
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await expect.element(page.getByRole('link', { name: 'Full page ↗' })).toBeVisible();
  await page.getByLabelText('Reply as Owner').fill('Attach deployment evidence');
  await page.getByRole('button', { name: 'Send reply' }).click();
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Written result').fill('Checklist complete');
  await page.getByLabelText('Evidence note').fill('Verified both environments');
  await page.getByRole('tab', { name: 'Conversation' }).click();
  await userEvent.keyboard('{ArrowRight}');
  await expect.element(page.getByRole('tab', { name: 'History' })).toHaveFocus();
  await userEvent.keyboard('{Home}');
  await expect.element(page.getByRole('tab', { name: 'Overview' })).toHaveFocus();
  await expect.element(page.getByLabelText('Written result')).toHaveValue('Checklist complete');
  await page.getByRole('button', { name: 'Submit for review' }).click();
  await page.getByRole('radio', { name: 'Owner', exact: true }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Start review' }).click();
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  await userEvent.keyboard('{Escape}');
  await page.getByRole('link', { name: /Preview AR-1/ }).click();
  await page.getByRole('link', { name: 'Full page ↗' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Done');
  await link('Back to Rowan’s board').click();
  await page.getByRole('button', { name: 'Explore the Northstar Studio sample' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Atlas Research', exact: true }))
    .toBeVisible();
  const store = stores.get('owner');
  if (!store) throw new Error('Missing owner store');
  const exported = await store.exportDiagnostics();
  if (exported.status !== 'exported') throw new Error('Diagnostic export failed');
  expect(
    exported.diagnostics.events.some(
      (event) => event.event === 'ticket.review' && event.outcome === 'approved',
    ),
  ).toBe(true);
}, 30_000);

for (const action of [
  'submit',
  'clarify',
  'claim',
  'reply',
  'create',
  'profile',
  'review',
] as const) {
  test(`native ${action} reports a real closed database without confirming a write`, async () => {
    await mount(action === 'create' ? '/sample' : '/sample/tickets/NS-1');
    if (action === 'create') {
      await expect
        .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
        .toBeVisible();
    } else await expect.element(page.getByTestId('ticket-state')).toBeVisible();
    let button;
    if (action === 'create') {
      await page.getByRole('button', { name: 'Talk to Mira Chen' }).click();
      await page.getByRole('button', { name: 'New request' }).click();
      await page
        .getByLabelText('Message to Mira Chen')
        .fill('A request that must not be confirmed');
      button = page.getByRole('button', { name: 'Send request' });
    } else if (action === 'reply') {
      await page.getByRole('tab', { name: 'Conversation' }).click();
      await page.getByLabelText('Reply as Owner').fill('A reply that must not be confirmed');
      button = page.getByRole('button', { name: 'Send reply' });
    } else if (action === 'profile') {
      await link('Agents').click();
      await link('Ben').click();
      await page.getByLabelText('Role instructions').fill('Updated role');
      button = page.getByRole('button', { name: 'Save changes' });
    } else {
      await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).click();
      if (action === 'claim') {
        await navigate('/sample/tickets/NS-2');
        button = page.getByRole('button', { name: 'Claim NS-2', exact: true });
      } else if (action === 'clarify') {
        await page.getByLabelText('Clarification question').fill('Confirm authority');
        button = page.getByRole('button', { name: 'Ask for clarification' });
      } else {
        await page.getByLabelText('Written result').fill('A result that must remain unconfirmed');
        await page.getByLabelText('Evidence note').fill('Supporting notes');
        if (action === 'review') {
          await page.getByRole('button', { name: 'Submit for review' }).click();
          await page.getByRole('radio', { name: 'Owner', exact: true }).click();
          await link('Reviews').click();
          button = page.getByRole('button', { name: 'Start review' });
        } else button = page.getByRole('button', { name: 'Submit for review' });
      }
    }
    await expect.element(button).toBeVisible();
    const store = stores.get('sample');
    if (!store) throw new Error('Missing sample store');
    const before = await savedRecords('sample');
    store.close();
    await button.click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    expect(page.getByRole('alert').element().textContent).toContain('InvalidStateError');
    expect(document.body.textContent).not.toContain('Changes saved.');
    expect(await savedRecords('sample')).toEqual(before);
  });
}

test('a deep link before setup recovers to setup and missing records have a recovery route', async () => {
  await mount('/owner/tickets/AR-999');
  await expect.element(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
  expect(window.location.pathname).toBe('/');
  await page.getByRole('button', { name: 'Create company' }).click();
  await expect.element(page.getByLabelText('Company name')).toHaveAttribute('aria-invalid', 'true');
  await page.getByLabelText('Company name').fill('Recovery Company');
  await page.getByLabelText('Root manager name').fill('Recovery Manager');
  await page.getByRole('button', { name: 'Create company' }).click();
  window.history.pushState({}, '', '/owner/tickets/AR-999');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await expect.element(page.getByRole('heading', { name: 'Ticket not found' })).toBeVisible();
  await link('Back to Recovery Manager’s board').click();
  await expect
    .element(page.getByRole('heading', { name: 'Recovery Company', exact: true }))
    .toBeVisible();
});

test('a browser database from a future version fails closed on the real open path', async () => {
  const database = await new Promise<IDBDatabase>((accept, reject) => {
    const request = indexedDB.open(DATABASE_NAMES.owner, 999);
    request.onsuccess = () => {
      accept(request.result);
    };
    request.onerror = () => {
      reject(request.error ?? new Error('Fixture database failed'));
    };
  });
  database.close();
  await mount('/');
  await expect
    .element(page.getByRole('heading', { name: 'Hive can’t use browser storage' }))
    .toBeVisible();
  expect(page.getByRole('alert').element().textContent).toContain('VersionError');
});

for (const target of ['ticket', 'reviews', 'drawer', 'chat', 'setup', 'export'] as const) {
  test(`real storage failure is visible in ${target} without a successful write`, async () => {
    await mount(target === 'setup' ? '/' : '/sample');
    await expect
      .element(
        page.getByRole('heading', {
          name: target === 'setup' ? 'Set up your company' : 'Northstar Studio',
          exact: true,
        }),
      )
      .toBeVisible();
    const store = stores.get(target === 'setup' ? 'owner' : 'sample');
    if (!store) throw Error('Missing store');
    const before = await savedRecords(target === 'setup' ? 'owner' : 'sample');
    store.close();
    if (target === 'setup') {
      await page.getByLabelText('Company name').fill('Unconfirmed Company');
      await page.getByLabelText('Root manager name').fill('Unconfirmed Manager');
      await page.getByRole('button', { name: 'Create company' }).click();
    } else if (target === 'ticket') {
      window.history.pushState({}, '', '/sample/tickets/NS-1');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await expect
        .element(page.getByRole('heading', { name: 'Hive can’t read this ticket' }))
        .toBeVisible();
      await link('Back to Mira Chen’s board').click();
      await expect
        .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
        .toBeVisible();
      return;
    } else if (target === 'reviews') await link('Reviews').click();
    else if (target === 'drawer') {
      await page.getByRole('link', { name: /Preview NS-1/ }).click();
      await expect
        .element(page.getByRole('button', { name: 'Retry loading ticket' }))
        .toBeVisible();
      await page.getByRole('button', { name: 'Retry loading ticket' }).click();
    } else if (target === 'chat') {
      await page.getByRole('button', { name: 'Talk to Mira Chen' }).click();
      await page
        .getByRole('list', { name: 'Threads with Mira Chen' })
        .getByRole('button', { name: /NS-1/ })
        .click();
      await expect
        .element(page.getByRole('button', { name: 'Retry loading thread' }))
        .toBeVisible();
      await page.getByRole('button', { name: 'Retry loading thread' }).click();
    } else await page.getByRole('button', { name: 'Export diagnostics' }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    expect(page.getByRole('alert').element().textContent).toContain('InvalidStateError');
    if (target === 'setup') {
      expect(document.body.textContent).not.toContain('Unconfirmed Company’s board');
      expect(await savedRecords('owner')).toEqual(before);
    }
    if (target === 'drawer') {
      await page.getByRole('button', { name: 'Close ticket drawer' }).click();
      await expect.element(page.getByRole('link', { name: /Preview NS-1/ })).toHaveFocus();
    }
  });
}

test('drawer handoffs persist child work, manager-routed Questions and clarification direction', async () => {
  await mount('/sample');
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).click();
  await page.getByRole('link', { name: /Preview NS-1/ }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Work title', { exact: true }).fill('Launch audit');
  await page.getByLabelText('Desired outcome', { exact: true }).fill('Verify launch finances');
  await page.getByRole('radio', { name: /Maya.*Finance/ }).click();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect.element(page.getByRole('heading', { name: 'Finance', exact: true })).toBeVisible();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('link', { name: /Preview NS-1/ }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page
    .getByTestId('ticket-header')
    .getByRole('button', { name: 'Claim NS-1', exact: true })
    .click();
  const child = page.getByRole('form', { name: 'Child deliverable' });
  await child.getByLabelText('Receiving team').selectOptions('Sales · SAL · Avery');
  await child.getByLabelText('Child title').fill('Sales forecast');
  await child.getByLabelText('Child desired outcome').fill('Confirm annual revenue');
  await child.getByRole('button', { name: 'Create child deliverable' }).click();
  await expect.element(link('Child deliverable SAL-1')).toBeVisible();
  await page.getByLabelText('Blocking (wait for direction)').click();
  await page.getByLabelText('Clarification route').selectOptions('brief');
  await page.getByLabelText('Clarification question').fill('Confirm launch budget');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Clarification direction').fill('Use the approved launch budget');
  await page.getByRole('button', { name: 'Record direction' }).click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('radio', { name: /Ben/ }).click();
  await page.getByRole('button', { name: 'Delegate ticket' }).click();
  await expect.element(page.getByRole('link', { name: /Preview NS-1/ })).toBeVisible();
  await page.getByRole('link', { name: /Preview NS-1/ }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Subject-matter expert').selectOptions('Ben · Finance');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page
    .getByTestId('ticket-header')
    .getByRole('button', { name: 'Claim NS-1', exact: true })
    .click();
  await page.getByLabelText('Search colleagues').fill('Avery');
  await page
    .getByRole('listbox', { name: 'Colleague directory results' })
    .getByRole('option', { name: /Avery/ })
    .click();
  await page.getByLabelText('Question for colleague').fill('Confirm sales assumptions');
  await page.getByRole('button', { name: 'Request Question' }).click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Dispatch Question' }).click();
  await page.getByLabelText('Subject-matter expert').selectOptions('Ben · Finance');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Clarification route').selectOptions('escalation');
  await page.getByLabelText('Clarification question').fill('Confirm authority to finalize');
  await page.getByRole('button', { name: 'Ask for clarification' }).click();
  await page.getByLabelText('Team manager').selectOptions('Maya · Finance');
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByRole('button', { name: 'Escalate to Mira Chen' }).click();
  await page.getByRole('radio', { name: 'Mira Chen (Root manager)' }).click();
  await page.getByRole('tab', { name: 'Overview' }).click();
  await page.getByLabelText('Clarification direction').fill('Finalize within the approved budget');
  await page.getByRole('button', { name: 'Record direction' }).click();
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('Waiting');
  await expect.element(page.getByText('Finalize within the approved budget')).toBeVisible();
  const persisted = await savedRecords('sample');
  const origin = persisted.tickets.find((ticket) => ticket.key === 'NS-1');
  const work = persisted.tickets.find((ticket) => ticket.key === 'SAL-1');
  const question = persisted.tickets.find((ticket) => ticket.key === 'SAL-2');
  if (!origin || !work || !question) throw Error('Missing persisted handoff tickets');
  const request = persisted.assistance.find((item) => item.originTicketId === origin.id);
  if (!request) throw Error('Missing persisted Question request');
  const blockers = persisted.blockers.filter(
    (item) => item.ticketId === origin.id && item.status === 'open',
  );
  expect(blockers).toHaveLength(1);
  expect(blockers[0]).toMatchObject({
    kind: 'question',
    assistanceRequestId: request.id,
    questionTicketId: question.id,
    questionTicketKey: question.key,
  });
  expect(request).toMatchObject({ blockerId: blockers[0]?.id, questionTicketId: question.id });
  expect(question.id).not.toBe(work.id);
  expect(
    persisted.clarifications.find(
      (item) => item.ticketId === origin.id && item.routeKind === 'escalation',
    )?.status,
  ).toBe('resolved');
  await page.getByRole('button', { name: 'Close ticket drawer' }).click();
  await page.getByRole('button', { name: 'Leave sample' }).click();
  await expect.element(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
}, 30_000);

test('real competing claims refresh the displayed ticket and preserve arrival order and capacity', async () => {
  await company();
  const store = stores.get('owner');
  if (!store) throw Error('Missing owner store');
  const first = await store.createRootRequest({
    body: 'First request',
    operationId: newOperationId(),
  });
  const second = await store.createRootRequest({
    body: 'Second request',
    operationId: newOperationId(),
  });
  if (first.status !== 'created' || second.status !== 'created') throw Error('Create failed');
  await navigate('/owner/tickets/AR-2');
  await page.getByRole('radio', { name: 'Rowan (Root manager)' }).click();
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Rowan must claim the oldest eligible ticket (AR-1) first.');
  await navigate('/owner/tickets/AR-1');
  const peer = await openWorkspaceStore('owner');
  if (peer.status !== 'opened') throw Error('Peer open failed');
  try {
    expect(
      (
        await peer.store.claimTicket({
          actor: { kind: 'agent', agentId: first.ticket.assigneeAgentId },
          ticketId: first.ticket.id,
          boardId: first.ticket.boardId,
          operationId: newOperationId(),
        })
      ).status,
    ).toBe('claimed');
  } finally {
    peer.store.close();
  }
  await page.getByRole('button', { name: 'Claim AR-1', exact: true }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Another attempt already claimed this ticket.');
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('In Progress');
  await navigate('/owner/tickets/AR-2');
  await page.getByRole('button', { name: 'Claim AR-2', exact: true }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Rowan is already working on AR-1. Only one ticket can be In Progress at a time.',
    );
  await expect.element(page.getByTestId('ticket-state')).toHaveTextContent('To Do');
});

test('sidebar commands and browser history preserve isolated workspaces and recover a removed preview', async () => {
  await mount('/sample');
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  const chat = page.getByRole('region', { name: 'Talk to Mira Chen' });
  await page.getByRole('button', { name: 'Root chat', exact: true }).click();
  await expect.element(chat).toBeVisible();
  await page.getByRole('button', { name: 'Root chat', exact: true }).click();
  await expect.element(chat).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Root chat', exact: true }).click();
  await expect.element(chat).toBeVisible();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect.element(chat).not.toBeInTheDocument();
  await link('Teams').click();
  await page.getByRole('button', { name: 'Board', exact: true }).click();
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  window.history.pushState({}, '', '/');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await expect.element(page.getByRole('heading', { name: 'Set up your company' })).toBeVisible();
  window.history.pushState({}, '', '/sample');
  window.dispatchEvent(new PopStateEvent('popstate'));
  await expect
    .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
    .toBeVisible();
  const store = stores.get('sample');
  if (!store) throw Error('Missing sample store');
  const detail = await store.loadTicketDetailByKey('NS-1');
  if (detail.status !== 'loaded') throw Error('Missing sample ticket');
  const db = await openHiveDatabase('sample', () => undefined);
  await db.delete('tickets', detail.detail.ticket.id);
  db.close();
  await page.getByRole('link', { name: /Preview NS-1/ }).click();
  await expect
    .element(page.getByText('This ticket could not be found in browser storage.', { exact: true }))
    .toBeVisible();
  await page.getByRole('button', { name: 'Retry loading ticket' }).click();
  await expect
    .element(page.getByText('This ticket could not be found in browser storage.', { exact: true }))
    .toBeVisible();
});

test('a missing persisted root agent fails closed when the actual workspace reopens', async () => {
  await company();
  const store = stores.get('owner');
  const workspace = await store?.reopen();
  if (workspace?.status !== 'reopened') throw Error('Missing workspace');
  const db = await openHiveDatabase('owner', () => undefined);
  await db.delete('agents', workspace.workspace.rootAgent.id);
  db.close();
  await cleanup();
  await mount('/');
  await expect
    .element(page.getByRole('heading', { name: 'Hive can’t use browser storage' }))
    .toBeVisible();
  expect(page.getByRole('alert').element().textContent).toContain('InvalidStoredData');
});

for (const kind of ['owner', 'sample'] as const) {
  test(`${kind} startup reports a real malformed persisted ticket instead of rendering it`, async () => {
    if (kind === 'owner') await company();
    else {
      await mount('/sample');
      await expect
        .element(page.getByRole('heading', { name: 'Northstar Studio', exact: true }))
        .toBeVisible();
    }
    const store = stores.get(kind);
    if (!store) throw Error('Missing store');
    const request = await store.createRootRequest({
      body: 'Corrupt storage fixture',
      operationId: newOperationId(),
    });
    if (request.status !== 'created') throw Error('Create failed');
    const database = await new Promise<IDBDatabase>((accept, reject) => {
      const opening = indexedDB.open(DATABASE_NAMES[kind]);
      opening.onsuccess = () => {
        accept(opening.result);
      };
      opening.onerror = () => {
        reject(opening.error ?? Error('Fixture open failed'));
      };
    });
    try {
      await new Promise<void>((accept, reject) => {
        const transaction = database.transaction('tickets', 'readwrite');
        transaction
          .objectStore('tickets')
          .put({ ...request.ticket, state: { status: 'unknown-state' } });
        transaction.oncomplete = () => {
          accept();
        };
        transaction.onabort = () => {
          reject(transaction.error ?? Error('Fixture write aborted'));
        };
      });
    } finally {
      database.close();
    }
    await cleanup();
    await mount(kind === 'owner' ? '/' : '/sample');
    await expect
      .element(page.getByRole('heading', { name: 'Hive can’t use browser storage' }))
      .toBeVisible();
    expect(page.getByRole('alert').element().textContent).toContain('InvalidStoredData');
  });
}
