import { useState, type SubmitEvent } from 'react';
import type { Organization } from '../organization/reporting';
import type { QuestionRequestResult } from '../../workspace/store';
import type { AgentId } from '../agents/agent';
import { ColleagueDirectoryPicker } from '../agents/ColleagueDirectoryPicker';
import {
  newOperationId,
  type Actor,
  type QuestionRequestInput,
  type QuestionRouteResolution,
  type Ticket,
} from './ticket';

interface QuestionAssistanceFormProps {
  ticket: Ticket;
  organization: Organization;
  activeActor: Actor;
  idPrefix: string;
  onRequestQuestion: (input: QuestionRequestInput) => Promise<QuestionRequestResult>;
}

function describeQuestionError(
  result: Exclude<QuestionRequestResult, { status: 'requested' | 'dispatched' | 'replayed' }>,
): string {
  if (result.status === 'failed') {
    return `Hive couldn’t save your question (${result.failure.errorType}).`;
  }
  switch (result.reason) {
    case 'question-empty':
      return 'Enter your question before sending.';
    case 'unsupported-route':
    case 'self-target':
      return 'That colleague cannot be contacted directly from this role under manager routing.';
    case 'claim-required':
      return 'Only the active assignee or active reviewer can ask a Question from this ticket.';
    default:
      return 'Hive could not open this Question. Reload and try again.';
  }
}

export function QuestionAssistanceForm({
  ticket,
  organization,
  activeActor,
  idPrefix,
  onRequestQuestion,
}: QuestionAssistanceFormProps) {
  const [selectedId, setSelectedId] = useState<AgentId | null>(null);
  const [selectedRoute, setSelectedRoute] = useState<Extract<
    QuestionRouteResolution,
    { supported: true }
  > | null>(null);
  const [blocking, setBlocking] = useState(true);
  const [prompt, setPrompt] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (activeActor.kind !== 'agent') return null;

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    if (!selectedId) {
      setError('Choose an eligible colleague from the directory.');
      return;
    }
    setSaving(true);
    setError(null);
    const res = await onRequestQuestion({
      actor: activeActor,
      operationId: newOperationId(),
      originTicketId: ticket.id,
      targetAgentId: selectedId,
      blocking,
      questionPrompt: prompt.trim(),
    });
    setSaving(false);
    if (res.status === 'requested' || res.status === 'dispatched' || res.status === 'replayed') {
      setPrompt('');
      setSelectedId(null);
      setSelectedRoute(null);
      return;
    }
    setError(describeQuestionError(res));
  }

  const buttonLabel =
    selectedRoute?.mode === 'request-via-manager' ? 'Request Question' : 'Ask Question';

  return (
    <form
      className="composer handoff"
      aria-label="Ask a colleague a Question"
      noValidate
      onSubmit={(event) => {
        void handleSubmit(event);
      }}
    >
      <h2>Ask a colleague a Question</h2>
      <ColleagueDirectoryPicker
        organization={organization}
        requesterAgentId={activeActor.agentId}
        selectedAgentId={selectedId}
        idPrefix={idPrefix}
        onSelect={(agentId, route) => {
          setSelectedId(agentId);
          setSelectedRoute(route);
          setError(null);
        }}
      />
      <div className="field">
        <label htmlFor={`${idPrefix}-question-prompt`}>Question for colleague</label>
        <textarea
          id={`${idPrefix}-question-prompt`}
          rows={2}
          disabled={saving}
          value={prompt}
          placeholder="What answer do you need?"
          onChange={(event) => {
            setPrompt(event.target.value);
          }}
        />
      </div>
      <label className="checkbox-field">
        <input
          type="checkbox"
          checked={blocking}
          disabled={saving}
          onChange={(event) => {
            setBlocking(event.target.checked);
          }}
        />{' '}
        Blocking (wait for approved answer)
      </label>
      {error && (
        <p className="failure" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-primary" disabled={saving}>
        {saving ? 'Sending…' : buttonLabel}
      </button>
    </form>
  );
}
