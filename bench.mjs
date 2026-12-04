#!/usr/bin/env node
// Claude Code per-operation timing kit: local machine vs AWS WorkSpace (or any two machines).
// Zero dependencies. Node 18+. Runs the same on macOS, Linux and Windows.
//
//   node bench.mjs all --label mac          preflight + machine baseline + agent run + report
//   node bench.mjs preflight                environment + reachability check
//   node bench.mjs machine [--quick]        deterministic baseline (no LLM)
//   node bench.mjs agent [--quick]          one instrumented headless Claude Code run
//   node bench.mjs parallel --levels 1,4,8  N Claude Code sessions at once, one ticket each (own git worktree)
//   node bench.mjs report                   (re)build results/<label>/SUMMARY.md
//   node bench.mjs compare results/mac results/workspace
//   node bench.mjs checks                   security software, process start cost, small-file speed in the kit vs temp folder (~1 min)
//
// Common flags: --label <name> (default: mac / workspace / <platform>)
//               --model <alias> (default opus)  --effort <level> (default medium)
//               --budget <usd> (default 25; parallel: per session, default 10)
//               --routes <n> (parallel: size of the generated app, default 60)  --run <n>  --skip-machine
//               --shell powershell (parallel, Windows only: agents get Claude Code's PowerShell tool instead of Bash)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const IS_WIN = process.platform === 'win32';
const fwd = (p) => String(p).replace(/\\/g, '/');

// ---------------------------------------------------------------- args
const argv = process.argv.slice(2);
const CMD = argv[0];
const flags = {};
const positional = [];
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[k] = next; i++; } else flags[k] = true;
  } else positional.push(a);
}

const LABEL = String(flags.label || (process.platform === 'darwin' ? 'mac' : IS_WIN ? 'workspace' : process.platform));
const RESULTS = path.join(ROOT, 'results', LABEL);
const WORK = path.join(ROOT, 'work');
const NEXT_VERSION = '16.2.2';
const REACT_TAG = 'v19.2.0';
const REACT_URL = 'https://github.com/facebook/react.git';
const MODEL = String(flags.model || 'opus');
const EFFORT = String(flags.effort || 'medium');
const BUDGET = String(flags.budget || '25');
const SHELL_TOOL = String(flags.shell || 'bash').toLowerCase();
const NEXT_ENV = { NEXT_TELEMETRY_DISABLED: '1' };
const cna = (name) => `npx --yes create-next-app@${NEXT_VERSION} ${name} --yes --ts --eslint --tailwind --app --use-npm --disable-git --skip-install`;
const CLONE = `git -c core.longpaths=true clone --quiet --depth 1 --branch ${REACT_TAG} ${REACT_URL} react`;

// ---------------------------------------------------------------- utils
const log = (...a) => console.log(`[bench ${new Date().toTimeString().slice(0, 8)}]`, ...a);
const mkdirp = (d) => fs.mkdirSync(d, { recursive: true });
const writeJSON = (f, o) => { mkdirp(path.dirname(f)); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };
const readJSON = (f, dflt = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return dflt; } };
const readJSONL = (f) => {
  let txt; try { txt = fs.readFileSync(f, 'utf8'); } catch { return []; }
  const out = [];
  for (const l of txt.split('\n')) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch { /* skip torn line */ } }
  return out;
};
const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch { /* ignore */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, '0');
const fmtDur = (ms) => { const s = Math.round(ms / 1000); return `${Math.floor(s / 60)}m${pad2(s % 60)}s`; };
const groupBy = (arr, fn) => { const o = {}; for (const x of arr) { const k = fn(x); if (k == null) continue; (o[k] ||= []).push(x); } return o; };
const num = (x) => typeof x === 'number' && Number.isFinite(x);

function quantile(arr, q) {
  const s = arr.filter(num).sort((a, b) => a - b);
  if (!s.length) return null;
  const pos = (s.length - 1) * q; const lo = Math.floor(pos); const hi = Math.ceil(pos);
  return Math.round(s[lo] + (s[hi] - s[lo]) * (pos - lo));
}
const median = (a) => quantile(a, 0.5);
function stats(arr) {
  const a = (arr || []).filter(num);
  return { n: a.length, median: median(a), p90: quantile(a, 0.9), total: Math.round(a.reduce((s, x) => s + x, 0)) };
}

function sh(command, { cwd = ROOT, env = {}, timeoutMs = 45 * 60 * 1000 } = {}) {
  const t0 = performance.now();
  const r = spawnSync(command, {
    cwd, env: { ...process.env, ...env }, shell: true, encoding: 'utf8',
    timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const ms = Math.round(performance.now() - t0);
  const out = `${r.stdout || ''}${r.stderr || ''}`.trim();
  return { ms, code: r.status ?? -1, out, tail: out.slice(-800), error: r.error?.message };
}
const timed = (fn) => {
  const t0 = performance.now(); const r = fn(); const ms = Math.round(performance.now() - t0);
  if (r && typeof r === 'object' && 'status' in r && (r.error || r.status !== 0)) throw new Error(r.error?.message || `exit ${r.status}`);
  return ms;
};

function freeDiskGB(p) {
  try { const st = fs.statfsSync(p); return +((st.bavail * st.bsize) / 2 ** 30).toFixed(1); } catch { return null; }
}
function whichCmd(name) {
  const r = sh(IS_WIN ? `where ${name}` : `command -v ${name}`, { timeoutMs: 20000 });
  return r.code === 0 && r.out ? r.out.split(/\r?\n/)[0].trim() : null;
}
let bashCache;
function findBash() {
  if (bashCache !== undefined) return bashCache;
  if (!IS_WIN) return (bashCache = whichCmd('bash') || '/bin/bash');
  const cands = [
    process.env.CLAUDE_CODE_GIT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  // Derive from wherever git itself is installed: walk up from `git --exec-path` and every git.exe on PATH.
  const roots = [];
  const ep = sh('git --exec-path', { timeoutMs: 20000 });
  if (ep.code === 0 && ep.out) roots.push(ep.out.split(/\r?\n/)[0].trim());
  const wg = sh('where git', { timeoutMs: 20000 });
  if (wg.code === 0) for (const l of wg.out.split(/\r?\n/)) if (l.trim()) roots.push(path.dirname(l.trim()));
  for (const r of roots) {
    let d = path.resolve(r);
    for (let i = 0; i < 5; i++) {
      cands.push(path.join(d, 'bin', 'bash.exe'), path.join(d, 'usr', 'bin', 'bash.exe'));
      const up = path.dirname(d); if (up === d) break; d = up;
    }
  }
  // Any other bash.exe on PATH, except the WSL launcher.
  const wb = sh('where bash', { timeoutMs: 20000 });
  if (wb.code === 0) for (const l of wb.out.split(/\r?\n/)) { const p = l.trim(); if (p && !/\\(system32|windowsapps)\\/i.test(p)) cands.push(p); }
  for (const c of cands) if (c && fs.existsSync(c)) return (bashCache = c);
  return (bashCache = null);
}
function resolveClaude() {
  if (!IS_WIN) return { file: 'claude', shell: false };
  const r = sh('where claude', { timeoutMs: 20000 });
  const lines = r.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const exe = lines.find((l) => /\.exe$/i.test(l));
  return exe ? { file: exe, shell: false } : { file: 'claude', shell: true };
}
const quoteArg = (a) => (/[\s"&|<>^(),;]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);

function endpoints() {
  const list = [
    ['npm_registry', 'https://registry.npmjs.org/-/ping'],
    ['anthropic_api', 'https://api.anthropic.com/v1/messages'],
    ['github', 'https://github.com/'],
  ];
  if (process.env.CLAUDE_CODE_USE_BEDROCK) {
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
    list.push(['bedrock_runtime', `https://bedrock-runtime.${region}.amazonaws.com/`]);
  }
  return list;
}
// Fresh connection every time (DNS + TCP + TLS + first byte), like a cold CLI request.
function httpsTiming(url) {
  return new Promise((resolve) => {
    const t0 = performance.now(); let tls = null;
    const req = https.request(url, { method: 'HEAD', agent: false, timeout: 15000, headers: { 'user-agent': 'timing-bench' } }, (res) => {
      const ms = Math.round(performance.now() - t0); res.resume(); resolve({ ms, status: res.statusCode, tlsMs: tls });
    });
    req.on('socket', (s) => s.on('secureConnect', () => { tls = Math.round(performance.now() - t0); }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ms: null, error: e.message }));
    req.end();
  });
}
function httpStatus(url, timeout = 90000) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout }, (r) => { r.resume(); resolve(r.statusCode); });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
function killTree(child) {
  try {
    if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { /* already gone */ }
}
function walk(dir) {
  let files = 0; let bytes = 0; const stack = [dir];
  while (stack.length) {
    const d = stack.pop(); let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { files++; try { bytes += fs.statSync(p).size; } catch { /* ignore */ } }
    }
  }
  return { files, bytes };
}
function searchFiles(dir, needle, extRe) {
  let hits = 0; let scanned = 0; const stack = [dir];
  while (stack.length) {
    const d = stack.pop(); let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && extRe.test(e.name)) { scanned++; try { if (fs.readFileSync(p, 'utf8').includes(needle)) hits++; } catch { /* ignore */ } }
    }
  }
  return { hits, scanned };
}

// ---------------------------------------------------------------- preflight
async function preflight() {
  const cpus = os.cpus();
  const claudePath = whichCmd('claude');
  const bash = findBash();
  const env = {
    label: LABEL, at: new Date().toISOString(),
    platform: process.platform, release: os.release(), arch: os.arch(),
    cpuModel: cpus[0]?.model?.trim(), cpuCount: cpus.length,
    memGB: +(os.totalmem() / 2 ** 30).toFixed(1), freeMemGB: +(os.freemem() / 2 ** 30).toFixed(1),
    root: fwd(ROOT), rootLength: ROOT.length, freeDiskGB: freeDiskGB(ROOT),
    node: process.version, npm: sh('npm --version').out, git: sh('git --version').out,
    claude: claudePath ? sh('claude --version').out : null, claudePath: claudePath ? fwd(claudePath) : null,
    bash: bash ? fwd(bash) : null,
    gitPath: whichCmd('git'), gitExecPath: sh('git --exec-path').out.split(/\r?\n/)[0] || null,
    // presence flags only, never values
    auth: {
      bedrock: !!process.env.CLAUDE_CODE_USE_BEDROCK, vertex: !!process.env.CLAUDE_CODE_USE_VERTEX,
      customBaseUrl: !!process.env.ANTHROPIC_BASE_URL, apiKeyEnv: !!process.env.ANTHROPIC_API_KEY,
      proxy: !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy),
    },
    reach: {},
  };
  if (IS_WIN) {
    const r = sh('powershell -NoProfile -Command "try { (Get-MpComputerStatus).RealTimeProtectionEnabled } catch { \'unknown\' }"', { timeoutMs: 30000 });
    env.defenderRealtime = r.out.split(/\r?\n/).pop() || 'unknown';
  }
  for (const [name, url] of endpoints()) env.reach[name] = await httpsTiming(url);
  writeJSON(path.join(RESULTS, 'env.json'), env);

  const problems = []; const warnings = [];
  if (Number(process.versions.node.split('.')[0]) < 18) problems.push(`Node ${process.version} is too old (need 18+).`);
  if (!env.claude) problems.push('`claude` was not found on PATH.');
  if (!/git version/.test(env.git)) problems.push('`git` was not found on PATH.');
  if (IS_WIN && !bash) problems.push(`Git Bash (bash.exe) not found. git is at ${env.gitPath || '?'} (exec-path ${env.gitExecPath || '?'}). `
    + 'Without Git Bash, Claude Code runs shell commands in PowerShell, so the comparison with the Mac breaks. '
    + 'Fix: install "Git for Windows" from https://git-scm.com/download/win (the full installer includes Git Bash), '
    + 'or if bash.exe already exists somewhere, run: set CLAUDE_CODE_GIT_BASH_PATH=<full path to bash.exe>');
  if (IS_WIN && ROOT.length > 30) warnings.push(`Kit folder path is long (${ROOT.length} chars). Move it to something short like D:\\wsbench to avoid Windows path-length errors.`);
  for (const [k, v] of Object.entries(env.reach)) if (v.ms == null) warnings.push(`Could not reach ${k}: ${v.error}${env.auth.proxy ? ' (a proxy is configured; this check ignores it)' : ''}`);
  if (env.freeMemGB < 2) warnings.push(`Only ${env.freeMemGB} GB RAM free.`);
  if (num(env.freeDiskGB) && env.freeDiskGB < 8) warnings.push(`Only ${env.freeDiskGB} GB disk free here. A full run needs ~3 GB; parallel with 8 sessions needs ~8 GB.`);

  console.log(`\n=== preflight: ${LABEL} ===`);
  console.log(`${env.platform} ${env.arch} · ${env.cpuModel} ×${env.cpuCount} · ${env.memGB} GB RAM`);
  console.log(`node ${env.node} · npm ${env.npm} · ${env.git} · Claude Code ${env.claude}`);
  console.log(`bash: ${env.bash || 'NOT FOUND'}${IS_WIN ? ` · Defender real-time: ${env.defenderRealtime}` : ''} · free disk ${env.freeDiskGB ?? '?'} GB`);
  console.log(`auth: ${env.auth.bedrock ? 'Amazon Bedrock' : env.auth.vertex ? 'Vertex' : env.auth.customBaseUrl ? 'custom base URL' : 'Anthropic (direct)'}${env.auth.proxy ? ' · proxy set' : ''}`);
  console.log(`reachability: ${Object.entries(env.reach).map(([k, v]) => `${k} ${v.ms ?? 'FAIL'}ms`).join(' · ')}`);
  for (const w of warnings) console.log(`WARN  ${w}`);
  for (const p of problems) console.log(`ERROR ${p}`);
  console.log(problems.length ? '\nFix the errors above before continuing.\n' : '\nPreflight OK. Make sure both machines show the SAME Claude Code version.\n');
  return problems.length === 0;
}

// ---------------------------------------------------------------- machine baseline
async function machine() {
  const quick = !!flags.quick;
  const R = (n) => (quick ? 1 : n);
  const dir = path.join(WORK, 'machine');
  log(`machine baseline${quick ? ' (quick)' : ''}: preparing ${fwd(dir)}`);
  rmrf(dir); mkdirp(dir);
  const app = path.join(dir, 'app'); const react = path.join(dir, 'react'); const cache = path.join(dir, 'npm-cache');
  const results = { label: LABEL, at: new Date().toISOString(), quick, steps: {} };
  const save = () => writeJSON(path.join(RESULTS, 'machine.json'), results);

  const step = async (name, runs, fn, note) => {
    const ms = []; let ok = true; let err; let extra;
    for (let i = 0; i < runs; i++) {
      try {
        const r = await fn(i);
        if (typeof r === 'number') ms.push(r);
        else if (r && typeof r === 'object') {
          ms.push(r.ms ?? null);
          if (r.code !== undefined && r.code !== 0) { ok = false; err = r.tail || r.error; }
          if (r.extra) extra = r.extra;
        }
      } catch (e) { ok = false; err = e.message; ms.push(null); }
    }
    results.steps[name] = { runs: ms, median: median(ms), ok, note, extra, error: ok ? undefined : String(err || '').slice(-500) };
    log(`${name.padEnd(26)} ${ok ? 'ok ' : 'ERR'} median ${String(results.steps[name].median ?? '-').padStart(7)} ms   runs [${ms.join(', ')}]`);
    if (!ok) log(`   ${String(err || '').split('\n').slice(-3).join(' | ').slice(0, 300)}`);
    save();
  };

  const bash = findBash();
  await step('spawn_node', R(20), () => timed(() => spawnSync(process.execPath, ['-e', '0'], { windowsHide: true })), 'bare process start: node -e 0');
  if (bash) await step('spawn_bash', R(20), () => timed(() => spawnSync(bash, ['-c', 'echo hi'], { windowsHide: true })), 'what each Claude Bash tool call pays before doing anything');
  await step('claude_cli_start', R(5), () => sh('claude --version'), 'Claude Code CLI cold start');
  for (const [name, url] of endpoints()) {
    await step(`https_${name}`, R(5), async () => { const r = await httpsTiming(url); if (r.ms == null) throw new Error(r.error); return r.ms; }, 'new connection: DNS+TCP+TLS+first byte');
  }
  await step('scaffold_next_app', 1, () => sh(cna('app'), { cwd: dir, env: NEXT_ENV }), `create-next-app@${NEXT_VERSION} (no install)`);
  await step('npm_install_cold', 1, () => sh('npm install --no-audit --no-fund', { cwd: app, env: { npm_config_cache: cache } }), 'empty npm cache');
  await step('npm_ci_warm', R(2), () => { rmrf(path.join(app, 'node_modules')); return sh('npm ci --no-audit --no-fund --prefer-offline', { cwd: app, env: { npm_config_cache: cache } }); }, 'warm npm cache');
  const nm = path.join(app, 'node_modules');
  await step('fs_walk_node_modules', R(3), () => { let w; const ms = timed(() => { w = walk(nm); }); return { ms, extra: w }; }, 'readdir+stat every file');
  await step('fs_read_search_node_modules', R(2), () => { let s; const ms = timed(() => { s = searchFiles(nm, 'useEffect', /\.(c|m)?js$/); }); return { ms, extra: s }; }, 'read every .js file (AV-sensitive)');
  await step('next_build_clean', R(3), () => { rmrf(path.join(app, '.next')); return sh('npx next build', { cwd: app, env: NEXT_ENV }); }, 'rm .next then next build');
  await step('tsc_noemit', R(3), () => sh('npx tsc --noEmit', { cwd: app }));
  await step('eslint', R(3), () => sh('npx eslint .', { cwd: app }));
  await step('next_dev_first_200', R(2), () => devFirst200(app), 'spawn next dev -> first HTTP 200 on /');
  await step('git_clone_react', 1, () => sh(CLONE, { cwd: dir }), `shallow clone facebook/react ${REACT_TAG}`);
  await step('git_status_react', R(3), () => sh('git status --porcelain', { cwd: react }));
  await step('fs_walk_react', R(2), () => { let w; const ms = timed(() => { w = walk(react); }); return { ms, extra: w }; });
  await step('rm_node_modules', 1, () => timed(() => rmrf(nm)), 'delete node_modules');
  results.finishedAt = new Date().toISOString();
  save();
  log(`machine baseline done -> ${fwd(path.join(RESULTS, 'machine.json'))}`);
}

async function devFirst200(cwd) {
  const port = 3100 + Math.floor(Math.random() * 800);
  const t0 = performance.now();
  const child = spawn(`npx next dev -p ${port}`, { cwd, shell: true, detached: !IS_WIN, stdio: 'ignore', env: { ...process.env, ...NEXT_ENV }, windowsHide: true });
  let ms = null; const deadline = Date.now() + 180000;
  try {
    while (Date.now() < deadline) {
      const code = await httpStatus(`http://localhost:${port}/`);
      if (code === 200) { ms = Math.round(performance.now() - t0); break; }
      await sleep(200);
    }
  } finally { killTree(child); await sleep(1500); }
  if (ms == null) throw new Error('next dev did not serve HTTP 200 within 180s');
  return ms;
}

// ---------------------------------------------------------------- calibration ops
function makeCalFixtures(dir) {
  mkdirp(dir);
  for (let i = 1; i <= 10; i++) {
    const lines = [];
    for (let l = 1; l <= 100; l++) lines.push(`line ${l} of calibration file ${i} `.padEnd(59, '.'));
    fs.writeFileSync(path.join(dir, `read-${pad2(i)}.txt`), `${lines.join('\n')}\n`);
  }
  fs.writeFileSync(path.join(dir, 'edit-target.txt'), `${['# edit target', ...[27, 28, 29, 30].map((i) => `value ${i}: MARKER-${i}`)].join('\n')}\n`);
}

function calOps({ CAL, REACT, APP }) {
  const c = fwd(CAL); const r = fwd(REACT); const a = fwd(APP);
  const ops = [];
  const add = (n, tool, text, match) => ops.push({ id: `CAL-${pad2(n)}`, tool, text, match });
  for (let i = 1; i <= 10; i++) add(i, 'Read', `Read the file ${c}/read-${pad2(i)}.txt`, { tool: 'Read', fileEnds: `read-${pad2(i)}.txt` });
  ['function useState', 'ReactSharedInternals', 'mountEffect', 'export function', 'TODO'].forEach((p, k) =>
    add(11 + k, 'Grep', `Grep for the pattern "${p}" in path ${r}/packages with output_mode "files_with_matches" and head_limit 20`, { tool: 'Grep', pattern: p }));
  ['**/*.test.js', '**/package.json', '**/*.d.ts', '**/index.js', '**/*.md'].forEach((p, k) =>
    add(16 + k, 'Glob', `Glob for the pattern "${p}" in path ${r}/packages`, { tool: 'Glob', pattern: p }));
  for (let i = 21; i <= 25; i++) add(i, 'Write', `Write the file ${c}/write-${i}.txt with exactly this content: calibration write ${i}`, { tool: 'Write', fileEnds: `write-${i}.txt` });
  add(26, 'Read', `Read the file ${c}/edit-target.txt`, { tool: 'Read', fileEnds: 'edit-target.txt' });
  for (let i = 27; i <= 30; i++) add(i, 'Edit', `Edit the file ${c}/edit-target.txt: replace the exact text "MARKER-${i}" with "DONE-${i}"`, { tool: 'Edit', oldIncludes: `MARKER-${i}` });
  [
    'echo calibration',
    'node -e "process.exit(0)"',
    'git --version',
    'npm --version',
    `ls "${r}/packages" | wc -l`,
    `git -C "${r}" status --porcelain | wc -l`,
    `cd "${a}" && npx tsc --version`,
    `cd "${a}" && npx next --version`,
    `find "${r}/packages" -name "*.js" | wc -l`,
    `cd "${a}" && node -e "console.log(require('next/package.json').version)"`,
  ].forEach((b, k) => { const id = `CAL-${pad2(31 + k)}`; add(31 + k, 'Bash', `Run this Bash command, with the description "${id}": ${b}`, { tool: 'Bash', descIncludes: id }); });
  return ops;
}

function matchOp(m, h) {
  if (h.tool !== m.tool) return false;
  if (m.fileEnds) return !!h.file && h.file.endsWith(m.fileEnds);
  if (m.pattern) return h.pattern === m.pattern;
  if (m.oldIncludes) return !!h.old && h.old.includes(m.oldIncludes);
  if (m.descIncludes) return (h.desc || '').includes(m.descIncludes) || (h.cmd || '').includes(m.descIncludes);
  return false;
}

function renderTask({ RUN, APP, REACT, CAL, ops, quick }) {
  let t = fs.readFileSync(path.join(ROOT, 'agent-task.md'), 'utf8');
  if (quick) t = t.replace(/<!-- full-only -->[\s\S]*?<!-- \/full-only -->/g, '');
  t = t.replace(/<!--[\s\S]*?-->\n?/g, '');
  const calList = ops.map((o) => `${o.id} — ${o.text}`).join('\n');
  const vars = { RUN: fwd(RUN), APP: fwd(APP), REACT: fwd(REACT), CAL: fwd(CAL), NEXT_VERSION, REACT_TAG, CAL_OPS: calList, CAL_COUNT: String(ops.length) };
  return t.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`);
}

// ---------------------------------------------------------------- Claude launcher (shared by agent + parallel)
function claudeTools() {
  const tools = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Agent'];
  if (SHELL_TOOL === 'powershell') return ['PowerShell', ...tools];
  tools.unshift('Bash');
  if (IS_WIN && !findBash()) tools.push('PowerShell');
  return tools;
}
// The tools a finished session actually had, from the stream-json init event.
function initTools(OUT) {
  try {
    for (const l of fs.readFileSync(path.join(OUT, 'stream.jsonl'), 'utf8').split('\n')) {
      if (!l.includes('init')) continue;
      try { const e = JSON.parse(JSON.parse(l).line); if (e.type === 'system' && e.subtype === 'init') return e.tools || []; } catch { /* skip */ }
    }
  } catch { /* no stream */ }
  return null;
}

// One instrumented headless session: async PostToolUse/Subagent hooks append to OUT/hooks.jsonl, and every
// stream-json line is stamped with its arrival time in OUT/stream.jsonl. The session starts clean on every
// machine: no MCP servers, no user settings/plugins/skills, no CLAUDE.md.
function launchClaude({ cwd, OUT, prompt, budget }) {
  mkdirp(OUT);
  const hookCmd = `node "${fwd(path.join(ROOT, 'bench.mjs'))}" hook "${fwd(OUT)}"`;
  const hook = [{ hooks: [{ type: 'command', command: hookCmd, async: true }] }];
  const settingsFile = path.join(OUT, 'settings.json');
  writeJSON(settingsFile, { hooks: { PostToolUse: hook, PostToolUseFailure: hook, SubagentStart: hook, SubagentStop: hook } });
  const tools = claudeTools();
  const args = [
    '-p', prompt,
    '--output-format', 'stream-json', '--verbose',
    '--model', MODEL, '--effort', EFFORT,
    '--settings', fwd(settingsFile),
    '--strict-mcp-config', '--setting-sources', 'project,local', '--disable-slash-commands',
    '--tools', tools.join(','), '--allowedTools', tools.join(','),
    '--permission-mode', 'acceptEdits', '--max-budget-usd', String(budget),
  ];
  const childEnv = {
    ...process.env, ...NEXT_ENV,
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(3 * 3600 * 1000),
    BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1200000',
  };
  if (tools.includes('PowerShell')) childEnv.CLAUDE_CODE_USE_POWERSHELL_TOOL = '1'; // still a preview tool: off unless asked for
  const bin = resolveClaude();
  const startedAt = Date.now();
  const child = bin.shell
    ? spawn([bin.file, ...args].map(quoteArg).join(' '), { cwd, env: childEnv, shell: true, windowsHide: true })
    : spawn(bin.file, args, { cwd, env: childEnv, windowsHide: true });
  child.stdin.end();
  const streamOut = fs.createWriteStream(path.join(OUT, 'stream.jsonl'));
  const errOut = fs.createWriteStream(path.join(OUT, 'stderr.txt'));
  const state = { events: 0, lastText: '' };
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    const t = Date.now(); buf += chunk; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      state.events++; streamOut.write(`${JSON.stringify({ t, line })}\n`);
      if (line.includes('"type":"result"')) { try { state.lastText = JSON.parse(line).result || ''; } catch { /* ignore */ } }
    }
  });
  child.stderr.on('data', (c) => errOut.write(c));
  const hooksFile = path.join(OUT, 'hooks.jsonl');
  const hookCount = () => { try { return fs.readFileSync(hooksFile, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  const done = new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return; settled = true;
      const endedAt = Date.now(); streamOut.end(); errOut.end();
      resolve({ exitCode: code, startedAt, endedAt, tools, lastText: state.lastText });
    };
    child.on('close', finish);
    child.on('error', (e) => { errOut.write(String(e)); finish(-1); });
  });
  return { state, startedAt, hookCount, done };
}

// ---------------------------------------------------------------- agent run
function nextRunNumber() {
  let n = 1;
  try { for (const d of fs.readdirSync(RESULTS)) { const m = /^run-(\d+)/.exec(d); if (m) n = Math.max(n, Number(m[1]) + 1); } } catch { /* none yet */ }
  return n;
}

async function agent() {
  if (SHELL_TOOL !== 'bash') { log('--shell works with parallel only: the agent run replays scripted Bash calls.'); process.exitCode = 1; return; }
  const quick = !!flags.quick;
  const runN = flags.run ? Number(flags.run) : nextRunNumber();
  const runName = `run-${runN}${quick ? '-quick' : ''}`;
  const RUN = path.join(WORK, 'agent', runName); const OUT = path.join(RESULTS, runName);
  rmrf(RUN); rmrf(OUT); mkdirp(RUN); mkdirp(OUT);
  const APP = path.join(RUN, 'app'); const REACT = path.join(RUN, 'react'); const CAL = path.join(RUN, 'cal');

  log(`agent ${runName}: prep (identical inputs on every machine) -> ${fwd(RUN)}`);
  const prep = {};
  prep.scaffold = sh(cna('app'), { cwd: RUN, env: NEXT_ENV });
  prep.install = prep.scaffold.code === 0 ? sh('npm install --no-audit --no-fund', { cwd: APP }) : { code: -1, tail: 'skipped' };
  prep.clone = sh(CLONE, { cwd: RUN });
  makeCalFixtures(CAL);
  for (const [k, v] of Object.entries(prep)) {
    log(`prep ${k.padEnd(8)} ${v.code === 0 ? 'ok ' : 'ERR'} ${v.ms ?? '-'} ms`);
    if (v.code !== 0) { console.log(v.tail); log('prep failed; fix the error above and re-run.'); process.exitCode = 1; return null; }
  }

  const ops = calOps({ CAL, REACT, APP });
  writeJSON(path.join(OUT, 'cal-ops.json'), ops);
  fs.writeFileSync(path.join(RUN, 'AGENT_TASK.md'), renderTask({ RUN, APP, REACT, CAL, ops, quick }));

  log(`agent ${runName}: launching headless Claude Code (model ${MODEL}, effort ${EFFORT}, budget $${BUDGET}). This takes a while; progress every 30s.`);
  const h = launchClaude({ cwd: RUN, OUT, prompt: 'Read the file AGENT_TASK.md in the current directory and follow it exactly.', budget: BUDGET });
  const hb = setInterval(() => log(`agent running ${fmtDur(Date.now() - h.startedAt)} · ${h.state.events} stream events · ${h.hookCount()} tool/subagent events`), 30000);
  const res = await h.done;
  clearInterval(hb);
  await sleep(4000); // let async hooks land
  const { startedAt, endedAt, exitCode, tools } = res;
  log(`agent ${runName}: claude exited (${exitCode}) after ${fmtDur(endedAt - startedAt)}. Last reply: ${String(res.lastText).slice(0, 80)}`);

  const run = {
    label: LABEL, runName, quick, model: MODEL, effort: EFFORT, budget: BUDGET, tools, startedAt, endedAt, wallMs: endedAt - startedAt, exitCode,
    prep: Object.fromEntries(Object.entries(prep).map(([k, v]) => [k, { ms: v.ms, code: v.code }])),
  };
  if (!quick) {
    log('sanity check (context only, not scored): build + tests in the app the agent wrote');
    const build = sh('npm run build', { cwd: APP, env: NEXT_ENV });
    const pkg = readJSON(path.join(APP, 'package.json'), {});
    const test = pkg.scripts?.test ? sh('npm test', { cwd: APP }) : { code: null, ms: null };
    const words = (f) => { try { return fs.readFileSync(f, 'utf8').split(/\s+/).filter(Boolean).length; } catch { return 0; } };
    run.sanity = { build: { ok: build.code === 0, ms: build.ms }, test: { ok: test.code === 0, ms: test.ms }, researchWords: words(path.join(RUN, 'research.md')), auditWords: words(path.join(RUN, 'audit.md')) };
  }
  writeJSON(path.join(OUT, 'run.json'), run);
  const s = reportRun(OUT);
  if (s) console.log(`\n${s.md}\n`);
  return OUT;
}

// ---------------------------------------------------------------- parallel sessions (many agents, one ticket each)
const ROUTES = Number(flags.routes || 60);
const pad3 = (n) => String(n).padStart(3, '0');

// A deterministic "large app": N routes, each with a server component and a client component, so builds,
// type checks and lint do the kind of work a real multi-page application does.
function genBigApp(dir, routes) {
  const comp = path.join(dir, 'components', 'generated'); const pages = path.join(dir, 'app', '(generated)');
  mkdirp(comp); mkdirp(pages);
  for (let i = 1; i <= routes; i++) {
    const n = pad3(i);
    fs.writeFileSync(path.join(comp, `Card${n}.tsx`), [
      `export type Card${n}Item = { id: number; label: string; value: number };`,
      `export type Card${n}Props = { title: string; items: Card${n}Item[] };`,
      ``,
      `export function summarize${n}(items: Card${n}Item[]): { total: number; max: number; avg: number } {`,
      `  const total = items.reduce((sum, x) => sum + x.value, 0);`,
      `  const max = items.reduce((m, x) => Math.max(m, x.value), 0);`,
      `  return { total, max, avg: items.length ? total / items.length : 0 };`,
      `}`,
      ``,
      `export default function Card${n}({ title, items }: Card${n}Props) {`,
      `  const s = summarize${n}(items);`,
      `  return (`,
      `    <section className="rounded-lg border p-4">`,
      `      <h2 className="font-semibold">{title}</h2>`,
      `      <p className="text-sm text-gray-500">total {s.total} · max {s.max} · avg {s.avg.toFixed(1)}</p>`,
      `      <ul className="mt-2 grid grid-cols-3 gap-1">`,
      `        {items.map((it) => (`,
      `          <li key={it.id}>{it.label}: {it.value}</li>`,
      `        ))}`,
      `      </ul>`,
      `    </section>`,
      `  );`,
      `}`,
      ``].join('\n'));
    fs.writeFileSync(path.join(comp, `Table${n}.tsx`), [
      `'use client';`,
      ``,
      `import { useMemo, useState } from 'react';`,
      ``,
      `export type Row${n} = { id: number; name: string; score: number; group: string };`,
      `const COLUMNS${n} = ['id', 'name', 'score', 'group'] as const;`,
      ``,
      `export default function Table${n}({ rows }: { rows: Row${n}[] }) {`,
      `  const [key, setKey] = useState<keyof Row${n}>('id');`,
      `  const [asc, setAsc] = useState(true);`,
      `  const sorted = useMemo(() => {`,
      `    const out = [...rows].sort((a, b) => String(a[key]).localeCompare(String(b[key]), undefined, { numeric: true }));`,
      `    return asc ? out : out.reverse();`,
      `  }, [rows, key, asc]);`,
      `  return (`,
      `    <table className="w-full text-sm">`,
      `      <thead>`,
      `        <tr>`,
      `          {COLUMNS${n}.map((k) => (`,
      `            <th key={k}>`,
      `              <button type="button" onClick={() => { if (k === key) setAsc(!asc); else { setKey(k); setAsc(true); } }}>{k}</button>`,
      `            </th>`,
      `          ))}`,
      `        </tr>`,
      `      </thead>`,
      `      <tbody>`,
      `        {sorted.map((r) => (`,
      `          <tr key={r.id}><td>{r.id}</td><td>{r.name}</td><td>{r.score}</td><td>{r.group}</td></tr>`,
      `        ))}`,
      `      </tbody>`,
      `    </table>`,
      `  );`,
      `}`,
      ``].join('\n'));
    mkdirp(path.join(pages, `section-${n}`));
    fs.writeFileSync(path.join(pages, `section-${n}`, 'page.tsx'), [
      `import Card${n} from '@/components/generated/Card${n}';`,
      `import Table${n} from '@/components/generated/Table${n}';`,
      ``,
      `const items = Array.from({ length: 12 }, (_, i) => ({ id: i, label: 'Item ' + i, value: (i * ${i} * 7919) % 97 }));`,
      `const rows = Array.from({ length: 25 }, (_, i) => ({ id: i, name: 'Row ' + i, score: ((i + ${i}) * 31) % 100, group: ['a', 'b', 'c'][i % 3] }));`,
      ``,
      `export const metadata = { title: 'Section ${n}' };`,
      ``,
      `export default function Page() {`,
      `  return (`,
      `    <main className="space-y-6 p-8">`,
      `      <h1 className="text-2xl font-bold">Section ${n}</h1>`,
      `      <Card${n} title="Summary ${n}" items={items} />`,
      `      <Table${n} rows={rows} />`,
      `    </main>`,
      `  );`,
      `}`,
      ``].join('\n'));
  }
}

function loadTickets() {
  const txt = fs.readFileSync(path.join(ROOT, 'tickets.md'), 'utf8').replace(/<!--[\s\S]*?-->\n?/g, '');
  const parts = txt.split(/^## (?=T\d+\b)/m);
  const preamble = parts[0].trim();
  const tickets = parts.slice(1).map((p) => {
    const nl = p.indexOf('\n'); const head = p.slice(0, nl).trim(); const body = p.slice(nl + 1).trim();
    const m = /^(T\d+)\s*[—-]\s*(.+)$/.exec(head);
    return m ? { id: m[1], title: m[2].trim(), body } : null;
  }).filter(Boolean);
  return { preamble, tickets };
}
function renderTicket(preamble, t, dir, sessions) {
  const vars = { ID: t.id, TITLE: t.title, TICKET: t.body, DIR: fwd(dir), SESSIONS: String(sessions), NEXT_VERSION };
  return `${preamble.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`)}\n`;
}

// CPU % (all cores) and free RAM every 2 s, written to resources.jsonl.
function startSampler(file) {
  const snap = () => os.cpus().map((c) => c.times);
  let prev = snap(); const samples = []; const last = { cpu: null, freeGB: null };
  const iv = setInterval(() => {
    const cur = snap(); let idle = 0; let total = 0;
    cur.forEach((t, k) => {
      const p = prev[k] || t; const d = (x) => (t[x] || 0) - (p[x] || 0);
      const tot = d('user') + d('nice') + d('sys') + d('idle') + d('irq'); total += tot; idle += d('idle');
    });
    prev = cur;
    const rec = { t: Date.now(), cpu: total > 0 ? Math.round(100 * (1 - idle / total)) : null, freeGB: +(os.freemem() / 2 ** 30).toFixed(2) };
    last.cpu = rec.cpu; last.freeGB = rec.freeGB; samples.push(rec);
    try { fs.appendFileSync(file, `${JSON.stringify(rec)}\n`); } catch { /* ignore */ }
  }, 2000);
  return {
    last,
    stop() {
      clearInterval(iv);
      const cpu = samples.map((x) => x.cpu).filter(num); const free = samples.map((x) => x.freeGB).filter(num);
      return {
        samples: samples.length, cpuAvg: cpu.length ? Math.round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
        cpuP90: quantile(cpu, 0.9), pctTimeCpuOver90: cpu.length ? Math.round((100 * cpu.filter((c) => c >= 90).length) / cpu.length) : null,
        freeGBMin: free.length ? Math.min(...free) : null, totalGB: +(os.totalmem() / 2 ** 30).toFixed(1), cores: os.cpus().length,
      };
    },
  };
}

function nextRoundNumber(n) {
  let r = 1;
  try { for (const d of fs.readdirSync(RESULTS)) { const m = new RegExp(`^par-${n}-r(\\d+)$`).exec(d); if (m) r = Math.max(r, Number(m[1]) + 1); } } catch { /* none yet */ }
  return r;
}

function shellToolOk() {
  if (SHELL_TOOL !== 'bash' && SHELL_TOOL !== 'powershell') { log(`--shell must be bash or powershell, not "${SHELL_TOOL}"`); return false; }
  if (SHELL_TOOL === 'powershell' && !IS_WIN) { log('--shell powershell is Windows only: Claude Code has no PowerShell tool on this platform.'); return false; }
  return true;
}

async function parallel() {
  if (!shellToolOk()) { process.exitCode = 1; return; }
  const levels = String(flags.levels || flags.sessions || '4').split(',').map((x) => Number(x.trim())).filter((n) => n > 0);
  for (const n of levels) await parallelRound(n);
  report();
}

async function parallelRound(N) {
  const { preamble, tickets } = loadTickets();
  if (N > tickets.length) { log(`only ${tickets.length} tickets defined; cannot run ${N} sessions`); process.exitCode = 1; return; }
  const budget = String(flags.budget || '10');
  const roundName = `par-${N}-r${nextRoundNumber(N)}`;
  const ROUND = path.join(WORK, 'parallel', roundName); const OUT = path.join(RESULTS, roundName);
  rmrf(ROUND); rmrf(OUT); mkdirp(ROUND); mkdirp(OUT);
  const BASE = path.join(ROUND, 'base');

  log(`parallel ${roundName}: prep base app (${ROUTES} generated routes) + ${N} git worktrees -> ${fwd(ROUND)}`);
  const prep = {};
  prep.scaffold = sh(cna('base'), { cwd: ROUND, env: NEXT_ENV });
  if (prep.scaffold.code === 0) genBigApp(BASE, ROUTES);
  prep.install = prep.scaffold.code === 0 ? sh('npm install --no-audit --no-fund', { cwd: BASE }) : { code: -1, tail: 'skipped' };
  prep.git = prep.install.code === 0
    ? sh('git init -q && git config user.name bench && git config user.email bench@example.invalid && git config core.longpaths true && git add -A && git commit -q -m base', { cwd: BASE })
    : { code: -1, tail: 'skipped' };
  for (const [k, v] of Object.entries(prep)) {
    log(`prep ${k.padEnd(8)} ${v.code === 0 ? 'ok ' : 'ERR'} ${v.ms ?? '-'} ms`);
    if (v.code !== 0) { console.log(v.tail); log('prep failed; fix the error above and re-run.'); process.exitCode = 1; return; }
  }
  fs.appendFileSync(path.join(BASE, '.git', 'info', 'exclude'), '\nTASK.md\n');
  const sessions = [];
  for (let i = 1; i <= N; i++) {
    const t = tickets[i - 1]; const dir = path.join(ROUND, `s${i}`);
    const w = sh(`git worktree add -q -b ticket-${t.id.toLowerCase()} "${fwd(dir)}"`, { cwd: BASE });
    if (w.code !== 0) { console.log(w.tail); log(`git worktree for session ${i} failed`); process.exitCode = 1; return; }
    fs.writeFileSync(path.join(dir, 'TASK.md'), renderTicket(preamble, t, dir, N));
    sessions.push({ i, t, dir, OUT: path.join(OUT, `s${i}-${t.id}`) });
  }
  if (flags['prep-only']) { log(`prep-only: base app and worktrees ready in ${fwd(ROUND)}`); rmrf(OUT); return; }

  log(`parallel ${roundName}: launching ${N} Claude Code session(s) at once (model ${MODEL}, effort ${EFFORT}, shell tool ${SHELL_TOOL === 'powershell' ? 'PowerShell' : 'Bash'}, budget $${budget} each). Progress every 30s.`);
  const sampler = startSampler(path.join(OUT, 'resources.jsonl'));
  const t0 = Date.now();
  const handles = sessions.map((s) => ({ s, finished: false, h: launchClaude({ cwd: s.dir, OUT: s.OUT, prompt: 'Read the file TASK.md in the current directory and follow it exactly.', budget }) }));
  const hb = setInterval(() => {
    const running = handles.filter((x) => !x.finished).length;
    const toolEvents = handles.reduce((a, x) => a + x.h.hookCount(), 0);
    log(`parallel ${roundName}: ${fmtDur(Date.now() - t0)} · ${running}/${N} running · ${toolEvents} tool events · CPU ${sampler.last.cpu ?? '-'}% · free RAM ${sampler.last.freeGB ?? '-'} GB`);
  }, 30000);
  const results = await Promise.all(handles.map(async (x) => {
    const r = await x.h.done; x.finished = true;
    log(`session ${x.s.i} (${x.s.t.id} ${x.s.t.title}) finished in ${fmtDur(r.endedAt - r.startedAt)}, exit ${r.exitCode}`);
    return r;
  }));
  const endedAt = Date.now();
  clearInterval(hb);
  const resources = sampler.stop();
  await sleep(4000); // let async hooks land

  sessions.forEach((s, k) => {
    const r = results[k];
    const head = sh(`git log -1 --format=%s ticket-${s.t.id.toLowerCase()}`, { cwd: BASE });
    // Check which shell tool the session really had and used: an unknown or disabled tool would otherwise go unnoticed.
    const had = initTools(s.OUT);
    const used = {};
    try {
      for (const l of fs.readFileSync(path.join(s.OUT, 'hooks.jsonl'), 'utf8').split('\n')) {
        if (!l) continue; try { const h = JSON.parse(l); if (String(h.ev).startsWith('PostToolUse') && (h.tool === 'Bash' || h.tool === 'PowerShell')) used[h.tool] = (used[h.tool] || 0) + 1; } catch { /* skip */ }
      }
    } catch { /* no hooks */ }
    const wanted = SHELL_TOOL === 'powershell' ? 'PowerShell' : 'Bash';
    log(`session ${s.i}: shell tool calls ${JSON.stringify(used)}${had ? '' : ' (no init event found)'}`);
    if (had && !had.includes(wanted)) log(`WARNING session ${s.i}: Claude Code did not offer the ${wanted} tool (it offered: ${had.join(', ')}). This round does not measure ${wanted}.`);
    writeJSON(path.join(s.OUT, 'run.json'), {
      label: LABEL, runName: `${roundName}/s${s.i}-${s.t.id}`, quick: false, parallel: N, ticket: s.t.id, model: MODEL, effort: EFFORT, budget,
      shellTool: wanted, shellCalls: used,
      tools: r.tools, startedAt: r.startedAt, endedAt: r.endedAt, wallMs: r.endedAt - r.startedAt, exitCode: r.exitCode,
      committed: head.code === 0 && head.out.trim().startsWith(`${s.t.id}:`),
    });
  });
  writeJSON(path.join(OUT, 'round.json'), {
    label: LABEL, roundName, sessions: N, routes: ROUTES, model: MODEL, effort: EFFORT, shellTool: SHELL_TOOL, budget, startedAt: t0, endedAt, wallMs: endedAt - t0,
    prep: Object.fromEntries(Object.entries(prep).map(([k, v]) => [k, { ms: v.ms, code: v.code }])), resources,
  });
  const rs = reportRound(OUT);
  if (rs) console.log(`\n${rs.md}\n`);
}

// ---------------------------------------------------------------- checks: what slows file and process work
// Windows' own file-system minifilters: anything else in `fltmc filters` was installed by other software.
const WIN_BUILTIN_FILTERS = new Set(['bindflt', 'storqosflt', 'wcifs', 'cldflt', 'filecrypt', 'luafv', 'npsvctrig', 'wof', 'fileinfo',
  'applockerfltr', 'bfs', 'ucpd', 'dedup', 'winsetupmon', 'iorate', 'fsdepends', 'prjflt', 'unionfs', 'wdfilter', 'mssecflt']);
// Driver and service names of common security products (lowercase). [name, product, exact?]
const SECURITY_NAMES = [
  ['wdfilter', 'Microsoft Defender Antivirus (file filter)', true], ['windefend', 'Microsoft Defender Antivirus', true],
  ['mssecflt', 'Microsoft Defender for Endpoint (EDR)', true], ['sense', 'Microsoft Defender for Endpoint (EDR)', true],
  ['csagent', 'CrowdStrike Falcon', true], ['csfalconservice', 'CrowdStrike Falcon', true],
  ['sentinel', 'SentinelOne', false], ['cylance', 'Cylance', false], ['cyprotectdrv', 'Cylance', true], ['cyoptics', 'Cylance', true],
  ['carbonblack', 'Carbon Black', false], ['cbdefense', 'Carbon Black', true], ['cbk7', 'Carbon Black', true], ['parity', 'Carbon Black', true], ['repmgr', 'Carbon Black', true],
  ['cyserver', 'Palo Alto Cortex XDR', true], ['cyverak', 'Palo Alto Cortex XDR', true], ['cyvrfsfd', 'Palo Alto Cortex XDR', true], ['tedrdrv', 'Palo Alto Cortex XDR', true],
  ['mfe', 'Trellix / McAfee', false], ['masvc', 'Trellix / McAfee', true], ['xagt', 'Trellix / FireEye HX', true],
  ['symefasi', 'Symantec Endpoint', true], ['symevnt', 'Symantec Endpoint', true], ['sepmasterservice', 'Symantec Endpoint', true], ['srtsp', 'Symantec Endpoint', true],
  ['tmevtmgr', 'Trend Micro', true], ['tmumh', 'Trend Micro', true], ['tmxpflt', 'Trend Micro', true], ['ds_agent', 'Trend Micro Deep Security', true], ['ntrtscan', 'Trend Micro', true],
  ['sophos', 'Sophos', false], ['savonaccess', 'Sophos', true],
  ['ekrn', 'ESET', true], ['eamonm', 'ESET', true], ['ehdrv', 'ESET', true],
  ['klif', 'Kaspersky', true], ['avp', 'Kaspersky', true],
  ['bdsflt', 'Bitdefender', true], ['gzflt', 'Bitdefender', true], ['epsecurityservice', 'Bitdefender', true],
  ['elastic-endpoint', 'Elastic Endpoint', false], ['elasticendpoint', 'Elastic Endpoint', true],
  ['sysmondrv', 'Sysmon (event logging)', true], ['sysmon', 'Sysmon (event logging)', false],
  ['ciscoamp', 'Cisco Secure Endpoint', true], ['immunetprotect', 'Cisco Secure Endpoint', true],
  ['huntress', 'Huntress', false], ['ir_agent', 'Rapid7 Insight Agent', true], ['qualysagent', 'Qualys', true],
  ['tanium', 'Tanium', false], ['wazuh', 'Wazuh', false], ['tenable', 'Tenable Nessus Agent', false],
  ['dgservice', 'Digital Guardian (DLP)', true], ['dgmaster', 'Digital Guardian (DLP)', true],
  ['zsaservice', 'Zscaler (network)', true], ['stagentsvc', 'Netskope (network)', true],
];
const securityProduct = (name) => {
  const n = name.toLowerCase();
  const hit = SECURITY_NAMES.find(([k, , exact]) => (exact ? n === k : n.startsWith(k)));
  return hit ? hit[1] : null;
};

// Write, read, stat and delete N small files in dir: the pattern npm installs, git and builds produce.
// Returns ms per phase for all N files.
function fileChurn(dir, n = 1000) {
  rmrf(dir);
  const sub = 10;
  for (let d = 0; d < sub; d++) mkdirp(path.join(dir, String(d)));
  const files = Array.from({ length: n }, (_, i) => path.join(dir, String(i % sub), `f${i}.js`));
  const buf = Buffer.alloc(4096, 'x');
  const t = {};
  t.write = timed(() => { for (const f of files) fs.writeFileSync(f, buf); });
  t.read = timed(() => { for (const f of files) fs.readFileSync(f); });
  t.stat = timed(() => { for (const f of files) fs.statSync(f); });
  t.delete = timed(() => { for (const f of files) fs.unlinkSync(f); });
  rmrf(dir);
  return t;
}

async function checks() {
  mkdirp(RESULTS);
  const out = { label: LABEL, platform: process.platform, at: new Date().toISOString(), kitFolder: fwd(ROOT), security: null, spawn: {}, files: {} };
  const steps = IS_WIN ? 3 : 2;
  let stepNo = 0;
  const stepLog = (s) => log(`${++stepNo}/${steps} ${s}`);
  console.log('');
  log(`kit folder: ${fwd(ROOT)}`);
  if (IS_WIN) {
    stepLog('security software that scans files or process starts');
    const sec = { fltmc: null, defender: null, found: [] };
    const f = sh('fltmc filters', { timeoutMs: 30000 });
    if (f.code === 0) {
      const names = [];
      let body = false;
      for (const l of f.out.split(/\r?\n/)) {
        if (/^-{3,}/.test(l.trim())) { body = true; continue; }
        if (body && l.trim()) names.push(l.trim().split(/\s+/)[0]);
      }
      sec.fltmc = names.map((n) => ({ name: n, product: securityProduct(n), windowsBuiltIn: WIN_BUILTIN_FILTERS.has(n.toLowerCase()) }));
    } else {
      sec.fltmc = /denied|0x80070005|privilege/i.test(f.out) ? 'needs an administrator Command Prompt' : `failed: ${f.tail.slice(-200)}`;
    }
    const d = sh(`powershell -NoProfile -Command "try { $s = Get-MpComputerStatus; 'AMRunningMode=' + $s.AMRunningMode; 'RealTimeProtection=' + $s.RealTimeProtectionEnabled; 'OnAccessProtection=' + $s.OnAccessProtectionEnabled } catch { 'Get-MpComputerStatus unavailable' }"`, { timeoutMs: 30000 });
    sec.defender = d.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    // Works without admin rights: running drivers and services, matched against known security products.
    for (const [kind, q] of [['driver', 'sc query type= driver'], ['service', 'sc query type= service']]) {
      const r = sh(q, { timeoutMs: 30000 });
      for (const m of r.out.matchAll(/SERVICE_NAME:\s*(\S+)/g)) { const p = securityProduct(m[1]); if (p) sec.found.push({ name: m[1], kind, product: p }); }
    }
    out.security = sec;
    console.log('\nSECURITY SOFTWARE');
    if (Array.isArray(sec.fltmc)) {
      console.log('  file-system filters (fltmc filters):');
      for (const x of sec.fltmc) console.log(`    ${x.name.padEnd(22)} ${x.product || (x.windowsBuiltIn ? 'Windows built-in' : 'NOT a Windows built-in: look this one up')}`);
    } else console.log(`  fltmc filters: ${sec.fltmc} (the list below works without it)`);
    console.log(`  Defender: ${sec.defender.join(', ')}`);
    const byProduct = {};
    for (const x of sec.found) (byProduct[x.product] ||= []).push(`${x.name} ${x.kind}`);
    console.log('  running security products (drivers and services):');
    if (!Object.keys(byProduct).length) console.log('    none recognised');
    for (const [p, list] of Object.entries(byProduct)) console.log(`    ${p}: ${list.join(', ')}`);
  }

  stepLog('process start cost: 20 runs each, after one warm-up');
  const bash = findBash();
  const pwsh = whichCmd('pwsh');
  const cands = [
    IS_WIN ? ['native process: cmd /c exit', process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'exit']] : ['native process: /usr/bin/true', '/usr/bin/true', []],
    ['node -e 0', process.execPath, ['-e', '0']],
    [IS_WIN ? 'Git Bash: bash -c "echo hi"' : 'bash -c "echo hi"', bash, ['-c', 'echo hi']],
    IS_WIN ? ['Windows PowerShell: powershell -Command exit', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit']] : null,
    ['PowerShell 7: pwsh -Command exit', pwsh, ['-NoProfile', '-NonInteractive', '-Command', 'exit']],
  ].filter((c) => c && c[1]);
  console.log('\nPROCESS START (ms)                              median     p90     min');
  for (const [name, file, args] of cands) {
    const runs = [];
    try {
      timed(() => spawnSync(file, args, { windowsHide: true }));
      for (let i = 0; i < 20; i++) runs.push(timed(() => spawnSync(file, args, { windowsHide: true })));
    } catch (e) { console.log(`  ${name.padEnd(44)} failed: ${e.message}`); out.spawn[name] = { error: e.message }; continue; }
    const s = stats(runs);
    out.spawn[name] = { ...s, min: Math.min(...runs), runs };
    console.log(`  ${name.padEnd(44)} ${String(s.median).padStart(6)}  ${String(s.p90).padStart(6)}  ${String(Math.min(...runs)).padStart(6)}`);
  }

  // The kit folder vs the system temp folder. If security software skips the kit folder
  // (a scan exclusion) and still scans temp, the kit folder is clearly faster here.
  stepLog('small files: 1,000 files of 4 KB, in the kit folder and in the temp folder, 3 runs each');
  const places = [['kit folder', path.join(WORK, 'files-check')], ['temp folder', path.join(os.tmpdir(), 'wsbench-files-check')]];
  console.log('\nSMALL FILES (ms for 1,000 files, median of 3)   write    read    stat  delete');
  for (const [name, dir] of places) {
    const runs = [];
    try { for (let i = 0; i < 3; i++) runs.push(fileChurn(dir)); } catch (e) { console.log(`  ${name.padEnd(44)} failed: ${e.message}`); out.files[name] = { dir: fwd(dir), error: e.message }; continue; }
    const m = Object.fromEntries(['write', 'read', 'stat', 'delete'].map((k) => [k, median(runs.map((r) => r[k]))]));
    out.files[name] = { dir: fwd(path.dirname(dir)), ...m, runs };
    console.log(`  ${name.padEnd(44)} ${['write', 'read', 'stat', 'delete'].map((k) => String(m[k]).padStart(6)).join('  ')}`);
  }
  for (const [name, dir] of places) console.log(`  ${name}: ${fwd(path.dirname(dir))}`);
  writeJSON(path.join(RESULTS, 'checks.json'), out);
  console.log('');
  log(`saved ${fwd(path.join(RESULTS, 'checks.json'))}. Copy the text above back, or send that file.`);
}

// ---------------------------------------------------------------- hook (called by Claude Code)
function hookCmd() {
  const outDir = positional[0];
  if (!outDir) return;
  let b = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { b += c; });
  process.stdin.on('end', () => {
    const ts = Date.now();
    let j; try { j = JSON.parse(b); } catch { return; }
    const ti = j.tool_input || {};
    const rec = { ts, ev: j.hook_event_name, tool: j.tool_name, id: j.tool_use_id, dur: j.duration_ms, agent: j.agent_id, agentType: j.agent_type };
    if (ti.command) rec.cmd = String(ti.command).slice(0, 400);
    if (ti.description) rec.desc = String(ti.description).slice(0, 160);
    if (ti.subagent_type) rec.subagentType = ti.subagent_type;
    if (ti.file_path) rec.file = fwd(ti.file_path);
    if (ti.pattern) rec.pattern = String(ti.pattern).slice(0, 200);
    if (ti.path) rec.path = fwd(ti.path);
    if (ti.url) rec.url = String(ti.url).slice(0, 200);
    if (ti.old_string) rec.old = String(ti.old_string).slice(0, 120);
    if (typeof ti.content === 'string') rec.inBytes = ti.content.length;
    if (j.tool_response !== undefined) { try { rec.outBytes = JSON.stringify(j.tool_response).length; } catch { /* ignore */ } }
    if (j.error) rec.error = String(j.error).slice(0, 200);
    if (j.transcript_path) rec.transcript = fwd(j.transcript_path);
    if (j.agent_transcript_path) rec.agentTranscript = fwd(j.agent_transcript_path);
    try { fs.appendFileSync(path.join(outDir, 'hooks.jsonl'), `${JSON.stringify(rec)}\n`); } catch { /* never break the agent */ }
  });
}

// ---------------------------------------------------------------- analysis
function classify(cmd = '') {
  const c = cmd.toLowerCase();
  const rules = [
    ['create-next-app', /create-next-app/],
    ['npm install / ci', /\b(npm|pnpm|yarn)(\.cmd)?\s+(install|i|ci|add)\b/],
    ['next build', /next\s+build|npm(\.cmd)?\s+run\s+build/],
    ['next dev / start', /next\s+(dev|start)|npm(\.cmd)?\s+run\s+(dev|start)/],
    ['tests (vitest/jest)', /vitest|jest|npm(\.cmd)?\s+(run\s+)?test\b/],
    ['tsc', /\btsc\b/],
    ['eslint / lint', /eslint|npm(\.cmd)?\s+run\s+lint|next\s+lint/],
    ['git', /(^|&&|;|\||\()\s*git(\.exe)?\s/],
    ['npm/npx other', /\b(npx|npm)\b/],
    ['node script', /(^|&&|;|\()\s*node(\.exe)?\s/],
    ['curl / http', /\b(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)\b/],
    // Bash and PowerShell spellings, so the PowerShell tool's calls land in the same classes.
    ['search / list (grep, find, ls, cat, wc)', /(^|&&|;|\||\()\s*(grep|rg|find|ls|cat|head|tail|wc|tree|du|sed|awk|dir|gci|get-childitem|select-string|sls|get-content|gc|measure-object|test-path)\b/],
    ['shell misc (echo, mkdir, cp, mv, rm, cd)', /(^|&&|;|\()\s*(echo|mkdir|cp|mv|rm|touch|cd|pwd|printf|new-item|ni|remove-item|ri|copy-item|move-item|set-location|sl|write-output|write-host|get-location)\b/],
  ];
  for (const [k, re] of rules) if (re.test(c)) return k;
  return 'other';
}

function configDir() { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }

function findMainTranscript(sessionId, hooks) {
  const fromHook = hooks.find((h) => h.transcript && !h.agent)?.transcript || hooks.find((h) => h.transcript)?.transcript;
  if (fromHook && fs.existsSync(fromHook)) return fromHook;
  if (!sessionId) return null;
  const proj = path.join(configDir(), 'projects');
  try {
    for (const d of fs.readdirSync(proj)) { const f = path.join(proj, d, `${sessionId}.jsonl`); if (fs.existsSync(f)) return f; }
  } catch { /* none */ }
  return null;
}

function parseTranscript(file, agentKey) {
  const L = readJSONL(file);
  const reqs = L.filter((l) => l.type === 'api-request');
  const asst = L.filter((l) => l.type === 'assistant');
  const byRef = groupBy(asst, (a) => a.requestRef);
  const api = [];
  for (const r of reqs) {
    const as = byRef[r.id] || [];
    if (!as.length) continue;
    const t0 = Date.parse(r.timestamp); const ts = as.map((a) => Date.parse(a.timestamp)).filter(num);
    if (!num(t0) || !ts.length) continue;
    const end = Math.max(...ts);
    api.push({ agent: agentKey, model: r.params?.model || as[0]?.message?.model || 'unknown', source: r.querySource, start: t0, end, dur: end - t0, firstBlock: Math.min(...ts) - t0, out: Math.max(0, ...as.map((a) => a.message?.usage?.output_tokens || 0)) });
  }
  const toolUse = {}; const toolRes = {};
  for (const a of asst) for (const c of a.message?.content || []) if (c?.type === 'tool_use') toolUse[c.id] = Date.parse(a.timestamp);
  for (const u of L.filter((l) => l.type === 'user')) {
    const cont = u.message?.content;
    if (Array.isArray(cont)) for (const c of cont) if (c?.type === 'tool_result') toolRes[c.tool_use_id] = Date.parse(u.timestamp);
  }
  api.sort((x, y) => x.start - y.start);
  return { api, toolUse, toolRes, costState: L.filter((l) => l.type === 'cost-state').pop() };
}

function unionMs(intervals, lo, hi) {
  const iv = intervals.map(([a, b]) => [Math.max(a, lo), Math.min(b, hi)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0; let cs = null; let ce = null;
  for (const [a, b] of iv) {
    if (cs === null) { cs = a; ce = b; } else if (a <= ce) ce = Math.max(ce, b); else { total += ce - cs; cs = a; ce = b; }
  }
  if (cs !== null) total += ce - cs;
  return total;
}

function band(out) { return out < 100 ? '<100' : out < 500 ? '100-499' : out < 2000 ? '500-1999' : '2000+'; }

function reportRun(OUT) {
  const run = readJSON(path.join(OUT, 'run.json'));
  if (!run) return null;
  const hooks = readJSONL(path.join(OUT, 'hooks.jsonl'));
  const stream = readJSONL(path.join(OUT, 'stream.jsonl')).map((x) => { try { return { t: x.t, e: JSON.parse(x.line) }; } catch { return null; } }).filter(Boolean);
  const initS = stream.find((s) => s.e.type === 'system' && s.e.subtype === 'init');
  const init = initS?.e || {};
  const results = stream.filter((s) => s.e.type === 'result').map((s) => s.e);
  const final = results[results.length - 1] || {};
  const agentName = {};
  for (const s of stream) if (s.e.subtype === 'task_started' && s.e.task_id) agentName[s.e.task_id] = String(s.e.description || s.e.subagent_type || 'subagent').toLowerCase();
  const who = (id) => (id ? agentName[id] || 'subagent' : 'main');

  // ---- tool calls (hook duration_ms = pure execution time)
  const toolEv = hooks.filter((h) => (h.ev === 'PostToolUse' || h.ev === 'PostToolUseFailure') && h.tool);
  const timedEv = toolEv.filter((h) => num(h.dur));
  const nonAgent = timedEv.filter((h) => h.tool !== 'Agent' && h.tool !== 'Task');
  const toolsS = {}; for (const [k, v] of Object.entries(groupBy(nonAgent, (h) => h.tool))) toolsS[k] = v.map((h) => h.dur);
  const classesS = {}; for (const [k, v] of Object.entries(groupBy(nonAgent.filter((h) => h.tool === 'Bash' || h.tool === 'PowerShell'), (h) => classify(h.cmd)))) classesS[k] = v.map((h) => h.dur);
  const failures = toolEv.filter((h) => h.ev === 'PostToolUseFailure').length;

  // ---- calibration (identical ops, paired by id)
  const ops = readJSON(path.join(OUT, 'cal-ops.json'), []);
  const used = new Set(); const calS = {};
  for (const op of ops) {
    const m = nonAgent.find((h) => !used.has(h) && matchOp(op.match, h));
    if (m) { used.add(m); calS[op.id] = [m.dur]; }
  }

  // ---- subagent spans
  const spans = {};
  for (const h of hooks) {
    if (!h.agent) continue;
    const k = who(h.agent);
    if (h.ev === 'SubagentStart') (spans[k] ||= {}).start = h.ts;
    if (h.ev === 'SubagentStop') (spans[k] ||= {}).end = h.ts;
  }
  const spanMs = Object.fromEntries(Object.entries(spans).map(([k, v]) => [k, num(v.start) && num(v.end) ? v.end - v.start : null]));

  // ---- API requests + gaps from transcripts
  const mainT = findMainTranscript(init.session_id || final.session_id, hooks);
  const transcripts = [];
  if (mainT) {
    transcripts.push([mainT, 'main']);
    const subDir = path.join(mainT.replace(/\.jsonl$/, ''), 'subagents');
    try { for (const f of fs.readdirSync(subDir)) if (f.endsWith('.jsonl')) { const id = f.replace(/^agent-/, '').replace(/\.jsonl$/, ''); transcripts.push([path.join(subDir, f), who(id)]); } } catch { /* no subagents */ }
  }
  const parsed = transcripts.map(([f, k]) => parseTranscript(f, k));
  const api = parsed.flatMap((p) => p.api);
  const apiS = {}; const apiFirst = {}; const apiPerTok = {}; const apiBands = {};
  for (const a of api) {
    (apiS[a.model] ||= []).push(a.dur);
    (apiFirst[a.model] ||= []).push(a.firstBlock);
    if (a.out >= 100) (apiPerTok[a.model] ||= []).push(Math.round((a.dur / a.out) * 10) / 10);
    (apiBands[`${a.model} · out ${band(a.out)}`] ||= []).push(a.dur);
  }

  const durById = Object.fromEntries(timedEv.map((h) => [h.id, h.dur]));
  const preGap = []; const postGap = []; const toolIntervals = [];
  for (const p of parsed) {
    for (const [id, tRes] of Object.entries(p.toolRes)) {
      const d = durById[id]; const tUse = p.toolUse[id];
      if (!num(d) || !num(tRes)) continue;
      const toolName = timedEv.find((h) => h.id === id)?.tool;
      if (toolName === 'Agent' || toolName === 'Task') continue;
      toolIntervals.push([tRes - d, tRes]);
      if (num(tUse)) { const g = tRes - d - tUse; if (g >= 0 && g < 600000) preGap.push(g); }
    }
    for (let k = 1; k < p.api.length; k++) {
      const prevEnd = p.api[k - 1].end; const start = p.api[k].start;
      const res = Object.values(p.toolRes).filter((t) => num(t) && t > prevEnd && t <= start);
      if (res.length) postGap.push(start - Math.max(...res));
    }
  }
  const lo = run.startedAt; const hi = run.endedAt; const wall = hi - lo;
  const apiIv = api.map((a) => [a.start, a.end]);
  const busyApi = unionMs(apiIv, lo, hi); const busyTools = unionMs(toolIntervals, lo, hi);
  const busyAny = unionMs([...apiIv, ...toolIntervals], lo, hi);
  const firstReq = api.length ? Math.min(...api.map((a) => a.start)) : null;
  const overhead = {
    spawn_to_init_ms: initS ? initS.t - lo : null,
    spawn_to_first_api_request_ms: num(firstReq) ? firstReq - lo : null,
    gapsMs: { 'model block -> tool start': preGap, 'tool end -> next API request': postGap },
    wallMs: wall, apiBusyMs: busyApi, toolBusyMs: busyTools, idleMs: wall - busyAny,
  };

  const summary = {
    label: run.label, runName: run.runName, quick: run.quick,
    context: {
      model: init.model, claudeVersion: init.claude_code_version, tools: init.tools, mcpServers: (init.mcp_servers || []).map((m) => m.name),
      apiKeySource: init.apiKeySource, effort: run.effort,
      provider: Object.values(final.modelUsage || {})[0]?.provider,
      inferenceGeo: final.usage?.inference_geo,
    },
    totals: {
      harnessWallMs: wall, duration_ms: final.duration_ms, duration_api_ms: final.duration_api_ms, ttft_ms: final.ttft_ms,
      num_turns: final.num_turns, cost_usd: final.total_cost_usd, permission_denials: (final.permission_denials || []).length,
      subagents: final.subagent_stats?.spawned, toolCalls: toolEv.length, toolCallsTimed: timedEv.length, toolFailures: failures,
      apiRequests: api.length, transcriptsFound: transcripts.length, exitCode: run.exitCode,
      rateLimitEvents: stream.filter((x) => x.e.type === 'rate_limit_event' && x.e.rate_limit_info?.status && x.e.rate_limit_info.status !== 'allowed').length,
      apiErrorStatus: final.api_error_status ?? null, committed: run.committed, ticket: run.ticket,
      costState: parsed[0]?.costState ? { totalAPIDuration: parsed[0].costState.totalAPIDuration, totalToolDuration: parsed[0].costState.totalToolDuration, totalDuration: parsed[0].costState.totalDuration } : null,
    },
    sanity: run.sanity, prep: run.prep, subagentSpansMs: spanMs, overhead: { ...overhead, gapsMs: undefined },
    samples: { tools: toolsS, classes: classesS, api: apiS, apiFirstBlock: apiFirst, apiMsPerOutTok: apiPerTok, apiBands, gaps: overhead.gapsMs, cal: calS },
    slowestBash: nonAgent.filter((h) => h.tool === 'Bash' || h.tool === 'PowerShell').sort((a, b) => b.dur - a.dur).slice(0, 10).map((h) => ({ ms: h.dur, agent: who(h.agent), cmd: (h.cmd || '').replace(/\s+/g, ' ').slice(0, 110) })),
  };
  summary.md = runMarkdown(summary, ops);
  writeJSON(path.join(OUT, 'summary.json'), summary);
  fs.writeFileSync(path.join(OUT, 'summary.md'), summary.md);
  return summary;
}

const row = (cells, widths) => cells.map((c, i) => (i === 0 ? String(c ?? '-').padEnd(widths[i]) : String(c ?? '-').padStart(widths[i]))).join('  ');
function statTable(title, obj, unit = 'ms') {
  const keys = Object.keys(obj || {}).sort((a, b) => (stats(obj[b]).total || 0) - (stats(obj[a]).total || 0));
  if (!keys.length) return `${title}\n  (no samples)\n`;
  const w = [Math.max(28, ...keys.map((k) => k.length)), 5, 8, 8, 10];
  const lines = [title, row(['', 'n', 'median', 'p90', `total ${unit}`], w)];
  for (const k of keys) { const s = stats(obj[k]); lines.push(row([k, s.n, s.median, s.p90, s.total], w)); }
  return `${lines.join('\n')}\n`;
}

function runMarkdown(s, ops) {
  const c = s.context; const t = s.totals; const o = s.overhead;
  const calByTool = {};
  for (const op of ops) { const v = s.samples.cal[op.id]; if (v) (calByTool[op.tool] ||= []).push(...v); }
  const missingCal = ops.filter((op) => !s.samples.cal[op.id]).map((op) => op.id);
  const L = [];
  L.push(`# ${s.label} · ${s.runName}`);
  L.push(`model ${c.model} · effort ${c.effort} · Claude Code ${c.claudeVersion} · provider ${c.provider || '?'} · MCP servers: ${c.mcpServers?.length ? c.mcpServers.join(',') : 'none'}`);
  L.push('```');
  L.push(statTable('TOOL CALLS: execution time per call (ms)', s.samples.tools));
  L.push(statTable('BASH BY COMMAND CLASS (ms)', s.samples.classes));
  L.push(statTable('MODEL API REQUESTS: request sent -> last block received (ms)', s.samples.api));
  L.push(statTable('MODEL API: request sent -> first block (ms)', s.samples.apiFirstBlock));
  L.push(statTable('MODEL API: ms per output token (requests with >=100 output tokens)', s.samples.apiMsPerOutTok, 'ms/tok'));
  L.push(statTable('CLAUDE CODE OVERHEAD: gaps between operations (ms)', s.samples.gaps));
  L.push(`startup: spawn -> session init ${o.spawn_to_init_ms ?? '-'} ms · spawn -> first API request ${o.spawn_to_first_api_request_ms ?? '-'} ms`);
  L.push(`timeline: wall ${fmtDur(o.wallMs)} · model busy ${fmtDur(o.apiBusyMs)} · tools busy ${fmtDur(o.toolBusyMs)} · neither (Claude Code / idle) ${fmtDur(o.idleMs)}`);
  L.push('');
  if (ops.length) {
    L.push(statTable(`CALIBRATION: identical scripted ops, by tool (${ops.length - missingCal.length}/${ops.length} matched)`, calByTool));
    if (missingCal.length) L.push(`unmatched: ${missingCal.join(' ')}`);
  }
  L.push('CONTEXT ONLY (not a score: the two agents do different work)');
  L.push(`  turns ${t.num_turns ?? '-'} · tool calls ${t.toolCalls} (${t.toolFailures} failed) · API requests ${t.apiRequests} · subagents ${t.subagents ?? '-'} · cost $${num(t.cost_usd) ? t.cost_usd.toFixed(2) : '-'} · permission denials ${t.permission_denials} · rate-limit events ${t.rateLimitEvents}${t.apiErrorStatus ? ` · API error ${t.apiErrorStatus}` : ''}`);
  if (t.ticket) L.push(`  ticket ${t.ticket}: ${t.committed ? 'committed' : 'NOT committed'}`);
  L.push(`  duration_ms ${t.duration_ms ?? '-'} · duration_api_ms ${t.duration_api_ms ?? '-'} · exit ${t.exitCode}`);
  if (s.sanity) L.push(`  agent's app: build ${s.sanity.build.ok ? 'pass' : 'FAIL'} · tests ${s.sanity.test.ok ? 'pass' : 'FAIL'} · research.md ${s.sanity.researchWords}w · audit.md ${s.sanity.auditWords}w`);
  L.push(`  subagent spans: ${Object.entries(s.subagentSpansMs).map(([k, v]) => `${k} ${v == null ? '-' : fmtDur(v)}`).join(' · ') || '-'}`);
  L.push('```');
  return L.join('\n');
}

// ---------------------------------------------------------------- parallel round report
const SAMPLE_KEYS = ['tools', 'classes', 'api', 'apiFirstBlock', 'apiMsPerOutTok', 'gaps'];
function mergeSamples(list) {
  const out = Object.fromEntries(SAMPLE_KEYS.map((k) => [k, {}]));
  for (const s of list) for (const k of SAMPLE_KEYS) for (const [key, arr] of Object.entries(s?.[k] || {})) (out[k][key] ||= []).push(...arr);
  return out;
}

function reportRound(OUT) {
  const round = readJSON(path.join(OUT, 'round.json'));
  if (!round) return null;
  const sess = fs.readdirSync(OUT).filter((d) => /^s\d+-/.test(d)).sort((a, b) => parseInt(a.slice(1), 10) - parseInt(b.slice(1), 10));
  const sums = sess.map((d) => reportRun(path.join(OUT, d))).filter(Boolean);
  const samples = mergeSamples(sums.map((x) => x.samples));
  const r = round.resources || {};
  const L = [`# ${round.label} · ${round.roundName}: ${round.sessions} Claude Code session(s) at once`];
  L.push(`model ${round.model} · effort ${round.effort} · ${round.routes} generated routes · wall ${fmtDur(round.wallMs)} · CPU avg ${r.cpuAvg ?? '-'}% (p90 ${r.cpuP90 ?? '-'}%, ≥90% for ${r.pctTimeCpuOver90 ?? '-'}% of the time) · min free RAM ${r.freeGBMin ?? '-'} of ${r.totalGB ?? '-'} GB${IS_WIN ? '' : ' (macOS counts cached memory as used)'} · ${r.cores ?? '-'} cores`);
  L.push('```');
  L.push(statTable('TOOL CALLS, all sessions (ms)', samples.tools));
  L.push(statTable('BASH BY COMMAND CLASS, all sessions (ms)', samples.classes));
  L.push(statTable('MODEL API REQUESTS (ms)', samples.api));
  L.push(statTable('CLAUDE CODE GAPS (ms)', samples.gaps));
  const w = [14, 10, 7, 8, 8, 10, 11];
  L.push('PER SESSION');
  L.push(row(['session', 'wall', 'tools', 'API req', 'cost $', 'rate-lim', 'committed'], w));
  for (const x of sums) {
    const t = x.totals;
    L.push(row([x.runName.split('/').pop(), fmtDur(t.harnessWallMs), t.toolCalls, t.apiRequests, num(t.cost_usd) ? t.cost_usd.toFixed(2) : '-', t.rateLimitEvents, t.committed ? 'yes' : 'NO'], w));
  }
  L.push('```');
  const summary = { label: round.label, roundName: round.roundName, sessions: round.sessions, resources: r, wallMs: round.wallMs, samples, md: L.join('\n') };
  writeJSON(path.join(OUT, 'summary.json'), summary);
  fs.writeFileSync(path.join(OUT, 'summary.md'), summary.md);
  return summary;
}

function roundDirs(dir) {
  try { return fs.readdirSync(dir).filter((d) => /^par-\d+-r\d+$/.test(d)); } catch { return []; }
}
// Pool every round with the same number of sessions: { N: { samples, resources[], rounds } }
function pooledParallel(dir) {
  const byN = {};
  for (const d of roundDirs(dir)) {
    const s = readJSON(path.join(dir, d, 'summary.json')); if (!s) continue;
    const e = (byN[s.sessions] ||= { list: [], resources: [], rounds: 0 });
    e.list.push(s.samples); e.resources.push(s.resources); e.rounds++;
  }
  for (const e of Object.values(byN)) { e.samples = mergeSamples(e.list); delete e.list; }
  return byN;
}

// Rows = operation class, columns = sessions at once. Each cell: median ms (n).
function scalingRows(par) {
  const levels = Object.keys(par).map(Number).sort((a, b) => a - b);
  const rows = [];
  const add = (prefix, key) => {
    const keys = new Set(); for (const n of levels) for (const k of Object.keys(par[n].samples[key] || {})) keys.add(k);
    for (const k of [...keys].sort()) rows.push({ name: `${prefix}${k}`, cells: levels.map((n) => stats(par[n].samples[key]?.[k])) });
  };
  add('', 'tools'); add('bash: ', 'classes'); add('api: ', 'api'); add('gap: ', 'gaps');
  return { levels, rows };
}
function scalingTable(title, par) {
  const { levels, rows } = scalingRows(par);
  if (!levels.length) return `${title}\n  (no parallel rounds yet)\n`;
  const w = [Math.max(30, ...rows.map((r) => r.name.length)), ...levels.map(() => 16)];
  const L = [title, row(['median ms (n)', ...levels.map((n) => `${n} at once`)], w)];
  for (const r of rows) L.push(row([r.name, ...r.cells.map((c) => (c.n ? `${c.median} (${c.n})` : '-'))], w));
  const res = levels.map((n) => par[n].resources[0] || {});
  L.push(row(['CPU avg / p90 %', ...res.map((x) => `${x.cpuAvg ?? '-'} / ${x.cpuP90 ?? '-'}`)], w));
  L.push(row(['min free RAM GB', ...res.map((x) => `${x.freeGBMin ?? '-'}`)], w));
  return `${L.join('\n')}\n`;
}

// ---------------------------------------------------------------- pooled report + compare
function runDirs(dir) {
  try { return fs.readdirSync(dir).filter((d) => /^run-\d+$/.test(d)).sort((a, b) => Number(a.slice(4)) - Number(b.slice(4))); } catch { return []; }
}
function pooled(dir) {
  const env = readJSON(path.join(dir, 'env.json'), {});
  const machineR = readJSON(path.join(dir, 'machine.json'));
  const runs = runDirs(dir).map((d) => readJSON(path.join(dir, d, 'summary.json'))).filter(Boolean);
  // Calibration also counts the most recent `agent --quick` run (older quick runs are usually dry runs).
  let quick = [];
  try { quick = fs.readdirSync(dir).filter((d) => /^run-\d+-quick$/.test(d)).sort((x, y) => parseInt(x.slice(4), 10) - parseInt(y.slice(4), 10)); } catch { /* none */ }
  const lastQuick = quick.length ? readJSON(path.join(dir, quick[quick.length - 1], 'summary.json')) : null;
  const merge = (key, extra = []) => { const out = {}; for (const r of [...runs, ...extra]) for (const [k, arr] of Object.entries(r.samples?.[key] || {})) (out[k] ||= []).push(...arr); return out; };
  return { env, machine: machineR, runs, tools: merge('tools'), classes: merge('classes'), api: merge('api'), apiFirstBlock: merge('apiFirstBlock'), apiMsPerOutTok: merge('apiMsPerOutTok'), gaps: merge('gaps'), cal: merge('cal', lastQuick ? [lastQuick] : []) };
}
function envLine(e) {
  if (!e?.platform) return '(no env.json: run preflight)';
  return `${e.platform} ${e.arch} · ${e.cpuModel} ×${e.cpuCount} · ${e.memGB} GB · node ${e.node} · Claude Code ${e.claude} · auth ${e.auth?.bedrock ? 'Bedrock' : e.auth?.customBaseUrl ? 'custom URL' : 'Anthropic'}${e.defenderRealtime ? ` · Defender RT ${e.defenderRealtime}` : ''}`;
}
function machineTable(m) {
  if (!m?.steps) return 'MACHINE BASELINE\n  (not run)\n';
  const keys = Object.keys(m.steps); const w = [Math.max(28, ...keys.map((k) => k.length)), 6, 9, 30];
  const lines = ['MACHINE BASELINE: identical commands, no LLM (ms)', row(['', 'ok', 'median', 'runs'], w)];
  for (const k of keys) { const s = m.steps[k]; lines.push(row([k, s.ok ? 'ok' : 'ERR', s.median, s.runs.join(',')], w)); }
  return `${lines.join('\n')}\n`;
}

function report() {
  let n = 0;
  for (const d of fs.existsSync(RESULTS) ? fs.readdirSync(RESULTS) : []) if (/^run-\d+/.test(d) && reportRun(path.join(RESULTS, d))) n++;
  for (const d of roundDirs(RESULTS)) if (reportRound(path.join(RESULTS, d))) n++;
  const par = pooledParallel(RESULTS);
  const p = pooled(RESULTS);
  const L = [`# Timing results: ${LABEL}`, envLine(p.env), '', '```', machineTable(p.machine), '```', ''];
  L.push(`## Agent runs pooled (${p.runs.length} full run${p.runs.length === 1 ? '' : 's'})`, '```');
  L.push(statTable('TOOL CALLS (ms)', p.tools), statTable('BASH BY COMMAND CLASS (ms)', p.classes), statTable('MODEL API REQUESTS (ms)', p.api), statTable('MODEL API first block (ms)', p.apiFirstBlock), statTable('MODEL API ms/output token', p.apiMsPerOutTok, 'ms/tok'), statTable('CLAUDE CODE GAPS (ms)', p.gaps));
  L.push('```');
  L.push('', '## Parallel sessions: how each operation slows down as more agents work at once', '```', scalingTable('PARALLEL SCALING', par), '```');
  for (const d of roundDirs(RESULTS)) { const rs = readJSON(path.join(RESULTS, d, 'summary.json')); if (rs) L.push('', rs.md); }
  for (const r of p.runs) L.push('', r.md);
  const md = L.join('\n');
  mkdirp(RESULTS);
  fs.writeFileSync(path.join(RESULTS, 'SUMMARY.md'), md);
  console.log(md);
  log(`report: ${n} run(s) processed -> ${fwd(path.join(RESULTS, 'SUMMARY.md'))}`);
}

function compare() {
  const [a, b] = positional;
  if (!a || !b) { console.log('usage: node bench.mjs compare results/<labelA> results/<labelB>'); process.exitCode = 1; return; }
  const A = pooled(path.resolve(a)); const B = pooled(path.resolve(b));
  const na = path.basename(path.resolve(a)); const nb = path.basename(path.resolve(b));
  const ratio = (x, y) => (num(x) && num(y) && x > 0 ? `${(y / x).toFixed(2)}x` : '-');
  const section = (title, oa, ob, minN = 3) => {
    const keys = [...new Set([...Object.keys(oa || {}), ...Object.keys(ob || {})])].sort();
    if (!keys.length) return `${title}\n  (no samples)\n`;
    const lw = Math.max(8, na.length + 4, nb.length + 4);
    const w = [Math.max(28, ...keys.map((k) => k.length)), 5, lw, 8, 5, lw, 8, Math.max(9, na.length + nb.length + 2)];
    const lines = [title, row(['', 'n', `${na} med`, 'p90', 'n', `${nb} med`, 'p90', `${nb}/${na}`], w)];
    for (const k of keys) {
      const sa = stats(oa?.[k]); const sb = stats(ob?.[k]);
      const r = sa.n >= minN && sb.n >= minN ? ratio(sa.median, sb.median) : sa.n && sb.n ? `(n<${minN})` : '-';
      lines.push(row([k, sa.n, sa.median, sa.p90, sb.n, sb.median, sb.p90, r], w));
    }
    return `${lines.join('\n')}\n`;
  };
  const mA = A.machine?.steps || {}; const mB = B.machine?.steps || {};
  const mk = [...new Set([...Object.keys(mA), ...Object.keys(mB)])];
  const mw = [Math.max(28, ...mk.map((k) => k.length)), 10, 10, 9];
  const mLines = ['MACHINE BASELINE: identical commands, no LLM (median ms)', row(['', na, nb, `${nb}/${na}`], mw)];
  for (const k of mk) mLines.push(row([k, mA[k]?.ok === false ? 'ERR' : mA[k]?.median, mB[k]?.ok === false ? 'ERR' : mB[k]?.median, ratio(mA[k]?.median, mB[k]?.median)], mw));

  // calibration op ids are stable across machines; group them by tool using the op list
  const firstRun = fs.readdirSync(path.resolve(a)).find((d) => /^run-\d+/.test(d) && fs.existsSync(path.join(path.resolve(a), d, 'cal-ops.json')));
  const opsRef = firstRun ? readJSON(path.join(path.resolve(a), firstRun, 'cal-ops.json'), []) : [];
  const calA = {}; const calB = {};
  for (const op of opsRef) { if (A.cal[op.id]) (calA[op.tool] ||= []).push(...A.cal[op.id]); if (B.cal[op.id]) (calB[op.tool] ||= []).push(...B.cal[op.id]); }

  const L = [`# ${na} vs ${nb}: per-operation timing`, `${na}: ${envLine(A.env)}`, `${nb}: ${envLine(B.env)}`, `agent runs pooled: ${na} ${A.runs.length}, ${nb} ${B.runs.length}. Ratio = ${nb} median / ${na} median (>1 means ${nb} is slower).`, '', '```'];
  L.push(mLines.join('\n'), '');
  L.push(section('CALIBRATION: identical scripted tool calls, grouped by tool (ms)', calA, calB));
  L.push(section('TOOL CALLS: all agent tool calls (ms)', A.tools, B.tools));
  L.push(section('BASH BY COMMAND CLASS (ms)', A.classes, B.classes));
  L.push(section('MODEL API REQUESTS: full request (ms)', A.api, B.api));
  L.push(section('MODEL API: first block (ms)', A.apiFirstBlock, B.apiFirstBlock));
  L.push(section('MODEL API: ms per output token', A.apiMsPerOutTok, B.apiMsPerOutTok));
  L.push(section('CLAUDE CODE GAPS between operations (ms)', A.gaps, B.gaps));
  L.push('```');
  const pa = pooledParallel(path.resolve(a)); const pb = pooledParallel(path.resolve(b));
  if (Object.keys(pa).length || Object.keys(pb).length) {
    L.push('', '## Parallel sessions', '```');
    L.push(scalingTable(`PARALLEL SCALING: ${na}`, pa), scalingTable(`PARALLEL SCALING: ${nb}`, pb));
    const common = Object.keys(pa).filter((n) => pb[n]).map(Number).sort((x, y) => x - y);
    for (const n of common) {
      L.push(section(`${n} SESSIONS AT ONCE: bash by command class (ms)`, pa[n].samples.classes, pb[n].samples.classes));
      L.push(section(`${n} SESSIONS AT ONCE: tool calls (ms)`, pa[n].samples.tools, pb[n].samples.tools));
    }
    L.push('```');
  }
  const md = L.join('\n');
  const outFile = path.join(ROOT, 'results', `compare-${na}-vs-${nb}.md`);
  mkdirp(path.dirname(outFile)); fs.writeFileSync(outFile, md);
  console.log(md);
  log(`compare -> ${fwd(outFile)}`);
}

// ---------------------------------------------------------------- main
async function main() {
  switch (CMD) {
    case 'hook': return hookCmd();
    case 'preflight': await preflight(); return;
    case 'machine': await machine(); return;
    case 'agent': await agent(); return;
    case 'parallel': await parallel(); return;
    case 'report': report(); return;
    case 'compare': compare(); return;
    case 'checks': await checks(); return;
    case 'all': {
      const ok = await preflight();
      if (!ok) { process.exitCode = 1; return; }
      if (!flags['skip-machine']) await machine();
      await agent();
      report();
      log(`ALL DONE. Send back: ${fwd(path.join(RESULTS, 'SUMMARY.md'))} (or the whole results/${LABEL} folder).`);
      return;
    }
    default:
      { const lines = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1); console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); }
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
