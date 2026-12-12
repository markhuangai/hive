import { useRef, useState, type SubmitEvent } from 'react';
import { z } from 'zod';
import type { Organization } from '../organization/reporting';
import type { WorkspaceKind } from '../../workspace/database';
import type { ChildDeliverableResult, Workspace } from '../../workspace/store';
import {
  childDraftStorageKey,
  clearDraft,
  loadDraft,
  replaceDraftIfUnchanged,
  saveDraftBody,
} from './drafts';
import { BoardIdSchema } from './board';
import {
  ChildDeliverableInputSchema,
  siblingBoards,
  type ChildDeliverableInput,
  type Actor,
  type Ticket,
} from './ticket';

const FieldsSchema = z.object({
  title: z.string(),
  outcome: z.string(),
  criteria: z.string(),
  receivingBoardId: z.string(),
  submission: ChildDeliverableInputSchema.optional(),
});
const EMPTY = { title: '', outcome: '', criteria: '', receivingBoardId: '' };

interface Props {
  workspaceKind: WorkspaceKind;
  workspace: Workspace;
  organization: Organization;
  ticket: Ticket;
  actor: Actor;
  onCreate: (input: ChildDeliverableInput) => Promise<ChildDeliverableResult>;
}

export function ChildDeliverableForm({
  workspaceKind,
  workspace,
  organization,
  ticket,
  actor,
  onCreate,
}: Props) {
  const key = childDraftStorageKey(
    workspaceKind,
    workspace.company.id,
    ticket.id,
    actor.kind === 'agent' ? actor.agentId : 'owner',
  );
  const [draft, setDraft] = useState(() => loadDraft(key));
  const draftRef = useRef(draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  let fields: z.infer<typeof FieldsSchema> = EMPTY;
  try {
    const parsed = FieldsSchema.safeParse(JSON.parse(draft.body));
    if (parsed.success) fields = parsed.data;
  } catch {
    // Empty or obsolete drafts start with the current form shape.
  }
  const retrying = fields.submission !== undefined && !saving;
  const displayed = !saving && fields.submission ? fields.submission : fields;
  const teams = actor.kind === 'agent' ? siblingBoards(organization, actor.agentId) : [];
  if (!teams.length) return null;

  function change(name: keyof typeof EMPTY, value: string) {
    const next = saveDraftBody(key, draftRef.current, JSON.stringify({ ...fields, [name]: value }));
    draftRef.current = next;
    setDraft(next);
    setError(null);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const request = fields.submission ?? fields;
    const missing = !request.title.trim()
      ? 'title'
      : !request.outcome.trim()
        ? 'outcome'
        : !request.receivingBoardId
          ? 'receivingBoardId'
          : null;
    if (missing) {
      setError('Enter a child title, desired outcome and receiving team.');
      formRef.current?.querySelector<HTMLElement>(`[name="${missing}"]`)?.focus();
      return;
    }
    const input: ChildDeliverableInput = fields.submission ?? {
      actor,
      operationId: draft.operationId,
      boardId: ticket.boardId,
      ticketId: ticket.id,
      expectedAssigneeId: ticket.assigneeAgentId,
      expectedRevision: organization.orgRevision,
      expectedActivityCount: ticket.activityCount,
      expectedMessageCount: ticket.messageCount,
      receivingBoardId: BoardIdSchema.parse(fields.receivingBoardId),
      title: fields.title,
      outcome: fields.outcome,
      criteria: fields.criteria,
    };
    const submitted = saveDraftBody(
      key,
      draftRef.current,
      JSON.stringify({ ...fields, submission: input }),
    );
    draftRef.current = submitted;
    setDraft(submitted);
    setSaving(true);
    const result = await onCreate(input);
    setSaving(false);
    if (result.status === 'created' || result.status === 'replayed') {
      if (draftRef.current.body === submitted.body) {
        const next = clearDraft(key, submitted);
        draftRef.current = next;
        setDraft(next);
      } else {
        const edited = FieldsSchema.parse(JSON.parse(draftRef.current.body));
        const remaining = {
          title: edited.title,
          outcome: edited.outcome,
          criteria: edited.criteria,
          receivingBoardId: edited.receivingBoardId,
        };
        const next = replaceDraftIfUnchanged(key, draftRef.current, JSON.stringify(remaining));
        draftRef.current = next;
        setDraft(next);
      }
    } else {
      setError(
        result.status === 'failed'
          ? `Hive couldn’t save the child (${result.failure.errorType}). Retry the same request.`
          : result.reason === 'missing-fields'
            ? 'Enter a child title, desired outcome and receiving team.'
            : 'The ticket or reporting line changed, or this request is no longer allowed. Reload to check it, then start a new request.',
      );
    }
  }

  return (
    <form
      ref={formRef}
      aria-label="Child deliverable"
      className="composer handoff"
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <h2>Child deliverable</h2>
      <p>Request a separate deliverable from a sibling team’s manager.</p>
      <div className="field">
        <label htmlFor="child-team">Receiving team</label>
        <select
          id="child-team"
          name="receivingBoardId"
          value={displayed.receivingBoardId ?? ''}
          disabled={retrying}
          onChange={(event) => {
            change('receivingBoardId', event.target.value);
          }}
        >
          <option value="">Choose a sibling team</option>
          {teams.map((board) => (
            <option key={board.id} value={board.id}>
              {board.teamName} · {board.prefix} ·{' '}
              {organization.agents.find((agent) => agent.id === board.ownerAgentId)?.name}
            </option>
          ))}
        </select>
      </div>
      {(
        [
          ['title', 'Child title'],
          ['outcome', 'Child desired outcome'],
          ['criteria', 'Child acceptance criteria (optional)'],
        ] as const
      ).map(([name, label]) => (
        <div className="field" key={name}>
          <label htmlFor={`child-${name}`}>{label}</label>
          <input
            id={`child-${name}`}
            name={name}
            value={displayed[name]}
            readOnly={retrying}
            onChange={(event) => {
              change(name, event.target.value);
            }}
          />
        </div>
      ))}
      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}
      <button className="btn btn-primary" type="submit" disabled={saving}>
        {retrying ? 'Retry original request' : 'Create child deliverable'}
      </button>
      {fields.submission && !saving && (
        <button
          className="btn"
          type="button"
          onClick={() => {
            const remaining = {
              title: fields.title,
              outcome: fields.outcome,
              criteria: fields.criteria,
              receivingBoardId: fields.receivingBoardId,
            };
            const next = replaceDraftIfUnchanged(key, draftRef.current, JSON.stringify(remaining));
            draftRef.current = next;
            setDraft(next);
            setError(null);
          }}
        >
          Start a new request
        </button>
      )}
    </form>
  );
}
