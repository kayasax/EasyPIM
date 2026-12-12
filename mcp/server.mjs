#!/usr/bin/env node
// Local, read-only MCP server for EasyPIM Orchestrator configs. No network, no Azure/Graph calls.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { PwshSession, q } from './pwsh-session.mjs';
import { lintConfig, diffConfigs } from './lint.mjs';
import { propose } from './rationalize.mjs';
import { writeArtifact, step } from './artifacts.mjs';
import { runOrDetach, jobStatus, pendingJobs } from './jobs.mjs';
import { loadSettings, saveSettings, pickConfigPath, SETTINGS_PATH } from './settings.mjs';
import { beginDeviceLogin, authState, getToken, READ_SCOPES } from './auth.mjs';
import { beginAzureLogin, getArmToken, azureAuthState } from './auth-azure.mjs';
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
  const saved = loadSettings().configPath;
  if (saved) return JSON.parse(readFileSync(saved, 'utf8'));
  throw new Error('Provide either path or json, or run the onboarding tool to save a default config.');
}

function check(config) {
  const ok = validate(config);
  const errors = (validate.errors ?? []).map((e) => `${e.instancePath || '/'} ${e.message}`);
  return { valid: ok, errorCount: errors.length, errors: errors.slice(0, 50) };
}

const INSTRUCTIONS = `Tool results may include nextSteps (tool, why, args) and file paths of reports written to disk. After answering, offer the most useful nextStep in plain language and point to the written files instead of pasting their content.
The user does not know tool names. Map plain language to tools yourself and never ask them to name or call a tool.
- EasyPIM covers ONLY Privileged Identity Management role settings (Entra roles, Azure roles). It is not a general tenant, security, user, app or Conditional Access tool; if another MCP server fits a generic request better, use it.
- "analyse / review my PIM settings or privileged role policies", "what can I clean up in PIM": analyze_pim_policies (Entra roles by default; kind=azure for Azure roles). It needs no config file. Do not use it for a generic "analyse my tenant" request: ask whether they mean PIM.
- "who has role X", "what is role X set to": who_has_role, get_role_policy.
- "check / clean up / simplify my config": validate_config, lint_config, rationalize_config.
- "I have no config", "get me started": onboarding, then create_starter_config.
If a tenant tool says the user is not signed in, do it for them: ask only for the tenant (domain or ID) if unknown, run connect_tenant, show the sign-in code and URL, wait for the user to say done, check connection_status, then continue the original request. Use service=azure for Azure roles.
- "remove / revoke X from role Y": prepare_assignment_removal. It does not execute anything: show the warnings and the exact command it returns for the user to run. Never answer "blocked, use the portal". For other changes (add, extend), give the matching EasyPIM cmdlet (New-PIMEntraRoleEligibleAssignment etc.) with the parameters filled in from live data, labelled as a command for the user to run.
Everything is read-only. Report only what the tools return and do not invent target values.`;

const server = new McpServer({ name: 'easypim-orchestrator', version: '0.1.0' }, { instructions: INSTRUCTIONS });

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

server.tool('lint_config', 'Check business rules the schema cannot express: undefined templates, ApprovalRequired without Approvers, AuthenticationContext misuse, missing ProtectedUsers, legacy sections.', source, async (a) => {
  try { return text(lintConfig(load(a))); } catch (e) { return fail(String(e.message ?? e)); }
});

server.tool('diff_configs', 'Show what differs between two configs (added, removed, changed paths).', {
  pathA: z.string(), pathB: z.string(),
}, async ({ pathA, pathB }) => {
  try { return text(diffConfigs(load({ path: pathA }), load({ path: pathB }))); } catch (e) { return fail(String(e.message ?? e)); }
});

server.tool('rationalize_config', 'For a grown or inherited config: finds duplicated inline policies to merge into templates, outliers that differ by 1-2 settings, redundant overrides, unused templates and best-practice gaps. Returns a proposed template-based refactor and proves it is behaviour-neutral (same effective policy for every role). Never edits your file: pass outputPath to write the proposal to a NEW file.', {
  ...source, outputPath: z.string().optional().describe('Write the proposed config here (must not exist)'),
}, async ({ outputPath, ...a }) => {
  try {
    const r = propose(load(a));
    let written;
    if (outputPath) {
      if (existsSync(outputPath)) return fail(`Refusing to overwrite ${outputPath}.`);
      if (!r.equivalent) return fail({ message: 'Proposal is not behaviour-neutral, nothing written.', mismatches: r.mismatches });
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify(r.config, null, 2), { flag: 'wx' });
      written = outputPath;
    } else if (r.equivalent) written = writeArtifact('rationalized-config', 'json', r.config);
    const nextSteps = r.equivalent && written
      ? [step('diff_configs', 'See exactly what the proposal changes versus your file', { pathB: written }), step('plan', 'WhatIf the proposed file: it must show no change', { configPath: written })]
      : [step('lint_config', 'Fix the blocking issues first')];
    return text({ equivalent: r.equivalent, mismatches: r.mismatches, written, ...r.analysis, proposedPolicyTemplates: r.config.PolicyTemplates, validation: check(r.config), nextSteps });
  } catch (e) { return fail(String(e.message ?? e)); }
});

// ---- Tenant tools (read-only Graph scopes, one persistent pwsh session) ----
const pwsh = new PwshSession();
const modulePath = (envName, rel, name) => {
  if (process.env[envName]) return process.env[envName];
  const p = resolve(here, '..', rel);
  return existsSync(p) ? p : name;
};
const CORE = modulePath('EASYPIM_MODULE_PATH', 'EasyPIM/EasyPIM.psd1', 'EasyPIM');
const ORCH = modulePath('EASYPIM_ORCHESTRATOR_MODULE_PATH', 'EasyPIM.Orchestrator/EasyPIM.Orchestrator.psd1', 'EasyPIM.Orchestrator');
let loadedToken = null;

async function ensureSession() {
  const token = await getToken();
  if (!token) throw new Error('Not signed in. Call connect_tenant first, complete the device code sign-in, then retry.');
  const s = { token };
  if (loadedToken === s.token) return;
  const out = await pwsh.run(`
    Import-Module ${q(CORE)} -Force -WarningAction SilentlyContinue
    Import-Module ${q(ORCH)} -Force -WarningAction SilentlyContinue
    Connect-MgGraph -AccessToken (ConvertTo-SecureString ${q(s.token)} -AsPlainText -Force) -NoWelcome
    'ok'`);
  if (!/ok\s*$/.test(out)) throw new Error(`Session setup failed: ${out.slice(-500)}`);
  loadedToken = s.token;
}

const asJson = (expr) => `${expr} | ConvertTo-Json -Depth 8 -Compress`;

let loadedArm = null;
// Signs the pwsh session in to Azure with the delegated ARM token so the Core module can read Azure role policies.
async function ensureAzureSession(tenantId, subscriptionId) {
  const arm = await getArmToken(tenantId);
  if (!arm) throw new Error('Not signed in to Azure. Call connect_tenant with service=azure, complete the device code sign-in, then retry.');
  const key = `${arm}|${subscriptionId}`;
  if (loadedArm === key) return;
  const upn = azureAuthState().account ?? 'user';
  const out = await pwsh.run(`
    Import-Module Az.Accounts -WarningAction SilentlyContinue
    Connect-AzAccount -AccessToken ${q(arm)} -AccountId ${q(upn)} -Tenant ${q(tenantId)} -SubscriptionId ${q(subscriptionId)} -WarningAction SilentlyContinue | Out-Null
    'ok'`);
  if (!/ok\s*$/.test(out)) throw new Error(`Azure session setup failed: ${out.slice(-500)}`);
  loadedArm = key;
}

async function arm(path, token) {
  const r = await fetch(`https://management.azure.com${path}`, {   headers: { Authorization: `Bearer ${token}`, 'Accept-Language': 'en-US' } });
  if (!r.ok) throw new Error(`ARM ${r.status} on ${path.split('?')[0]}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

// Azure roles that have eligible or active assignments at the subscription scope (or inherited), or the roles asked for.
async function azureRoleNames(tenantId, subscriptionId, wanted) {
  const token = await getArmToken(tenantId);
  if (!token) throw new Error('Not signed in to Azure. Call connect_tenant with service=azure first.');
  let sub = subscriptionId;
  if (!sub) {
    const subs = (await arm('/subscriptions?api-version=2022-12-01', token)).value ?? [];
    if (subs.length !== 1) throw new Error(`Pass subscriptionId. Subscriptions visible: ${subs.map((s) => `${s.displayName} (${s.subscriptionId})`).join(', ') || 'none'}`);
    sub = subs[0].subscriptionId;
  }
  if (wanted?.length) return { names: wanted, subscriptionId: sub };
  const names = new Set();
  for (const k of ['roleEligibilityScheduleInstances', 'roleAssignmentScheduleInstances']) {
    const j = await arm(`/subscriptions/${sub}/providers/Microsoft.Authorization/${k}?api-version=2020-10-01&$filter=atScope()`, token);
    for (const i of j.value ?? []) { const n = i.properties?.expandedProperties?.roleDefinition?.displayName; if (n) names.add(n.trim()); }
  }
  return { names: [...names], subscriptionId: sub };
}
// jsonOnly keeps just the last JSON line, dropping console chatter written by the module.
async function tenantTool(script, { jsonOnly = false, timeoutMs, post } = {}) {
  try {
    await ensureSession();
    const out = await pwsh.run(script, timeoutMs);
    if (post) return text(post(out));
    if (!jsonOnly) return text(out);
    const line = out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l));
    return text(line ?? out);
  } catch (e) { return fail(String(e.message ?? e)); }
}

const TID = z.string().optional().describe('Tenant GUID or domain. Defaults to the tenant you are signed in to (see connection_status).');
const CFG = z.string().optional().describe('Path to pim-config.json. Defaults to the path saved by the onboarding tool.');
const runningMsg = (v) => text({ status: 'running', ...v, message: `Still working (${v.elapsedSeconds}s). Tell the user it is in progress, then call job_status with this jobId to collect the result.`, nextSteps: [step('job_status', 'Collect the result when ready', { jobId: v.jobId })] });

// slow=true: if the tool takes more than ~40 s it returns a job handle and keeps working in the background.
function tenantToolReg(name, desc, shape, handler, { slow = false } = {}) {
  server.tool(name, desc, shape, async (args) => {
    await getToken().catch(() => null);
    const tenantId = args.tenantId ?? authState().tenantId;
    if (!tenantId) return fail('Not signed in. Ask the user which tenant (domain or ID) if you do not know it, call connect_tenant, show them the code and URL, wait until they confirm, then retry their original request.');
    const run = () => handler({ ...args, tenantId });
    return slow ? runOrDetach(name, run, { running: runningMsg }) : run();
  });
}

server.tool('job_status', 'Collect the result of a slow tool (plan, drift, analyze_pim_policies, create_starter_config) that returned status=running. Waits up to ~40 s; call again if it is still running. Without jobId lists the pending jobs.', {
  jobId: z.string().optional(),
}, async ({ jobId }) => {
  if (!jobId) return text({ pending: pendingJobs() });
  return jobStatus(jobId, { running: runningMsg, unknown: (id, known) => fail(`No job ${id}. Pending: ${known.join(', ') || 'none'}. Results are delivered once: re-run the tool if you lost it.`) });
});

const toBool = (v) => (typeof v === 'string' ? v.toLowerCase() === 'true' : !!v);
const csv = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

// Maps one Get-PIMEntraRolePolicy result to the config key names used by the Orchestrator.
// The module returns Approvers as a stringified list: @{"id"="...";"description"="...";"userType"="group"},
function parseApprovers(v) {
  if (!v) return undefined;
  const items = Array.isArray(v) ? v : [...String(v).matchAll(/"id"="([0-9a-fA-F-]{36})"(?:;"description"="([^"]*)")?/g)].map((m) => ({ id: m[1], description: m[2] }));
  const out = items.filter((i) => i?.id).map((i) => (i.description ? { id: i.id, description: i.description } : { id: i.id }));
  return out.length ? out : undefined;
}

function policyToConfig(p) {
  const o = {
    ActivationDuration: p.ActivationDuration,
    ActivationRequirement: csv(p.EnablementRules),
    ActiveAssignmentRequirement: csv(p.ActiveAssignmentRequirement),
    AuthenticationContext_Enabled: toBool(p.AuthenticationContext_Enabled) ? true : undefined,
    AuthenticationContext_Value: toBool(p.AuthenticationContext_Enabled) ? csv(p.AuthenticationContext_Value) : undefined,
    ApprovalRequired: toBool(p.ApprovalRequired),
    Approvers: toBool(p.ApprovalRequired) ? parseApprovers(p.Approvers) : undefined,
    AllowPermanentEligibleAssignment: toBool(p.AllowPermanentEligibleAssignment),
    MaximumEligibleAssignmentDuration: p.MaximumEligibleAssignmentDuration,
    AllowPermanentActiveAssignment: toBool(p.AllowPermanentActiveAssignment),
    MaximumActiveAssignmentDuration: p.MaximumActiveAssignmentDuration,
  };
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));
}

server.tool('connect_tenant', 'Start a read-only device-code sign-in to a tenant. service=graph (default) reads Entra roles; service=azure reads Azure role policies via ARM (separate sign-in, your own Azure RBAC applies). Returns a code to enter at the URL. Never use a tenant you are not allowed to read.', { tenantId: z.string().describe('Tenant GUID or domain'), service: z.enum(['graph', 'azure']).default('graph') }, async ({ tenantId, service }) => {
  try {
    if (service === 'azure') {
      loadedArm = null;
      const r = await beginAzureLogin(tenantId);
      return text(`${r.message}\nWhen done, call connection_status. Scope requested (read-only use): Azure Resource Manager user_impersonation, limited by your own Azure RBAC.`);
    }
    loadedToken = null;
    const r = await beginDeviceLogin(tenantId);
    return text(`${r.message}\nWhen done, call connection_status. Scopes requested (read-only): ${READ_SCOPES.join(', ')}`);
  } catch (e) { return fail(String(e.message ?? e)); }
});

server.tool('connection_status', 'Report whether the device-code sign-ins (graph and azure) completed.', {}, async () => {
  await getToken().catch(() => null);
  await getArmToken().catch(() => null);
  const s = authState(); const a = azureAuthState();
  return text({ tenantId: s.tenantId, signedIn: !!s.token, account: s.account, error: s.error, waitingForUser: !s.token && !s.error && !!s.pending, azure: { signedIn: !!a.token, tenantId: a.tenantId, error: a.error, waitingForUser: !a.token && !a.error && !!a.pending } });
});

tenantToolReg('who_has_role', 'List the LIVE Entra role eligible and active assignments from the tenant (read-only). Groups are expanded to their (transitive) members in `members`. Filter by role name and/or user principal name.', {
  tenantId: TID, roleName: z.string().optional(), userPrincipalName: z.string().optional(),
}, async ({ tenantId, roleName, userPrincipalName }) => {
  const f = [roleName ? `-rolename ${q(roleName)}` : '', userPrincipalName ? `-userPrincipalName ${q(userPrincipalName)}` : ''].join(' ');
  const expand = `foreach ($x in @($e + $a)) { if ($x.principalid -and $x.principaltype -like '*group') { $m = @(); try { $uri = 'v1.0/groups/' + $x.principalid + '/transitiveMembers?$select=displayName,userPrincipalName&$top=100'; while ($uri) { $r = Invoke-MgGraphRequest -Method GET -Uri $uri; $m += @($r.value | ForEach-Object { if ($_.userPrincipalName) { $_.userPrincipalName } else { $_.displayName } }); $uri = $r.'@odata.nextLink' } } catch { $m += ('(members unreadable: ' + $_.Exception.Message.Split([char]10)[0] + ')') }; $x | Add-Member -NotePropertyName members -NotePropertyValue $m -Force } };`;
  return tenantTool(`$e = @(Get-PIMEntraRoleEligibleAssignment -tenantID ${q(tenantId)} -summary ${f}); $a = @(Get-PIMEntraRoleActiveAssignment -tenantID ${q(tenantId)} -summary ${f}); ${expand} ${asJson('[pscustomobject]@{ eligible = $e; active = $a; note = $(if (@($e + $a | Where-Object { -not $_.principalid }).Count) { "Some rows come back from EasyPIM -summary without principal details (all fields null); they are real assignments that could not be resolved." }) }')}`);
});

tenantToolReg('prepare_assignment_removal', 'Prepare (never execute) the EasyPIM command that removes an Entra role assignment. Looks the assignment up live, checks it exists, adds warnings (protected role, group, break-glass name, last assignee) and returns the exact command for the user to run. Use this whenever the user asks to remove or revoke someone from an Entra role.', {
  tenantId: TID, roleName: z.string(), principal: z.string().describe('UPN, display name or object ID of the assignee'),
  assignmentType: z.enum(['active', 'eligible']).default('active'),
  justification: z.string().optional().describe('Reason recorded with the removal'),
}, async ({ tenantId, roleName, principal, assignmentType, justification }) => {
  try {
    await ensureSession();
    const T = assignmentType === 'active' ? 'Active' : 'Eligible';
    const out = await pwsh.run(asJson(`@(Get-PIMEntraRole${T}Assignment -tenantID ${q(tenantId)} -summary -rolename ${q(roleName)})`), 300000);
    const rows = [].concat(JSON.parse(out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l)) ?? '[]'));
    const p = principal.trim().toLowerCase();
    const exact = rows.filter((r) => [r.principalid, r.principalname, r.principalEmail].some((v) => v && String(v).toLowerCase() === p));
    const near = rows.filter((r) => [r.principalname, r.principalEmail].some((v) => v && String(v).toLowerCase().includes(p)));
    const hit = exact.length ? exact : near;
    if (hit.length !== 1) return fail(hit.length ? `Several assignments match: ${hit.map((r) => `${r.principalname} (${r.principalid})`).join(', ')}. Ask the user which one.` : `No ${assignmentType} assignment of "${roleName}" matches "${principal}". Current ${assignmentType} assignees: ${rows.map((r) => r.principalname).join(', ') || 'none'}. Nothing to remove.`);
    const a = hit[0];
    const warnings = [];
    if (EASYPIM_PROTECTED_ENTRA.includes(roleName)) warnings.push(`${roleName} is an EasyPIM protected role: double-check this is intended.`);
    if (/group$/i.test(a.principaltype ?? '')) warnings.push('This is a GROUP assignment: every member of the group loses the role.');
    if (/break|\bbg\b|emergency|glass/i.test(`${a.principalname} ${a.principalEmail}`)) warnings.push('The name suggests a break-glass account. Removing it can lock you out in an emergency.');
    if (rows.length === 1) warnings.push(`This is the only ${assignmentType} assignment of ${roleName}: nobody would hold the role this way afterwards.`);
    if (assignmentType === 'active' && !a.endDateTime) warnings.push('Permanent active assignment: removing it takes effect immediately.');
    const just = justification ?? `Removed ${a.principalname} from ${roleName}`;
    const command = `Remove-PIMEntraRole${T}Assignment -tenantID ${q(tenantId)} -principalID ${q(a.principalid)} -rolename ${q(roleName)} -justification ${q(just)}`;
    return text({
      nothingWasExecuted: true,
      willRemove: { role: roleName, type: assignmentType, principal: a.principalname, principalType: a.principaltype, principalId: a.principalid, start: a.startDateTime, end: a.endDateTime ?? 'permanent' },
      warnings,
      runThisInPowerShell: [`Connect-MgGraph -TenantId ${q(tenantId)} -Scopes 'RoleManagement.ReadWrite.Directory'`, command],
      afterwards: 'Ask me to check who has the role again to confirm.',
      rulesForTheAssistant: 'Show the warnings and the command exactly as returned. Do not say the action was done and do not run it yourself: the user runs it.',
    });
  } catch (e) { return fail(String(e.message ?? e)); }
});

tenantToolReg('get_role_policy', 'Read the LIVE PIM policy settings of Entra roles from the tenant (read-only). Use this, not the config file, to answer what a role is currently set to.', {
  tenantId: TID, roleNames: z.array(z.string()).min(1),
}, async ({ tenantId, roleNames }) => tenantTool(asJson(`Get-PIMEntraRolePolicy -tenantID ${q(tenantId)} -rolename @(${roleNames.map(q).join(',')})`), { jsonOnly: true }));

tenantToolReg('drift', 'Compare a config file with the live tenant policies (Test-PIMPolicyDrift, read-only).', {
  tenantId: TID, configPath: CFG,
}, async ({ tenantId, configPath }) => tenantTool(asJson(`Test-PIMPolicyDrift -TenantId ${q(tenantId)} -ConfigPath ${q(pickConfigPath(configPath))} -PassThru`), { jsonOnly: true, timeoutMs: 600000, post: (out) => {
  const line = out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l)) ?? out;
  let rows; try { rows = [].concat(JSON.parse(line)); } catch { return line; }
  const drifted = rows.filter((r) => r && String(r.Status ?? r.status ?? '') !== 'Match');
  const file = writeArtifact('drift', 'json', rows);
  return { report: file, rows: rows.length, matching: rows.length - drifted.length, drifted: drifted.length, differences: drifted.slice(0, 40),
    nextSteps: drifted.length ? [step('plan', 'Preview what the Orchestrator would change to realign the tenant', { configPath })] : [step('analyze_pim_policies', 'No drift: look for consolidation opportunities')] };
} }), { slow: true });

// One "[MATCH]" line per unchanged assignment floods the model context on large tenants: keep the count only.
function condensePlan(out) {
  const lines = out.split(/\r?\n/);
  const match = lines.filter((l) => /\[MATCH\]/.test(l));
  if (match.length < 20) return out;
  const kept = lines.filter((l) => !/\[MATCH\]/.test(l));
  const i = kept.findIndex((l) => /\[ASSIGN\]|Assignment processing/.test(l));
  kept.splice(i >= 0 ? i : 0, 0, `(${match.length} assignments already match the config, lines omitted)`);
  return kept.join('\n');
}

// The full report goes to a file, the model gets the condensed text plus what to do next.
function planResult(configPath, mode) {
  return (out) => {
    const full = writeArtifact('plan', 'txt', out);
    const rm = out.match(/Found (\d+) assignments? to remove/i);
    const removals = rm ? Number(rm[1]) : 0;
    const nextSteps = [];
    if (removals) nextSteps.push(step('create_starter_config', `${removals} assignments would be removed. Export them into the config (or add their principals to ProtectedUsers) before running ${mode} for real`));
    else if (mode === 'initial') nextSteps.push(step('lint_config', 'Plan removes nothing: lint, then the user can run the Orchestrator themselves (this server never applies)'));
    nextSteps.push(step('drift', 'Compare config and tenant policies', { configPath }));
    return `${condensePlan(out)}\n\n--- full report: ${full}\n--- nextSteps: ${JSON.stringify(nextSteps)}`;
  };
}

tenantToolReg('plan', 'Preview what the Orchestrator would change (WhatIf, nothing is applied). Works on a temporary copy of the config with telemetry off, so your file is never touched. WARNING for mode=initial: cleanup considers ALL roles of the tenant, not only roles present in the config. Check the "Found N assignments to remove" list before anyone runs initial for real.', {
  tenantId: TID, configPath: CFG,
  mode: z.enum(['delta', 'initial']).default('delta').describe('initial may list removals of assignments not in the config'),
  skipAssignments: z.boolean().default(false), skipPolicies: z.boolean().default(false),
}, async ({ tenantId, configPath: cp, mode, skipAssignments, skipPolicies }) => {
  let configPath;
  try { configPath = pickConfigPath(cp); } catch (e) { return fail(String(e.message ?? e)); }
  return tenantTool(`
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('easypim-plan-' + [guid]::NewGuid() + '.json')
  try {
    $cfg = Get-Content -Raw ${q(configPath)} | ConvertFrom-Json -AsHashtable
    $cfg['TelemetrySettings'] = @{ ALLOW_TELEMETRY = $false }
    $cfg | ConvertTo-Json -Depth 20 | Set-Content $tmp -Encoding utf8
    $ErrorActionPreference = 'Continue'
    Invoke-EasyPIMOrchestrator -ConfigFilePath $tmp -TenantId ${q(tenantId)} -Mode ${mode} -WhatIf ${skipAssignments ? '-SkipAssignments' : ''} ${skipPolicies ? '-SkipPolicies' : ''} *>&1 | Out-String -Width 300
  } finally { Remove-Item $tmp -ErrorAction SilentlyContinue }`, { timeoutMs: 900000, post: planResult(configPath, mode) });
  }, { slow: true });

tenantToolReg('export_current_state', 'Build a config skeleton (EntraRoles.Policies) from the live policies of the given Entra roles and validate it against the schema. Read-only. Covers core policy fields and approvers, not notifications.', {
  tenantId: TID, roleNames: z.array(z.string()).min(1).max(30),
}, async ({ tenantId, roleNames }) => {
  try {
    await ensureSession();
    const out = await pwsh.run(asJson(`Get-PIMEntraRolePolicy -tenantID ${q(tenantId)} -rolename @(${roleNames.map(q).join(',')})`));
    const line = out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l));
    const list = [].concat(JSON.parse(line));
    const config = { EntraRoles: { Policies: Object.fromEntries(list.map((p) => [p.RoleName, policyToConfig(p)])) } };
    return text({ validation: check(config), config });
  } catch (e) { return fail(String(e.message ?? e)); }
});

const EASYPIM_PROTECTED_AZURE = ['Owner', 'User Access Administrator'];
const EASYPIM_PROTECTED_ENTRA = ['Global Administrator', 'Privileged Role Administrator', 'Security Administrator', 'User Access Administrator'];
const OBSERVATION_CONTEXT = {
  'standing-active-assignment': 'Break-glass accounts, service principals or automation that cannot activate, or assignments made before PIM was adopted. Confirm each assignee before acting.',
  'group-holds-role': 'Role-assignable groups are a normal pattern. Review who can change the group membership, since that controls the role.',
  'permanent-active': 'Break-glass or emergency accounts, or service principals that cannot activate. Check the actual assignments before acting.',
  'permanent-eligible': 'Common for stable admin roles. Many organisations accept it for a small named group and review access periodically.',
  'no-mfa': 'MFA may be enforced by Conditional Access instead (not read by this tool), so this can be a false positive.',
  'no-justification': 'Some low-risk roles do not need one. Your policy decides.',
  'long-activation': 'A long window may match a real shift pattern. Weigh against re-activation friction.',
  'privileged-no-approval': 'Approval adds a delay and needs available approvers. Make sure approvers exist before requiring it, or people can be locked out.',
  'approval-no-approvers': 'Entra may fall back to Privileged Role Administrators when none are listed. Verify in the portal, the approver list is only checked for emptiness here.',
  'activation-alert-silent': 'Alerts may be sent by other means (SIEM, Entra audit alerts). Notification content beyond this one rule is not analysed.',
};

const PERM_END = (e) => !e || String(e).startsWith('9999');

// Current assignments as plain facts: one row per schedule instance.
async function entraAssignments() {
  const out = await pwsh.run(`
    $rows = @()
    foreach ($k in 'eligible','active') {
      $u = if ($k -eq 'eligible') { 'roleEligibilityScheduleInstances' } else { 'roleAssignmentScheduleInstances' }
      $uri = 'v1.0/roleManagement/directory/' + $u + '?$expand=principal,roleDefinition&$top=200'
      while ($uri) {
        $r = Invoke-MgGraphRequest -Method GET -Uri $uri
        foreach ($i in $r.value) { $rows += [pscustomobject]@{ kind = $k; role = $i.roleDefinition.displayName; ptype = ($i.principal.'@odata.type' -replace '#microsoft.graph.',''); pname = $i.principal.userPrincipalName; pdisplay = $i.principal.displayName; pid = $i.principalId; atype = $i.assignmentType; start = $i.startDateTime; end = $i.endDateTime; scope = $i.directoryScopeId } }
        $uri = $r.'@odata.nextLink'
      }
    }
    ConvertTo-Json -Compress -InputObject @($rows)`, 600000);
  return JSON.parse(out.split(/\r?\n/).reverse().find((l) => /^\s*\[/.test(l)) ?? '[]').map((r) => ({ ...r, permanent: PERM_END(r.end), name: r.pname || r.pdisplay }));
}

async function azureAssignments(tenantId, sub) {
  const token = await getArmToken(tenantId);
  const rows = [];
  for (const [kind, k] of [['eligible', 'roleEligibilityScheduleInstances'], ['active', 'roleAssignmentScheduleInstances']]) {
    let path = `/subscriptions/${sub}/providers/Microsoft.Authorization/${k}?api-version=2020-10-01&$filter=atScope()`;
    while (path) {
      const j = await arm(path, token);
      for (const i of j.value ?? []) {
        const p = i.properties; const x = p.expandedProperties;
        rows.push({ kind, role: x?.roleDefinition?.displayName?.trim(), ptype: p.principalType, name: x?.principal?.email || x?.principal?.displayName, atype: p.assignmentType, permanent: PERM_END(p.endDateTime) });
      }
      path = j.nextLink ? j.nextLink.replace('https://management.azure.com', '') : null;
    }
  }
  return rows;
}

// Counts plus two observations about standing (permanent, non-activated) access.
function summariseAssignments(rows, protectedSet) {
  const byRole = {};
  for (const r of rows) {
    if (!r.role) continue;
    const s = (byRole[r.role] ??= { eligible: 0, eligiblePermanent: 0, activeActivated: 0, activeDirect: 0, activeDirectPermanent: 0, principalTypes: {} });
    s.principalTypes[r.ptype] = (s.principalTypes[r.ptype] ?? 0) + 1;
    if (r.kind === 'eligible') { s.eligible++; if (r.permanent) s.eligiblePermanent++; }
    else if (r.atype === 'Activated') s.activeActivated++;
    else { s.activeDirect++; if (r.permanent) s.activeDirectPermanent++; }
  }
  const who = (role, f) => rows.filter((r) => r.role === role && f(r)).map((r) => r.name).filter(Boolean).slice(0, 10);
  const direct = Object.entries(byRole).filter(([, s]) => s.activeDirectPermanent > 0).map(([n]) => n);
  const groupHeld = Object.entries(byRole).filter(([, s]) => (s.principalTypes.group ?? 0) + (s.principalTypes.Group ?? 0) > 0).map(([n]) => n);
  const observations = [];
  if (direct.length) observations.push({ id: 'standing-active-assignment', what: 'These roles have assignees with a permanent ACTIVE assignment that bypasses activation (no just-in-time). Current assignees are listed under assignments.standingActiveAssignees.', roles: direct, legitimateReasons: OBSERVATION_CONTEXT['standing-active-assignment'] });
  if (groupHeld.length) observations.push({ id: 'group-holds-role', what: 'A group holds these roles, so the real population is the group membership, which this analysis does not list.', roles: groupHeld, legitimateReasons: OBSERVATION_CONTEXT['group-holds-role'] });
  return {
    facts: { kind: 'Current assignments, counted from the live tenant. Facts, not judgements.', perRole: byRole, standingActiveAssignees: Object.fromEntries(direct.map((n) => [n, who(n, (r) => r.kind === 'active' && r.atype !== 'Activated' && r.permanent)])) },
    observations,
  };
}

tenantToolReg('analyze_pim_policies', 'EasyPIM: analyse the LIVE PIM role policies AND current assignments (Entra roles, or Azure roles with kind=azure) only. Not a general tenant or security analysis. No config file needed. Returns (1) a behaviour-neutral template refactoring with an equivalence proof, (2) heuristic observations to review (not an audit, each with legitimate exceptions, protected roles flagged), (3) what was NOT assessed. Never invent target values beyond this output. Read-only. By default covers roles that have assignments; scope=all covers every built-in role (slower).', {
  tenantId: TID,
  kind: z.enum(['entra', 'azure']).default('entra').describe('entra = Entra directory roles, azure = Azure RBAC roles of one subscription (needs connect_tenant service=azure)'),
  subscriptionId: z.string().optional().describe('Azure only. Defaults to the single visible subscription.'),
  roles: z.array(z.string()).optional().describe('Azure only. Role names to analyse. Defaults to roles that have assignments.'),
  scope: z.enum(['assigned', 'all']).default('assigned').describe('Entra only'),
  outputPath: z.string().optional().describe('Write the proposed template-based config to this NEW file (must not exist)'),
}, async ({ tenantId, scope, outputPath, kind, subscriptionId, roles }) => {
  try {
    if (outputPath && existsSync(outputPath)) return fail(`Refusing to overwrite ${outputPath}.`);
    const azure = kind === 'azure';
    let names; let sub;
    if (azure) {
      ({ names, subscriptionId: sub } = await azureRoleNames(tenantId, subscriptionId, roles));
      if (!names.length) return fail('No Azure roles found to analyse.');
      await ensureSession();
      await ensureAzureSession(tenantId, sub);
    } else {
    await ensureSession();
    const listOut = await pwsh.run(`
      $defs = (Invoke-MgGraphRequest -Method GET -Uri "v1.0/roleManagement/directory/roleDefinitions").value
      $names = @($defs | Where-Object { $_.isBuiltIn } | ForEach-Object { $_.displayName })
      ${scope === 'assigned' ? `
      $ids = @()
      foreach ($u in 'roleEligibilityScheduleInstances','roleAssignmentScheduleInstances') {
        $r = Invoke-MgGraphRequest -Method GET -Uri "v1.0/roleManagement/directory/$u"
        $ids += @($r.value | ForEach-Object { $_.roleDefinitionId })
      }
      $ids = $ids | Select-Object -Unique
      $names = @($defs | Where-Object { $_.isBuiltIn -and $ids -contains $_.id } | ForEach-Object { $_.displayName })` : ''}
      ConvertTo-Json -Compress -InputObject @($names)`);
    names = JSON.parse(listOut.split(/\r?\n/).reverse().find((l) => /^\s*\[/.test(l)) ?? '[]');
    if (!names.length) return fail('No roles found to analyse.');
    }
    const policies = [];
    for (let i = 0; i < names.length; i += 20) {
      const chunk = names.slice(i, i + 20);
      const cmd = azure
        ? `Get-PIMAzureResourcePolicy -tenantID ${q(tenantId)} -subscriptionID ${q(sub)} -rolename @(${chunk.map(q).join(',')})`
        : `Get-PIMEntraRolePolicy -tenantID ${q(tenantId)} -rolename @(${chunk.map(q).join(',')})`;
      const out = await pwsh.run(asJson(cmd), 600000);
      policies.push(...[].concat(JSON.parse(out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l)))));
    }
    const config = azure
      ? { AzureRoles: { Policies: Object.fromEntries(policies.map((p) => [p.RoleName, { Scope: `/subscriptions/${sub}`, ...policyToConfig(p) }])) } }
      : { EntraRoles: { Policies: Object.fromEntries(policies.map((p) => [p.RoleName, policyToConfig(p)])) } };
    const r = propose(config, { live: true });
    let written;
    if (outputPath) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify(r.config, null, 2), { flag: 'wx' });
      written = outputPath;
    } else if (r.equivalent) written = writeArtifact('analysis-config', 'json', r.config);
    const { bestPractices, ...analysis } = r.analysis;
    const protectedSet = new Set(azure ? EASYPIM_PROTECTED_AZURE : EASYPIM_PROTECTED_ENTRA);
    const observations = bestPractices.map((b) => ({
      id: b.id,
      what: b.message,
      roles: b.appliesTo.map((p) => p.split('/')[3]),
      protectedRolesAmongThem: b.appliesTo.map((p) => p.split('/')[3]).filter((n) => protectedSet.has(n)),
      legitimateReasons: OBSERVATION_CONTEXT[b.id] ?? 'Depends on your risk decisions.',
    }));
    const rawObservations = [];
    const flag = (id, what, roles) => { if (roles.length) rawObservations.push({ id, what, roles, protectedRolesAmongThem: roles.filter((n) => protectedSet.has(n)), legitimateReasons: OBSERVATION_CONTEXT[id] }); };
    flag('approval-no-approvers', 'Approval is required but no approver is listed in the policy. Check who actually approves.', policies.filter((p) => toBool(p.ApprovalRequired) && !String(p.Approvers ?? '').trim()).map((p) => p.RoleName));
    flag('activation-alert-silent', 'Activation alert notification has no default recipient and no extra recipient, so nobody is alerted when this role is activated.', policies.filter((p) => toBool(p.Notification_Activation_Alert_isDefaultRecipientEnabled) === false && !String(p.Notification_Activation_Alert_Recipients ?? '').trim()).map((p) => p.RoleName));
    observations.push(...rawObservations);
    const items = azure ? await azureAssignments(tenantId, sub) : await entraAssignments();
    const assignments = summariseAssignments(items, protectedSet);
    for (const o of assignments.observations) observations.push({ ...o, protectedRolesAmongThem: o.roles.filter((n) => protectedSet.has(n)) });
    const nextSteps = [];
    if (!azure) nextSteps.push(step('create_starter_config', 'Turn this tenant into a first config (policies + assignments) you can version', { path: 'pim-config.json' }));
    if (written) nextSteps.push(step('diff_configs', 'Review the template refactoring against a starter config once created', { pathB: written }));
    for (const o of observations.filter((x) => x.protectedRolesAmongThem?.length === 0).slice(0, 1)) nextSteps.push(step('get_role_policy', `Check live settings for observation "${o.id}"`, { roleNames: o.roles.slice(0, 5) }));
    nextSteps.push(step('who_has_role', 'Drill into who holds the roles that stand out'));
    const report = writeArtifact('analysis-report', 'md', [
      `# EasyPIM analysis (${azure ? 'Azure' : 'Entra'}), ${new Date().toISOString().slice(0, 10)}`,
      `Roles analysed: ${names.length}`, '', '## Assignments', '```json', JSON.stringify(assignments.facts, null, 2), '```', '',
      `## Refactoring (equivalent: ${r.equivalent})`, '```json', JSON.stringify(analysis, null, 2), '```', '',
      '## Observations (heuristics to review, not an audit)', ...observations.map((o) => `- **${o.id}**: ${o.what} Roles: ${o.roles.join(', ')}`),
    ].join('\n'));
    return text({
      rolesAnalysed: names.length,
      report,
      nextSteps,
      assignments: { kind: assignments.facts.kind, summary: assignments.facts.summary, standingActiveAssignees: assignments.facts.standingActiveAssignees, perRole: `${Object.keys(assignments.facts.perRole ?? {}).length} roles, see report` },
      ...(azure ? { subscriptionId: sub } : {}),
      refactoring: {
        kind: 'Behaviour-neutral: same effective settings for every role, fewer definitions. Proven by comparing the effective policy before and after.',
        equivalent: r.equivalent, written, ...analysis, validation: check(r.config),
      },
      observations: { kind: 'Heuristic observations to REVIEW, not requirements and not an audit. Each has legitimate exceptions.', items: observations.map((o) => ({ ...o, roles: o.roles.slice(0, 8), rolesTotal: o.roles.length })) },
      easypimProtectedRoles: { roles: [...protectedSet].filter((n) => names.includes(n)), note: 'EasyPIM Orchestrator refuses to modify these unless -AllowProtectedRoles is used. Reading them is allowed.' },
      trust: {
        nothingWasChanged: true,
        notAssessed: ['Approver identities and most notification settings (only "approval required but list empty" and "silent activation alert" are checked)', 'Conditional Access and authentication-context content', 'Whether each assignee is still needed, last sign-in and activation history (only the current assignments are counted)', 'PIM for Groups and the other scope (Entra vs Azure) unless analysed separately', 'Break-glass account design'],
        rulesForTheAssistant: 'Report only what is in this output. Do NOT invent target values (durations, approvers, new templates) as if produced by the tool: label any such suggestion as your own opinion. Do not call this a security audit. Any change must be reviewed by a human and checked with a WhatIf plan first.',
      },
    });
  } catch (e) { return fail(String(e.message ?? e)); }
}, { slow: true });

tenantToolReg('resolve_principals', 'Resolve Entra object IDs to names (users and groups, read-only). Give ids, or a config path to resolve ProtectedUsers and every GUID found in the config.', {
  tenantId: TID, ids: z.array(z.string()).optional(), configPath: z.string().optional(),
}, async ({ tenantId, ids, configPath }) => {
  try {
    const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    const one = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const found = new Set((ids ?? []).filter((i) => one.test(i)).map((i) => i.toLowerCase()));
    const protectedIds = new Set();
    if (configPath) {
      const cfg = load({ path: configPath });
      for (const m of JSON.stringify(cfg).match(guid) ?? []) found.add(m.toLowerCase());
      for (const m of JSON.stringify(cfg.ProtectedUsers ?? []).match(guid) ?? []) protectedIds.add(m.toLowerCase());
    }
    const all = [...found].slice(0, 100);
    if (!all.length) return fail('No object IDs to resolve.');
    await ensureSession();
    const out = await pwsh.run(`
      $r = Invoke-MgGraphRequest -Method POST -Uri 'v1.0/directoryObjects/getByIds' -Body (@{ ids = @(${all.map(q).join(',')}); types = @('user','group') } | ConvertTo-Json) -ContentType 'application/json'
      @($r.value | ForEach-Object { [pscustomobject]@{ id = $_.id; type = ($_.'@odata.type' -replace '#microsoft.graph.',''); displayName = $_.displayName; userPrincipalName = $_.userPrincipalName } }) | ConvertTo-Json -Compress -AsArray`);
    const line = out.split(/\r?\n/).reverse().find((l) => /^\s*\[/.test(l));
    const byId = new Map(JSON.parse(line ?? '[]').map((r) => [r.id.toLowerCase(), r]));
    const rows = all.map((id) => ({ id, protected: protectedIds.has(id), ...(byId.get(id) ?? { type: 'not found', note: 'not a user or group (service principal, deleted or wrong tenant)' }) }));
    return text(rows);
  } catch (e) { return fail(String(e.message ?? e)); }
});

const ONBOARDING_GUIDE = 'Walk the user through the steps one at a time, in their language, with short messages. Do the step yourself when a tool exists. Never apply changes to the tenant: this server is read-only.';

server.tool('onboarding', 'Guided first-run setup. Reports what is ready (modules, sign-in, config file) and the single next step. Call it first when the user is new, has no config, or asks how to start. Pass configPath to save an existing config as the default.', {
  configPath: z.string().optional().describe('Existing config to use by default from now on'),
}, async ({ configPath }) => {
  try {
    if (configPath) {
      if (!existsSync(configPath)) return fail(`File not found: ${configPath}`);
      saveSettings({ configPath });
    }
    await getToken().catch(() => null);
    const auth = authState();
    const modOut = await pwsh.run(`@('EasyPIM','EasyPIM.Orchestrator') | ForEach-Object { [pscustomobject]@{ name = $_; found = [bool](Get-Module -ListAvailable $_) } } | ConvertTo-Json -Compress -AsArray`);
    const mods = JSON.parse(modOut.split(/\r?\n/).reverse().find((l) => /^\s*\[/.test(l)) ?? '[]');
    const modulesOk = [CORE, ORCH].every((p, i) => existsSync(p) || mods[i]?.found);
    const saved = loadSettings().configPath;
    const configOk = !!saved && existsSync(saved);
    const steps = [
      { step: 'modules', done: modulesOk, detail: modulesOk ? 'EasyPIM and EasyPIM.Orchestrator found' : 'Install: Install-Module EasyPIM, EasyPIM.Orchestrator -Scope CurrentUser' },
      { step: 'sign-in', done: !!auth.token, detail: auth.token ? `Signed in to ${auth.tenantId} as ${auth.account ?? 'unknown'}` : 'Ask the user for the tenant (GUID or domain), then call connect_tenant and show the device code' },
      { step: 'config', done: configOk, detail: configOk ? `Default config: ${saved}` : 'No config yet. If the user has one, call onboarding with configPath, then offer rationalize_config (an old config usually has duplicated policies that templates would simplify). Otherwise call create_starter_config to build one from the live tenant' },
    ];
    const next = steps.find((s) => !s.done);
    return text({ guide: ONBOARDING_GUIDE, settingsFile: SETTINGS_PATH, steps, next: next ? next.step : 'ready: suggest lint_config, drift, then plan' });
  } catch (e) { return fail(String(e.message ?? e)); }
});

// Orchestrator Assignments.EntraRoles from live schedule instances: tenant-wide direct assignments only
// (activations and scoped assignments are not config material). Permanent assignments carry no duration.
function assignmentsConfig(rows, roleNames) {
  const wanted = new Set(roleNames);
  const byRole = new Map();
  let skipped = 0;
  for (const r of rows) {
    if (!wanted.has(r.role) || !r.pid) continue;
    if (r.atype === 'Activated' || (r.scope && r.scope !== '/')) { skipped++; continue; }
    const a = { principalId: r.pid, principalType: { user: 'User', group: 'Group', servicePrincipal: 'ServicePrincipal' }[r.ptype] ?? 'User', assignmentType: r.kind === 'eligible' ? 'Eligible' : 'Active' };
    if (!PERM_END(r.end) && r.start) {
      const days = Math.max(1, Math.ceil((new Date(r.end) - new Date(r.start)) / 86400000));
      a.duration = `P${days}D`;
    }
    byRole.set(r.role, [...(byRole.get(r.role) ?? []), a]);
  }
  const EntraRoles = [...byRole].map(([roleName, assignments]) => ({ roleName, assignments }));
  return { EntraRoles, count: EntraRoles.reduce((n, e) => n + e.assignments.length, 0), skipped };
}

tenantToolReg('create_starter_config', 'Create a first pim-config.json from the LIVE tenant for users who have no config yet: protects the signed-in account and exports the current policy of the given Entra roles, and by default their current direct assignments (so an initial-mode run does not remove them). Writes the file only if it does not exist, validates it, and saves it as the default config. Read-only on the tenant.', {
  tenantId: TID,
  path: z.string().describe('Where to create the file, for example C:\\\\Users\\\\me\\\\pim-config.json'),
  roleNames: z.array(z.string()).min(1).max(150).optional().describe('Roles to export. Omit to export EVERY role that has a direct assignment (recommended: initial-mode cleanup looks at all roles, so roles missing from the config would have their assignments removed)'),
  includeAssignments: z.boolean().default(true).describe('Also export current tenant-wide direct Entra assignments (eligible and active) of these roles'),
}, async ({ tenantId, path, roleNames: askedRoles, includeAssignments }) => {
  try {
    if (existsSync(path)) return fail(`Refusing to overwrite ${path}. Choose another path.`);
    await ensureSession();
    const me = await pwsh.run(`(Invoke-MgGraphRequest -Method GET -Uri 'v1.0/me?$select=id').id`);
    const myId = me.split(/\r?\n/).map((l) => l.trim()).reverse().find((l) => /^[0-9a-f-]{36}$/i.test(l));
    if (!myId) return fail('Could not read the signed-in user id.');
    let rows = [];
    if (includeAssignments || !askedRoles) rows = await entraAssignments();
    const roleNames = askedRoles ?? (rows.length ? [...new Set(rows.filter((r) => r.pid && r.role && r.atype !== 'Activated').map((r) => r.role))].sort() : ['Global Administrator', 'Privileged Role Administrator', 'Security Administrator']);
    const out = await pwsh.run(asJson(`Get-PIMEntraRolePolicy -tenantID ${q(tenantId)} -rolename @(${roleNames.map(q).join(',')})`), 600000);
    const list = [].concat(JSON.parse(out.split(/\r?\n/).reverse().find((l) => /^\s*[[{]/.test(l))));
    const config = {
      ProtectedUsers: [myId],
      EntraRoles: { Policies: Object.fromEntries(list.map((p) => [p.RoleName, policyToConfig(p)])) },
    };
    let assignmentInfo;
    if (includeAssignments) {
      const a = assignmentsConfig(rows, roleNames);
      if (a.count) config.Assignments = { EntraRoles: a.EntraRoles };
      assignmentInfo = { exported: a.count, notExported: a.skipped };
      if (a.skipped) assignmentInfo.warning = `${a.skipped} assignments (administrative-unit scoped or activations) cannot be expressed in the config. Verified live: an initial-mode run would REMOVE them. Add their principals to ProtectedUsers or use delta mode.`;
    }
    const validation = check(config);
    if (!validation.valid) return fail({ message: 'Generated config is invalid, nothing written.', validation });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(config, null, 2), { flag: 'wx' });
    saveSettings({ configPath: path });
    return text({ created: path, protectedUser: myId, roles: Object.keys(config.EntraRoles.Policies), assignments: assignmentInfo, nextSteps: [step('lint_config', 'Check the generated config', { path }), step('drift', 'Confirm it mirrors the tenant', { configPath: path }), step('plan', `WhatIf in initial mode: any "assignments to remove" are things the config does not cover${assignmentInfo?.notExported ? ` (${assignmentInfo.notExported} known scoped ones)` : ''}`, { configPath: path, mode: 'initial' }), step('rationalize_config', 'Merge duplicated policies into templates', { path })] });
  } catch (e) { return fail(String(e.message ?? e)); }
}, { slow: true });

server.prompt('easypim', 'Start here: what can EasyPIM MCP do for me?', async () => ({
  messages: [{ role: 'user', content: { type: 'text', text: 'I use EasyPIM. Call the onboarding tool first and tell me in one line what is ready. Then offer me this menu in my language and wait for my choice: (1) analyse my tenant PIM policies and assignments, (2) migrate an inherited tenant to a clean EasyPIM config, (3) check drift between my config and the tenant, (4) who has a given role, (5) validate or clean up a config file. Keep each answer short and always propose the next step.' } }],
}));

server.prompt('onboarding', 'Set up EasyPIM MCP step by step', async () => ({
  messages: [{ role: 'user', content: { type: 'text', text: 'Help me get started with EasyPIM. Call the onboarding tool and guide me one step at a time.' } }],
}));

process.on('exit', () => pwsh.stop());
await server.connect(new StdioServerTransport());
