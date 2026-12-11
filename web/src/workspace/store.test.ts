import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveTicketPrefix } from '../features/tickets/board';
import { openHiveDatabase } from './database';
import { createDiagnosticLog, type DiagnosticExport } from './diagnostics';
import { openWorkspaceStore, type WorkspaceStore } from './store';

const opened: WorkspaceStore[] = [];

async function open(kind: 'owner' | 'sample' = 'owner'): Promise<WorkspaceStore> {
  const result = await openWorkspaceStore(kind);
  if (result.status !== 'opened') {
    throw new Error(`open failed: ${result.failure.errorType}`);
  }
  opened.push(result.store);
  return result.store;
}

async function diagnosticsOf(store: WorkspaceStore): Promise<DiagnosticExport> {
  const result = await store.exportDiagnostics();
  if (result.status !== 'exported') {
    throw new Error(`export failed: ${result.failure.errorType}`);
  }
  return result.diagnostics;
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const store of opened.splice(0)) {
    store.close();
  }
  vi.restoreAllMocks();
});

describe('setUp', () => {
  it('rejects missing names without writing records', async () => {
    const store = await open();

    const result = await store.setUp({ companyName: '  ', rootManagerName: '' });

    expect(result).toEqual({
      status: 'rejected',
      fields: ['companyName', 'rootManagerName'],
    });
    expect(await store.reopen()).toEqual({ status: 'setup-required' });
    const diagnostics = await diagnosticsOf(store);
    expect(diagnostics.events.find((event) => event.outcome === 'rejected')).toMatchObject({
      level: 'warn',
      event: 'workspace.setup',
      outcome: 'rejected',
      reason: 'company-name-missing,root-manager-name-missing',
    });
  });

  it('creates the company, root agent, board and prefix, then reopens the same IDs', async () => {
    const store = await open();

    const created = await store.setUp({
      companyName: ' Acme Robotics ',
      rootManagerName: 'Dana Ruiz',
    });

    expect(created.status).toBe('created');
    if (created.status !== 'created') return;
    const { company, rootAgent, board } = created.workspace;
    expect(company.name).toBe('Acme Robotics');
    expect(rootAgent).toMatchObject({ companyId: company.id, name: 'Dana Ruiz', managerId: null });
    expect(board).toMatchObject({
      companyId: company.id,
      ownerAgentId: rootAgent.id,
      prefix: 'AR',
    });

    store.close();
    const reopenedStore = await open();
    expect(await reopenedStore.reopen()).toEqual({
      status: 'reopened',
      workspace: created.workspace,
    });
  });

  it('returns the existing workspace when setup is retried', async () => {
    const store = await open();
    const first = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });
    const retry = await store.setUp({ companyName: 'Other', rootManagerName: 'Lee' });

    expect(first.status).toBe('created');
    expect(retry.status).toBe('existing');
    if (first.status !== 'created' || retry.status !== 'existing') return;
    expect(retry.workspace).toEqual(first.workspace);
  });

  it('lets exactly one of two concurrent connections create the workspace', async () => {
    const [left, right] = await Promise.all([open(), open()]);

    const results = await Promise.all([
      left.setUp({ companyName: 'Acme', rootManagerName: 'Dana' }),
      right.setUp({ companyName: 'Beacon', rootManagerName: 'Lee' }),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual(['created', 'existing']);
    const [a, b] = results;
    if (a.status === 'rejected' || a.status === 'failed') throw new Error('unexpected');
    if (b.status === 'rejected' || b.status === 'failed') throw new Error('unexpected');
    expect(a.workspace).toEqual(b.workspace);

    const events = (await diagnosticsOf(left)).events.filter(
      (event) => event.event === 'workspace.setup',
    );
    expect(events.map((event) => [event.level, event.outcome]).sort()).toEqual([
      ['info', 'created'],
      ['warn', 'existing'],
    ]);
  });

  it('reports a closed database as a typed storage failure and logs it to the console', async () => {
    const store = await open();
    store.close();

    const result = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });

    expect(result).toEqual({
      status: 'failed',
      failure: { operation: 'setup', errorType: 'InvalidStateError' },
    });
    const fallback = vi
      .mocked(console.error)
      .mock.calls.find(([message]) => message === 'Hive could not record a diagnostic event');
    expect(fallback?.[1]).toContain('"attemptedOperation":"setup"');
    expect(fallback?.[1]).toContain('"errorType":"InvalidStateError"');
    expect(fallback?.[1]).not.toContain('Acme');
  });
});

describe('workspaces', () => {
  it('keeps owner and sample records in separate databases', async () => {
    const owner = await open('owner');
    const sample = await open('sample');

    await sample.setUp({ companyName: 'Northstar Studio', rootManagerName: 'Mira Chen' });

    expect(await owner.reopen()).toEqual({ status: 'setup-required' });
    const sampleDiagnostics = await diagnosticsOf(sample);
    expect(sampleDiagnostics.workspaceKind).toBe('sample');
    expect((await diagnosticsOf(owner)).events.map((event) => event.outcome)).toEqual([
      'setup-required',
    ]);
  });

  it('reports invalid stored records instead of using them', async () => {
    const store = await open();
    const created = await store.setUp({ companyName: 'Acme', rootManagerName: 'Dana' });
    if (created.status !== 'created') throw new Error('setup failed');
    store.close();

    const db = await openHiveDatabase('owner', () => undefined);
    await db.put('companies', { ...created.workspace.company, name: '' });
    db.close();

    const reopened = await open();
    expect(await reopened.reopen()).toEqual({
      status: 'failed',
      failure: { operation: 'reopen', errorType: 'InvalidStoredData' },
    });
  });
});

describe('diagnostic log', () => {
  it('keeps a bounded history and reports the first retained event and dropped count', async () => {
    const db = await openHiveDatabase('owner', () => undefined);
    const log = createDiagnosticLog('owner', db, 3);

    for (let index = 0; index < 5; index += 1) {
      await log.record({
        level: 'info',
        event: 'workspace.reopen',
        operationId: `op-${String(index)}`,
        outcome: 'setup-required',
      });
    }

    const exported = await log.exportAll();
    db.close();
    expect(exported).toMatchObject({
      capacity: 3,
      retainedCount: 3,
      droppedCount: 2,
      firstRetainedSequence: 3,
    });
    expect(exported.events.map((event) => event.operationId)).toEqual(['op-2', 'op-3', 'op-4']);
  });
});

describe('deriveTicketPrefix', () => {
  it.each([
    ['Acme Robotics', 'AR'],
    ['Northstar Studio', 'NS'],
    ['Acme', 'ACM'],
    ['Café Nova', 'CN'],
    ['a b c d e', 'ABCD'],
    ['日本', 'HQ'],
  ])('derives %s as %s', (name, prefix) => {
    expect(deriveTicketPrefix(name)).toBe(prefix);
  });
});
