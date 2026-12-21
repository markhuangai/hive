import { z } from 'zod';
import { useOwnerRead } from '../../live/ownerControls';
import type { Ticket } from './ticket';

const Files = z.object({
  attachments: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      size: z.int().nonnegative(),
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
    }),
  ),
});

export function HandoffFiles({ ticket }: { ticket: Ticket }) {
  const path = '/api/tickets/' + ticket.key + '/attachments';
  const { data, failed, refresh } = useOwnerRead(path, Files, ticket.state.status !== 'done');
  if (!failed && !data?.attachments.length) return null;
  return (
    <section className="detail-subsection" aria-label="Handoff files">
      <div className="section-head">
        <h2>Handoff files</h2>
        <button type="button" className="btn btn-sm" onClick={refresh}>
          Refresh files
        </button>
      </div>
      {failed && (
        <p role="alert" className="failure">
          Could not load handoff files.
        </p>
      )}
      {data?.attachments.map((file) => (
        <div className="agent-work-panel file-row" key={file.id}>
          <a className="ticket-key-link" href={path + '/' + file.id} download={file.name}>
            Download {file.name}
          </a>
          <small className="detail-meta-note">
            {file.size.toLocaleString()} bytes · SHA-256 <code>{file.digest}</code>
          </small>
        </div>
      ))}
    </section>
  );
}
