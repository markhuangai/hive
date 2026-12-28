import { useContext, useCallback, useEffect, useRef, useState } from 'react';
import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { LatestWrite } from './controls';
import { Confirmation } from './ControlFeedback';
import { SettingsPanel } from '../features/organization/SettingsPanel';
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
  state: z.enum(['pending', 'active', 'queued', 'paused', 'finished']),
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
  pendingActions: z.array(z.int()).default([]),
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
  queued: 'Queued',
  paused: 'Paused',
  finished: 'Completed',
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

// Refresh only unsettled turns outside the live page.
type Conversation = Snapshot & { watch?: number[]; closing?: number[] };
function combine(earlier: Conversation, latest: Conversation): Conversation {
  if (earlier.installationId !== latest.installationId) return latest;
  const first = latest.messages[0]?.turn;
  if (first === undefined) return latest;
  const previous = earlier.messages.filter((m) => m.turn < first);
  const watch = new Set(latest.watch);
  // A question or review need not have a visible message yet.
  const pending = earlier.pendingActions.filter((turn) => turn < first);
  for (const turn of pending) watch.add(turn);
  for (const m of previous) {
    if (m.role === 'pending' || m.role === 'error') watch.add(m.turn);
  }
  // A quiet completion or owner approval has no new reply. Fetch the
  // visible card again when the ticket leaves the open list.
  const present = new Set(previous.map((m) => m.turn));
  const current = new Set(latest.tickets.map((t) => t.key));
  const closing = new Set([...(earlier.closing ?? []), ...(latest.closing ?? [])]);
  for (const t of earlier.tickets) {
    if (t.status === 'done' || current.has(t.key)) continue;
    if (t.deliveryTurn !== null && present.has(t.deliveryTurn)) closing.add(t.deliveryTurn);
    else if (!t.schedule && present.has(t.turn)) closing.add(t.turn);
  }
  for (const turn of closing) watch.add(turn);
  return {
    ...latest,
    pendingActions: [...pending, ...latest.pendingActions],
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

// A live poll can finish before a history read. Share the outstanding
// request with the current view and allow the next poll to retry failures.
function useHistoryRead<T>() {
  const pending = useRef(new Map<string, Promise<T>>());
  return useCallback((key: string, read: () => Promise<T>) => {
    const requests = pending.current;
    const existing = requests.get(key);
    if (existing) return existing;
    const result = read().finally(() => requests.delete(key));
    requests.set(key, result);
    return result;
  }, []);
}

function useEarlierReplies(
  installation: string | undefined,
  watch: number[] | undefined,
  setData: React.Dispatch<React.SetStateAction<Conversation | undefined>>,
) {
  const read = useHistoryRead<Snapshot>();
  useEffect(() => {
    if (!installation || !watch?.length) return;
    let current = true;
    // Each range of 64 consecutive IDs fits within one history page.
    const groups = groupBy(watch, (turn) => Math.floor(turn / 64));
    for (const turns of groups.values()) {
      const ids = new Set(turns);
      const before = Math.max(...turns) + 1;
      void read(installation + ':' + String(before), () => readEarlier(before))
        .then((page) => {
          if (!current) return;
          setData((view) => {
            if (view?.watch !== watch || view.installationId !== page.installationId) return view;
            const messages = view.messages.filter((m) => !ids.has(m.turn));
            messages.push(...page.messages.filter((m) => ids.has(m.turn)));
            // The read may have started before another ticket closed. Only
            // retire a closing turn once we have the completed card.
            const done = page.tickets.filter((t) => t.status === 'done');
            const settled = new Set(done.flatMap((t) => [t.turn, t.deliveryTurn]));
            return {
              ...view,
              pendingActions: view.pendingActions.filter(
                (turn) => !ids.has(turn) || page.pendingActions.includes(turn),
              ),
              closing: (view.closing ?? []).filter((turn) => !settled.has(turn)),
              messages: messages.sort((a, b) => a.turn - b.turn),
              tickets: uniqueBy([...done, ...view.tickets], (t) => t.key),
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
  }, [installation, watch, setData, read]);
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
  const read = useHistoryRead<Snapshot['runs']>();
  useEffect(() => {
    if (due === undefined || runs.some((r) => r.due === due)) return;
    let current = true;
    void read(item.id + ':' + String(due), () => readRuns(item.id, due + 1))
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
  }, [due, item.id, runs, read]);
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

function showEditor(dialog: HTMLDialogElement | null) {
  dialog?.showModal();
}

function canEdit(item: Schedule) {
  return item.state !== 'finished';
}

function SchedulePanel({
  confirmed,
  item,
  save,
  busy,
  onDelivery,
  edit,
  teams,
  runs,
  navigate,
}: {
  item: Schedule;
  confirmed: boolean;
  save: Save;
  busy: boolean;
  onDelivery: (value: Delivery) => void;
  edit: () => void;
  teams: ScheduleTeam[];
  runs: Snapshot['runs'];
  navigate: Props['navigate'];
}) {
  const { id, state, version, details } = item;
  const target = { kind: 'schedule', id, version } as const;
  const pending = state === 'pending';
  const expired = pending && item.due === null;
  const unavailable = missingManager(details, teams);
  const editable = canEdit(item);
  return (
    <ScheduleCard
      teams={teams}
      details={details}
      status={labels[state]}
      next={item.due ? time(item.due, details.zone) : undefined}
      {...(pending ? { onDelivery, deliveryDisabled: busy } : {})}
    >
      {confirmed && <Confirmation text="Schedule saved." />}
      {expired && <p role="status">Edit the schedule to choose a future time.</p>}
      {pending ? (
        <button
          className="primary"
          disabled={busy || unavailable || expired}
          onClick={() => void save({ ...target, action: 'confirm', delivery: details.delivery })}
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
        <button className="btn-quiet" disabled={busy} onClick={edit}>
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
      {!pending && <RunHistory item={item} runs={runs} navigate={navigate} />}
    </ScheduleCard>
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
    case 'installation-changed':
      return 'This request came from a different installation. Review the restored conversation before trying again.';
    default:
      return 'Root could not finish this request (' + code + ').';
  }
}

export function RootSession({ ownerId, page, organization, navigate }: Props) {
  const storageKey = rootCommandKey(ownerId, organization.companyId);
  const [data, setData] = useState<Conversation>();
  useEarlierReplies(data?.installationId, data?.watch, setData);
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
  const [recovery, setRecovery] = useState(() => pendingRoot(storageKey));
  const latest = useContext(LatestWrite);
  const [scheduleSaved, setScheduleSaved] = useState<{
    id: string;
    version: number;
    operationId: string;
  }>();
  const [preferenceSaved, setPreferenceSaved] = useState<{
    automatic: boolean;
    operationId: string;
  }>();
  const [saving, setSaving] = useState<Action | null>(null);
  const unsettled = saving ? null : recovery?.command;
  // A proposal moves between its original reply and the top of chat as
  // history pages change. Keep the owner's choices and editor above both.
  const [choices, setChoices] = useState<Record<string, Delivery>>({});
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
    if (command.kind === 'schedule') {
      latest?.[1](operationId);
      setScheduleSaved(undefined);
    }
    if (command.kind === 'preference') {
      latest?.[1](operationId);
      setPreferenceSaved(undefined);
    }
    try {
      setRecovery(rememberRoot(storageKey, pending));
      const next = await request('/api/root', snapshot, {
        ...command,
        operationId,
        installationId: pending.installationId,
      });
      clearPendingRoot(storageKey, operationId);
      if (command.kind === 'preference')
        setPreferenceSaved({ automatic: command.automatic, operationId });
      update(next);
      setFailure('');
      setOffline(false);
      setRecovery(null);
      // The original save and a retry of its receipt settle the same edit.
      if (command.kind === 'schedule' && command.action === 'edit') {
        setScheduleSaved({ id: command.id, version: command.version + 1, operationId });
        edit((current) =>
          current?.id === command.id && current.version === command.version ? null : current,
        );
      }
    } catch (error) {
      const code = error instanceof AccessFailure ? error.code : 'connection-failed';
      const expired = code === 'unauthenticated';
      const uncertain = expired || (error instanceof AccessFailure && error.unconfirmed);
      if (!uncertain) {
        clearPendingRoot(storageKey, operationId);
        setRecovery(null);
      }
      if (!uncertain && code !== 'installation-changed' && command.kind === 'message')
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
  const error = (problem || recovery?.temporary) && (
    <p role="alert" className="failure">
      {recovery?.temporary &&
        'Recovery storage unavailable. Keep this tab open until confirmed. Reloading will lose Retry. '}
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
      <>
        {error}
        <SettingsPanel section="scheduled-tasks">
          <section className="root-preference" aria-busy={saving?.kind === 'preference'}>
            <h2>Scheduled tasks</h2>
            <label>
              <input
                type="checkbox"
                checked={saving?.kind === 'preference' ? saving.automatic : data.automatic}
                disabled={busy}
                onChange={(event) =>
                  void save({ kind: 'preference', automatic: event.target.checked })
                }
              />
              Automatically activate clear schedules from chat
            </label>
            {preferenceSaved &&
              preferenceSaved.automatic === data.automatic &&
              (!latest || latest[0] === preferenceSaved.operationId) && (
                <Confirmation text="Schedule preference saved." />
              )}
            <p>
              When off, Root shows a preview and waits for you to confirm. Unclear timing always
              needs clarification.
            </p>
          </section>
        </SettingsPanel>
      </>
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
  const command = recovery?.command;
  const confirming =
    command?.installationId === data.installationId &&
    command.input.kind === 'schedule' &&
    command.input.action === 'confirm'
      ? command.input
      : null;
  const panel = (s: Schedule) => {
    const key = data.installationId + ':' + s.id;
    const revision = key + ':' + String(s.version);
    const delivery =
      confirming?.id === s.id && confirming.version === s.version
        ? confirming.delivery
        : choices[revision];
    const item =
      s.state === 'pending' && delivery ? { ...s, details: { ...s.details, delivery } } : s;
    return (
      <SchedulePanel
        confirmed={
          scheduleSaved?.id === s.id &&
          scheduleSaved.version === s.version &&
          (!latest || latest[0] === scheduleSaved.operationId)
        }
        key={key}
        item={item}
        save={save}
        busy={busy}
        onDelivery={(value) => {
          setChoices((current) => ({ ...current, [revision]: value }));
        }}
        edit={() => {
          edit({ ...item, installationId: data.installationId });
        }}
        teams={teams}
        runs={runs.get(s.id) ?? []}
        navigate={navigate}
      />
    );
  };
  function closeEditor() {
    edit(null);
  }
  const editor = editing?.installationId === data.installationId &&
    data.schedules.some((s) => s.id === editing.id && canEdit(s)) && (
      <dialog
        className="root-editor"
        ref={showEditor}
        aria-label="Edit schedule"
        onCancel={closeEditor}
      >
        <h2>Edit schedule</h2>
        {error}
        <ScheduleEditor
          initial={editing.details}
          busy={busy}
          teams={teams}
          fetchDates={fetchDates}
          onCancel={closeEditor}
          onSave={(details) =>
            void save({
              kind: 'schedule',
              id: editing.id,
              version: editing.version,
              action: 'edit',
              details,
            })
          }
        />
      </dialog>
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
        {editor}
      </div>
    );
  const schedulesByTurn = groupBy(data.schedules, (s) => s.turn);
  const scheduleTurns = new Map(data.schedules.map((s) => [s.id, s.turn]));
  const visible = new Set(data.messages.map((m) => m.turn));
  const ticketsByTurn = groupBy(
    data.tickets.filter((t) => !t.schedule || t.status !== 'done' || t.deliveryTurn !== null),
    (t) => t.deliveryTurn ?? (t.schedule ? scheduleTurns.get(t.schedule) : undefined) ?? t.turn,
  );
  // Keep cards under the same keyed reply while the history window moves.
  // Loading its text must not remount a review with unsent feedback.
  const earlierCards = new Set<number>();
  for (const s of data.schedules) {
    if (s.state === 'pending' && !visible.has(s.turn)) earlierCards.add(s.turn);
  }
  for (const [turn, items] of ticketsByTurn) {
    if (!visible.has(turn) && items.some((t) => t.status !== 'done')) earlierCards.add(turn);
  }
  const entries = [
    ...Array.from(earlierCards, (turn) => ({ turn, role: 'cards' as const })),
    ...data.messages,
  ];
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
        {entries.map((message) => {
          // The task can be editable before Root finishes its reply.
          const key =
            data.installationId +
            ':' +
            String(message.turn) +
            (message.role === 'user' ? '-user' : '-reply');
          if (message.role === 'user')
            return (
              <article className="rc-owner" key={key} aria-label="You">
                {message.body}
              </article>
            );
          return (
            <RootReply key={key}>
              {message.role === 'cards' ? null : message.role === 'pending' ? (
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
              {schedulesByTurn
                .get(message.turn)
                ?.filter((s) => message.role !== 'cards' || s.state === 'pending')
                .map(panel)}
              {ticketsByTurn
                .get(message.turn)
                ?.filter((t) => message.role !== 'cards' || t.status !== 'done')
                .map(ticketPanel)}
            </RootReply>
          );
        })}
      </RootChat>
      {editor}
    </>
  );
}
