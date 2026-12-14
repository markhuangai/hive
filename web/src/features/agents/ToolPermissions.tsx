import { useState } from 'react';
import { z } from 'zod';
import { ControlFeedback } from '../../live/ControlFeedback';
import { useControls } from '../../live/controls';
import type { CompanyId } from '../organization/company';
import { AgentIdSchema, type AgentId } from './agent';

const Policy = z.object({
  agentId: AgentIdSchema.optional(),
  files: z.enum(['off', 'read_only', 'read_write']),
  web: z.enum(['off', 'allowlist', 'public_web']),
  shell: z.enum(['off', 'allowlisted', 'sandboxed']),
  hosts: z.array(z.string()),
  commands: z.array(z.array(z.string().min(1)).min(1).max(16)).max(32),
});
const Settings = z.object({
  revision: z.int().nonnegative(),
  policies: z.array(Policy),
  instance: Policy,
});
type Policy = z.infer<typeof Policy>;

export function ToolPermissions({
  companyId,
  agentId,
}: {
  companyId: CompanyId;
  agentId: AgentId;
}) {
  const controls = useControls(companyId, '/api/tool-policy', Settings);
  const settings = controls.data;
  return (
    <section aria-label="Tool permissions" className="provider-area">
      <h2>Tool permissions</h2>
      <p>Each run starts with an empty workspace. Attach a file to a Work ticket to keep it.</p>
      <ControlFeedback controls={controls} label="permissions" />
      {settings && (
        <PolicyForm
          key={agentId + String(settings.revision)}
          current={settings.policies.find((policy) => policy.agentId === agentId)}
          ceiling={settings.instance}
          locked={controls.locked}
          save={(policy) => {
            void controls.save(() => ({ agentId, ...policy }), settings.revision);
          }}
        />
      )}
    </section>
  );
}

function commandPrefixes(text: string) {
  try {
    return Policy.shape.commands.min(1).parse(
      text
        .trim()
        .split(/\n+/)
        .map((value) => value.trim())
        .filter(Boolean)
        .map((line) => {
          return line.startsWith('[') ? (JSON.parse(line) as unknown) : line.split(/\s+/);
        }),
    );
  } catch {
    return null;
  }
}

function PolicyForm({
  current,
  ceiling,
  locked,
  save,
}: {
  current: Policy | undefined;
  ceiling: Policy;
  locked: boolean;
  save: (policy: Policy) => void;
}) {
  const [files, setFiles] = useState<Policy['files']>(current?.files ?? 'off');
  const [web, setWeb] = useState<Policy['web']>(current?.web ?? 'off');
  const [shell, setShell] = useState<Policy['shell']>(current?.shell ?? 'off');
  const [hosts, setHosts] = useState(current?.hosts.join('\n') ?? '');
  const [commands, setCommands] = useState(
    current?.commands
      .map((words) =>
        words.some((word) => /\s/.test(word)) ? JSON.stringify(words) : words.join(' '),
      )
      .join('\n') ?? '',
  );
  const prefixes = shell === 'allowlisted' ? commandPrefixes(commands) : [];
  return (
    <form
      className="agent-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!prefixes) return;
        save({
          files,
          web,
          shell,
          hosts: web === 'allowlist' ? hosts.trim().toLowerCase().split(/\s+/) : [],
          commands: prefixes,
        });
      }}
    >
      <label className="field">
        Files
        <select
          value={files}
          disabled={locked}
          onChange={(event) => {
            setFiles(Policy.shape.files.parse(event.target.value));
          }}
        >
          <option value="off">Off</option>
          <option value="read_only">Read only</option>
          <option value="read_write">Read and write</option>
        </select>
      </label>
      <label className="field">
        Web
        <select
          value={web}
          disabled={locked}
          onChange={(event) => {
            setWeb(Policy.shape.web.parse(event.target.value));
          }}
        >
          <option value="off">Off</option>
          <option value="allowlist">Only listed hosts</option>
          <option value="public_web">Public web</option>
        </select>
      </label>
      {web === 'allowlist' && (
        <label className="field">
          Allowed hosts
          <textarea
            value={hosts}
            required
            disabled={locked}
            placeholder="example.com"
            onChange={(event) => {
              setHosts(event.target.value);
            }}
          />
          <small>One public hostname per line. Each redirect must also match.</small>
        </label>
      )}
      <label className="field">
        Shell
        <select
          value={shell}
          disabled={locked}
          onChange={(event) => {
            setShell(Policy.shape.shell.parse(event.target.value));
          }}
        >
          <option value="off">Off</option>
          <option value="allowlisted">Only listed commands</option>
          <option value="sandboxed">Sandboxed shell</option>
        </select>
      </label>
      {shell === 'allowlisted' && (
        <label className="field">
          Allowed commands
          <textarea
            value={commands}
            required
            disabled={locked}
            placeholder={'echo\nls'}
            onChange={(event) => {
              setCommands(event.target.value);
            }}
          />
          <small>
            One command per line with optional leading arguments. Choose echo, ls, cat, wc, pwd,
            head, tail, grep, sha256sum or sleep. For arguments with spaces, use a JSON array like{' '}
            <code>{'["grep","hello world"]'}</code>.
          </small>
          {!prefixes && (
            <small role="alert">
              Enter at least one command. Each line must contain 1 to 16 nonempty words or a JSON
              array of nonempty strings.
            </small>
          )}
        </label>
      )}
      {shell === 'sandboxed' && (
        <small>
          Allows scripts in the isolated workspace without network access. File permissions still
          apply.
        </small>
      )}
      {(ceiling.files !== 'read_write' ||
        ceiling.shell !== 'sandboxed' ||
        ceiling.web !== 'public_web') && (
        <p>
          The installation limits these choices. Individual tickets may also have tighter limits.
        </p>
      )}
      <button type="submit" className="btn" disabled={locked || !prefixes}>
        Save tool permissions
      </button>
    </form>
  );
}
