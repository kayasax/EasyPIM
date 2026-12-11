// Device-code sign-in with READ-ONLY Graph scopes, using the Microsoft Graph Command Line Tools public client.
// The refresh token is cached encrypted (Windows DPAPI, current user only) so sign-in survives server restarts.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CLIENT_ID = '14d82eec-204b-4c2f-b7e8-296a70dab67e';
export const READ_SCOPES = [
  'RoleManagement.Read.Directory',
  'RoleManagementPolicy.Read.Directory',
  'User.ReadBasic.All',
  'Group.Read.All',
];
const SCOPE = `offline_access ${READ_SCOPES.map((s) => `https://graph.microsoft.com/${s}`).join(' ')}`;
const CACHE_DIR = join(homedir(), '.easypim-mcp');
const CACHE_FILE = join(CACHE_DIR, 'auth.json');

const state = { tenantId: null, token: null, expiresAt: 0, refresh: null, pending: null, error: null, account: null };
export const authState = () => state;

const post = async (url, body) => (await fetch(url, { method: 'POST', body: new URLSearchParams(body) })).json();
const base = (t) => `https://login.microsoftonline.com/${t}/oauth2/v2.0`;

export function dpapi(mode, value) {
  const cmd = mode === 'protect'
    ? '[Console]::In.ReadToEnd() | ConvertTo-SecureString -AsPlainText -Force | ConvertFrom-SecureString'
    : '$s = ConvertTo-SecureString ([Console]::In.ReadToEnd().Trim()); [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))';
  return execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', cmd], { input: value, encoding: 'utf8' }).trim();
}

function saveCache() {
  if (process.platform !== 'win32' || !state.refresh) return;
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify({ tenantId: state.tenantId, refresh: dpapi('protect', state.refresh) }));
  } catch { /* cache is best effort */ }
}

function applyToken(t) {
  state.token = t.access_token;
  state.expiresAt = Date.now() + (t.expires_in ?? 3600) * 1000;
  if (t.refresh_token) state.refresh = t.refresh_token;
  try { state.account = JSON.parse(Buffer.from(t.access_token.split('.')[1], 'base64url').toString()).upn ?? null; } catch { /* ignore */ }
  saveCache();
}

async function refresh() {
  const t = await post(`${base(state.tenantId)}/token`, { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: state.refresh, scope: SCOPE });
  if (!t.access_token) throw new Error(`Token refresh failed, call connect_tenant again: ${t.error_description ?? t.error}`);
  applyToken(t);
}

// Returns a valid access token, refreshing it silently or restoring the cached session when needed.
export async function getToken() {
  if (!state.refresh && !state.token && existsSync(CACHE_FILE) && process.platform === 'win32') {
    try {
      const c = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      state.tenantId = c.tenantId;
      state.refresh = dpapi('unprotect', c.refresh);
    } catch { /* ignore a corrupt cache */ }
  }
  if (state.token && Date.now() < state.expiresAt - 300000) return state.token;
  if (state.refresh) { await refresh(); return state.token; }
  return null;
}

export async function beginDeviceLogin(tenantId) {
  Object.assign(state, { tenantId, token: null, refresh: null, expiresAt: 0, error: null, account: null });
  const dc = await post(`${base(tenantId)}/devicecode`, { client_id: CLIENT_ID, scope: SCOPE });
  if (!dc.device_code) throw new Error(dc.error_description ?? 'device code request failed');
  const until = Date.now() + dc.expires_in * 1000;
  state.pending = (async () => {
    while (Date.now() < until) {
      await new Promise((r) => setTimeout(r, dc.interval * 1000));
      const t = await post(`${base(tenantId)}/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT_ID, device_code: dc.device_code });
      if (t.access_token) return applyToken(t);
      if (t.error !== 'authorization_pending') { state.error = t.error_description ?? t.error; return; }
    }
    state.error = 'device code expired';
  })();
  return { url: dc.verification_uri, code: dc.user_code, message: dc.message };
}
