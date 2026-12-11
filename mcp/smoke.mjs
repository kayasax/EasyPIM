import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const c = new Client({ name: 't', version: '1' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['server.mjs'] }));
console.log((await c.listTools()).tools.map((t) => t.name).join(','));
const call = async (name, args) => (await c.callTool({ name, arguments: args })).content[0].text;
console.log(await call('validate_config', { path: '../tests/validation.json' }));
console.log(await call('validate_config', { json: '{"AzureRoles":{"Policies":{"Reader":{"ActivationDuration":"8h"}}}}' }));
console.log(await call('summarize_config', { path: '../tests/validation.json' }));
console.log(await call('explain_mode', { name: '-initial' }));

import assert from 'node:assert/strict';
const lint = JSON.parse(await call('lint_config', { json: JSON.stringify({
  PolicyTemplates: { Std: { ApprovalRequired: true } },
  EntraRoles: { Policies: { 'Reports Reader': { Template: 'Missing', ActivationRequirement: 'MultiFactorAuthentication,AuthenticationContext' }, 'Global Reader': { ApprovalRequired: true } }, Assignments: [] },
  EntraIDRoles: [],
}) }));
const msgs = lint.findings.map((f) => f.message).join('\n');
assert.equal(lint.errorCount, 1);
assert.match(msgs, /Template 'Missing' is not defined/);
assert.match(msgs, /not a real value/);
assert.match(msgs, /no Approvers/);
assert.match(msgs, /No ProtectedUsers/);
assert.match(msgs, /Legacy root section/);
const clean = JSON.parse(await call('lint_config', { json: JSON.stringify({ ProtectedUsers: ['x'], EntraRoles: { Policies: { A: { ActivationDuration: 'PT1H' } } } }) }));
assert.equal(clean.findings.length, 0);
const d = JSON.parse(await call('diff_configs', { pathA: '../tests/validation.json', pathB: '../tests/validation.json' }));
assert.equal(d.added + d.removed + d.changed, 0);
console.log('lint/diff assertions passed');
await c.close();
