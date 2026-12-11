import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';

// Optional user defaults. No secrets: tokens live in the encrypted auth cache.
export const SETTINGS_PATH = join(homedir(), '.easypim-mcp', 'config.json');
const KEYS = ['configPath', 'tenantId'];

export function loadSettings() {
  try { return existsSync(SETTINGS_PATH) ? JSON.parse(readFileSync(SETTINGS_PATH, 'utf8')) : {}; } catch { return {}; }
}

export function saveSettings(patch) {
  const next = { ...loadSettings() };
  for (const k of KEYS) if (patch[k]) next[k] = patch[k];
  mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
  writeFileSync(SETTINGS_PATH, JSON.stringify(next, null, 2));
  return next;
}

// An explicit argument always wins over the saved default.
export function pickConfigPath(arg) {
  const p = arg ?? loadSettings().configPath;
  if (!p) throw new Error('No config path given and no default saved. Run the onboarding tool first, or pass configPath.');
  return p;
}
