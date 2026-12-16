import { useEffect, useState } from 'react';
import { z } from 'zod';
import { request } from '../../live/api';
import type { TicketKey } from './ticket';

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

export function HandoffFiles({ ticketKey }: { ticketKey: TicketKey }) {
  const path = '/api/tickets/' + ticketKey + '/attachments';
  const [files, setFiles] = useState<z.infer<typeof Files> | null>();
  const [version, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    void request(path, Files).then(
      (data) => {
        if (active) setFiles(data);
      },
      () => {
        if (active) setFiles(null);
      },
    );
    return () => {
      active = false;
    };
  }, [path, version]);
  return (
    <section className="detail-subsection" aria-label="Handoff files">
      <div className="section-head">
        <h2>Handoff files</h2>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            refresh((v) => v + 1);
          }}
        >
          Refresh files
        </button>
      </div>
      {files === null && (
        <p role="alert" className="failure">
          Could not load handoff files.
        </p>
      )}
      {files === undefined && <p className="muted-note">Loading handoff files…</p>}
      {files?.attachments.length === 0 && <p className="muted-note">No files attached.</p>}
      {files?.attachments.map((file) => (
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
