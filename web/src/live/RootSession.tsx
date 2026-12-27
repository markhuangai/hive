import { useCallback, useEffect, useRef, useState } from 'react';
import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { RootChat, RootReply } from '../features/tickets/root/RootChat';
import { ScheduleCard, ScheduleEditor } from '../features/tickets/root/ScheduleCard';
import {
  ScheduleDetailsSchema,
  missingManager,
  type Delivery,
  type ScheduleDetails,
  type ScheduleTeam,
} from '../features/tickets/root/schedule';
import { ActivityIdSchema } from '../features/tickets/handoffs';
import { BoardSchema } from '../features/tickets/board';
import { TicketKeySchema, type TicketDetail, WorkProgressSchema } from '../features/tickets/ticket';
import { ReviewControls, StartReview } from '../features/tickets/ReviewControls';
import { WorkspaceLink } from '../features/organization/WorkspaceLink';
import type { Organization } from '../features/organization/reporting';
import type { Route } from '../routing';
import { request, AccessFailure } from './api';
import { readTicket, useReview } from './tickets';
import {
  clearPendingRoot,
  installationId,
  pendingRoot,
  rememberRoot,
  rootCommandKey,
  type RootAction as Action,
  type RootCommand,
} from './rootCommands';
import './rootSession.css';

const schedule = z.object({
  id: z.uuid(),
  turn: z.int(),
  version: z.int(),
  details: ScheduleDetailsSchema,
  state: z.enum(['pending', 'active', 'paused', 'finished', 'cancelled']),
  due: z.int().nullable(),
  runCount: z.int().nonnegative().optional(),
});
const ticket = z.object({
  key: TicketKeySchema,
  turn: z.int(),
  deliveryTurn: z.int().nullable(),
  title: z.string(),
  status: z.enum(['todo', 'in-progress', 'in-review', 'waiting', 'done']),
  assignee: z.string(),
  reviewer: z.string().nullable(),
  outcome: z.string().nullable(),
  reason: z.string().nullable(),
  progress: WorkProgressSchema.nullable(),
  schedule: z.uuid().nullable(),
  revision: z.string().nullable(),
  reviewAttemptId: ActivityIdSchema.nullable(),
});
const message = z.object({ turn: z.int(), body: z.string() });
const snapshot = z.object({
  installationId,
  hasEarlier: z.boolean().default(false),
  messages: z.array(
    z.discriminatedUnion('role', [
      message.extend({ role: z.enum(['user', 'assistant', 'pending']) }),
      message.extend({
        role: z.literal('error'),
        failureId: z.uuid(),
        retryFor: z
          .object({ kind: z.enum(['review', 'clarification']), ticketKey: TicketKeySchema })
          .optional(),
        trace: z
          .object({ operationId: z.uuid(), status: z.int().nullable(), durationMs: z.int() })
          .nullish(),
      }),
    ]),
  ),
  automatic: z.boolean(),
  schedules: z.array(schedule),
  scheduleTeams: z.array(BoardSchema.pick({ ownerAgentId: true, teamName: true, prefix: true })),
  invalidSchedules: z.array(z.string()).default([]),
  tickets: z.array(ticket),
  runs: z.array(
    z.object({
      schedule: z.uuid(),
      due: z.int(),
      outcome: z.string(),
      reason: z.string().nullable(),
      ticketKey: TicketKeySchema.nullable(),
    }),
  ),
});
type Snapshot = z.infer<typeof snapshot>;
type Schedule = z.infer<typeof schedule>;
type Ticket = z.infer<typeof ticket>;
type Save = (input: Action) => Promise<void>;
type Props = {
  ownerId: string;
  page: 'chat' | 'schedules' | 'settings';
  organization: Organization;
  navigate: (route: Route) => void;
};

function time(seconds: number, zone: string) {
  const format = (timeZone: string) =>
    new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone,
    }).format(seconds * 1000);
  try {
    return format(zone);
  } catch {
    return format('UTC') + ' UTC';
  }
}
async function fetchDates(details: ScheduleDetails) {
  const { dates } = await request(
    '/api/root/preview',
    z.object({ dates: z.array(z.int()) }),
    details,
  );
  return dates.map((at) => time(at, details.zone));
}
const labels = {
  pending: 'Preview',
  active: 'Active',
  paused: 'Paused',
  finished: 'Completed',
  cancelled: 'Cancelled',
};

function groupBy<K, T>(values: T[], key: (value: T) => K) {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const id = key(value);
    const group = groups.get(id);
    if (group) group.push(value);
    else groups.set(id, [value]);
  }
  return groups;
}

function uniqueBy<T>(values: T[], key: (value: T) => string | number) {
  return Array.from(new Map(values.map((value) => [key(value), value])).values());
}

// Refresh only unsettled turns outside the live page. A retried review can
// disappear briefly while running, then return a summary or close quietly.
type Conversation = Snapshot & { watch?: number[]; closing?: number[] };
function combine(earlier: Conversation, latest: Conversation): Conversation {
  if (earlier.installationId !== latest.installationId) return latest;
  const first = latest.messages[0]?.turn;
  if (first === undefined) return latest;
  const previous = earlier.messages.filter((m) => m.turn < first);
  const watch = new Set(latest.watch);
  for (const m of previous) {
    if (m.role === 'pending' || m.role === 'error') watch.add(m.turn);
  }
  // A quiet completion has no new reply. Fetch its original card once it
  // leaves the open list, retrying until that history page arrives.
  const present = new Set(previous.map((m) => m.turn));
  const current = new Set(latest.tickets.map((t) => t.key));
  const closing = new Set([...(earlier.closing ?? []), ...(latest.closing ?? [])]);
  for (const t of earlier.tickets) {
    if (!t.schedule && t.status !== 'done' && present.has(t.turn) && !current.has(t.key))
      closing.add(t.turn);
  }
  // A retry hides the old review error while Root works. Keep its turn
  // until history loads successfully, even if the ticket has since closed.
  if (earlier.tickets.some((t) => t.status === 'in-review' || t.status === 'waiting')) {
    for (const turn of earlier.watch ?? []) {
      if (turn < first && !present.has(turn)) closing.add(turn);
    }
  }
  for (const turn of closing) watch.add(turn);
  return {
    ...latest,
    watch: Array.from(watch),
    closing: Array.from(closing),
    hasEarlier: earlier.hasEarlier,
    messages: [...previous, ...latest.messages],
    tickets: uniqueBy(
      [...earlier.tickets.filter((t) => t.status === 'done'), ...latest.tickets],
      (t) => t.key,
    ),
  };
}

function refreshConversation(previous: Conversation | undefined, next: Snapshot) {
  // A suspended tab can miss more than a page. Start at the last contiguous
  // window and let the owner page back through the gap.
  const first = next.messages[0]?.turn;
  if (!previous?.watch || !next.hasEarlier || !previous.messages.some((m) => m.turn === first))
    return next;
  return combine(previous, next);
}

function readEarlier(before: number) {
  return request('/api/root?before=' + String(before), snapshot);
}

function useEarlierReplies(
  watch: number[] | undefined,
  setData: React.Dispatch<React.SetStateAction<Conversation | undefined>>,
) {
  useEffect(() => {
    if (!watch?.length) return;
    let current = true;
    // Each range of 64 consecutive IDs fits within one history page.
    const groups = groupBy(watch, (turn) => Math.floor(turn / 64));
    for (const turns of groups.values()) {
      const ids = new Set(turns);
      void readEarlier(Math.max(...turns) + 1)
        .then((page) => {
          if (!current) return;
          setData((view) => {
            if (view?.watch !== watch || view.installationId !== page.installationId) return view;
            const messages = view.messages.filter((m) => !ids.has(m.turn));
            messages.push(...page.messages.filter((m) => ids.has(m.turn)));
            return {
              ...view,
              closing: (view.closing ?? []).filter((turn) => !ids.has(turn)),
              messages: messages.sort((a, b) => a.turn - b.turn),
              tickets: uniqueBy(
                [...page.tickets.filter((t) => t.status === 'done'), ...view.tickets],
                (t) => t.key,
              ),
            };
          });
        })
        .catch(() => {
          /* Retry on the next successful live refresh. */
        });
    }
    return () => {
      current = false;
    };
  }, [watch, setData]);
}

function LoadEarlier({ label, load }: { label: string; load: () => Promise<void> }) {
  const [state, setState] = useState<'ready' | 'loading' | 'failed'>('ready');
  async function fetchPage() {
    setState('loading');
    try {
      await load();
      setState('ready');
    } catch {
      setState('failed');
    }
  }
  return (
    <div>
      <button className="btn-quiet" disabled={state === 'loading'} onClick={() => void fetchPage()}>
        {label}
      </button>
      {state === 'failed' && <p role="alert">Could not load history. Try again.</p>}
    </div>
  );
}

async function readRuns(id: string, before?: number) {
  const query = new URLSearchParams({ schedule: id });
  if (before !== undefined) query.set('before', String(before));
  const page = await request(
    '/api/root/runs?' + query.toString(),
    z.object({ runs: snapshot.shape.runs }),
  );
  return page.runs;
}

function RunHistory({
  item,
  runs,
  navigate,
}: {
  item: Schedule;
  runs: Snapshot['runs'];
  navigate: Props['navigate'];
}) {
  const [open, setOpen] = useState(false);
  const [older, setOlder] = useState<{ count: number; rows: Snapshot['runs'] }>();
  const { details } = item;
  const count = item.runCount ?? runs.length;
  const newest = older?.rows[0]?.due;
  const contiguous =
    older &&
    newest !== undefined &&
    count - older.count === runs.filter((r) => r.due > newest).length;
  const history = open
    ? uniqueBy([...(contiguous ? older.rows : []), ...runs], (r) => r.due).sort(
        (a, b) => b.due - a.due,
      )
    : [];
  async function earlier() {
    const rows = await readRuns(item.id, history.at(-1)?.due);
    setOlder({ count, rows: [...history, ...rows] });
  }
  // History is newest first. Refresh the oldest unsettled row first in
  // case a new run started while the previous one closed off the live page.
  const pending = history.findLast((r) => ['queued', 'working', 'approval'].includes(r.outcome));
  const due = pending?.due;
  useEffect(() => {
    if (due === undefined || runs.some((r) => r.due === due)) return;
    let current = true;
    void readRuns(item.id, due + 1)
      .then((rows) => {
        const updated = rows.find((r) => r.due === due);
        if (current && updated) {
          setOlder(
            (page) =>
              page && { ...page, rows: page.rows.map((r) => (r.due === due ? updated : r)) },
          );
        }
      })
      .catch(() => {
        /* Retry on the next successful live refresh. */
      });
    return () => {
      current = false;
    };
  }, [due, item.id, runs]);
  return (
    <details
      className="root-runs"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
      }}
    >
      <summary>Run history ({count})</summary>
      {open && count === 0 && <p>No runs yet.</p>}
      {history.map((run) => (
        <article key={run.due}>
          <strong>{time(run.due, details.zone)}</strong> · {run.outcome}
          {run.ticketKey && (
            <>
              {' '}
              ·{' '}
              <WorkspaceLink
                to={{ kind: 'ticket', workspace: 'owner', ticketKey: run.ticketKey }}
                navigate={navigate}
              >
                {run.ticketKey}
              </WorkspaceLink>
            </>
          )}
          {run.reason && <p>{run.reason}</p>}
        </article>
      ))}
      {open && count > history.length && <LoadEarlier label="Load earlier runs" load={earlier} />}
    </details>
  );
}

function SchedulePanel({
  item,
  save,
  busy,
  editing,
  edit,
  teams,
  runs,
  failure,
  navigate,
}: {
  item: Schedule;
  save: Save;
  busy: boolean;
  editing: Schedule | null;
  edit: (schedule: Schedule | null) => void;
  teams: ScheduleTeam[];
  runs: Snapshot['runs'];
  failure: React.ReactNode;
  navigate: Props['navigate'];
}) {
  const [choice, select] = useState<{ version: number; value: Delivery }>();
  const delivery = choice?.version === item.version ? choice.value : item.details.delivery;
  const { id, state, version, details } = item;
  const target = { kind: 'schedule', id, version } as const;
  const pending = state === 'pending';
  const expired = pending && item.due === null;
  const unavailable = missingManager(details, teams);
  const editable = state !== 'finished' && state !== 'cancelled';
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (editing) dialog.current?.showModal();
  }, [editing]);
  return (
    <>
      <ScheduleCard
        teams={teams}
        details={{ ...details, delivery: pending ? delivery : details.delivery }}
        status={labels[state]}
        next={item.due ? time(item.due, details.zone) : undefined}
        {...(pending
          ? {
              onDelivery: (value: Delivery) => {
                select({ version, value });
              },
            }
          : {})}
      >
        {expired && <p role="status">Edit the schedule to choose a future time.</p>}
        {pending ? (
          <button
            className="primary"
            disabled={busy || unavailable || expired}
            onClick={() => void save({ ...target, action: 'confirm', delivery })}
          >
            Confirm schedule
          </button>
        ) : (
          editable && (
            <button
              disabled={busy || (state === 'paused' && unavailable)}
              onClick={() =>
                void save({ ...target, action: state === 'paused' ? 'resume' : 'pause' })
              }
            >
              {state === 'paused' ? 'Resume' : 'Pause'}
            </button>
          )
        )}
        {editable && (
          <button
            className="btn-quiet"
            disabled={busy}
            onClick={() => {
              edit({ ...item, details: { ...details, delivery } });
            }}
          >
            Edit
          </button>
        )}
        {pending && (
          <button
            className="btn-quiet"
            disabled={busy}
            onClick={() => void save({ ...target, action: 'cancel' })}
          >
            Cancel
          </button>
        )}
        {(!pending || (item.runCount ?? runs.length) > 0) && (
          <RunHistory item={item} runs={runs} navigate={navigate} />
        )}
      </ScheduleCard>
      {editable && editing && (
        <dialog
          className="root-editor"
          ref={dialog}
          aria-label="Edit schedule"
          onCancel={() => {
            edit(null);
          }}
        >
          <h2>Edit schedule</h2>
          {failure}
          <ScheduleEditor
            initial={editing.details}
            busy={busy}
            teams={teams}
            fetchDates={fetchDates}
            onCancel={() => {
              edit(null);
            }}
            onSave={(changes) =>
              void save({
                ...target,
                version: editing.version,
                action: 'edit',
                details: changes,
              })
            }
          />
        </dialog>
      )}
    </>
  );
}

function Approval({
  item,
  organization,
  refresh,
}: {
  item: Ticket;
  organization: Organization;
  refresh: () => void;
}) {
  const [detail, setDetail] = useState<TicketDetail | null>(null);
  const [failed, fail] = useState(false);
  const retry = useRef<(() => void) | null>(null);
  const review = useReview(organization.companyId, item.key, (saved) => {
    if (saved) setDetail(saved);
    refresh();
  });
  useEffect(() => {
    let current = true;
    function load() {
      retry.current = null;
      void readTicket(item.key)
        .then((value) => {
          if (!current) return;
          setDetail(value);
          fail(false);
        })
        .catch(() => {
          if (!current) return;
          fail(true);
          retry.current = load;
        });
    }
    load();
    return () => {
      current = false;
      retry.current = null;
    };
  }, [item.key, item.reviewAttemptId]);
  // A successful conversation refresh supplies a new item. Only retry a
  // failed read, leaving slow requests and loaded submissions alone.
  useEffect(() => {
    retry.current?.();
  }, [item]);
  if (
    !detail ||
    detail.ticket.state.status !== 'in-review' ||
    detail.ticket.state.revisionId !== item.revision
  )
    return <p>{failed ? 'Open the ticket to review this result.' : 'Loading the submission…'}</p>;
  const props = {
    ticket: detail.ticket,
    activeActor: { kind: 'owner' } as const,
    reviewBusy: review.busy,
  };
  return (
    <>
      <ReviewControls
        {...props}
        organization={organization}
        idPrefix={'root-' + item.key}
        revisions={detail.revisions ?? []}
        startAction={<StartReview {...props} onStartReview={review.save} />}
        onDecideReview={review.save}
      />
      {review.error && <p role="alert">{review.error}</p>}
      {review.pending && (
        <button onClick={() => void review.save(review.pending)}>Retry unconfirmed review</button>
      )}
    </>
  );
}

const stages = {
  todo: 'Queued',
  'in-progress': 'Working',
  waiting: 'Waiting',
  'in-review': 'In review',
  done: 'Done',
};

function reasoning(code: string) {
  switch (code) {
    case 'unconfigured':
    case 'automation-off':
      return 'Choose a provider and enable a model on Root’s agent profile, then retry.';
    case 'stale-revision':
      return 'Hive changed while Root was working. Check the latest details and try again.';
    case 'past-occurrence':
      return 'Edit the schedule to choose a future time.';
    case 'paused':
      return 'Hive is paused for recovery.';
    case 'operation-before-restore':
      return 'Hive accepted this request before the restore. Check the original installation before sending a new request.';
    case 'installation-changed':
      return 'This request came from a different installation. Review the restored conversation before trying again.';
    default:
      return 'Root could not finish this request (' + code + ').';
  }
}

export function RootSession({ ownerId, page, organization, navigate }: Props) {
  const storageKey = rootCommandKey(ownerId, organization.companyId);
  const [data, setData] = useState<Conversation>();
  useEarlierReplies(data?.watch, setData);
  function update(next: Snapshot) {
    setData((previous) => refreshConversation(previous, next));
  }
  async function loadEarlier() {
    const first = data?.messages[0]?.turn;
    if (first === undefined || !data) return;
    const page = await readEarlier(first);
    setData((latest) => {
      if (!latest || !data.messages.some((m) => m.turn === latest.messages[0]?.turn)) return latest;
      return combine(page, combine(data, latest));
    });
  }
  const [draft, setDraft] = useState('');
  const [failure, setFailure] = useState('');
  const [unsettled, retry] = useState(() => pendingRoot(storageKey));
  const [saving, setSaving] = useState<Action | null>(null);
  const [editing, edit] = useState<(Schedule & { installationId: string }) | null>(null);
  const [offline, setOffline] = useState(false);
  const requests = useRef({ reading: false, writing: false, generation: 0 });
  const refresh = useCallback(() => {
    const state = requests.current;
    if (state.writing || state.reading) return;
    const generation = state.generation;
    state.reading = true;
    void request('/api/root', snapshot)
      .then((next) => {
        if (state.generation === generation) {
          update(next);
          setOffline(false);
        }
      })
      .catch(() => {
        if (state.generation === generation) setOffline(true);
      })
      .finally(() => {
        if (state.generation === generation) state.reading = false;
      });
  }, []);
  useEffect(() => {
    const state = requests.current;
    refresh();
    const timer = window.setInterval(refresh, 1500);
    window.addEventListener('hive:reconnected', refresh);
    return () => {
      state.generation++;
      state.reading = false;
      window.clearInterval(timer);
      window.removeEventListener('hive:reconnected', refresh);
    };
  }, [refresh]);
  async function send(pending: RootCommand) {
    const { input: command, operationId } = pending;
    const state = requests.current;
    if (state.writing || (unsettled && operationId !== unsettled.operationId)) return;
    state.writing = true;
    state.reading = false;
    state.generation++;
    setSaving(command);
    try {
      rememberRoot(storageKey, pending);
      const next = await request('/api/root', snapshot, {
        ...command,
        operationId,
        installationId: pending.installationId,
      });
      clearPendingRoot(storageKey, operationId);
      update(next);
      setFailure('');
      setOffline(false);
      retry(null);
      // The original save and a retry of its receipt settle the same edit.
      if (command.kind === 'schedule' && command.action === 'edit') {
        edit((current) =>
          current?.id === command.id && current.version === command.version ? null : current,
        );
      }
    } catch (error) {
      const code = error instanceof AccessFailure ? error.code : 'connection-failed';
      const expired = code === 'unauthenticated';
      const uncertain = expired || (error instanceof AccessFailure && error.unconfirmed);
      if (!uncertain) clearPendingRoot(storageKey, operationId);
      retry(uncertain ? pending : null);
      if (!uncertain && code !== 'operation-before-restore' && command.kind === 'message')
        setDraft((value) => value || command.body);
      setFailure(
        expired
          ? 'Sign in again to retry the original request. Reload this page to sign in.'
          : uncertain
            ? ''
            : command.kind === 'retry' && code === 'stale-revision'
              ? 'This retry no longer matches a failed request. Check the conversation before trying again.'
              : reasoning(code),
      );
    } finally {
      state.writing = false;
      setSaving(null);
    }
  }
  const busy = Boolean(saving || unsettled);
  const problem =
    failure ||
    (unsettled
      ? 'Hive could not confirm this change. Retry to check the same request.'
      : offline
        ? 'Hive could not refresh your conversation. Reconnect to try again.'
        : data?.invalidSchedules.length
          ? 'A stored schedule is invalid. Check run history and restore a valid backup if needed.'
          : '');
  const error = problem && (
    <p role="alert" className="failure">
      {problem}{' '}
      {unsettled && (
        <button disabled={Boolean(saving)} onClick={() => void send(unsettled)}>
          Retry
        </button>
      )}
    </p>
  );
  if (!data) return error || <p role="status">Loading Root…</p>;
  const save: Save = (input) =>
    send({ input, operationId: randomUUID(), installationId: data.installationId });
  if (page === 'settings')
    return (
      <section className="root-preference">
        <h2>Scheduled tasks</h2>
        {error}
        <label>
          <input
            type="checkbox"
            checked={saving?.kind === 'preference' ? saving.automatic : data.automatic}
            disabled={busy}
            onChange={(event) => void save({ kind: 'preference', automatic: event.target.checked })}
          />
          Automatically activate clear schedules from chat
        </label>
        <p>
          When off, Root shows a preview and waits for you to confirm. Unclear timing always needs
          clarification.
        </p>
      </section>
    );
  const boards = data.scheduleTeams;
  const teams = boards.map(({ teamName, ownerAgentId, prefix }) => ({
    managerId: ownerAgentId,
    name: teamName,
    label: boards.some(
      (b) => b.ownerAgentId !== ownerAgentId && b.teamName.toLowerCase() === teamName.toLowerCase(),
    )
      ? teamName + ' (' + prefix + ')'
      : teamName,
  }));
  const runs = groupBy(data.runs, (r) => r.schedule);
  const panel = (s: Schedule) => (
    <SchedulePanel
      key={data.installationId + s.id}
      item={s}
      save={save}
      busy={busy}
      editing={
        editing?.id === s.id && editing.installationId === data.installationId ? editing : null
      }
      edit={(item) => {
        edit(item && { ...item, installationId: data.installationId });
      }}
      teams={teams}
      runs={runs.get(s.id) ?? []}
      failure={error}
      navigate={navigate}
    />
  );
  if (page === 'schedules')
    return (
      <div className="rc-column root-schedules">
        <h1>Schedules</h1>
        {error}
        {data.schedules.length === 0 && (
          <p>Ask Root in chat to schedule a task. Its timing and run history will appear here.</p>
        )}
        {data.schedules.map(panel)}
      </div>
    );
  const schedulesByTurn = groupBy(data.schedules, (s) => s.turn);
  const scheduleTurns = new Map(data.schedules.map((s) => [s.id, s.turn]));
  const visible = new Set(data.messages.map((m) => m.turn));
  const ticketsByTurn = groupBy(
    data.tickets.filter((t) => !t.schedule || t.status !== 'done' || t.deliveryTurn !== null),
    (t) => t.deliveryTurn ?? (t.schedule ? scheduleTurns.get(t.schedule) : t.turn),
  );
  const ticketPanel = (item: Ticket) => (
    <section className="rc-panel" key={item.key}>
      <div className="rc-panel-title">
        <h3>{item.title}</h3>
        <span className="rc-badge">{stages[item.status]}</span>
      </div>
      <p>
        <WorkspaceLink
          to={{ kind: 'ticket', workspace: 'owner', ticketKey: item.key }}
          navigate={navigate}
        >
          {item.key}
        </WorkspaceLink>{' '}
        · {item.reviewer ? 'Review by ' + item.reviewer : item.assignee}
      </p>
      {item.progress && item.status !== 'done' && (
        <p>
          {item.progress.completed} · Next — {item.progress.next}
        </p>
      )}
      {item.outcome === 'dismissed' && item.reason && <p>{item.reason}</p>}
      {item.outcome === 'approval' && (
        <Approval key={item.revision} item={item} organization={organization} refresh={refresh} />
      )}
    </section>
  );
  const last = data.messages.at(-1);
  return (
    <>
      {error}
      <RootChat
        draft={draft}
        busy={busy}
        onDraft={setDraft}
        onSend={(body) =>
          void save({
            kind: 'message',
            body,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          })
        }
        count={
          last
            ? last.turn * 2 + Number(last.role !== 'pending')
            : data.schedules.length + data.tickets.length
        }
        examples={{
          calendar: [
            'Check website traffic every Monday',
            'Every Monday at 9 AM, compare website traffic with last week. If traffic drops, send me a summary. Otherwise, close quietly.',
          ],
          ticket: [
            'Ask a team to prepare a report',
            'Ask the right team to review overdue invoices and send me a report.',
          ],
          chat: ['How do reviews work?', 'How do reviews work?'],
        }}
      >
        {data.hasEarlier && <LoadEarlier label="Load earlier messages" load={loadEarlier} />}
        {data.schedules.filter((s) => s.state === 'pending' && !visible.has(s.turn)).map(panel)}
        {Array.from(ticketsByTurn, ([turn, items]) =>
          turn !== undefined && visible.has(turn)
            ? null
            : items.filter((item) => item.status !== 'done').map(ticketPanel),
        )}
        {data.messages.map((message) => {
          const key = String(message.turn) + message.role;
          if (message.role === 'user')
            return (
              <article className="rc-owner" key={key} aria-label="You">
                {message.body}
              </article>
            );
          return (
            <RootReply key={key}>
              {message.role === 'pending' ? (
                <p role="status">Working…</p>
              ) : message.role === 'error' ? (
                <p role="alert">
                  {reasoning(message.body)}{' '}
                  {message.trace && (
                    <small>
                      Reference {message.trace.operationId} ·{' '}
                      {message.trace.status ? 'HTTP ' + String(message.trace.status) + ' · ' : ''}
                      {message.trace.durationMs} ms{' '}
                    </small>
                  )}
                  <button
                    disabled={busy}
                    onClick={() =>
                      void save({ kind: 'retry', turn: message.turn, failureId: message.failureId })
                    }
                  >
                    {message.retryFor
                      ? `Retry ${message.retryFor.kind} for ${message.retryFor.ticketKey}`
                      : 'Retry'}
                  </button>
                </p>
              ) : (
                <p>{message.body}</p>
              )}
              {schedulesByTurn.get(message.turn)?.map(panel)}
              {ticketsByTurn.get(message.turn)?.map(ticketPanel)}
            </RootReply>
          );
        })}
      </RootChat>
    </>
  );
}
