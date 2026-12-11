// Separate device-code sign-in for Azure Resource Manager (Azure roles), using the Azure PowerShell public client.
// Kept apart from the Graph sign-in because ARM tokens need a different client and resource. Delegated user token,
// the user's own Azure RBAC applies. Refresh token cached with DPAPI like the Graph one.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dpapi } from './auth.mjs';

const CLIENT_ID = '1950a258-227b-4e31-a9cf-717495945fc2';
const SCOPE = 'offline_access https://management.azure.com/user_impersonation';
const CACHE_DIR = join(homedir(), '.easypim-mcp');
const CACHE_FILE = join(CACHE_DIR, 'auth-azure.json');

const state = { tenantId: null, token: null, expiresAt: 0, refresh: null, pending: null, error: null, account: null };
export const azureAuthState = () => state;

const post = async (url, body) => (await fetch(url, { method: 'POST', body: new URLSearchParams(body) })).json();
const base = (t) => `https://login.microsoftonline.com/${t}/oauth2/v2.0`;

function save() {
  if (process.platform !== 'win32' || !state.refresh) return;
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify({ tenantId: state.tenantId, refresh: dpapi('protect', state.refresh) }));
  } catch { /* best effort */ }
}

function apply(t) {
  state.token = t.access_token;
  state.expiresAt = Date.now() + (t.expires_in ?? 3600) * 1000;
  if (t.refresh_token) state.refresh = t.refresh_token;
  try { state.account = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString()).upn ?? null; } catch { /* ignore */ }
  save();
}

export async function getArmToken(tenantId) {
  if (!state.refresh && !state.token && existsSync(CACHE_FILE) && process.platform === 'win32') {
    try {
      const c = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      state.tenantId = c.tenantId;
      state.refresh = dpapi('unprotect', c.refresh);
    } catch { /* ignore a corrupt cache */ }
  }
  if (tenantId && state.tenantId && tenantId !== state.tenantId) return null;
  if (state.token && Date.now() < state.expiresAt - 300000) return state.token;
  if (state.refresh) {
    const t = await post(`${base(state.tenantId)}/token`, { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: state.refresh, scope: SCOPE });
    if (!t.access_token) throw new Error(`Azure token refresh failed, call connect_tenant with service=azure again: ${t.error_description ?? t.error}`);
    apply(t);
    return state.token;
  }
  return null;
}

export async function beginAzureLogin(tenantId) {
  Object.assign(state, { tenantId, token: null, refresh: null, expiresAt: 0, error: null, account: null });
  const dc = await post(`${base(tenantId)}/devicecode`, { client_id: CLIENT_ID, scope: SCOPE });
  if (!dc.device_code) throw new Error(dc.error_description ?? 'device code request failed');
  const until = Date.now() + dc.expires_in * 1000;
  state.pending = (async () => {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, dc.interval * 1000));
      const t = await post(`${base(tenantId)}/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT_ID, device_code: dc.device_code });
      if (t.access_token) return apply(t);
      if (t.error !== 'authorization_pending') { state.error = t.error_description ?? t.error; return; }
    }
    state.error = 'device code expired';
  })();
  return { url: dc.verification_uri, code: dc.user_code, message: dc.message };
}
