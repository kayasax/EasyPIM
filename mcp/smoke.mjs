import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const c = new Client({ name: 't', version: '1' });
await c.connect(new StdioClientTransport({ command: 'node', args: ['server.mjs'], env: { ...process.env, EASYPIM_MCP_OUT: join(tmpdir(), `easypim-mcp-test-${process.pid}`) } }));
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
const std = { ActivationDuration: 'PT2H', ActivationRequirement: 'MultiFactorAuthentication,Justification', ApprovalRequired: false };
const legacy = { ProtectedUsers: ['9f2aacfc-8c80-41a7-ba07-121e0cb29757'], PolicyTemplates: { Old: { ...std, ActivationDuration: 'PT1H' }, Unused: { ActivationDuration: 'PT9H' } }, EntraRoles: { Policies: {
  A: { ...std }, B: { ...std }, C: { ...std }, D: { ...std, ActivationDuration: 'PT10H' },
  'Global Administrator': { ApprovalRequired: false, ActivationDuration: 'PT1H', ActivationRequirement: 'Justification' },
  E: { Template: 'Old', ActivationDuration: 'PT1H' } } } };
const rat = JSON.parse(await call('rationalize_config', { json: JSON.stringify(legacy) }));
assert.equal(rat.equivalent, true);
assert.equal(rat.duplicateGroups.length, 1);
assert.equal(rat.duplicateGroups[0].appliesTo.length, 3);
assert.equal(rat.outliers.length, 2);
assert.deepEqual(rat.unusedTemplates, ['Unused']);
assert.equal(rat.redundantOverrides.length, 1);
assert.ok(rat.bestPractices.some((b) => b.id === 'privileged-no-approval'));
assert.ok(rat.bestPractices.some((b) => b.id === 'long-activation'));
const az = { AzureRoles: { Policies: Object.fromEntries(['A', 'B', 'C'].map((n) => [n, { Scope: '/subscriptions/s1', ...std }])) } };
const ratAz = JSON.parse(await call('rationalize_config', { json: JSON.stringify(az) }));
assert.equal(ratAz.equivalent, true);
assert.equal(ratAz.duplicateGroups.length, 1);
console.log('rationalize assertions passed');
await c.close();
