#!/usr/bin/env node
// Stop hook: run only the fast checks for the areas this session touched.
// Exit 0 = nothing to say. Exit 2 = mechanical failures on stderr for the session to fix.
// The full gate stays in CI and in AGENTS.md "Verification".
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const CODE_EXT = new Set(['.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const TIMEOUT_MS = 120_000;
const TAIL_LINES = 40;

function readStdin() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function run(command, cwd) {
  const res = spawnSync(command, { cwd, shell: true, encoding: 'utf8', timeout: TIMEOUT_MS });
  if (res.error && res.error.code === 'ETIMEDOUT') return { skipped: 'timed out' };
  if (res.error) return { skipped: String(res.error.message) };
  if (res.status === 0) return { ok: true };
  const text = `${res.stdout || ''}${res.stderr || ''}`.trim();
  // A missing tool is an environment problem, not a code error: do not block the session on it.
  if (/No module named|is not recognized as|command not found|ENOENT/i.test(text)) return { skipped: 'tool not installed' };
  const out = text.split(/\r?\n/);
  return { ok: false, output: out.slice(-TAIL_LINES).join('\n') };
}

let input = {};
try {
  input = JSON.parse(readStdin() || '{}');
} catch {
  process.exit(0);
}
if (input.stop_hook_active === true) process.exit(0);

const start = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const top = spawnSync('git rev-parse --show-toplevel', { cwd: start, shell: true, encoding: 'utf8' });
if (top.status !== 0) process.exit(0);
const root = path.normalize(top.stdout.trim());

// Modified, staged and untracked files (NUL-separated so odd file names are safe).
const st = spawnSync('git status --porcelain -z -uall', { cwd: root, shell: true, encoding: 'utf8' });
if (st.status !== 0) process.exit(0);
const parts = st.stdout.split('\0').filter(Boolean);
const files = [];
for (let i = 0; i < parts.length; i++) {
  const entry = parts[i];
  const code = entry.slice(0, 2);
  files.push(entry.slice(3));
  if (code.includes('R') || code.includes('C')) i++; // skip the rename source
}

const touched = { backend: false, mobile: false };
for (const f of files) {
  if (!CODE_EXT.has(path.extname(f).toLowerCase())) continue; // docs, specs, LUTs, markdown etc.
  const area = f.split('/')[0];
  if (area in touched) touched[area] = true;
}
if (!Object.values(touched).some(Boolean)) process.exit(0);

// Python for the backend: the repository's .venv first, then python on PATH.
const venvPython = process.platform === 'win32'
  ? path.join(root, '.venv', 'Scripts', 'python.exe')
  : path.join(root, '.venv', 'bin', 'python');
const python = existsSync(venvPython) ? `"${venvPython}"` : 'python';

const checks = [];
if (touched.backend) {
  const dir = path.join(root, 'backend');
  // Syntax errors and undefined names only, so existing style findings never block a session.
  const ruffArgs = 'check . --select E9,F63,F7,F82';
  checks.push(['backend: ruff', [`ruff ${ruffArgs}`, `${python} -m ruff ${ruffArgs}`], dir, null]);
  checks.push(['backend: pytest', `${python} -m pytest -q`, dir, null]);
}
if (touched.mobile) {
  const dir = path.join(root, 'mobile');
  checks.push(['mobile: typecheck', 'npm run typecheck', dir, path.join(dir, 'node_modules')]);
  checks.push(['mobile: test', 'npm test', dir, path.join(dir, 'node_modules')]);
}

const failures = [];
for (const [label, cmd, cwd, needs] of checks) {
  if (!existsSync(cwd) || (needs && !existsSync(needs))) continue; // dependencies not installed here
  // `cmd` may be a list of alternatives; use the first one whose tool is installed.
  let r = { skipped: 'no command' };
  let used = '';
  for (const c of Array.isArray(cmd) ? cmd : [cmd]) {
    used = c;
    r = run(c, cwd);
    if (r.skipped !== 'tool not installed') break;
  }
  if (r.ok === false) {
    let note = '';
    if (/TS2307: Cannot find module '[^./]/.test(r.output)) {
      note = '\n(A package is missing from node_modules: if package.json already lists it, run `npm ci` in mobile/.)';
    }
    failures.push(`## ${label} (${used})\n${r.output}${note}`);
  }
}

if (failures.length) {
  process.stderr.write(`fast-verify: fix these mechanical errors before calling the Reviewer.\n\n${failures.join('\n\n')}\n`);
  process.exit(2);
}
process.exit(0);
