// Offline rationalisation of an Orchestrator config: finds duplicated inline policies, near-duplicate outliers,
// redundant overrides, unused templates and advisory best-practice gaps. Proposes a template-based refactor and
// proves it is behaviour-neutral by comparing the effective policy of every entry before and after.
// Template semantics (Resolve-PolicyTemplate): template values first, then the object's own properties override.
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const SECTIONS = ['EntraRoles', 'AzureRoles', 'GroupRoles'];
const PRIVILEGED = ['Global Administrator', 'Privileged Role Administrator', 'Privileged Authentication Administrator', 'User Access Administrator', 'Owner'];

const stable = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))));

export function effective(policy, templates) {
  const base = policy.Template && isObj(templates[policy.Template]) ? templates[policy.Template] : {};
  const { Template, ...own } = policy;
  const { Template: _t, ...tpl } = base;
  return { ...tpl, ...own };
}

// Direct role -> policy entries under <Section>.Policies (the common shape). Nested scopes are left alone.
function entries(cfg) {
  const out = [];
  for (const s of SECTIONS) {
    const node = cfg[s]?.Policies;
    if (!isObj(node)) continue;
    for (const [role, p] of Object.entries(node)) if (isObj(p) && !Object.values(p).some((v) => isObj(v) && !Array.isArray(v))) { const { Scope, ...rest } = p; out.push({ section: s, role, path: `/${s}/Policies/${role}`, policy: rest, scope: Scope }); }
  }
  return out;
}

const hours = (d) => {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(String(d ?? ''));
  return m ? (+m[1] || 0) * 24 + (+m[2] || 0) + (+m[3] || 0) / 60 : null;
};
const has = (req, word) => new RegExp(word, 'i').test(String(req ?? ''));

function suggestions(path, role, e, live) {
  const s = [];
  const add = (id, message) => s.push({ id, path, message });
  const act = hours(e.ActivationDuration);
  if (act !== null && act > 8) add('long-activation', 'ActivationDuration is longer than 8 hours. Common guidance is a short window, users can re-activate.');
  if ((live || e.ActivationRequirement !== undefined) && !has(e.ActivationRequirement, 'MultiFactorAuthentication') && !e.AuthenticationContext_Enabled) add('no-mfa', 'Activation does not require MFA (nor an authentication context).');
  if ((live || e.ActivationRequirement !== undefined) && !has(e.ActivationRequirement, 'Justification')) add('no-justification', 'Activation does not require a justification.');
  if (e.AllowPermanentEligibleAssignment === true) add('permanent-eligible', 'Permanent eligible assignments are allowed. Time-bound eligibility forces periodic review.');
  if (e.AllowPermanentActiveAssignment === true) add('permanent-active', 'Permanent active assignments are allowed, which bypasses just-in-time activation.');
  if (PRIVILEGED.includes(role) && e.ApprovalRequired === false) add('privileged-no-approval', `${role} activates without approval. Consider approval or at least MFA plus a short window.`);
  return s;
}

const tplName = (e, n) => {
  const dur = String(e.ActivationDuration ?? 'default').replace(/^PT?/, '');
  return `Tpl_${dur}_${e.ApprovalRequired === true ? 'Approval' : 'NoApproval'}_${n}`;
};

export function analyze(cfg, { live = false } = {}) {
  const templates = isObj(cfg.PolicyTemplates) ? cfg.PolicyTemplates : {};
  const list = entries(cfg).map((x) => ({ ...x, eff: effective(x.policy, templates) }));

  const used = new Set(list.map((x) => x.policy.Template).filter(Boolean));
  const unusedTemplates = Object.keys(templates).filter((t) => !used.has(t));

  const tplFp = new Map();
  for (const [n, t] of Object.entries(templates)) { const { Template, ...r } = t ?? {}; const k = stable(r); tplFp.set(k, [...(tplFp.get(k) ?? []), n]); }
  const duplicateTemplates = [...tplFp.values()].filter((g) => g.length > 1);

  const redundantOverrides = [];
  for (const x of list) {
    const base = x.policy.Template && templates[x.policy.Template];
    if (!isObj(base)) continue;
    const same = Object.entries(x.policy).filter(([k, v]) => k !== 'Template' && JSON.stringify(base[k]) === JSON.stringify(v)).map(([k]) => k);
    if (same.length) redundantOverrides.push({ path: x.path, properties: same, note: `Same value as template '${x.policy.Template}', can be removed.` });
  }

  // Inline policies sharing the same settings: candidates for one template.
  const groups = new Map();
  for (const x of list.filter((y) => !y.policy.Template)) {
    const k = stable(x.policy);
    groups.set(k, [...(groups.get(k) ?? []), x]);
  }
  const duplicateGroups = [...groups.values()].filter((g) => g.length > 1).sort((a, b) => b.length - a.length)
    .map((g, i) => ({ templateName: tplName(g[0].policy, i + 1), settings: g[0].policy, appliesTo: g.map((x) => x.path) }));

  // Outliers: policies that differ from a dominant group by 1 or 2 properties (likely drift from manual edits).
  const outliers = [];
  const dominant = [...groups.values()].filter((g) => g.length >= 3).map((g) => g[0].policy);
  for (const x of list.filter((y) => !y.policy.Template)) {
    for (const d of dominant) {
      if (stable(d) === stable(x.policy)) continue;
      const keys = new Set([...Object.keys(d), ...Object.keys(x.policy)]);
      const diff = [...keys].filter((k) => JSON.stringify(d[k]) !== JSON.stringify(x.policy[k]));
      if (diff.length && diff.length <= 2) { outliers.push({ path: x.path, differsOn: diff.map((k) => ({ property: k, standard: d[k], here: x.policy[k] })) }); break; }
    }
  }

  const flat = list.flatMap((x) => suggestions(x.path, x.role, x.eff, live));
  const grouped = new Map();
  for (const b of flat) { const g = grouped.get(b.id) ?? { id: b.id, message: b.message, appliesTo: [] }; g.appliesTo.push(b.path); grouped.set(b.id, g); }
  const bestPractices = [...grouped.values()].sort((a, b) => b.appliesTo.length - a.appliesTo.length);
  const byId = Object.fromEntries(bestPractices.map((g) => [g.id, g.appliesTo.length]));

  const inline = list.filter((x) => !x.policy.Template).length;
  const afterInline = inline - duplicateGroups.reduce((n, g) => n + g.appliesTo.length, 0);
  return {
    summary: { policiesAnalysed: list.length, usingTemplate: list.length - inline, inline, templatesDefined: Object.keys(templates).length, proposedNewTemplates: duplicateGroups.length, inlinePoliciesAfterRefactor: afterInline, bestPracticeFindings: byId },
    duplicateGroups, duplicateTemplates, unusedTemplates, redundantOverrides, outliers, bestPractices,
    scope: 'Analyses EntraRoles/AzureRoles/GroupRoles.Policies entries keyed directly by role. Nested scopes, legacy sections and Approvers/notification settings are not refactored.',
  };
}

// Builds the refactored config (new templates, duplicates replaced by a Template reference, redundant overrides dropped)
// and proves the effective policy of every entry is unchanged.
export function propose(cfg, opts) {
  const a = analyze(cfg, opts);
  const next = structuredClone(cfg);
  next.PolicyTemplates = { ...(next.PolicyTemplates ?? {}) };
  for (const g of a.duplicateGroups) {
    let name = g.templateName;
    while (name in next.PolicyTemplates) name += '_x';
    next.PolicyTemplates[name] = g.settings;
    for (const p of g.appliesTo) { const [, s, , role] = p.split('/'); const sc = next[s].Policies[role].Scope; next[s].Policies[role] = { Template: name, ...(sc !== undefined ? { Scope: sc } : {}) }; }
  }
  for (const r of a.redundantOverrides) {
    const [, s, , role] = r.path.split('/');
    for (const k of r.properties) delete next[s].Policies[role][k];
  }
  const before = entries(cfg); const after = entries(next);
  const tb = cfg.PolicyTemplates ?? {};
  const mismatches = before.filter((b) => {
    const n = after.find((x) => x.path === b.path);
    return !n || b.scope !== n.scope || stable(effective(b.policy, tb)) !== stable(effective(n.policy, next.PolicyTemplates));
  }).map((b) => b.path);
  return { config: next, equivalent: mismatches.length === 0, mismatches, analysis: a };
}
