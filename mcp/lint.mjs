// Offline business-rule lint and config diff for EasyPIM Orchestrator configs.
const POLICY_KEYS = ['Template', 'ActivationDuration', 'ActivationRequirement', 'ApprovalRequired', 'Approvers', 'MaximumEligibleAssignmentDuration', 'MaximumActiveAssignmentDuration'];
const LEGACY = ['EntraIDRoles', 'EntraIDRolesActive', 'AzureRoles', 'AzureRolesActive', 'GroupRoles', 'GroupRolesActive'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isPolicy = (o) => isObj(o) && POLICY_KEYS.some((k) => k in o);
const hasValue = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '');

// Finds every policy object under a Policies section (object keyed by role, nested scopes, or arrays).
function* policies(node, path) {
  if (Array.isArray(node)) { for (const [i, p] of node.entries()) yield* policies(p, `${path}[${i}]`); return; }
  if (!isObj(node)) return;
  if (isPolicy(node)) { yield [path, node]; return; }
  for (const [k, v] of Object.entries(node)) yield* policies(v, `${path}/${k}`);
}

export function lintConfig(cfg) {
  const findings = [];
  const add = (severity, path, message) => findings.push({ severity, path, message });
  const templates = isObj(cfg.PolicyTemplates) ? cfg.PolicyTemplates : {};

  for (const [name, tpl] of Object.entries(templates)) {
    if (isPolicy(tpl)) checkPolicy(`/PolicyTemplates/${name}`, tpl, true);
  }
  for (const section of ['EntraRoles', 'AzureRoles', 'GroupRoles']) {
    const node = cfg[section]?.Policies;
    if (node === undefined) continue;
    for (const [path, p] of policies(node, `/${section}/Policies`)) checkPolicy(path, p, false);
  }
  for (const key of ['EntraRolePolicies', 'AzureRolePolicies', 'GroupPolicies']) {
    for (const [path, p] of policies(cfg[key], `/${key}`)) checkPolicy(path, p, false);
  }

  function checkPolicy(path, p, isTemplate) {
    if (!isTemplate && typeof p.Template === 'string' && p.Template && !(p.Template in templates)) {
      add('error', path, `Template '${p.Template}' is not defined in PolicyTemplates.`);
    }
    const req = String(p.ActivationRequirement ?? '');
    if (/AuthenticationContext/i.test(req)) {
      add('warning', path, "ActivationRequirement contains 'AuthenticationContext', which is not a real value: the module removes it with a warning. Use the AuthenticationContext_* settings instead.");
    }
    if (p.ApprovalRequired === true && !hasValue(p.Approvers) && !(p.Template && hasValue(templates[p.Template]?.Approvers))) {
      add('warning', path, 'ApprovalRequired is true but no Approvers are defined (directly or through the template).');
    }
  }

  const hasAssignments = ['Assignments', 'EntraRoles', 'AzureRoles', 'GroupRoles'].some((k) => cfg[k]?.Assignments !== undefined || (k === 'Assignments' && cfg[k] !== undefined));
  if (hasAssignments && !hasValue(cfg.ProtectedUsers)) {
    add('warning', '/ProtectedUsers', 'No ProtectedUsers defined. In initial mode, assignments that are not in the configuration are removed, including break-glass accounts.');
  }
  for (const k of LEGACY) {
    const legacyShape = k.startsWith('EntraID') || k.endsWith('Active') || Array.isArray(cfg[k]);
    if (k in cfg && legacyShape) add('info', `/${k}`, 'Legacy root section: still supported, but the newer sections are preferred.');
  }
  return { errorCount: findings.filter((f) => f.severity === 'error').length, warningCount: findings.filter((f) => f.severity === 'warning').length, findings };
}

function flatten(v, path = '', out = {}) {
  if (isObj(v)) { for (const [k, x] of Object.entries(v)) flatten(x, `${path}/${k}`, out); if (!Object.keys(v).length) out[path || '/'] = {}; }
  else if (Array.isArray(v)) { v.forEach((x, i) => flatten(x, `${path}[${i}]`, out)); if (!v.length) out[path || '/'] = []; }
  else out[path || '/'] = v;
  return out;
}

export function diffConfigs(a, b, limit = 200) {
  const fa = flatten(a); const fb = flatten(b);
  const added = []; const removed = []; const changed = [];
  for (const k of Object.keys(fb)) if (!(k in fa)) added.push({ path: k, value: fb[k] });
  for (const k of Object.keys(fa)) {
    if (!(k in fb)) removed.push({ path: k, value: fa[k] });
    else if (JSON.stringify(fa[k]) !== JSON.stringify(fb[k])) changed.push({ path: k, from: fa[k], to: fb[k] });
  }
  const cap = (l) => l.slice(0, limit);
  return { added: added.length, removed: removed.length, changed: changed.length, details: { added: cap(added), removed: cap(removed), changed: cap(changed) }, truncated: Math.max(added.length, removed.length, changed.length) > limit };
}
