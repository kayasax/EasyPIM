#!/usr/bin/env node
// Local, read-only MCP server for EasyPIM Orchestrator configs. No network, no Azure/Graph calls.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import Ajv from 'ajv';

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = resolve(here, '..', 'docs', 'schema', 'pim-configuration.schema.json');
const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
delete schema.$schema;
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);

const MODES = {
  delta: 'Default. Adds and updates assignments and policies only. Nothing is removed. Safe for routine runs.',
  initial: 'Cleanup mode. Assignments that are not in the configuration are REMOVED, except principals listed in ProtectedUsers. Always preview with -WhatIf first.',
  whatif: 'PowerShell -WhatIf switch (not a Mode value). Simulates the run and reports what would change, in either mode.',
  skipassignments: '-SkipAssignments: process policies only. Cleanup is also skipped.',
  skippolicies: '-SkipPolicies: process assignments only. Warning: assignments may not match the intended role policies.',
  skipcleanup: '-SkipCleanup: with initial mode, do not remove assignments missing from the configuration.',
};

const text = (t) => ({ content: [{ type: 'text', text: typeof t === 'string' ? t : JSON.stringify(t, null, 2) }] });
const fail = (t) => ({ isError: true, ...text(t) });

function load({ path, json }) {
  if (path) return JSON.parse(readFileSync(path, 'utf8'));
  if (json) return JSON.parse(json);
  throw new Error('Provide either path or json.');
}

function check(config) {
  const ok = validate(config);
  const errors = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
  return { valid: ok, errorCount: errors.length, errors: errors.slice(0, 50) };
}

const server = new McpServer({ name: 'easypim-orchestrator', version: '0.1.0' });

const source = { path: z.string().optional().describe('Path to pim-config.json'), json: z.string().optional().describe('Config content as JSON text') };

server.tool('validate_config', 'Validate an EasyPIM Orchestrator config against the published JSON Schema.', source, async (a) => {
  try { return text(check(load(a))); } catch (e) { return fail(String(e.message ?? e)); }
});

server.tool('summarize_config', 'Summarize what an Orchestrator config would manage (counts by section). Local parsing only, no tenant calls.', source, async (a) => {
  try {
    const c = load(a);
    const n = (x) => (Array.isArray(x) ? x.length : x && typeof x === 'object' ? Object.keys(x).length : 0);
    const sumAssign = (arr) => (Array.isArray(arr) ? arr.reduce((s, r) => s + (r.assignments?.length ?? 0), 0) : 0);
    return text({
      protectedUsers: n(c.ProtectedUsers),
      policyTemplates: n(c.PolicyTemplates),
      entraRolePolicies: n(c.EntraRoles?.Policies) + n(c.EntraRolePolicies),
      azureRolePolicies: n(c.AzureRoles?.Policies) + n(c.AzureRolePolicies),
      groupPolicies: n(c.GroupRoles?.Policies) + n(c.GroupPolicies),
      assignments: {
        entraRoles: sumAssign(c.Assignments?.EntraRoles),
        azureRoles: sumAssign(c.Assignments?.AzureRoles),
        groups: sumAssign(c.Assignments?.Groups),
      },
      legacySectionsPresent: ['EntraIDRoles', 'EntraIDRolesActive', 'AzureRoles', 'AzureRolesActive', 'GroupRoles', 'GroupRolesActive'].filter((k) => Array.isArray(c[k])),
    });
  } catch (e) { return fail(String(e.message ?? e)); }
});

server.tool('explain_mode', 'Explain an Orchestrator mode or switch: delta, initial, whatif, skipassignments, skippolicies, skipcleanup.', { name: z.string() }, async ({ name }) => {
  const key = name.toLowerCase().replace(/^-/, '');
  return MODES[key] ? text(MODES[key]) : fail(`Unknown. Known: ${Object.keys(MODES).join(', ')}`);
});

await server.connect(new StdioServerTransport());
