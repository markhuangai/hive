import { test as base, expect, type Page } from '@playwright/test';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { fixtureMcpReply, fixtureMcpReplyLimit, fixtureMcpTimeout } from './mcp-response';
import { monitorProcess, stopProcesses, waitForService } from './process';
import { startListingProvider } from './runner';

type Protocol = 'messages' | 'responses';
type Harness = 'claude' | 'codex';
const protocols = {
  messages: { name: 'Messages fixture', required: 'Claude Code', harness: 'claude' },
  responses: { name: 'Responses fixture', required: 'Codex', harness: 'codex' },
} as const;
const workerOrigin = new URL('https://heartbeat.test');
const revision = process.env.HIVE_BUILD_REVISION ?? 'hive-readiness-fixture';
const catalog = z.object({
  revision: z.int(),
  connections: z.array(z.object({ id: z.uuid(), protocol: z.string() })),
  bindings: z.array(
    z.object({
      agentId: z.string(),
      model: z.string(),
      enabled: z.boolean(),
      seconds: z.int(),
      maxTurns: z.int(),
    }),
  ),
});
const ticket = z.object({
  ticket: z.object({ id: z.string(), key: z.string(), state: z.object({ status: z.string() }) }),
  messages: z.array(z.object({ id: z.string(), body: z.string() })),
});
const scopedRuntime = z.object({ attempts: z.array(z.unknown()) });
const manualAssignments = z.object({
  manual: z.array(
    z.object({
      key: z.string(),
      actionId: z.string(),
      actionKind: z.literal('assignment'),
      start: z.object({
        occurrence: z.string(),
        expectedModeRevision: z.int().positive(),
        expectedGeneration: z.int().nonnegative(),
        expectedClaimId: z.string().nullable(),
      }),
    }),
  ),
});

type Site = {
  url: string;
  agent: string;
  api: (path: string, data?: Record<string, unknown>) => Promise<unknown>;
  capture: (...privateMarkers: string[]) => Promise<Record<string, unknown>[]>;
};

const test = base.extend<{ site: Site; heartbeatOrigin: boolean }>({
  heartbeatOrigin: [false, { option: true }],
  site: async ({ page, heartbeatOrigin }, provide) => {
    await using home = await mkdtempDisposable(join(tmpdir(), 'hive-starts-'));
    const target = await startListingProvider('/unused/models', 'x-api-key');
    try {
      const config = join(home.path, 'config.yaml');
      const secret = randomUUID();
      const fixtureKeys = [randomUUID(), randomUUID()];
      await writeFile(
        config,
        JSON.stringify({
          portal: { secret },
          providers: Object.entries(protocols).map(([protocol, { name }], i) => ({
            name,
            protocol,
            base_url: target.url + '/' + protocol,
            api_key: fixtureKeys[i],
            allowed_models: ['fixture.v1', 'fixture.v2'],
          })),
        }),
        { mode: 0o600 },
      );
      const collector = monitorProcess(
        spawn('python3', [resolve('../scripts/collect-logs.py'), join(home.path, 'logs')], {
          stdio: ['pipe', 'ignore', 'pipe'],
        }),
        'Test diagnostic collector',
      );
      collector.child.stderr?.resume();
      const server = monitorProcess(
        spawn(
          resolve('../server/target/release/hive'),
          [
            'serve',
            '--config',
            config,
            '--data-dir',
            home.path,
            '--listen',
            '127.0.0.1:0',
            ...(heartbeatOrigin ? ['--public-origin', workerOrigin.origin] : []),
          ],
          {
            stdio: ['ignore', 'ignore', 'pipe'],
            env: { ...process.env, HIVE_BUILD_REVISION: revision },
          },
        ),
        'Test Hive',
      );
      const exercise = async () => {
        if (!server.child.stderr || !collector.child.stdin)
          throw new Error('Missing diagnostic pipe');
        const ready = waitForService(server, collector);
        server.child.stderr.pipe(collector.child.stdin);
        const url = await ready;
        if (new URL(url).hostname !== '127.0.0.1') throw new Error('Fixture must be loopback-only');
        await page.goto(url);
        await page.getByLabel('Password', { exact: true }).fill(secret);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.getByLabel('Company name')).toBeVisible();
        // Use Chromium's real same-origin owner session, never the worker identity.
        const api: Site['api'] = async (path, data) => {
          const result = await page.evaluate(
            async ({ path, body, operation }) => {
              const response = await fetch(
                '/api/' + path,
                body === null
                  ? {}
                  : {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json', 'X-Operation-Id': operation },
                      body: JSON.stringify({ ...body, operationId: operation }),
                    },
              );
              return {
                status: response.status,
                value: response.ok ? ((await response.json()) as unknown) : null,
              };
            },
            { path, body: data ?? null, operation: randomUUID() },
          );
          expect(result.status, path).toBe(200);
          return result.value;
        };
        const setup = await api('company', {
          companyName: 'Northstar Studio',
          rootManagerName: 'Rowan',
        });
        const agent = z.object({ organization: z.object({ rootAgentId: z.string() }) }).parse(setup)
          .organization.rootAgentId;
        await page.goto(url);
        await expect(page.getByLabel('Message Root', { exact: true })).toBeVisible();
        const capture: Site['capture'] = async (...privateMarkers) => {
          const { stdout, stderr } = await promisify(execFile)(
            'python3',
            [resolve('../scripts/collect-logs.py'), '--read', join(home.path, 'logs')],
            { timeout: 5000 },
          );
          for (const marker of [secret, ...fixtureKeys, ...privateMarkers]) {
            // Never echo a private fixture marker when the retention check fails.
            expect(
              stdout.includes(marker) || stderr.includes(marker),
              'No secret or conversation label in retained diagnostics',
            ).toBe(false);
          }
          const report = z
            .object({
              instances: z.record(
                z.string(),
                z.object({ gaps: z.array(z.unknown()), truncated: z.boolean() }),
              ),
              incompleteModelCaptures: z.array(z.unknown()).optional(),
            })
            .parse(JSON.parse(stderr) as unknown);
          expect(Object.values(report.instances).length).toBeGreaterThan(0);
          for (const instance of Object.values(report.instances)) {
            expect(instance.gaps).toEqual([]);
            expect(instance.truncated).toBe(false);
          }
          expect(report.incompleteModelCaptures ?? []).toEqual([]);
          return stdout
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => z.record(z.string(), z.unknown()).parse(JSON.parse(line) as unknown));
        };
        await provide({ url, agent, api, capture });
      };
      const run = await Promise.allSettled([exercise()]);
      const stopped = await stopProcesses(server, collector);
      const failures = [...run, ...stopped].flatMap((r) =>
        r.status === 'rejected' ? [r.reason as unknown] : [],
      );
      const [failure] = failures;
      if (failures.length === 1 && failure instanceof Error) throw failure;
      if (failures.length) throw new AggregateError(failures, 'Private Hive fixture failed');
      expect(target.calls, 'No model request or discovery is necessary').toHaveLength(0);
    } finally {
      await target.close();
    }
  },
});

async function saveBinding(site: Site, protocol: Protocol, fields: Record<string, unknown>) {
  const state = catalog.parse(await site.api('providers'));
  const connection = state.connections.find((c) => c.protocol === protocol);
  if (!connection) throw new Error('Fixture provider was not loaded');
  return site.api('providers', {
    kind: 'direct',
    agentId: site.agent,
    connectionId: connection.id,
    expectedRevision: state.revision,
    model: 'fixture.v1',
    seconds: 30,
    maxTurns: 2,
    ...fields,
  });
}

async function manualAssignment(site: Site, key: string) {
  const { manual } = manualAssignments.parse(await site.api('tickets/work/' + site.agent));
  const item = manual.find((candidate) => candidate.key === key);
  if (!item) throw new Error('Expected an exact selectable Manual action for ' + key);
  return item;
}

async function selectAssignment(site: Site, item: Awaited<ReturnType<typeof manualAssignment>>) {
  return z.object({ operationId: z.uuid(), occurrence: z.string() }).parse(
    await site.api('tickets/' + item.key + '/start', {
      agentId: site.agent,
      actionId: item.actionId,
      actionKind: item.actionKind,
      ...item.start,
    }),
  );
}

async function openProfile(page: Page) {
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name: 'Rowan', exact: true }).click();
  const region = page.getByRole('region', { name: 'Provider settings', exact: true });
  await expect(region.getByRole('combobox', { name: 'Provider', exact: true })).toBeVisible();
  return region;
}

async function readBinding(site: Site) {
  return catalog.parse(await site.api('providers')).bindings.find((b) => b.agentId === site.agent);
}

async function openTicket(page: Page, site: Site, key: string) {
  await page.goto(site.url + '/owner/tickets/' + key);
  await page.getByRole('tab', { name: 'Run history' }).click();
  const history = page.getByRole('region', { name: 'Run history', exact: true });
  await expect(history).toBeVisible();
  return history;
}

test.describe('runner reporting', () => {
  test.use({ heartbeatOrigin: true });

  for (const protocol of ['messages', 'responses'] as const) {
    for (const busy of [false, true]) {
      const { required, harness } = protocols[protocol];
      test(`Hive #81 ${protocol}: ${busy ? 'matching runner is full' : 'only the opposite harness is online'}`, async ({
        page,
        playwright,
        site,
      }) => {
        const actual: Harness = busy ? harness : harness === 'claude' ? 'codex' : 'claude';
        const name = 'Status fixture';
        const { token } = z
          .object({ token: z.string() })
          .parse(await site.api('runners', { action: 'enroll', name }));
        await saveBinding(site, protocol, { enabled: true });
        // An enrolled synthetic heartbeat, not a runner process. The explicitly configured
        // test proxy origin is accepted only by this loopback Hive. No ticket is present.
        const worker = await playwright.request.newContext();
        try {
          const reply = await worker.post(site.url + '/runner/v1/poll', {
            headers: {
              Origin: workerOrigin.origin,
              Host: workerOrigin.host,
              'X-Hive-Runner': token,
              'X-Hive-Instance': randomUUID(),
              'X-Hive-Epoch': '0',
            },
            data: {
              name,
              harness: actual,
              capacity: 1,
              occupied: busy ? 1 : 0,
              quarantined: 0,
              active: [],
              reports: [],
              protocolVersion: 2,
              buildRevision: revision,
              cliVersion: actual === 'codex' ? '0.177.4' : '2.1.347',
            },
          });
          expect(reply.status(), 'valid enrolled heartbeat').toBe(200);
          expect(z.object({ job: z.null() }).safeParse(await reply.json()).success).toBe(true);
          const inventory = z
            .object({
              runners: z.array(
                z.object({
                  name: z.string(),
                  harness: z.string().nullable(),
                  compatible: z.boolean(),
                  available: z.boolean(),
                  capacity: z.int(),
                  occupied: z.int(),
                }),
              ),
            })
            .parse(await site.api('runners'));
          expect(inventory.runners.find((r) => r.name === name)).toMatchObject({
            harness: actual,
            compatible: true,
            available: true,
            capacity: 1,
            occupied: busy ? 1 : 0,
          });
          const profile = await openProfile(page);
          await expect(
            profile,
            `The saved profile must identify the required ${required} runner`,
          ).toContainText(required);
          await expect(profile).toContainText(
            busy
              ? /busy|at capacity|all slots|no free (?:slots?|capacity)|occupied/iu
              : /no (?:compatible |matching |available )?.{0,45}runner|missing|not (?:available|online)|offline|enroll|connect a|no .{0,40}online/iu,
          );
        } finally {
          await worker.dispose();
        }
      });
    }
  }
});

test('Hive #82 an original Root request explains the wait and updates without resending', async ({
  page,
  site,
}) => {
  const body = 'Keep this original request.';
  // Exercise the existing ticket API. Hosted chat no longer opens a Root ticket.
  await site.api('tickets', { body });
  await page.getByRole('link', { name: 'Tickets', exact: true }).click();
  await expect(page.getByText('NS-1', { exact: true }).first()).toBeVisible();
  const first = ticket.parse(await site.api('tickets/NS-1'));
  expect(first.messages.map((m) => m.body)).toEqual([body]);
  expect(first.ticket.state.status).toBe('todo');
  const history = await openTicket(page, site, first.ticket.key);
  const attempts = async () =>
    scopedRuntime.parse(await site.api('runtime?ticketKey=' + first.ticket.key)).attempts;
  expect(await attempts()).toHaveLength(0);
  await expect(
    history,
    'Explain the missing agent configuration before any attempt exists',
  ).toContainText(
    /(?:choose|set up|configure|assign|select|connect|save).{0,70}(?:provider|model)|(?:provider|model).{0,60}(?:not (?:set|configured)|must be (?:set|configured)|configuration required)/isu,
  );
  await saveBinding(site, 'messages', { enabled: true });
  // No ticket refresh, second submission or remount. The same visible ticket must catch up.
  await expect(history).toContainText(/Claude Code/iu, { timeout: 12_000 });
  await expect(history).toContainText(/runner/iu);
  const later = ticket.parse(await site.api('tickets/NS-1'));
  expect(later.ticket.id).toBe(first.ticket.id);
  expect(later.messages).toEqual(first.messages);
  const board = z
    .object({ tickets: z.array(z.object({ id: z.string() })) })
    .parse(await site.api('tickets'));
  expect(board.tickets.map((item) => item.id)).toEqual([first.ticket.id]);
  expect(await attempts()).toHaveLength(0);
});

test('Hive #83 saving a valid portable model enables it without opting in again; Off is explicit', async ({
  page,
  site,
}) => {
  const profile = await openProfile(page);
  await profile
    .getByRole('combobox', { name: 'Provider', exact: true })
    .selectOption({ label: protocols.messages.name });
  const model = profile.getByRole('combobox', { name: 'Model', exact: true });
  await model.selectOption('fixture.v1');
  await expect(profile).toContainText(/spend|cost|charg/iu);
  await profile.getByLabel('Maximum turns').fill('3');
  await profile.getByLabel('Time limit in seconds').fill('45');
  const save = async () => {
    const [receipt] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/providers') && r.request().method() === 'POST',
      ),
      profile.getByRole('button', { name: 'Save automation', exact: true }).click(),
    ]);
    expect(receipt.status(), 'a valid model can be saved with no online worker').toBe(200);
  };
  await save();
  expect(
    await readBinding(site),
    'a valid initial save must enable the persisted binding',
  ).toMatchObject({
    enabled: true,
    model: 'fixture.v1',
    maxTurns: 3,
    seconds: 45,
  });
  await expect(profile.getByRole('checkbox', { name: /enable paid automation/iu })).toHaveCount(0);
  await model.selectOption('fixture.v2');
  await save();
  expect(await readBinding(site)).toMatchObject({ enabled: true, model: 'fixture.v2' });
  await profile.getByRole('button', { name: 'Turn off automation' }).click();
  await expect.poll(() => readBinding(site)).toMatchObject({ enabled: false, model: 'fixture.v2' });
  await page.reload();
  expect(await readBinding(site)).toMatchObject({ enabled: false, model: 'fixture.v2' });
});

test('Hive #83 the owner API defaults an omitted enabled flag only on a valid binding save', async ({
  site,
}) => {
  expect(await readBinding(site)).toBeUndefined();
  await saveBinding(site, 'responses', {});
  expect(await readBinding(site)).toMatchObject({ enabled: true, model: 'fixture.v1' });
  await saveBinding(site, 'responses', { enabled: false });
  expect(await readBinding(site)).toMatchObject({ enabled: false, model: 'fixture.v1' });
});

test('Hive #84 Manual holds both ready actions and the owner can select only the second offline', async ({
  page,
  site,
}) => {
  const profile = await openProfile(page);
  const mode = profile.getByRole('combobox', { name: /start mode|automation mode/iu });
  const manual = profile.getByRole('radio', { name: /^manual\b/iu });
  await expect(
    mode.or(manual),
    'Manual is an owner choice for this agent, even without a binding',
  ).toBeVisible();
  if (await manual.isVisible()) await manual.check();
  else await mode.selectOption({ label: 'Manual' });
  await profile
    .getByRole('combobox', { name: 'Provider', exact: true })
    .selectOption({ label: protocols.messages.name });
  await profile.getByRole('combobox', { name: 'Model', exact: true }).selectOption('fixture.v1');
  const [saved] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/api/providers') && r.request().method() === 'POST',
    ),
    profile.getByRole('button', { name: 'Save automation', exact: true }).click(),
  ]);
  expect(saved.status()).toBe(200);
  for (const body of ['Older action', 'Selected second action'])
    await site.api('tickets', { body });
  await page.getByRole('link', { name: 'View open tickets' }).click();
  const row = (key: string) =>
    page.getByRole('article').filter({ has: page.getByRole('link', { name: key, exact: true }) });
  const start = (key: string) => row(key).getByRole('button', { name: /^start\b/iu });
  await expect(start('NS-1')).toBeEnabled();
  await expect(start('NS-2')).toBeEnabled();
  await start('NS-2').click();
  await expect(row('NS-2')).toContainText(
    /queued|selected|waiting for.{0,40}runner|no compatible.{0,35}runner/iu,
  );
  await expect(
    row('NS-2').getByRole('button', { name: /^start\b/iu, disabled: false }),
  ).toHaveCount(0);
  await expect(start('NS-1')).toBeEnabled();
  await page.reload();
  await expect(start('NS-1')).toBeEnabled();
  await expect(row('NS-2')).toContainText(
    /queued|selected|waiting for.{0,40}runner|no compatible.{0,35}runner/iu,
  );
  await expect(
    row('NS-2').getByRole('button', { name: /^start\b/iu, disabled: false }),
  ).toHaveCount(0);
  for (const key of ['NS-1', 'NS-2']) {
    expect(ticket.parse(await site.api('tickets/' + key)).ticket.state.status).toBe('todo');
    expect(scopedRuntime.parse(await site.api('runtime?ticketKey=' + key)).attempts).toHaveLength(
      0,
    );
  }
});

test.describe('approved manual reservations', () => {
  test.use({ heartbeatOrigin: true });
  for (const raceMode of [false, true]) {
    const scenario = raceMode
      ? 'Hive #84 saving Automatic races real polls without reviving Manual selection'
      : 'Hive #84 a selected second action is issued once and only to the approved live synthetic worker';
    test(scenario, async ({ playwright, site }) => {
      await saveBinding(site, 'responses', {
        startMode: 'manual',
        expectedStartModeRevision: 0,
      });
      await site.api('tickets', { body: 'Older action: do not start' });
      await site.api('tickets', { body: 'Owner selects just the second action' });
      const selected = await manualAssignment(site, 'NS-2');
      const signaled = await selectAssignment(site, selected);
      const name = 'Isolated reservation fixture';
      const enrollment = z
        .object({ id: z.uuid(), token: z.string() })
        .parse(await site.api('runners', { action: 'enroll', name }));
      const worker = await playwright.request.newContext();
      const instance = randomUUID();
      async function poll(epoch: number) {
        const response = await worker.post(site.url + '/runner/v1/poll', {
          headers: {
            Origin: workerOrigin.origin,
            Host: workerOrigin.host,
            'X-Hive-Runner': enrollment.token,
            'X-Hive-Instance': instance,
            'X-Hive-Epoch': String(epoch),
          },
          data: {
            name,
            harness: 'codex',
            capacity: 2,
            occupied: 0,
            quarantined: 0,
            active: [],
            reports: [],
            protocolVersion: 2,
            buildRevision: revision,
            cliVersion: '0.177.4',
          },
        });
        expect(response.status()).toBe(200);
        return z
          .object({
            epoch: z.int().positive(),
            job: z
              .object({
                ticketKey: z.string(),
                actionId: z.string(),
                generation: z.int().positive(),
              })
              .nullable(),
          })
          .parse(await response.json());
      }
      try {
        const initial = await poll(0);
        expect(initial.job, 'selection does not authorize the enrolled worker').toBeNull();
        expect(scopedRuntime.parse(await site.api('runtime?ticketKey=NS-2')).attempts).toHaveLength(
          0,
        );
        const prior = z
          .object({ revision: z.int().nonnegative() })
          .parse(await site.api('tool-policy'));
        await site.api('tool-policy', {
          kind: 'approveRuntime',
          expectedRevision: prior.revision,
          runnerId: enrollment.id,
          agentId: site.agent,
          harness: 'codex',
          mode: 'native_networked',
        });
        if (raceMode) {
          const [a, b, change] = await Promise.all([
            poll(initial.epoch),
            poll(initial.epoch),
            site.api('agents/' + site.agent + '/start-mode', {
              mode: 'automatic',
              expectedRevision: 1,
            }),
          ]);
          expect(change).toMatchObject({ mode: 'automatic', revision: 2 });
          const jobs = [a.job, b.job].filter((job) => job !== null);
          expect(jobs).toHaveLength(1);
          const [job] = jobs;
          if (!job) throw new Error('Mode change raced with poll without admitting a job');
          expect(['NS-1', 'NS-2']).toContain(job.ticketKey);
          await expect(async () => {
            const records = await site.capture(
              enrollment.token,
              'Older action: do not start',
              'Owner selects just the second action',
            );
            const admitted = records.filter(
              (e) => e.event === 'runtime.claim' && e.admitted === true,
            );
            expect(admitted).toHaveLength(1);
            expect(admitted[0]).toMatchObject(
              job.ticketKey === 'NS-2'
                ? {
                    ticketKey: 'NS-2',
                    startMode: 'manual',
                    parentSelectionId: signaled.operationId,
                    modeRevision: 1,
                  }
                : { ticketKey: 'NS-1', startMode: 'automatic', modeRevision: 2 },
            );
          }).toPass();
          return;
        }
        const pair = await Promise.all([poll(initial.epoch), poll(initial.epoch)]);
        expect(pair.flatMap(({ job }) => (job ? [job] : []))).toEqual([
          { ticketKey: 'NS-2', actionId: selected.actionId, generation: 1 },
        ]);
        expect(
          (await poll(initial.epoch)).job,
          'one selection does not run the next ticket',
        ).toBeNull();
        expect(scopedRuntime.parse(await site.api('runtime?ticketKey=NS-2')).attempts).toHaveLength(
          1,
        );
        expect(scopedRuntime.parse(await site.api('runtime?ticketKey=NS-1')).attempts).toHaveLength(
          0,
        );
        await expect(async () => {
          const records = await site.capture(
            enrollment.token,
            'Older action: do not start',
            'Owner selects just the second action',
          );
          const admitted = records.filter(
            (e) => e.event === 'runtime.claim' && e.admitted === true,
          );
          expect(admitted).toHaveLength(1);
          for (const key of ['NS-1', 'NS-2']) {
            expect(records).toContainEqual(
              expect.objectContaining({
                event: 'runtime.readiness',
                ticketKey: key,
                outcome: 'waiting-for-start',
                nextAction: 'select-start',
                level: 'INFO',
              }),
            );
          }
          expect(admitted[0]).toMatchObject({
            level: 'INFO',
            ticketKey: 'NS-2',
            actionId: selected.actionId,
            actionOccurrence: signaled.occurrence,
            startMode: 'manual',
            modeRevision: 1,
            parentSelectionId: signaled.operationId,
            requiredRunner: 'Codex',
            observedRunner: 'Codex',
            occupiedSlots: 0,
            reservedSlots: 1,
            quarantinedSlots: 0,
            reason: 'owner-selected',
            committed: true,
            generation: 1,
          });
          expect(records).toContainEqual(
            expect.objectContaining({
              event: 'ticket.pickup',
              outcome: 'selected',
              operationId: signaled.operationId,
              actionId: selected.actionId,
              actionOccurrence: signaled.occurrence,
              expectedRevision: 1,
              observedRevision: 1,
            }),
          );
        }).toPass();
        // No launch call or synthetic provider request is needed to prove reservation behavior.
      } finally {
        await worker.dispose();
      }
    });
  }
});

// APIRequestContext buffers the complete body before its caller can inspect it.
function postTeamsMcp(
  siteUrl: string,
  data: Record<string, unknown>,
  headers: Record<string, string>,
) {
  const endpoint = new URL('/runner/mcp', siteUrl);
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password
  )
    throw new Error('Teams fixture MCP must use the private loopback Hive service');
  const body = Buffer.from(JSON.stringify(data));
  return new Promise<{
    status: number;
    contentType: string | undefined;
    session: string | undefined;
    payload: Buffer;
  }>((resolve, reject) => {
    // Native HTTP does not follow redirects. The deadline covers the entire response,
    // not just idle periods between chunks.
    const req = httpRequest(
      endpoint,
      {
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(fixtureMcpTimeout),
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': body.byteLength,
        },
      },
      (res) => {
        res.once('error', reject);
        const sessions = res.headersDistinct['mcp-session-id'];
        if (sessions && sessions.length !== 1) {
          const error = new Error('Fixture MCP reply has ambiguous session headers');
          reject(error);
          req.destroy(error);
          return;
        }
        let received = 0;
        let exceeded = false;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          if (exceeded) return;
          if (chunk.byteLength > fixtureMcpReplyLimit - received) {
            exceeded = true;
            const error = new Error('Fixture MCP reply exceeded its size limit');
            reject(error);
            req.destroy(error);
            return;
          }
          received += chunk.byteLength;
          chunks.push(chunk);
        });
        res.once('end', () => {
          if (exceeded) return;
          if (!res.complete) {
            reject(new Error('Fixture MCP reply ended before its body was complete'));
            return;
          }
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers['content-type'],
            session: sessions?.[0],
            payload: Buffer.concat(chunks, received),
          });
        });
      },
    );
    req.once('error', reject);
    req.end(body);
  });
}

test.describe('retained Manual work on Teams', () => {
  test.use({ heartbeatOrigin: true });
  test('Hive #81–84 Teams observes a selected retained claim through worker pickup and completion', async ({
    site,
    playwright,
    page,
  }) => {
    test.setTimeout(60_000);
    const key = 'NS-1';
    await saveBinding(site, 'responses', {
      startMode: 'manual',
      expectedStartModeRevision: 0,
    });
    await site.api('tickets', { body: 'Prepare a quote' });
    const external = z
      .object({ token: z.string() })
      .parse(await site.api('agent-credential', { agentId: site.agent }));
    const wire = await playwright.request.newContext();
    try {
      async function externalAction(path: string, data: Record<string, unknown>) {
        const operationId = randomUUID();
        const reply = await wire.post(site.url + '/api/tickets/' + path, {
          headers: {
            authorization: 'Bearer ' + external.token,
            origin: site.url,
            'x-operation-id': operationId,
          },
          data: { ...data, operationId },
        });
        expect(reply.status()).toBe(200);
        return (await reply.json()) as unknown;
      }
      await selectAssignment(site, await manualAssignment(site, key));
      const { executionAttemptId: claimId } = z
        .object({ executionAttemptId: z.string() })
        .parse(await externalAction('claim', { ticketKey: key }));
      const initialPoll = page.waitForResponse('**/api/teams/status');
      await page.goto(site.url + '/owner/teams');
      const root = page.getByRole('group', { name: 'Rowan', exact: true });
      const badge = root.getByRole('link', { name: /Open Rowan’s tickets/ });
      await expect(badge).toHaveText('1');
      async function checkInactive(group: 'now' | 'manual', fields: Record<string, unknown>) {
        await expect(async () => {
          const response = await page.waitForResponse('**/api/teams/status', { timeout: 10_000 });
          expect(response.ok()).toBe(true);
          const snapshot: unknown = await response.json();
          expect(snapshot).toMatchObject({
            agents: [{ workingActionIds: [], [group]: [{ key, ...fields }] }],
          });
        }).toPass({ timeout: 12_000 });
        await expect(badge).toHaveText('zzz');
      }
      let navigations = 0;
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) navigations++;
      });

      // Negative and positive transitions all use this same view, with no UI refresh signal.
      // Deliver a real pre-write snapshot late, as can happen on a slow connection.
      const stale = await (await initialPoll).body();
      await page.route(
        '**/api/teams/status',
        (route) => route.fulfill({ body: stale, contentType: 'application/json' }),
        { times: 1 },
      );
      await externalAction(key + '/messages', { body: 'What currency?' });
      await checkInactive('now', {
        readiness: { message: expect.stringContaining('Continue on the original ticket') },
      });
      await site.api('tickets/' + key + '/messages', { body: 'Use dollars' });
      const retained = await manualAssignment(site, key);
      expect(retained.start).toMatchObject({ expectedClaimId: claimId, expectedGeneration: 0 });
      await checkInactive('manual', { start: { selected: false, selectable: true } });

      // Selecting the exact retained Manual turn does not create an active attempt.
      await selectAssignment(site, retained);
      await checkInactive('manual', {
        start: { selected: true },
        readiness: { message: expect.stringContaining('No compatible Codex runner is online') },
      });
      await expect(root.getByRole('button', { name: /start/i })).toHaveCount(0);

      const name = 'Teams worker fixture';
      const enrollment = z
        .object({ id: z.uuid(), token: z.string() })
        .parse(await site.api('runners', { action: 'enroll', name }));
      const instance = randomUUID();
      let epoch = 0;
      const runnerHeaders = () => ({
        origin: workerOrigin.origin,
        host: workerOrigin.host,
        'x-hive-runner': enrollment.token,
        'x-hive-instance': instance,
        'x-hive-epoch': String(epoch),
      });
      function runner(
        path: '/v1/poll' | '/v1/launch',
        data: Record<string, unknown>,
        headers: Record<string, string> = {},
      ) {
        return wire.post(site.url + '/runner' + path, {
          headers: { ...runnerHeaders(), ...headers },
          data,
        });
      }
      function sendMcp(data: Record<string, unknown>, headers: Record<string, string>) {
        return postTeamsMcp(site.url, data, { ...runnerHeaders(), ...headers });
      }
      const jobSchema = z.object({
        attemptId: z.uuid(),
        generation: z.int().positive(),
        claimId: z.string(),
        actionId: z.string(),
        ticketKey: z.string(),
        token: z.string(),
      });
      async function poll(occupied: number, reports: unknown[] = []) {
        const response = await runner('/v1/poll', {
          name,
          harness: 'codex',
          capacity: 1,
          occupied,
          quarantined: 0,
          active: [],
          reports,
          protocolVersion: 2,
          buildRevision: revision,
          cliVersion: '0.177.4',
        });
        expect(response.status()).toBe(200);
        const payload = z
          .object({ epoch: z.int().positive(), job: jobSchema.nullable() })
          .parse(await response.json());
        epoch = payload.epoch;
        return payload.job;
      }
      expect(await poll(1)).toBeNull();
      const prior = z.object({ revision: z.int() }).parse(await site.api('tool-policy'));
      await site.api('tool-policy', {
        kind: 'approveRuntime',
        expectedRevision: prior.revision,
        runnerId: enrollment.id,
        agentId: site.agent,
        harness: 'codex',
        mode: 'native_networked',
      });
      await checkInactive('manual', {
        start: { selected: true },
        readiness: { message: expect.stringContaining('The matching Codex runner is busy') },
      });
      const attempts = () => site.api('runtime?ticketKey=' + key);
      expect(scopedRuntime.parse(await attempts()).attempts).toHaveLength(0);

      const job = jobSchema.parse(await poll(0));
      expect(job).toMatchObject({
        ticketKey: key,
        actionId: retained.actionId,
        claimId,
        generation: 1,
      });
      const authorization = 'Bearer ' + job.token;
      const launch = await runner(
        '/v1/launch',
        { attemptId: job.attemptId, instanceId: instance },
        { authorization },
      );
      expect(launch.status()).toBe(200);
      expect(await launch.json()).toMatchObject({ ok: true });
      await expect(badge).toHaveText('1', { timeout: 10_000 });

      const initial = { authorization, accept: 'application/json, text/event-stream' };
      const init = await sendMcp(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'teams-fixture', version: '1' },
          },
        },
        initial,
      );
      expect(init.status).toBe(200);
      const { protocolVersion } = z
        .object({ result: z.object({ protocolVersion: z.string() }) })
        .parse(fixtureMcpReply(init.status, init.contentType, init.payload, 1)).result;
      const sessionId = init.session;
      const mcp = {
        ...initial,
        'mcp-protocol-version': protocolVersion,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      };
      const notified = await sendMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, mcp);
      expect(notified.status).toBe(202);
      expect(notified.payload).toHaveLength(0);
      const appended = await sendMcp(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'ticket_message_append',
            arguments: {
              operationId: randomUUID(),
              ticketKey: key,
              body: 'The quote is in dollars',
            },
          },
        },
        mcp,
      );
      expect(appended.status).toBe(200);
      expect(
        fixtureMcpReply(appended.status, appended.contentType, appended.payload, 2),
      ).toMatchObject({
        result: { structuredContent: { outcome: 'committed', attemptFinished: true } },
      });
      expect(
        await poll(0, [
          {
            attemptId: job.attemptId,
            generation: job.generation,
            events: [
              { sequence: 1, kind: 'result', reason: 'success', sdkVersion: 'fixture' },
              { sequence: 2, kind: 'exit', reason: 'exited', sdkVersion: 'fixture' },
            ],
          },
        ]),
      ).toBeNull();
      expect(scopedRuntime.parse(await attempts()).attempts).toMatchObject([
        { id: job.attemptId, status: 'completed' },
      ]);
      expect(await site.api('tickets/' + key)).toMatchObject({
        ticket: { state: { status: 'in-progress', executionAttemptId: claimId } },
      });
      await checkInactive('now', {
        readiness: { message: expect.stringContaining('Continue on the original ticket') },
      });

      await test.step('Keep an eligible Automatic follow-up idle until pickup on the same claim', async () => {
        const mode = await site.api('agents/' + site.agent + '/start-mode', {
          mode: 'automatic',
          expectedRevision: 1,
        });
        expect(mode).toMatchObject({ mode: 'automatic', revision: 2 });
        // Refresh the legitimate worker lease without picking up any work. The answered
        // conversation has no next turn yet, even though the worker now has capacity.
        expect(await poll(0)).toBeNull();
        await site.api('tickets/' + key + '/messages', { body: 'What does the total include?' });

        await checkInactive('now', {
          readiness: {
            status: 'queued',
            message: expect.stringContaining('Queued for the next eligible worker poll'),
          },
        });
        expect(scopedRuntime.parse(await attempts()).attempts).toMatchObject([
          { id: job.attemptId, status: 'completed' },
        ]);
        expect(await site.api('tickets/' + key)).toMatchObject({
          ticket: { state: { status: 'in-progress', executionAttemptId: claimId } },
        });
      });
      expect(navigations).toBe(0);
      await badge.click();
      await expect(page.getByText(/Scale 1 · 1 occupied slot/)).toBeVisible();
      await expect(page.getByText(/1 active/)).toHaveCount(0);
    } finally {
      await wire.dispose();
    }
  });
});

test.describe('retained readiness diagnostic evidence', () => {
  test.use({ heartbeatOrigin: true });
  test('Hive #81–82 logs alone identify wrong and occupied harnesses, then exactly one original claim', async ({
    site,
    playwright,
    page,
  }) => {
    const body = 'private-hive-runner-diagnostic-ticket';
    const original = ticket.parse(await site.api('tickets', { body })).ticket;
    const work = 'tickets/work/' + site.agent;
    await site.api(work);
    await saveBinding(site, 'responses', {});
    await openProfile(page);
    await page.getByRole('tab', { name: 'Run history' }).click();
    const history = page.getByRole('region', { name: 'Run history', exact: true });
    await expect(history).toContainText(original.key);
    await expect(history).toContainText(/no compatible Codex runner/iu);
    // Keep the profile open. Its own read-only observation must pick up new worker state;
    // the direct API calls below do not broadcast owner UI refresh events.
    const worker = await playwright.request.newContext();
    try {
      async function joinWorker(
        name: string,
        harness: Harness,
        occupied: number,
        quarantined: number,
      ) {
        const enrollment = z
          .object({ id: z.uuid(), token: z.string() })
          .parse(await site.api('runners', { action: 'enroll', name }));
        const instance = randomUUID();
        async function poll(epoch: number) {
          const response = await worker.post(site.url + '/runner/v1/poll', {
            headers: {
              Origin: workerOrigin.origin,
              Host: workerOrigin.host,
              'X-Hive-Runner': enrollment.token,
              'X-Hive-Instance': instance,
              'X-Hive-Epoch': String(epoch),
            },
            data: {
              name,
              harness,
              capacity: 2,
              occupied,
              quarantined,
              active: [],
              reports: [],
              protocolVersion: 2,
              buildRevision: revision,
              cliVersion: harness === 'codex' ? '0.177.4' : '2.1.347',
            },
          });
          expect(response.status()).toBe(200);
          return z
            .object({
              epoch: z.int().positive(),
              job: z.object({ ticketKey: z.string(), actionId: z.string() }).nullable(),
            })
            .parse(await response.json());
        }
        const joined = await poll(0);
        expect(joined.job).toBeNull();
        return { ...enrollment, poll, epoch: joined.epoch };
      }
      async function approve(runnerId: string) {
        const prior = z
          .object({ revision: z.int().nonnegative() })
          .parse(await site.api('tool-policy'));
        await site.api('tool-policy', {
          kind: 'approveRuntime',
          expectedRevision: prior.revision,
          runnerId,
          agentId: site.agent,
          harness: 'codex',
          mode: 'native_networked',
        });
      }
      const wrong = await joinWorker('Wrong harness fixture', 'claude', 0, 0);
      await site.api(work);
      await expect(history).toContainText('build and protocol', { timeout: 10_000 });
      const full = await joinWorker('Occupied harness fixture', 'codex', 1, 1);
      await approve(full.id);
      await site.api(work);
      await expect(history).toContainText('Wait for a free slot', { timeout: 10_000 });
      const free = await joinWorker('Free harness fixture', 'codex', 0, 0);
      await approve(free.id);
      await site.api(work);
      await expect(history).toContainText('Queued for the next eligible worker poll', {
        timeout: 10_000,
      });
      const selected = await free.poll(free.epoch);
      expect(selected.job?.ticketKey).toBe(original.key);
      expect((await free.poll(free.epoch)).job).toBeNull();
      await expect(async () => {
        const records = await site.capture(body, wrong.token, full.token, free.token);
        const event = (type: string, fields: Record<string, unknown>) => {
          expect(records).toContainEqual(
            expect.objectContaining({ event: type, level: 'INFO', ...fields }),
          );
        };
        event('runtime.readiness', {
          ticketKey: original.key,
          outcome: 'unconfigured',
          nextAction: 'save-provider',
        });
        event('runtime.readiness', {
          ticketKey: original.key,
          outcome: 'runner-incompatible',
          nextAction: 'connect-runner',
          requiredRunner: 'Codex',
          observedRunner: 'Claude Code',
          runnerId: wrong.id,
          buildRevision: revision,
        });
        event('runner.status', {
          runnerId: full.id,
          observedRunner: 'Codex',
          runnerCapacity: 2,
          occupiedSlots: 1,
          reservedSlots: 0,
          quarantinedSlots: 1,
        });
        event('runtime.readiness', {
          ticketKey: original.key,
          outcome: 'runner-busy',
          nextAction: 'wait-for-capacity',
          runnerId: full.id,
          runnerCapacity: 2,
          occupiedSlots: 1,
          reservedSlots: 0,
          quarantinedSlots: 1,
        });
        event('runtime.readiness', {
          ticketKey: original.key,
          outcome: 'queued',
          nextAction: 'wait-for-worker',
          runnerId: free.id,
          requiredRunner: 'Codex',
          occupiedSlots: 0,
          quarantinedSlots: 0,
        });
        const claims = records.filter((e) => e.event === 'runtime.claim' && e.admitted === true);
        expect(claims).toHaveLength(1);
        expect(claims[0]).toMatchObject({
          ticketKey: original.key,
          actionId: selected.job?.actionId,
          runnerId: free.id,
          requiredRunner: 'Codex',
          observedRunner: 'Codex',
          occupiedSlots: 0,
          reservedSlots: 1,
          quarantinedSlots: 0,
          generation: 1,
        });
      }).toPass();
    } finally {
      await worker.dispose();
    }
  });
});

for (const change of ['profile', 'rotate', 'revoke'] as const) {
  test(
    'environment change clears a selected Start and rejects stale tabs on ' + change,
    async ({ page, site }) => {
      await saveBinding(site, 'responses', { startMode: 'manual', expectedStartModeRevision: 0 });
      const registry = z.object({
        revision: z.int(),
        secrets: z.array(z.object({ id: z.uuid() })),
      });
      async function edit(fields: Record<string, unknown>) {
        const { revision } = registry.parse(await site.api('registry'));
        await site.api('registry', { ...fields, expectedRevision: revision });
      }
      const secret = { action: 'secret', name: 'Edition', kind: 'string' };
      await edit({ ...secret, value: randomUUID() });
      const id = registry.parse(await site.api('registry')).secrets[0]?.id;
      if (!id) throw Error('Missing saved binding');
      const profile = {
        agentId: site.agent,
        connections: [],
        bindings: [{ secretId: id, target: 'EDITION_TOKEN' }],
        installers: [],
        setup: '',
      };
      await edit({ action: 'profile', profile });
      await site.api('tickets', { body: 'Confirm the edition' });
      const original = await manualAssignment(site, 'NS-1');
      await selectAssignment(site, original);
      const work = () => site.api('tickets/work/' + site.agent);
      expect(await work()).toMatchObject({ manual: [{ start: { selected: true } }] });
      if (change === 'profile')
        await edit({ action: 'profile', profile: { ...profile, setup: 'touch marker' } });
      else if (change === 'rotate') await edit({ ...secret, id, value: randomUUID() });
      else await edit({ action: 'revoke', id });
      const updated = await work();
      expect(updated).toMatchObject({ manual: [{ start: { selected: false } }] });
      if (change === 'revoke') {
        expect(updated).toMatchObject({
          readiness: { status: 'invalid-binding' },
          manual: [{ readiness: { status: 'invalid-binding' } }],
        });
        const history = await openTicket(page, site, 'NS-1');
        await expect(history).toContainText('Agent environment');
      }
      const operationId = randomUUID();
      const stale = await page.request.post(site.url + '/api/tickets/NS-1/start', {
        headers: { origin: site.url, 'x-operation-id': operationId },
        data: {
          operationId,
          agentId: site.agent,
          actionId: original.actionId,
          actionKind: original.actionKind,
          ...original.start,
        },
      });
      expect(stale.status()).toBe(409);
      expect(await stale.json()).toMatchObject({ code: 'stale-start' });
      expect((await manualAssignment(site, 'NS-1')).start.occurrence).not.toBe(
        original.start.occurrence,
      );
      if (change !== 'revoke') {
        expect(updated).toMatchObject({ readiness: { status: 'waiting-for-start' } });
        await selectAssignment(site, await manualAssignment(site, 'NS-1'));
      }
    },
  );
}
