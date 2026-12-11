import { useEffect, useState } from 'react';
import { SetupForm } from './features/organization/SetupForm';
import { RootBoard } from './features/tickets/RootBoard';
import type { WorkspaceKind } from './workspace/database';
import type {
  OpenResult,
  SetupField,
  SetupInput,
  StorageFailure,
  Workspace,
  WorkspaceStore,
} from './workspace/store';

const SAMPLE_SETUP: SetupInput = {
  companyName: 'Northstar Studio',
  rootManagerName: 'Mira Chen',
};

type View =
  | { kind: 'loading' }
  | {
      kind: 'setup';
      store: WorkspaceStore;
      fieldErrors: readonly SetupField[];
      failure: StorageFailure | null;
      saving: boolean;
    }
  | { kind: 'board'; store: WorkspaceStore; workspace: Workspace; notice: string | null }
  | { kind: 'unavailable'; store: WorkspaceStore | null; failure: StorageFailure };

interface AppProps {
  openWorkspace: (kind: WorkspaceKind) => Promise<OpenResult>;
}

const OPERATION_LABELS: Readonly<Record<StorageFailure['operation'], string>> = {
  open: 'opening browser storage',
  setup: 'saving the company',
  reopen: 'reading the saved company',
  export: 'exporting diagnostics',
};

async function enterWorkspace(store: WorkspaceStore): Promise<View> {
  const reopened = await store.reopen();
  if (reopened.status === 'reopened') {
    return { kind: 'board', store, workspace: reopened.workspace, notice: null };
  }
  if (reopened.status === 'failed') {
    return { kind: 'unavailable', store, failure: reopened.failure };
  }
  if (store.kind === 'owner') {
    return { kind: 'setup', store, fieldErrors: [], failure: null, saving: false };
  }
  const seeded = await store.setUp(SAMPLE_SETUP);
  switch (seeded.status) {
    case 'created':
    case 'existing':
      return { kind: 'board', store, workspace: seeded.workspace, notice: null };
    case 'failed':
      return { kind: 'unavailable', store, failure: seeded.failure };
    case 'rejected':
      throw new Error('The built-in sample names were rejected');
  }
}

function downloadJson(fileName: string, value: unknown): void {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}

export function App({ openWorkspace }: AppProps) {
  const [activeKind, setActiveKind] = useState<WorkspaceKind>('owner');
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [closedKinds, setClosedKinds] = useState<ReadonlySet<WorkspaceKind>>(new Set());
  const [exportFailure, setExportFailure] = useState<StorageFailure | null>(null);

  useEffect(() => {
    const effect = new AbortController();
    const isCurrent = () => !effect.signal.aborted;
    let unsubscribe: (() => void) | undefined;
    void (async () => {
      const opened = await openWorkspace(activeKind);
      if (!isCurrent()) return;
      if (opened.status === 'failed') {
        setView({ kind: 'unavailable', store: null, failure: opened.failure });
        return;
      }
      unsubscribe = opened.store.onStorageClosed(() => {
        setClosedKinds((current) => new Set(current).add(activeKind));
      });
      const next = await enterWorkspace(opened.store);
      if (isCurrent()) setView(next);
    })();
    return () => {
      effect.abort();
      unsubscribe?.();
    };
  }, [activeKind, openWorkspace]);

  function switchWorkspace(kind: WorkspaceKind) {
    setExportFailure(null);
    setView({ kind: 'loading' });
    setActiveKind(kind);
  }

  async function submitSetup(store: WorkspaceStore, input: SetupInput) {
    setView({ kind: 'setup', store, fieldErrors: [], failure: null, saving: true });
    const result = await store.setUp(input);
    switch (result.status) {
      case 'created':
        setView({ kind: 'board', store, workspace: result.workspace, notice: null });
        break;
      case 'existing':
        setView({
          kind: 'board',
          store,
          workspace: result.workspace,
          notice: 'A company was already set up in this browser, so Hive opened its board.',
        });
        break;
      case 'rejected':
        setView({ kind: 'setup', store, fieldErrors: result.fields, failure: null, saving: false });
        break;
      case 'failed':
        setView({ kind: 'setup', store, fieldErrors: [], failure: result.failure, saving: false });
        break;
    }
  }

  async function exportDiagnostics(store: WorkspaceStore) {
    const result = await store.exportDiagnostics();
    if (result.status === 'failed') {
      setExportFailure(result.failure);
      return;
    }
    setExportFailure(null);
    const stamp = result.diagnostics.exportedAt.replace(/[:.]/g, '-');
    downloadJson(`hive-diagnostics-${store.kind}-${stamp}.json`, result.diagnostics);
  }

  const store = view.kind === 'loading' ? null : view.store;
  const busy = view.kind === 'setup' && view.saving;

  return (
    <div className="app">
      <header className="topbar">
        <span className="wordmark">Hive</span>
        {activeKind === 'sample' ? (
          <div className="sample-banner">
            <p>
              You are viewing the Northstar Studio sample. Your own records are kept separately.
            </p>
            <button
              type="button"
              onClick={() => {
                switchWorkspace('owner');
              }}
            >
              Leave sample
            </button>
          </div>
        ) : (
          store && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                switchWorkspace('sample');
              }}
            >
              Explore the Northstar Studio sample
            </button>
          )
        )}
        {store && (
          <button
            type="button"
            className="quiet"
            onClick={() => {
              void exportDiagnostics(store);
            }}
          >
            Export diagnostics
          </button>
        )}
      </header>

      {closedKinds.has(activeKind) && (
        <div className="storage-notice" role="status">
          Browser storage was cleared or changed in another tab. Reload this page to continue.
          <button
            type="button"
            onClick={() => {
              window.location.reload();
            }}
          >
            Reload
          </button>
        </div>
      )}

      {exportFailure && (
        <div className="failure" role="alert">
          Hive couldn’t export diagnostics because browser storage reported{' '}
          <code>{exportFailure.errorType}</code>.
        </div>
      )}

      <main>
        {view.kind === 'loading' && <p className="loading">Opening your workspace…</p>}
        {view.kind === 'setup' && (
          <SetupForm
            fieldErrors={view.fieldErrors}
            failure={view.failure}
            saving={view.saving}
            onSubmit={(input) => {
              void submitSetup(view.store, input);
            }}
          />
        )}
        {view.kind === 'board' && <RootBoard workspace={view.workspace} notice={view.notice} />}
        {view.kind === 'unavailable' && (
          <section className="unavailable" role="alert">
            <h1>Hive can’t use browser storage</h1>
            <p>
              The browser reported <code>{view.failure.errorType}</code> while{' '}
              {OPERATION_LABELS[view.failure.operation]}. Your records stay in this browser until
              its site data is cleared. Reload to try again.
            </p>
            <button
              type="button"
              onClick={() => {
                window.location.reload();
              }}
            >
              Reload
            </button>
          </section>
        )}
      </main>
    </div>
  );
}
