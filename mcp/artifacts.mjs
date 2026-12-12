import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const OUT_DIR = process.env.EASYPIM_MCP_OUT ?? join(homedir(), '.easypim-mcp', 'out');

let seq = 0;
// Writes a new timestamped file under OUT_DIR and returns its path. Never overwrites.
export function writeArtifact(prefix, ext, content) {
  mkdirSync(OUT_DIR, { recursive: true });
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${++seq}`;
  const path = join(OUT_DIR, `${prefix}-${stamp}.${ext}`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2), { flag: 'wx' });
  return path;
}

// Each step names the tool to call and why, so the assistant can propose it without guessing.
export const step = (tool, why, args) => ({ tool, why, ...(args ? { args } : {}) });
