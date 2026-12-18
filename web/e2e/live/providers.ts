import type { Page } from '@playwright/test';
import { z } from 'zod';
import { test as base, expect, type LiveService } from './service';
import { startRunner } from './runner';

type Runner = Awaited<ReturnType<typeof startRunner>>;
export const runtimeTest = base.extend<{ runner: Runner }>({
  runner: async ({ live }, runFixture) => {
    const runner = await startRunner();
    try {
      await live.stop();
      await live.start(runner.environment);
      await runFixture(runner);
    } finally {
      try {
        await live.stop();
      } finally {
        await runner.close();
      }
    }
  },
});

const catalog = z.object({
  revision: z.number(),
  runnerAvailable: z.boolean(),
  connections: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      provider: z.string(),
      baseUrl: z.string(),
      destinationRevision: z.number(),
      sharedKeyId: z.uuid().nullable(),
      enabled: z.boolean(),
    }),
  ),
  keys: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      version: z.number(),
      privateOwner: z.string().nullable(),
      grants: z.array(z.string()),
      revoked: z.boolean(),
    }),
  ),
  bindings: z.array(
    z.object({
      agentId: z.string(),
      connectionId: z.uuid(),
      keyId: z.uuid(),
      effort: z.string().nullable(),
      model: z.string(),
      seconds: z.number(),
      budget: z.number(),
      maxTurns: z.number(),
      enabled: z.boolean(),
      reason: z.string().nullable(),
    }),
  ),
});
export async function settings(page: Page, live: LiveService) {
  const response = await page.request.get(live.url + '/api/providers');
  expect(response.status()).toBe(200);
  return catalog.parse(await response.json());
}

export async function createShared(page: Page, runner: Runner) {
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'New connection' }).click();
  await page.getByLabel('Connection name').fill('Company Claude');
  await page.getByLabel('Base URL').fill(runner.url + '/gateway');
  await page.getByLabel('Shared key').selectOption({ label: 'New organization key' });
  await page.getByLabel('Key name').fill('Company key');
  await page.getByLabel('Provider key value').fill(runner.key);
  await page.getByRole('button', { name: 'Save connection' }).click();
  await expect(page.getByRole('button', { name: 'Approve Company Claude' })).toBeVisible();
}
export async function grant(page: Page, name: string) {
  await page.getByRole('button', { name: 'Grant ' + name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Remove grant for ' + name })).toBeVisible();
}
export async function profile(page: Page, name: string) {
  await page.getByRole('link', { name: 'Agents', exact: true }).click();
  await page.getByRole('link', { name, exact: true }).click();
  await expect(page.getByLabel('Saved connection')).toBeVisible();
}
export async function dropResponse(page: Page, path: string) {
  await page.route(
    '**/api/' + path,
    async (route) => {
      const result = await route.fetch();
      expect(result.status()).toBe(200);
      await route.abort('failed');
    },
    { times: 1 },
  );
}

export async function enrollNative(
  page: Page,
  live: LiveService,
  runner: Runner,
  harness: 'claude' | 'codex',
  name = 'Browser',
) {
  const response = await page.request.post(live.url + '/api/runners', {
    headers: { Origin: live.url },
    data: { operationId: crypto.randomUUID(), action: 'enroll', name },
  });
  expect(response.status()).toBe(200);
  const { id, token } = z.object({ id: z.uuid(), token: z.string() }).parse(await response.json());
  await runner.launch(token, harness);
  return id;
}

export async function approveNative(
  page: Page,
  live: LiveService,
  runnerId: string,
  agentId: string,
  harness: 'claude' | 'codex',
) {
  await expect
    .poll(
      async () => {
        const response = await page.request.get(live.url + '/api/runners');
        const state = z
          .object({
            runners: z.array(
              z.object({
                id: z.uuid(),
                available: z.boolean(),
                compatible: z.boolean(),
                harness: z.string().nullable(),
              }),
            ),
          })
          .parse(await response.json());
        const worker = state.runners.find((r) => r.id === runnerId);
        return worker?.available && worker.compatible && worker.harness === harness;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  const url = live.url + '/api/tool-policy';
  const profile = await page.request.get(url);
  expect(profile.status()).toBe(200);
  const revision = z
    .object({ revision: z.int().nonnegative() })
    .parse(await profile.json()).revision;
  const operationId = crypto.randomUUID();
  const response = await page.request.post(url, {
    headers: { Origin: live.url, 'x-operation-id': operationId },
    data: {
      kind: 'approveRuntime',
      operationId,
      expectedRevision: revision,
      runnerId,
      agentId,
      harness,
      mode: 'native_networked',
    },
  });
  expect(response.status()).toBe(200);
  const stored = z
    .object({
      authorizations: z.array(
        z.object({
          runnerId: z.uuid(),
          agentId: z.string(),
          harness: z.enum(['claude', 'codex']),
          approved: z.boolean(),
        }),
      ),
    })
    .parse(await (await page.request.get(url)).json());
  expect(stored.authorizations).toContainEqual({ runnerId, agentId, harness, approved: true });
}

export async function priceClaude(page: Page) {
  await page.getByRole('button', { name: 'Model pricing for Company Claude' }).click();
  await page.getByLabel('Model ID or alias').fill('claude-sonnet-4-6');
  await page.getByLabel('Input price', { exact: true }).fill('1');
  await page.getByLabel('Output price', { exact: true }).fill('2');
  await page.getByRole('button', { name: 'Save custom price' }).click();
  await expect(page.getByText(/claude-sonnet-4-6 · manual/)).toBeVisible();
}
