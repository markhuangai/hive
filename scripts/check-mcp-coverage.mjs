import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Every exposed MCP tool must map to a real behavioral test file and a quoted call-specific token
// so bare tool names in test function identifiers cannot satisfy the guard.
export const mcpToolCoverage = {
  agent_credential_mint: { file: 'server/tests/company_directory.rs', token: '"agent_credential_mint"' },
  agent_credential_revoke: { file: 'server/tests/company_directory.rs', token: '"agent_credential_revoke"' },
  agent_start_mode_read: { file: 'server/tests/mcp_coverage.rs', token: '"agent_start_mode_read"' },
  agent_start_mode_write: { file: 'server/tests/mcp_coverage.rs', token: '"agent_start_mode_write"' },
  attachment_copy: { file: 'runners/claude/test/remote.test.ts', token: "name = 'attachment_copy'" },
  attachment_list: { file: 'server/tests/ticket_attachments.rs', token: '"attachment_list"' },
  attachment_publish: { file: 'server/tests/ticket_attachments.rs', token: '"attachment_publish"' },
  attachment_read: { file: 'server/tests/ticket_attachments.rs', token: '"attachment_read"' },
  company_setup: { file: 'server/tests/company_directory.rs', token: '"company_setup"' },
  directory: { file: 'server/tests/company_directory.rs', token: '"directory"' },
  identity: { file: 'server/tests/owner_access.rs', token: 'CallToolRequestParams::new("identity")' },
  organization_edit: { file: 'server/tests/company_directory.rs', token: '"organization_edit"' },
  organization_read: { file: 'server/tests/company_directory.rs', token: '"organization_read"' },
  provider_configure: { file: 'server/tests/provider_connections.rs', token: '"provider_configure"' },
  provider_settings: { file: 'server/tests/provider_connections.rs', token: '"provider_settings"' },
  ticket_board: { file: 'server/tests/mcp_coverage.rs', token: '"ticket_board"' },
  ticket_child: { file: 'server/tests/work_reviews.rs', token: '"ticket_child"' },
  ticket_claim: { file: 'server/tests/board_claims.rs', token: '"ticket_claim"' },
  ticket_clarification_answer: { file: 'server/tests/manager_clarifications.rs', token: '"ticket_clarification_answer"' },
  ticket_clarification_claim: { file: 'web/e2e/live/manager-clarifications.spec.ts', token: "'clarification_claim'" },
  ticket_clarify: { file: 'server/tests/runtime_attempts.rs', token: '"ticket_clarify"' },
  ticket_create: { file: 'server/tests/mcp_coverage.rs', token: '"ticket_create"' },
  ticket_delegate: { file: 'server/tests/runtime_attempts.rs', token: '"ticket_delegate"' },
  ticket_direction: { file: 'server/tests/runtime_attempts.rs', token: '"ticket_direction"' },
  ticket_dispatch: { file: 'web/e2e/live/approved-questions.spec.ts', token: "'dispatch'" },
  ticket_list: { file: 'web/e2e/live/root-conversation.spec.ts', token: "'ticket_list'" },
  ticket_message_append: { file: 'server/tests/runtime_attempts.rs', token: 'c.mcp("Rowan", "ticket_message_append"' },
  ticket_progress: { file: 'server/tests/ticket_attachments.rs', token: '"ticket_progress"' },
  ticket_question: { file: 'server/tests/runtime_attempts.rs', token: '"ticket_question"' },
  ticket_read: { file: 'server/tests/runtime_attempts.rs', token: '"ticket_read"' },
  ticket_review_decide: { file: 'web/e2e/live/work-reviews.spec.ts', token: "'review_decide'" },
  ticket_review_start: { file: 'web/e2e/live/work-reviews.spec.ts', token: "'review_start'" },
  ticket_start: { file: 'server/tests/mcp_coverage.rs', token: '"ticket_start"' },
  ticket_submit: { file: 'server/tests/work_reviews.rs', token: '"ticket_submit"' },
  ticket_work: { file: 'server/tests/mcp_coverage.rs', token: '"ticket_work"' },
  tool_policy_read: { file: 'server/tests/agent_tool_permissions.rs', token: '"tool_policy_read"' },
  tool_policy_write: { file: 'server/tests/agent_tool_permissions.rs', token: '"tool_policy_write"' },
};

// Legacy policy-only definitions added via crate::tool_policy::definitions() in list_tools().
// They are governed by tool policy rather than dispatched as direct MCP handlers in server/src/mcp.rs.
const knownPolicyOnlyTools = ['file_read', 'file_write', 'shell_run', 'web_read'];

function discoverTools() {
  const ownerSource = readFileSync(join(root, 'server/tests/owner_access.rs'), 'utf8');
  const block = ownerSource.split('let mut names = tools', 2)[1].split('let result = client', 2)[0];
  const ownerTools = [...block.matchAll(/^\s*"([a-z_]+)",?$/gm)].map((match) => match[1]);

  const mcpSource = readFileSync(join(root, 'server/src/mcp.rs'), 'utf8');
  const listBlock = mcpSource
    .split('async fn list_tools(', 2)[1]
    .split('async fn call_tool(', 2)[0];
  const listRegistered = [
    ...listBlock.matchAll(/(?:typed_tool::<[^>]+>|ticket_tool|tool)\(\s*"([a-z0-9_]+)"/g),
  ].map((match) => match[1]);

  const workerSource = readFileSync(join(root, 'runners/claude/src/local-tool.ts'), 'utf8');
  const workerScoped = [...workerSource.matchAll(/name === '([a-z0-9_]+)'/g)].map(
    (match) => match[1],
  );

  const policySource = readFileSync(join(root, 'server/src/tool_policy.rs'), 'utf8');
  const policyBlock = policySource
    .split('pub fn definitions() -> Vec<Tool> {', 2)[1]
    .split('.into_iter().map', 2)[0];
  const policyDefinitions = [...policyBlock.matchAll(/\(\s*"([a-z0-9_]+)"/g)].map(
    (match) => match[1],
  );

  return {
    ownerTools: [...new Set(ownerTools)].sort(),
    listRegistered: [...new Set(listRegistered)].sort(),
    workerScoped: [...new Set(workerScoped)].sort(),
    policyDefinitions: [...new Set(policyDefinitions)].sort(),
  };
}

export function verifyCoverage(tools, coverage, read = (file) => readFileSync(join(root, file), 'utf8')) {
  const missing = tools.filter((name) => !Object.hasOwn(coverage, name));
  assert.deepEqual(missing, [], `Unmapped MCP tools: ${missing.join(', ')}`);
  const extra = Object.keys(coverage).filter((name) => !tools.includes(name));
  assert.deepEqual(extra, [], `Stale MCP coverage entries: ${extra.join(', ')}`);
  for (const name of tools) {
    const entry = coverage[name];
    assert.ok(entry?.file && entry?.token, `Incomplete coverage entry for ${name}`);
    assert.ok(
      /["']/.test(entry.token),
      `Coverage token for ${name} must be call-specific (quoted): ${entry.token}`,
    );
    const content = read(entry.file);
    assert.ok(
      content.includes(entry.token),
      `Coverage proof for ${name} missing token ${entry.token} in ${entry.file}`,
    );
  }
}

export function verifyPolicyDefinitions(policyDefinitions, known) {
  assert.deepEqual(
    policyDefinitions,
    [...known].sort(),
    `tool_policy::definitions() changed (${policyDefinitions.join(', ')}); categorize and map any new tool`,
  );
}

const { ownerTools, listRegistered, workerScoped, policyDefinitions } = discoverTools();
verifyPolicyDefinitions(policyDefinitions, knownPolicyOnlyTools);

const allTools = [...new Set([...ownerTools, ...listRegistered, ...workerScoped])].sort();
verifyCoverage(allTools, mcpToolCoverage);
console.log(
  `Verified MCP behavioral coverage mapping for ${ownerTools.length} owner tools, ${workerScoped.length} execution-scoped tools (${allTools.length} total), and ${policyDefinitions.length} policy-only definitions.`,
);

if (process.argv.includes('--self-test')) {
  assert.throws(
    () => verifyCoverage([...allTools, 'ticket_unmapped_probe'], mcpToolCoverage),
    /Unmapped MCP tools/,
  );
  assert.throws(
    () => verifyPolicyDefinitions([...policyDefinitions, 'exec_unmapped_probe'], knownPolicyOnlyTools),
    /tool_policy::definitions\(\) changed/,
  );
  const bareToken = {
    ...mcpToolCoverage,
    ticket_board: { file: 'server/tests/mcp_coverage.rs', token: 'ticket_board' },
  };
  assert.throws(() => verifyCoverage(allTools, bareToken), /must be call-specific/);
  assert.throws(
    () =>
      verifyCoverage(
        ['ticket_board'],
        { ticket_board: mcpToolCoverage.ticket_board },
        () => 'async fn ticket_board_lists_accessible_tickets() {}',
      ),
    /missing token "ticket_board"/,
  );
  console.log('MCP coverage guard self-test passed.');
}
