import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The mapping names test files only. Invocation evidence is derived from the
// test helpers below so a new mapping cannot supply an arbitrary proof string.
export const mcpToolCoverage = {
  agent_credential_read: 'server/tests/owner_setup.rs',
  agent_effective_access: 'server/tests/owner_setup.rs',
  agent_environment_edit: 'server/tests/owner_setup.rs',
  agent_environment_read: 'server/tests/owner_setup.rs',
  mcp_catalog: 'server/tests/owner_setup.rs',
  mcp_test: 'server/tests/owner_setup.rs',
  mcp_update: 'server/tests/owner_setup.rs',
  operation_settle: 'server/tests/owner_setup.rs',
  operation_status: 'server/tests/owner_setup.rs',
  provider_discover: 'server/tests/owner_setup.rs',
  provider_manage: 'server/tests/owner_setup.rs',
  runner_inventory: 'server/tests/owner_setup.rs',
  runner_revoke: 'server/tests/owner_setup.rs',
  runtime_control: 'server/tests/owner_setup.rs',
  runtime_history: 'server/tests/owner_setup.rs',
  agent_credential_revoke: 'server/tests/company_directory.rs',
  agent_start_mode_read: 'server/tests/mcp_coverage.rs',
  agent_start_mode_write: 'server/tests/mcp_coverage.rs',
  attachment_copy: 'runners/claude/test/remote.test.ts',
  attachment_list: 'server/tests/ticket_attachments.rs',
  attachment_publish: 'server/tests/ticket_attachments.rs',
  attachment_read: 'server/tests/ticket_attachments.rs',
  call_tool: 'tests/self-host/registry_case.py',
  search_tools: 'tests/self-host/registry_case.py',
  company_setup: 'server/tests/company_directory.rs',
  directory: 'server/tests/company_directory.rs',
  identity: 'server/tests/owner_access.rs',
  organization_edit: 'server/tests/company_directory.rs',
  organization_read: 'server/tests/company_directory.rs',
  provider_configure: 'server/tests/provider_connections.rs',
  provider_settings: 'server/tests/provider_connections.rs',
  ticket_board: 'server/tests/mcp_coverage.rs',
  ticket_child: 'server/tests/work_reviews.rs',
  ticket_children: 'server/tests/work_reviews.rs',
  ticket_claim: 'server/tests/board_claims.rs',
  ticket_clarification_answer: 'server/tests/manager_clarifications.rs',
  ticket_clarification_claim: 'web/e2e/live/manager-clarifications.spec.ts',
  ticket_clarify: 'server/tests/runtime_attempts.rs',
  ticket_create: 'server/tests/mcp_coverage.rs',
  ticket_delegate: 'server/tests/runtime_attempts.rs',
  ticket_direction: 'server/tests/runtime_attempts.rs',
  ticket_dispatch: 'web/e2e/live/approved-questions.spec.ts',
  ticket_list: 'web/e2e/live/root-conversation.spec.ts',
  ticket_message_append: 'server/tests/runtime_attempts.rs',
  ticket_progress: 'server/tests/ticket_attachments.rs',
  ticket_question: 'server/tests/runtime_attempts.rs',
  ticket_read: 'server/tests/runtime_attempts.rs',
  ticket_review_decide: 'web/e2e/live/work-reviews.spec.ts',
  ticket_review_start: 'web/e2e/live/work-reviews.spec.ts',
  ticket_start: 'server/tests/mcp_coverage.rs',
  ticket_submit: 'server/tests/work_reviews.rs',
  ticket_work: 'server/tests/mcp_coverage.rs',
  tool_policy_read: 'server/tests/agent_tool_permissions.rs',
  tool_policy_write: 'server/tests/agent_tool_permissions.rs',
};

// Legacy policy-only definitions added via crate::tool_policy::definitions() in list_tools().
// They are governed by tool policy rather than dispatched as direct MCP handlers in server/src/mcp.rs.
const knownPolicyOnlyTools = ['file_read', 'file_write', 'shell_run', 'web_read'];

function discoverTools() {
  const ownerSource = readFileSync(join(root, 'server/tests/owner_access.rs'), 'utf8');
  const block = ownerSource.split('let mut names = tools', 2)[1].split('let result = client', 2)[0];
  const ownerTools = [...block.matchAll(/^\s*"([a-z_]+)",?$/gm)].map((match) => match[1]);

  const setup = readFileSync(join(root, 'server/src/mcp/owner.rs'), 'utf8');
  const registrations = setup.split('inventory! {', 2)[1].split('}', 1)[0];
  const additions = [...registrations.matchAll(/^\s*"([a-z0-9_]+)"\s*=>/gm)].map((m) => m[1]);
  assert.equal(additions.length, 15, 'check the setup inventory and both owner modes');
  assert.equal(ownerTools.length, 42, 'check the relay tool inventory');
  ownerTools.push(...additions);
  assert.equal(new Set(ownerTools).size, 50, 'check the portable tool inventory');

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

// Recognize the call forms used by the live clients and controlled providers.
// Ignore comments and quoted examples while retaining literal identifiers.
function invokedTools(source, file) {
  // Strip quoted strings first so a literal # cannot hide a later call.
  const sanitized = source.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g,
    (part) => (/^["']\w+["']$/.test(part) ? part : ' '),
  );
  const code = file.endsWith('.py') ? sanitized.replace(/#[^\n]*/g, ' ') : sanitized;
  const names = new Set();
  const collect = (pattern, prefix = '') => {
    for (const match of code.matchAll(pattern)) names.add(prefix + match[1]);
  };
  if (file.endsWith('.py')) {
    collect(/\bworker_tool\(\s*worker,\s*"(\w+)",/g);
  } else if (file.endsWith('.rs')) {
    collect(/\.mcp\(\s*"\w+",\s*"(\w+)",/g);
    collect(/\bcall_mcp\(\s*&c\.service\.base,\s*&owner,\s*"(\w+)",/g);
    collect(/\.call_tool\(\s*CallToolRequestParams::new\("(\w+)"\)/g);
    collect(/\.call_tool\(\s*call\(\s*"(\w+)",/g);
    for (const [, helper, name] of code.matchAll(/let (\w+) = \|\| \{\s*call\(\s*"(\w+)",/g)) {
      if (code.includes('.call_tool(' + helper + '())')) names.add(name);
    }
    // Only count requests in the worker script, never expected JSON in assertions.
    for (const [, script] of code.matchAll(/\blet (?:steps|publish)\s*=\s*json!\(([^;]+)\);/g)) {
      for (const [, name] of script.matchAll(/"tool"\s*:\s*"(\w+)"\s*,\s*"input"\s*:\s*\{/g))
        names.add(name);
    }
  } else {
    collect(/\.callTool\(\s*\{\s*name:\s*'(\w+)',/g);
    collect(/\bc\.act\(\s*(?:'\w+'|\w+),\s*'(\w+)',/g, 'ticket_');
    // The remote worker fixture emits the selected name and input as a function call.
    if (/type: 'function_call'[\s\S]*?\bname,\s*arguments: JSON\.stringify\(input\)/.test(code)) {
      collect(/\bname = '(\w+)';\s*input = \{/g);
    }
  }
  return names;
}

export function verifyCoverage(
  tools,
  coverage,
  read = (file) => readFileSync(join(root, file), 'utf8'),
) {
  const missing = tools.filter((name) => !Object.hasOwn(coverage, name));
  assert.deepEqual(missing, [], `Unmapped MCP tools: ${missing.join(', ')}`);
  const extra = Object.keys(coverage).filter((name) => !tools.includes(name));
  assert.deepEqual(extra, [], `Stale MCP coverage entries: ${extra.join(', ')}`);
  const byFile = new Map();
  for (const name of tools) {
    const file = coverage[name];
    assert.ok(typeof file === 'string' && file, 'Missing test file for ' + name);
    if (!byFile.has(file)) byFile.set(file, invokedTools(read(file), file));
    assert.ok(byFile.get(file).has(name), 'Coverage proof missing for ' + name + ' in ' + file);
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
  `Verified MCP behavioral coverage mapping for ${ownerTools.length} owner tools, ${allTools.length - ownerTools.length} execution-scoped tools (${allTools.length} total), and ${policyDefinitions.length} policy-only definitions.`,
);

if (process.argv.includes('--self-test')) {
  for (const source of [
    'let names = ["provider_manage"];',
    '// client.call_tool(call("provider_manage", json!({})));',
    'assert!(client.list_all_tools().await.unwrap().contains("provider_manage"));',
  ]) {
    assert.throws(
      () => verifyCoverage(['provider_manage'], { provider_manage: mcpToolCoverage.provider_manage }, () => source),
      /Coverage proof missing for provider_manage/,
    );
  }
  for (const source of [
    '# worker_tool(worker, "call_tool", {})',
    'run()  # worker_tool(worker, "call_tool", {})',
  ]) {
    assert.throws(
      () => verifyCoverage(['call_tool'], { call_tool: mcpToolCoverage.call_tool }, () => source),
      /Coverage proof missing for call_tool/,
    );
  }
  assert.throws(
    () => verifyCoverage([...allTools, 'ticket_unmapped_probe'], mcpToolCoverage),
    /Unmapped MCP tools/,
  );
  assert.throws(
    () =>
      verifyPolicyDefinitions([...policyDefinitions, 'exec_unmapped_probe'], knownPolicyOnlyTools),
    /tool_policy::definitions\(\) changed/,
  );
  for (const source of [
    'async fn ticket_direction_resolves() {}',
    'assert_eq!(result["tool"], "ticket_direction");',
    'let inventory = ["ticket_direction"];',
    'assert_eq!(result, json!({"tool":"ticket_direction","input":{}}));',
    '// {"tool":"ticket_direction","input":{}}',
    '/* c.mcp("Rowan", "ticket_direction", args).await; */',
    'c.mcp("Rowan", "ticket_read", json!({"body":"ticket_direction"})).await;',
  ]) {
    assert.throws(
      () =>
        verifyCoverage(
          ['ticket_direction'],
          { ticket_direction: mcpToolCoverage.ticket_direction },
          () => source,
        ),
      /Coverage proof/,
      source,
    );
  }
  assert.throws(
    () =>
      verifyCoverage(
        ['ticket_review_start'],
        { ticket_review_start: mcpToolCoverage.ticket_review_start },
        () =>
          "const route = ['Start review', 'review_start']; // c.act('Maya', 'review_start', key);",
      ),
    /Coverage proof missing for ticket_review_start/,
  );
  assert.throws(
    () =>
      verifyCoverage(allTools, mcpToolCoverage, (file) =>
        readFileSync(join(root, file), 'utf8').replaceAll(
          /"tool"\s*:\s*"ticket_direction"/g,
          '"tool":"ticket_read"',
        ),
      ),
    /Coverage proof missing for ticket_direction/,
  );
  console.log('MCP coverage guard self-test passed.');
}
