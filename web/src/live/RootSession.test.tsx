import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { newCompanyId } from '../features/organization/company';
import { newAgentId } from '../features/agents/agent';
import { newBoardId, TicketPrefixSchema } from '../features/tickets/board';
import { ScheduleDetailsSchema } from '../features/tickets/root/schedule';
import { RootSession } from './RootSession';
import { clearPendingRoot, rootCommandKey } from './rootCommands';

const organization = {
  companyId: newCompanyId(),
  rootAgentId: newAgentId(),
  boardId: newBoardId(),
  orgRevision: 1,
  agents: [],
  boards: [],
  prefixes: [],
};
const props = { ownerId: crypto.randomUUID(), organization, navigate: vi.fn() };
const empty = {
  installationId: crypto.randomUUID().replaceAll('-', ''),
  messages: [],
  tickets: [],
  scheduleTeams: [],
  schedules: [],
  runs: [],
  automatic: false,
};
const proposal = {
  id: crypto.randomUUID(),
  turn: 1,
  version: 1,
  state: 'pending',
  due: 1893456000,
  details: ScheduleDetailsSchema.parse({
    anchor: '2026-01-01T00:00:00Z',
    date: '2030-01-01',
    time: '09:00',
    zone: 'UTC',
    repeat: 'Weekly',
    weekday: 'Monday',
    week: 'First',
    day: 1,
    interval: 1,
    title: 'Traffic',
    instructions: 'Review visits.',
    delivery: 'Summary',
  }),
};
const messages = [
  { turn: 1, role: 'user', body: 'Check traffic every week' },
  { turn: 1, role: 'assistant', body: 'Please confirm.' },
];

afterEach(() => {
  clearPendingRoot(rootCommandKey(props.ownerId, organization.companyId));
  vi.restoreAllMocks();
});

// Exercise the real request correlation and UI against controlled network
// failures. hosted-root.spec.ts checks the same flows against the built service.
test('a lost receipt blocks another send and retry reuses the original operation', async () => {
  const writes: string[] = [];
  let offline = true;
  const session = { ...empty, messages, schedules: [proposal] };
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (offline) return Promise.reject(new Error('disconnected'));
    if (typeof init?.body === 'string') {
      writes.push(init.body);
      if (writes.length === 1) return Promise.reject(new Error('response lost'));
      if (writes.length === 2)
        return Promise.resolve(Response.json({ code: 'unauthenticated' }, { status: 401 }));
    }
    return Promise.resolve(Response.json(writes.length > 1 ? session : empty));
  });
  const ui = await render(<RootSession {...props} page="chat" />);
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent('Hive could not refresh your conversation. Reconnect to try again.');
  offline = false;
  window.dispatchEvent(new Event('hive:reconnected'));
  await page.getByRole('button', { name: 'Check website traffic every Monday' }).click();
  const chat = page.getByLabelText('Message Root');
  await expect.element(chat).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Hive could not confirm this change. Retry to check the same request. Retry',
    );
  await ui.unmount();
  const other = await render(<RootSession {...props} ownerId={crypto.randomUUID()} page="chat" />);
  await expect.element(page.getByLabelText('Message Root')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  await other.unmount();
  const expired = await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Sign in again to retry the original request. Reload this page to sign in. Retry',
    );
  await expired.unmount();
  await render(<RootSession {...props} page="chat" />);
  await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await chat.fill('A second draft');
  await expect.element(page.getByRole('button', { name: 'Send message' })).toBeDisabled();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Please confirm.')).toBeVisible();
  await expect.element(chat).toHaveValue('A second draft');
  expect(writes).toHaveLength(3);
  expect(writes[2]).toEqual(writes[0]);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0]).toContain('Every Monday at 9 AM');
});

test('a retry after restore explains the original request and does not prepare a duplicate', async () => {
  const writes: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (typeof init?.body === 'string') {
      writes.push(init.body);
      if (writes.length === 1) return Promise.reject(new Error('response lost'));
      return Promise.resolve(Response.json({ code: 'operation-before-restore' }, { status: 409 }));
    }
    return Promise.resolve(Response.json({ ...empty, messages, schedules: [proposal] }));
  });
  const ui = await render(<RootSession {...props} page="chat" />);
  const chat = page.getByLabelText('Message Root');
  await chat.fill('Check payroll now');
  await page.getByRole('button', { name: 'Send message' }).click();
  const retry = page.getByRole('button', { name: 'Retry' });
  await expect.element(retry).toBeVisible();
  await ui.unmount();
  await render(<RootSession {...props} page="chat" />);
  const confirm = page.getByRole('button', { name: 'Confirm schedule' });
  await expect.element(confirm).toBeDisabled();
  await expect.element(page.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await retry.click();
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'Hive accepted this request before the restore. Check the original installation before sending a new request.',
    );
  await expect.element(retry).not.toBeInTheDocument();
  await expect.element(chat).toHaveValue('');
  await expect.element(confirm).toBeEnabled();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
});

test('an unconfirmed Retry stays bound to the selected failure when a restore reuses its turn', async () => {
  const ledger = crypto.randomUUID();
  const payroll = crypto.randomUUID();
  const writes: string[] = [];
  let failureId = ledger;
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (typeof init?.body === 'string') {
      writes.push(init.body);
      if (writes.length === 1) return Promise.reject(new Error('offline'));
      if (writes.length === 2)
        return Promise.resolve(Response.json({ code: 'stale-revision' }, { status: 409 }));
      return Promise.resolve(Response.json(empty));
    }
    return Promise.resolve(
      Response.json({
        ...empty,
        messages: [
          { turn: 1, role: 'user', body: failureId === ledger ? 'Check ledger' : 'Check payroll' },
          { turn: 1, role: 'error', body: 'provider-timeout', failureId },
        ],
      }),
    );
  });
  const ui = await render(<RootSession {...props} page="chat" />);
  const retry = page.getByRole('button', { name: 'Retry' });
  await retry.click();
  const pending = page.getByRole('alert').filter({ hasText: 'Hive could not confirm' });
  await expect.element(pending).toBeVisible();
  await ui.unmount();
  failureId = payroll;
  await render(<RootSession {...props} page="chat" />);
  await expect.element(page.getByText('Check payroll')).toBeVisible();
  await pending.getByRole('button', { name: 'Retry' }).click();
  await expect.element(pending).not.toBeInTheDocument();
  await expect.element(page.getByText(/This retry no longer matches/)).toBeVisible();
  expect(writes[1]).toEqual(writes[0]);
  expect(JSON.parse(writes[1] ?? '') as unknown).toMatchObject({ turn: 1, failureId: ledger });
  await retry.click();
  expect(JSON.parse(writes[2] ?? '') as unknown).toMatchObject({ turn: 1, failureId: payroll });
});

test('retry identifies the ticket and only reopens the selected review', async () => {
  const failure = (turn: number, kind: string, ticketKey: string) => ({
    turn,
    role: 'error',
    body: 'action-required',
    failureId: crypto.randomUUID(),
    retryFor: { kind, ticketKey },
  });
  const selected = failure(2, 'review', 'FIN-2');
  const failures = [failure(1, 'review', 'FIN-1'), selected, failure(3, 'clarification', 'SAL-1')];
  const writes: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (typeof init?.body === 'string') writes.push(JSON.parse(init.body) as unknown);
    const messages = writes.length ? failures.filter((f) => f !== selected) : failures;
    return Promise.resolve(Response.json({ ...empty, messages }));
  });
  await render(<RootSession {...props} page="chat" />);
  const retry = (name: string) => page.getByRole('button', { name, exact: true });
  await retry('Retry review for FIN-2').click();
  await expect.element(retry('Retry review for FIN-2')).not.toBeInTheDocument();
  await expect.element(retry('Retry review for FIN-1')).toBeVisible();
  await expect.element(retry('Retry clarification for SAL-1')).toBeVisible();
  expect(writes).toHaveLength(1);
  expect(writes[0]).toMatchObject({ kind: 'retry', turn: 2, failureId: selected.failureId });
});

test('a saved confirmation keeps its source installation when the restored version matches', async () => {
  const writes: string[] = [];
  let installationId = empty.installationId;
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (typeof init?.body === 'string') {
      writes.push(init.body);
      if (writes.length === 1) return Promise.reject(new Error('offline'));
      if (writes.length === 2)
        return Promise.resolve(Response.json({ code: 'installation-changed' }, { status: 409 }));
    }
    return Promise.resolve(Response.json({ ...empty, installationId, schedules: [proposal] }));
  });
  const ui = await render(<RootSession {...props} page="schedules" />);
  const confirm = page.getByRole('button', { name: 'Confirm schedule' });
  const approval = page.getByRole('button', { name: 'Approval request' });
  await approval.click();
  await confirm.click();
  await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  await ui.unmount();
  installationId = crypto.randomUUID();
  await render(<RootSession {...props} page="schedules" />);
  await expect.element(confirm).toBeDisabled();
  await expect.element(approval).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Retry' }).click();
  expect(writes[1]).toEqual(writes[0]);
  expect(JSON.parse(writes[1] ?? '') as unknown).toMatchObject({
    action: 'confirm',
    delivery: 'Approval request',
    installationId: empty.installationId,
  });
  await expect
    .element(page.getByRole('alert'))
    .toHaveTextContent(
      'This request came from a different installation. Review the restored conversation before trying again.',
    );
  await confirm.click();
  expect(JSON.parse(writes[2] ?? '') as unknown).toMatchObject({
    action: 'confirm',
    delivery: 'Summary',
    installationId,
  });
});

test('a rejected edit keeps the draft, shows the conflict in the dialog and never activates it', async () => {
  const changes: string[] = [];
  let current = proposal;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (url === '/api/root/preview')
      return Promise.resolve(Response.json({ dates: [1893456000, 1894060800, 1894665600] }));
    if (typeof init?.body === 'string') {
      changes.push(init.body);
      return Promise.resolve(Response.json({ code: 'stale-revision' }, { status: 409 }));
    }
    return Promise.resolve(Response.json({ ...empty, messages, schedules: [current] }));
  });
  await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Approval request' }).click();
  await page.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabelText('Name', { exact: true }).fill('');
  await expect
    .element(editor.getByRole('alert'))
    .toHaveTextContent('Check the name, instructions and timing.');
  const save = editor.getByRole('button', { name: 'Save changes' });
  await expect.element(save).toBeDisabled();
  await editor.getByLabelText('Name', { exact: true }).fill('Urgent');
  await editor
    .getByRole('textbox', { name: 'Task instructions' })
    .fill('Flag changes. Close quietly below 5%.');
  await expect.element(editor.getByText(/Root will check the edited instructions/)).toBeVisible();
  const repeat = editor.getByRole('combobox', { name: 'Repeat' });
  await repeat.selectOptions('Every few hours');
  await editor.getByLabelText('Hours').fill('4');
  await repeat.selectOptions('Monthly by date');
  await editor.getByLabelText('Day of month').fill('15');
  await repeat.selectOptions('Monthly by weekday');
  await editor.getByRole('combobox', { name: 'Week of month' }).selectOptions('Last');
  await editor.getByRole('combobox', { name: 'Day of week' }).selectOptions('Friday');
  await editor.getByLabelText('Time', { exact: true }).fill('10:00');
  await expect.element(editor.getByText('Next three runs')).toBeVisible();
  current = { ...proposal, version: 2, details: { ...proposal.details, title: 'Newer name' } };
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Newer name')).toBeInTheDocument();
  await expect.element(editor.getByLabelText('Name', { exact: true })).toHaveValue('Urgent');
  await save.click();
  await expect
    .element(editor.getByRole('alert'))
    .toHaveTextContent(
      'Hive changed while Root was working. Check the latest details and try again.',
    );
  await expect.element(editor.getByLabelText('Name', { exact: true })).toHaveValue('Urgent');
  expect(changes).toHaveLength(1);
  expect(JSON.parse(changes[0] ?? '') as unknown).toMatchObject({
    action: 'edit',
    id: proposal.id,
    version: 1,
    details: {
      instructions: 'Flag changes. Close quietly below 5%.',
      delivery: 'Approval request',
      week: 'Last',
      weekday: 'Friday',
      time: '10:00',
    },
  });
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByText('Preview')).toBeVisible();
  await expect
    .element(page.getByRole('button', { name: 'Approval request' }))
    .toHaveAttribute('aria-pressed', 'false');
});

test('a failed preference save rolls back and history keeps quiet reasons and open ticket links', async () => {
  const session = {
    ...empty,
    messages,
    schedules: [{ ...proposal, state: 'active', version: 2 }],
    runs: [
      {
        schedule: proposal.id,
        due: 1893456000,
        outcome: 'dismissed',
        reason: 'Within budget.',
        ticketKey: 'FIN-1',
      },
    ],
    tickets: [
      {
        key: 'FIN-2',
        title: 'Pending report',
        status: 'todo',
        assignee: 'Maya',
        reviewer: null,
        turn: 2,
        outcome: null,
        reason: null,
        revision: null,
        reviewAttemptId: null,
        progress: null,
        schedule: proposal.id,
        deliveryTurn: null,
      },
    ],
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) =>
    Promise.resolve(
      init?.body ? Response.json({ code: 'paused' }, { status: 409 }) : Response.json(session),
    ),
  );
  const ui = await render(<RootSession {...props} page="settings" />);
  const auto = page.getByRole('checkbox');
  await auto.click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('Hive is paused for recovery.');
  await expect.element(auto).not.toBeChecked();
  await ui.rerender(<RootSession {...props} page="chat" />);
  await expect.element(page.getByRole('link', { name: 'FIN-2' })).toBeVisible();
  await expect.element(page.getByText('Within budget.')).not.toBeInTheDocument();
  await ui.rerender(<RootSession {...props} page="schedules" />);
  await page.getByText('Run history (1)').click();
  await expect.element(page.getByText('Within budget.')).toBeVisible();
  await expect
    .element(page.getByRole('link', { name: 'FIN-1' }))
    .toHaveAttribute('href', '/owner/tickets/FIN-1');
});

test('a restored preview keeps quiet results accessible after cancellation', async () => {
  let cancelled = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
    if (typeof init?.body === 'string') {
      expect(JSON.parse(init.body)).toMatchObject({
        kind: 'schedule',
        id: proposal.id,
        version: 1,
        action: 'cancel',
      });
      cancelled = true;
    }
    return Promise.resolve(
      Response.json({
        ...empty,
        schedules: [
          {
            ...proposal,
            runCount: 1,
            ...(cancelled ? { state: 'cancelled', due: null, version: 2 } : {}),
          },
        ],
        runs: [
          {
            schedule: proposal.id,
            due: 1893455000,
            outcome: 'dismissed',
            reason: 'Sales are unchanged.',
            ticketKey: 'FIN-1',
          },
        ],
      }),
    );
  });
  await render(<RootSession {...props} page="schedules" />);
  await expect.element(page.getByText('Preview')).toBeVisible();
  await page.getByText('Run history (1)').click();
  await expect.element(page.getByText('Sales are unchanged.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect.element(page.getByText('Cancelled')).toBeVisible();
  await expect.element(page.getByText('Sales are unchanged.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'FIN-1' })).toBeVisible();
  await expect.element(page.getByRole('button')).not.toBeInTheDocument();
});

test('a browser missing a server time zone can still read chat and edit the schedule', async () => {
  const foreign = {
    ...proposal,
    id: crypto.randomUUID(),
    details: { ...proposal.details, title: 'Regional report', zone: 'Region/Recently_Added' },
  };
  const edits: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (url === '/api/root/preview') return Promise.resolve(Response.json({ dates: [1893456000] }));
    if (typeof init?.body === 'string') edits.push(JSON.parse(init.body));
    return Promise.resolve(Response.json({ ...empty, messages, schedules: [foreign, proposal] }));
  });
  await render(<RootSession {...props} page="chat" />);
  await expect.element(page.getByLabelText('Message Root')).toBeEnabled();
  const region = page.getByRole('region', { name: 'Regional report' });
  await expect.element(region).toBeVisible();
  expect(region.element().textContent).toContain('Region/Recently Added');
  expect(region.element().textContent).toContain('UTC');
  await expect
    .element(
      page
        .getByRole('region', { name: 'Traffic' })
        .getByRole('button', { name: 'Confirm schedule' }),
    )
    .toBeEnabled();
  await region.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByLabelText('Name', { exact: true }).fill('Regional sales');
  await expect.element(editor.getByText(/2030.* UTC$/)).toBeVisible();
  await editor.getByRole('button', { name: 'Save changes' }).click();
  expect(edits[0]).toMatchObject({
    action: 'edit',
    details: { title: 'Regional sales', zone: foreign.details.zone },
  });
});

test('a one-time preview that expires while open needs an edit before confirmation', async () => {
  const details = { ...proposal.details, repeat: 'Once' };
  let due: number | null = proposal.due;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (url === '/api/root/preview') return Promise.resolve(Response.json({ dates: [] }));
    return Promise.resolve(
      Response.json({ ...empty, messages, schedules: [{ ...proposal, details, due }] }),
    );
  });
  await render(<RootSession {...props} page="chat" />);
  const confirm = page.getByRole('button', { name: 'Confirm schedule' });
  await expect.element(confirm).toBeEnabled();
  due = null;
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(confirm).toBeDisabled();
  await expect.element(page.getByText('Edit the schedule to choose a future time.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  await expect
    .element(page.getByRole('dialog').getByLabelText('Time', { exact: true }))
    .toBeEnabled();
});

test('failed schedule previews can be retried without losing edits or reporting a past date', async () => {
  let available = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (url === '/api/root/preview')
      return Promise.resolve(
        available
          ? Response.json({ dates: [1893456000] })
          : Response.json({ code: 'unavailable' }, { status: 503 }),
      );
    return Promise.resolve(Response.json({ ...empty, messages, schedules: [proposal] }));
  });
  await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog');
  const name = editor.getByLabelText('Name', { exact: true });
  await name.fill('New traffic report');
  await expect
    .element(editor.getByRole('alert'))
    .toHaveTextContent('Hive could not check the dates.');
  const save = editor.getByRole('button', { name: 'Save changes' });
  await expect.element(save).toBeDisabled();
  available = true;
  await editor.getByRole('button', { name: 'Retry preview' }).click();
  await expect.element(save).toBeEnabled();
  await expect.element(name).toHaveValue('New traffic report');
});

test('a preview and an edit see a second Finance manager added in another tab', async () => {
  const west = newAgentId();
  const east = newAgentId();
  const boards = [west, east].map((ownerAgentId) => ({
    id: newBoardId(),
    companyId: organization.companyId,
    ownerAgentId,
    teamName: 'Finance',
    prefix: TicketPrefixSchema.parse(ownerAgentId === west ? 'FIN' : 'FNE'),
    createdAt: new Date().toISOString(),
  }));
  const finance = {
    ...proposal,
    details: { ...proposal.details, team: 'Finance', managerId: east },
  };
  const changes: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (url === '/api/root/preview') return Promise.resolve(Response.json({ dates: [1893456000] }));
    if (typeof init?.body === 'string') changes.push(JSON.parse(init.body));
    return Promise.resolve(
      Response.json({ ...empty, messages, scheduleTeams: boards, schedules: [finance] }),
    );
  });
  const stale = { ...organization, boards: boards.slice(0, 1) };
  await render(<RootSession {...props} organization={stale} page="chat" />);
  await expect.element(page.getByText('Assign to the Finance (FNE) manager')).toBeVisible();
  await page.getByRole('button', { name: 'Edit' }).click();
  const team = page.getByRole('combobox', { name: 'Team' });
  await expect.element(team).toHaveValue(east);
  await team.selectOptions('Finance (FIN)');
  await page.getByRole('button', { name: 'Save changes' }).click();
  expect(changes[0]).toMatchObject({
    action: 'edit',
    details: { team: 'Finance', managerId: west },
  });
  await page.getByRole('button', { name: 'Edit' }).click();
  await team.selectOptions('Root chooses each run');
  await page.getByRole('button', { name: 'Save changes' }).click();
  expect(changes[1]).toMatchObject({ action: 'edit', details: { team: null, managerId: null } });
});

test('an unavailable fixed manager cannot look like a dynamic team choice', async () => {
  const managerId = newAgentId();
  const finance = { ...proposal, details: { ...proposal.details, team: 'Finance', managerId } };
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) =>
    Promise.resolve(
      Response.json(
        url === '/api/root/preview' ? { dates: [1893456000] } : { ...empty, schedules: [finance] },
      ),
    ),
  );
  await render(<RootSession {...props} page="schedules" />);
  await expect.element(page.getByRole('button', { name: 'Confirm schedule' })).toBeDisabled();
  await page.getByRole('button', { name: 'Edit' }).click();
  const team = page.getByRole('combobox', { name: 'Team' });
  await expect.element(team).toHaveValue(managerId);
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect.element(save).toBeDisabled();
  await team.selectOptions('Root chooses each run');
  await expect.element(save).toBeEnabled();
});

test('chat and schedule history load earlier pages on demand without losing the current chat', async () => {
  const requests: string[] = [];
  const earlierMessages = [
    { turn: 1, role: 'user', body: 'The first check.' },
    { turn: 1, role: 'assistant', body: 'First result.' },
  ];
  const recentMessages = [
    { turn: 100, role: 'user', body: 'Check again.' },
    { turn: 100, role: 'assistant', body: 'Latest result.' },
  ];
  const schedule = { ...proposal, turn: 100, state: 'active', runCount: 2 };
  const run = {
    schedule: proposal.id,
    due: 2000,
    outcome: 'skipped',
    reason: 'Latest missed check.',
    ticketKey: null,
  };
  const prior = { ...run, due: 1000, reason: 'First missed check.' };
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected a relative Hive API path');
    requests.push(url);
    if (url.startsWith('/api/root/runs?')) return Promise.resolve(Response.json({ runs: [prior] }));
    if (url === '/api/root?before=100')
      return Promise.resolve(
        Response.json({ ...empty, messages: earlierMessages, hasEarlier: false }),
      );
    return Promise.resolve(
      Response.json({
        ...empty,
        messages: recentMessages,
        schedules: [schedule],
        runs: [run],
        hasEarlier: true,
      }),
    );
  });
  await render(<RootSession {...props} page="chat" />);
  await expect.element(page.getByText('Latest result.')).toBeVisible();
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect.element(page.getByText('First result.')).toBeVisible();
  await expect.element(page.getByText('Latest result.')).toBeVisible();
  await page.getByText('Run history (2)').click();
  await page.getByRole('button', { name: 'Load earlier runs' }).click();
  await expect.element(page.getByText('First missed check.')).toBeVisible();
  expect(requests).toContain('/api/root/runs?schedule=' + proposal.id + '&before=2000');
  await expect.element(page.getByLabelText('Message Root')).toBeEnabled();
});

test('slow earlier replies and runs settle across multiple live refreshes', async () => {
  const schedule = { ...proposal, turn: 100, state: 'active', runCount: 2 };
  const run = {
    schedule: proposal.id,
    due: 200,
    outcome: 'skipped',
    reason: 'Overlap',
    ticketKey: null,
  };
  const earlier = { ...run, due: 1, outcome: 'working', reason: null, ticketKey: 'FIN-1' };
  const recent = { turn: 100, role: 'assistant', body: 'Latest answer.' };
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  let chatReads = 0;
  let runReads = 0;
  const ticket = { ...reviewTicket, key: 'FIN-2' };
  const first = { turn: 1, role: 'assistant', body: 'Checking invoices.' };
  let closed = false;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (typeof url !== 'string') throw new Error('Expected a relative path');
    if (url.startsWith('/api/root/runs?')) {
      if (url.endsWith('before=200')) return Response.json({ runs: [earlier] });
      runReads++;
      await delayed;
      return Response.json({ runs: [{ ...earlier, outcome: 'approved' }] });
    }
    if (url.startsWith('/api/root?before=')) {
      if (url.endsWith('before=100'))
        return Response.json({
          ...empty,
          messages: [first, { turn: 5, role: 'pending', body: '' }],
        });
      chatReads++;
      // A different ticket can close after this page was read.
      const previous = closed
        ? { ...ticket, status: 'done', outcome: 'dismissed', reason: 'Invoices paid.' }
        : ticket;
      await delayed;
      return Response.json({
        ...empty,
        messages: [first, { turn: 5, role: 'assistant', body: 'Earlier result.' }],
        tickets: [previous],
      });
    }
    return Response.json({
      ...empty,
      messages: [recent],
      tickets: closed ? [] : [ticket],
      hasEarlier: true,
      schedules: [schedule],
      runs: [run],
    });
  });
  await render(<RootSession {...props} page="chat" />);
  try {
    await page.getByRole('button', { name: 'Load earlier messages' }).click();
    await page.getByText('Run history (2)').click();
    await page.getByRole('button', { name: 'Load earlier runs' }).click();
    await expect.poll(() => [chatReads, runReads]).toEqual([1, 1]);
    closed = true;
    for (const body of ['One refresh.', 'Another refresh.']) {
      recent.body = body;
      window.dispatchEvent(new Event('hive:reconnected'));
      await expect.element(page.getByText(body)).toBeVisible();
    }
    expect([chatReads, runReads]).toEqual([1, 1]);
  } finally {
    release();
  }
  await expect.element(page.getByText('Earlier result.')).toBeVisible();
  await expect.element(page.getByText(/approved/)).toBeVisible();
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Invoices paid.')).toBeVisible();
});

test('retrying an older failure replaces the error with the eventual reply without reloading', async () => {
  const latest = {
    ...empty,
    hasEarlier: true,
    messages: [{ turn: 100, role: 'assistant', body: 'Recent answer.' }],
  };
  const failure = {
    turn: 5,
    role: 'error',
    body: 'provider-timeout',
    failureId: crypto.randomUUID(),
  };
  let old: { turn: number; role: string; body: string } = failure;
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (typeof init?.body === 'string') old = { turn: 5, role: 'pending', body: '' };
    if (typeof url === 'string' && url.startsWith('/api/root?before='))
      return Promise.resolve(
        Response.json({
          ...empty,
          messages: [{ turn: 5, role: 'user', body: 'Remember this?' }, old],
        }),
      );
    return Promise.resolve(Response.json(latest));
  });
  await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByText('Working…')).toBeVisible();
  old = { turn: 5, role: 'assistant', body: 'Recovered answer.' };
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Recovered answer.')).toBeVisible();
  await expect.element(page.getByText('Recent answer.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});

test('reconnecting across disjoint windows allows paging back through the missing messages and runs', async () => {
  let latest = 100;
  const run = (due: number) => ({
    schedule: proposal.id,
    due,
    outcome: 'skipped',
    reason: 'Missed ' + String(due),
    ticketKey: null,
  });
  const reply = (turn: number) => ({ turn, role: 'assistant', body: 'Reply ' + String(turn) });
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url !== 'string') throw new Error('Expected relative path');
    const query = new URL(url, location.href);
    const before = Number(query.searchParams.get('before'));
    if (query.pathname === '/api/root/runs')
      return Promise.resolve(
        Response.json({ runs: before === 200 ? [run(150), run(100), run(1)] : [run(1)] }),
      );
    if (before)
      return Promise.resolve(
        Response.json({
          ...empty,
          messages: before === 200 ? [reply(1), reply(100), reply(150)] : [reply(1)],
        }),
      );
    return Promise.resolve(
      Response.json({
        ...empty,
        hasEarlier: true,
        messages: [reply(latest)],
        schedules: [
          { ...proposal, turn: latest, state: 'active', runCount: latest === 100 ? 2 : 4 },
        ],
        runs: [run(latest)],
      }),
    );
  });
  const ui = await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect.element(page.getByText('Reply 1', { exact: true })).toBeVisible();
  await ui.rerender(<RootSession {...props} page="schedules" />);
  await page.getByText('Run history (2)').click();
  await page.getByRole('button', { name: 'Load earlier runs' }).click();
  await expect.element(page.getByText('Missed 1', { exact: true })).toBeVisible();
  latest = 200;
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Missed 200')).toBeVisible();
  await page.getByRole('button', { name: 'Load earlier runs' }).click();
  await expect.element(page.getByText('Missed 150')).toBeVisible();
  await ui.rerender(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect.element(page.getByText('Reply 150')).toBeVisible();
  await expect.element(page.getByText('Reply 200')).toBeVisible();
});

test('an active run beyond the live window settles even when a new run starts', async () => {
  const schedule = { ...proposal, state: 'active', runCount: 2 };
  const run = {
    schedule: proposal.id,
    due: 100,
    outcome: 'skipped',
    reason: 'Overlap',
    ticketKey: null,
  };
  let outcome = 'working';
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url === 'string' && url.startsWith('/api/root/runs?'))
      return Promise.resolve(
        Response.json({
          runs: [
            { ...run, due: 1, outcome, reason: outcome === 'working' ? null : 'Resolved quietly' },
          ],
        }),
      );
    const next = { ...run, due: 200, outcome: 'working', reason: null, ticketKey: 'FIN-2' };
    return Promise.resolve(
      Response.json({
        ...empty,
        schedules: [{ ...schedule, runCount: outcome === 'working' ? 2 : 3 }],
        runs: outcome === 'working' ? [run] : [next, run],
      }),
    );
  });
  await render(<RootSession {...props} page="schedules" />);
  await page.getByText('Run history (2)').click();
  await page.getByRole('button', { name: 'Load earlier runs' }).click();
  await expect.element(page.getByText(/working/)).toBeVisible();
  outcome = 'dismissed';
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByRole('link', { name: 'FIN-2' })).toBeVisible();
  await expect.element(page.getByText('Resolved quietly')).toBeVisible();
  expect(page.getByText(/working/).elements()).toHaveLength(1);
});

const reviewTicket = {
  key: 'FIN-1',
  turn: 1,
  title: 'Traffic',
  status: 'in-review',
  assignee: 'Maya',
  reviewer: 'Root',
  outcome: null,
  reason: null,
  revision: null,
  reviewAttemptId: null,
  progress: null,
  schedule: null,
  deliveryTurn: null,
};

test('quiet completion updates an already loaded older ticket even after a lost history read', async () => {
  let closed = false;
  let reads = 0;
  const done = { ...reviewTicket, status: 'done', outcome: 'dismissed', reason: 'Traffic held.' };
  vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
    if (typeof url === 'string' && url.startsWith('/api/root?before=')) {
      if (closed && ++reads === 1) return Promise.reject(new Error('disconnected'));
      return Promise.resolve(
        Response.json({
          ...empty,
          messages: [{ turn: 1, role: 'assistant', body: 'Started work.' }],
          tickets: [closed ? done : reviewTicket],
        }),
      );
    }
    return Promise.resolve(
      Response.json({
        ...empty,
        hasEarlier: true,
        messages: [{ turn: 100, role: 'assistant', body: 'Latest.' }],
        tickets: closed ? [] : [reviewTicket],
      }),
    );
  });
  await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await expect.element(page.getByText('Started work.')).toBeVisible();
  await expect.element(page.getByText('Review by Root', { exact: false })).toBeVisible();
  closed = true;
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Traffic held.')).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'FIN-1' })).toBeVisible();
  await expect.element(page.getByText('Done', { exact: true })).toBeVisible();
  expect(reads).toBe(2);
});

test('a retried review returns to the old page with its summary after a lost history read', async () => {
  let phase = 'failed';
  let lost = false;
  const ticket = reviewTicket;
  const failure = {
    turn: 5,
    role: 'error',
    body: 'provider-timeout',
    failureId: crypto.randomUUID(),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (typeof init?.body === 'string') phase = 'processing';
    if (typeof url === 'string' && url.startsWith('/api/root?before=')) {
      if (phase === 'done' && !lost) {
        lost = true;
        return Promise.reject(new Error('disconnected'));
      }
      const messages = [{ turn: 1, role: 'assistant', body: 'Started work.' }];
      if (phase === 'failed') messages.push(failure);
      if (phase === 'processing') messages.push({ turn: 5, role: 'pending', body: '' });
      const before = Number(new URL(url, location.origin).searchParams.get('before'));
      if (phase === 'done' && failure.turn < before)
        messages.push({ turn: 5, role: 'assistant', body: 'Visits fell.' });
      return Promise.resolve(
        Response.json({
          ...empty,
          messages,
          tickets:
            phase === 'done'
              ? [{ ...ticket, status: 'done', deliveryTurn: 5, outcome: 'summary' }]
              : [ticket],
        }),
      );
    }
    return Promise.resolve(
      Response.json({
        ...empty,
        hasEarlier: true,
        messages: [{ turn: 100, role: 'assistant', body: 'Latest.' }],
        tickets: phase === 'done' ? [] : [ticket],
      }),
    );
  });
  await render(<RootSession {...props} page="chat" />);
  await page.getByRole('button', { name: 'Load earlier messages' }).click();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect.element(page.getByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  phase = 'done';
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.poll(() => lost).toBe(true);
  window.dispatchEvent(new Event('hive:reconnected'));
  await expect.element(page.getByText('Visits fell.')).toBeVisible();
  await expect.element(page.getByText('Done', { exact: true })).toBeVisible();
});
