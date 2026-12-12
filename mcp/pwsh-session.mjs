import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// One long-lived pwsh process so the Graph connection and the imported modules survive between tool calls.
const LOOP = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
while (($l = [Console]::In.ReadLine()) -ne $null) {
  $id, $b64 = $l -split ' ', 2
  $code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b64))
  try { $o = (& ([scriptblock]::Create($code)) *>&1 | Out-String -Width 400) } catch { $o = 'ERROR: ' + $_.Exception.Message }
  [Console]::Out.WriteLine('<<<' + $id + '>>>' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$o)))
}`;

export class PwshSession {
  constructor() { this.proc = null; this.pending = new Map(); this.buf = ''; }

  start() {
    if (this.proc) return;
    const enc = Buffer.from(LOOP, 'utf16le').toString('base64');
    this.proc = spawn('pwsh', ['-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', enc], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => {
      this.buf += d;
      let m;
      while ((m = /<<<([0-9a-f-]{36})>>>([A-Za-z0-9+/=]*)\r?\n/.exec(this.buf))) {
        this.buf = this.buf.slice(m.index + m[0].length);
        const p = this.pending.get(m[1]);
        if (p) { this.pending.delete(m[1]); clearTimeout(p.t); p.resolve(Buffer.from(m[2], 'base64').toString('utf8')); }
      }
    });
    this.proc.on('exit', () => {
      this.proc = null;
      for (const p of this.pending.values()) { clearTimeout(p.t); p.reject(new Error('pwsh exited')); }
      this.pending.clear();
    });
  }

  run(script, timeoutMs = 180000) {
    // Commands run one at a time; the timeout starts when the command actually starts, not while it waits in line.
    const go = () => this.runNow(script, timeoutMs);
    const p = (this.tail ?? Promise.resolve()).then(go, go);
    this.tail = p.catch(() => {});
    return p;
  }

  runNow(script, timeoutMs) {
    this.start();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`pwsh timeout after ${timeoutMs / 1000}s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, t });
      this.proc.stdin.write(`${id} ${Buffer.from(script, 'utf8').toString('base64')}\n`);
    });
  }

  stop() { this.proc?.kill(); }
}

export const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
