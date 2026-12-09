#!/usr/bin/env node
/**
 * rtl-graph — Portable CLI for building, inspecting, and serving RTL causal graphs (.rl) with Relate.
 *
 * Commands:
 *   rtl-graph init [repo-dir] [--out <config.json>] [--top <module>]
 *   rtl-graph build --config <cfg> --golden <dir> --cases <dir> --case <id> --out <store.rl>
 *   rtl-graph open [store.rl | case-id] [--port 8000] [--host 127.0.0.1] [--no-browser] [--scripted]
 *   rtl-graph mcp <store.rl> [--print-config]
 *   rtl-graph docker [--port 8000] [--build] [--repo <git-url>] [--skip-tests] [--no-browser]
 *   rtl-graph self-test
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');

const IGNORE_DIRS = new Set([
  '.git', 'node_modules', '__pycache__', '.venv', 'venv', 'build', 'dist',
  '_to_delete', 'vendor', 'stores', 'web', '.pytest_cache', '.mypy_cache',
]);

function printHelp() {
  console.log(`rtl-graph (rtl-causal-graph v0.2.0) — RTL causal graph toolkit powered by Relate

Usage:
  rtl-graph init [repo-dir] [--out <path>] [--top <module>]
      Scan a Verilog repo with Yosys, detect top module, clock, reset, outputs,
      watch registers, and waveforms, and write rtl-graph.config.json.

  rtl-graph build --config <cfg> --golden <dir> --cases <dir> --case <id> --out <store.rl> [--export-web <json>]
      Run the dynamic slicer and build a portable Relate .rl causal graph store.

  rtl-graph open [store.rl | case-id] [--port 8000] [--host 127.0.0.1] [--no-browser] [--scripted]
      Start the local interactive UI: Triage, Debug, Graph, Browse RTL and the testcase runner.
      Pass a custom .rl file to inspect its compact export in the browser.

  rtl-graph mcp <store.rl> [--print-config]
      Print Codex / Claude Code MCP configuration or start Relate's read-only MCP stdio server.

  rtl-graph docker [--port 8000] [--build] [--image <name>] [--repo <git-url>] [--skip-tests] [--no-browser]
      Build/launch the all-in-one Docker container (Icarus + Yosys + Relate + Node),
      run live verification tests automatically, and open the guided browser UI.

  rtl-graph self-test
      Run Relate WASM query checks, Python unit tests (pipeline and MCP snapshot) and the counterfactual witness gate.
`);
}

function which(cmd) {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim().split(/\r?\n/)[0] : null;
}

function checkPythonRelate(py) {
  if (!py) return { ok: false, version: null };
  const res = spawnSync(py, ['-c', 'import relate; print(getattr(relate, "__version__", "installed"))'], { encoding: 'utf8' });
  return res.status === 0 ? { ok: true, version: res.stdout.trim() || 'installed' } : { ok: false, version: null };
}

function walkFiles(dir, maxDepth = 5, depth = 0, out = []) {
  if (depth > maxDepth) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const ent of entries) {
    if (ent.name.startsWith('.') && ent.name !== '.') continue;
    if (ent.isDirectory()) {
      if (IGNORE_DIRS.has(ent.name)) continue;
      walkFiles(path.join(dir, ent.name), maxDepth, depth + 1, out);
    } else if (ent.isFile()) {
      out.push(path.join(dir, ent.name));
    }
  }
  return out;
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[a.slice(2)] = argv[++i];
      } else {
        flags[a.slice(2)] = true;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

// ------------------------------------------------------------------ init
function cmdInit(argv) {
  const { positional, flags } = parseFlags(argv);
  const repoDir = path.resolve(positional[0] || '.');
  if (!fs.existsSync(repoDir)) {
    console.error(`Error: directory not found: ${repoDir}`);
    process.exit(1);
  }

  console.log(`Scanning Verilog repository: ${repoDir}\n`);

  const yosysBin = which('yosys');
  const iverilogBin = which('iverilog');
  const pythonBin = which('python3') || which('python');
  const relatePy = checkPythonRelate(pythonBin);
  const relateCli = which('relate');

  console.log('Toolchain check:');
  console.log(`  yosys      : ${yosysBin || 'MISSING (install via brew/apt for slicing)'}`);
  console.log(`  iverilog   : ${iverilogBin || 'MISSING (needed for live testcase simulation)'}`);
  console.log(`  python3    : ${pythonBin || 'MISSING'}`);
  console.log(`  relate-db  : ${relatePy.ok ? `OK (${relatePy.version})` : 'MISSING (pip install relate-db)'}`);
  console.log(`  relate MCP : ${relateCli || 'not on PATH (optional; needed for stdio MCP server)'}\n`);

  const files = walkFiles(repoDir);
  const verilogAll = files.filter(f => /\.(v|sv)$/i.test(f));
  const isTb = f => /(^|\/|_)(tb|testbench|sim|bench)([^a-zA-Z]|$)/i.test(path.basename(f)) || /\/(tb|test|tests|sim)\//i.test(f);
  const rtlFiles = verilogAll.filter(f => !isTb(f));
  const tbFiles = verilogAll.filter(isTb);
  const waveFiles = files.filter(f => /\.(vcd|fst)$/i.test(f));

  if (!rtlFiles.length) {
    console.error(`No Verilog RTL source files (.v/.sv) found under ${repoDir}`);
    process.exit(1);
  }

  console.log(`Discovered ${rtlFiles.length} RTL source file(s), ${tbFiles.length} testbench file(s), ${waveFiles.length} waveform file(s).`);

  let top = typeof flags.top === 'string' ? flags.top : null;
  let clock = 'clk';
  let resetSig = null;
  let outputs = [];
  let watch = [];
  let detectedModules = [];

  if (yosysBin) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtl-graph-init-'));
    const jsonOut = path.join(tmpDir, 'design.json');
    try {
      const readCmds = rtlFiles.map(f => `read_verilog -sv "${f.replace(/"/g, '\\"')}"`).join('; ');
      const hierCmd = top ? `hierarchy -check -top ${top}` : 'hierarchy -auto-top';
      const script = `${readCmds}; ${hierCmd}; proc -noopt; write_json "${jsonOut}"`;
      const res = spawnSync(yosysBin, ['-q', '-p', script], { encoding: 'utf8' });
      if (res.status === 0 && fs.existsSync(jsonOut)) {
        const design = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
        const mods = design.modules || {};
        const rawMods = Object.keys(mods);
        detectedModules = [...new Set(rawMods.map(m => m.replace(/^\$paramod\$[^\\]+\\/, '')))];
        if (!top) {
          top = rawMods.find(m => mods[m].attributes?.top === '00000000000000000000000000000001')
            || rawMods.sort((a, b) => Object.keys(mods[b].cells || {}).length - Object.keys(mods[a].cells || {}).length)[0];
        }
        const mod = top ? mods[top] : null;
        if (mod) {
          const ports = mod.ports || {};
          const inputs = Object.entries(ports).filter(([, p]) => p.direction === 'input').map(([k]) => k);
          outputs = Object.entries(ports).filter(([, p]) => p.direction === 'output').map(([k]) => k);
          clock = inputs.find(p => /^(clk|clock|i_clk|clk_i)$/i.test(p))
            || inputs.find(p => /clk|clock/i.test(p))
            || inputs[0] || 'clk';
          resetSig = inputs.find(p => /^(rst_n|resetn|rstn|rst|reset|i_rst_n)$/i.test(p))
            || inputs.find(p => /rst|reset/i.test(p)) || null;

          // Pick high-signal candidate watch registers (state, pc, addr, count, etc.)
          const nets = Object.entries(mod.netnames || {})
            .filter(([name, info]) => !name.startsWith('$') && !info.hide_name && !ports[name])
            .map(([name, info]) => ({ name, width: (info.bits || []).length }));
          const preferred = nets.filter(n => /(state|pc|addr|cnt|count|cmd|op|rdata|data|idx|ptr)/i.test(n.name));
          watch = [...preferred, ...nets.filter(n => !preferred.includes(n) && n.width > 1)]
            .slice(0, 6)
            .map(n => n.name);
        }
      } else {
        console.warn(`Note: Yosys auto-inspection exited with status ${res.status}; falling back to regex scan.`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Fallback regex scan if Yosys could not parse a multi-define repo cleanly
  if (!top) {
    for (const f of rtlFiles) {
      const txt = fs.readFileSync(f, 'utf8');
      const m = txt.match(/\bmodule\s+([A-Za-z_]\w*)/);
      if (m) { top = m[1]; break; }
    }
    top = top || 'top';
  }

  const testScopes = {};
  for (const wf of waveFiles) {
    const base = path.basename(wf, path.extname(wf));
    testScopes[base] = `tb.dut`;
  }
  if (!Object.keys(testScopes).length) {
    testScopes.t01_default = 'tb.dut';
  }

  const cfg = {
    design: `${path.basename(repoDir)} (${top})`,
    top,
    ...(detectedModules.length > 1 ? { detected_modules: detectedModules } : {}),
    clock,
    rtl_sources: rtlFiles.map(f => path.relative(repoDir, f)),
    testbenches: tbFiles.map(f => path.relative(repoDir, f)),
    waveforms_found: waveFiles.map(f => path.relative(repoDir, f)),
    test_scopes: testScopes,
    outputs,
    valid_when: {},
    defines: [],
    case_defines: {},
    cap: 20000,
    compress: 'instance',
    validate_unknowns: true,
    validation_extra: {},
    max_truncated_fraction: 0.05,
    watch,
    watch_short: {},
    ...(resetSig ? { run_start: { signal: resetSig } } : {}),
  };

  const outPath = path.resolve(typeof flags.out === 'string' ? flags.out : path.join(repoDir, 'rtl-graph.config.json'));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');

  console.log(`\nWrote config: ${outPath}`);
  console.log(`  Top module : ${top}${detectedModules.length > 1 ? ` (of ${detectedModules.length} modules)` : ''}`);
  console.log(`  Clock      : ${clock}${resetSig ? `  |  Reset: ${resetSig}` : ''}`);
  console.log(`  Outputs (${outputs.length}): ${outputs.join(', ') || '(none detected — fill outputs[] in config)'}`);
  console.log(`  Watch   (${watch.length}): ${watch.join(', ') || '(optional)'}`);
  console.log(`\nNext steps:`);
  console.log(`  1. Review test_scopes and outputs in ${path.basename(outPath)}`);
  console.log(`  2. Build a .rl store:  rtl-graph build --config "${outPath}" --golden <golden_dir> --cases <cases_dir> --case <id> --out stores/out.rl`);
  console.log(`  3. Inspect in browser: rtl-graph open stores/out.rl`);
}

// ------------------------------------------------------------------ build
function cmdBuild(argv) {
  const pythonBin = which('python3') || which('python');
  if (!pythonBin) {
    console.error('Error: python3 is required to run pipeline/build_graph.py');
    process.exit(1);
  }
  const { flags } = parseFlags(argv);
  const exportWebPath = typeof flags['export-web'] === 'string' ? flags['export-web'] : null;

  // Forward all standard build_graph.py flags verbatim, stripping --export-web
  const forward = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--export-web') { i++; continue; }
    if (argv[i].startsWith('--export-web=')) continue;
    forward.push(argv[i]);
  }

  const buildScript = path.join(PKG_ROOT, 'pipeline', 'build_graph.py');
  console.log(`Running: ${pythonBin} ${buildScript} ${forward.join(' ')}`);
  const res = spawnSync(pythonBin, [buildScript, ...forward], { stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);

  if (exportWebPath && typeof flags.out === 'string') {
    const exportScript = path.join(PKG_ROOT, 'pipeline', 'export_web.py');
    console.log(`Exporting browser bundle: ${exportWebPath}`);
    const ex = spawnSync(pythonBin, [exportScript, flags.out, exportWebPath], { stdio: 'inherit' });
    if (ex.status !== 0) process.exit(ex.status ?? 1);
  }
}

// ------------------------------------------------------------------ open
function cmdOpen(argv) {
  const { positional, flags } = parseFlags(argv);
  const pythonBin = which('python3') || which('python');
  if (!pythonBin) {
    console.error('Error: python3 is required to start agent/server.py');
    process.exit(1);
  }

  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const port = typeof flags.port === 'string' ? flags.port : '8000';
  const serverScript = path.join(PKG_ROOT, 'agent', 'server.py');
  const args = [serverScript, '--host', host, '--port', port];
  if (flags.scripted) args.push('--scripted');

  let openUrl = `http://${host}:${port}/`;
  const target = positional[0];
  if (target) {
    const resolved = path.resolve(target);
    if (target.endsWith('.rl') || (fs.existsSync(resolved) && fs.statSync(resolved).isFile())) {
      if (!fs.existsSync(resolved)) {
        console.error(`Error: Relate store not found: ${resolved}`);
        process.exit(1);
      }
      args.push('--store', resolved);
    } else {
      openUrl += `?case=${encodeURIComponent(target)}`;
    }
  }

  console.log(`Starting RTL causal graph UI on ${openUrl}`);
  const child = spawn(pythonBin, args, { stdio: 'inherit' });

  if (!flags['no-browser']) {
    setTimeout(() => {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
      try { spawn(opener, [openUrl], { stdio: 'ignore', detached: true }).unref(); } catch { /* ignore */ }
    }, 900);
  }

  child.on('exit', code => process.exit(code ?? 0));
}

// ------------------------------------------------------------------ mcp
function cmdMcp(argv) {
  const { positional, flags } = parseFlags(argv);
  const storeArg = positional[0] || path.join(PKG_ROOT, 'stores', 'picorv32-m06.rl');
  const storePath = path.resolve(storeArg);

  if (!fs.existsSync(storePath)) {
    console.error(`Error: Relate store not found: ${storePath}`);
    process.exit(1);
  }

  const skillPath = path.join(PKG_ROOT, 'skills', 'codex-rtl-testcase', 'SKILL.md');
  const mcpConfig = {
    mcpServers: {
      'rtl-causal-graph': {
        command: 'node',
        args: [__filename, 'mcp', storePath],
      },
    },
  };

  if (flags['print-config']) {
    console.log(JSON.stringify(mcpConfig, null, 2));
    console.error(`Codex skill: ${skillPath}`);
    return;
  }

  if (!which('relate')) {
    console.error('Install the Relate CLI and add relate to PATH to start the read-only MCP server.');
    process.exitCode = 1;
    return;
  }
  const child = spawn('python3', [path.join(PKG_ROOT, 'pipeline', 'mcp_blind.py'), storePath], { stdio: 'inherit' });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => child.kill(signal));
  }
  child.on('error', err => {
    console.error(`Could not start the read-only MCP server: ${err.message}`);
    process.exitCode = 1;
  });
  child.on('exit', code => { process.exitCode = code ?? 1; });
}


// ------------------------------------------------------------------ self-test
function cmdSelfTest() {
  const pythonBin = which('python3') || which('python');
  const steps = [
    ['Relate WASM Cypher checks', process.execPath, [path.join(PKG_ROOT, 'tests', 'test_web_queries.mjs')]],
  ];
  if (pythonBin) {
    steps.push(['Python pipeline & MCP snapshot unit tests', pythonBin, ['-m', 'unittest', 'discover', '-s', path.join(PKG_ROOT, 'tests'), '-v']]);
    const witnessGate = path.join(PKG_ROOT, 'tests', 'witness_gate.py');
    if (fs.existsSync(witnessGate)) {
      steps.push(['Independent Icarus counterfactual & DAG witness gate', pythonBin, [witnessGate, 'quick']]);
    }
  }
  for (const [label, bin, args] of steps) {
    console.log(`\n==> ${label}`);
    const res = spawnSync(bin, args, { cwd: PKG_ROOT, stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
  console.log('\nAll self-tests passed.');
}

// ------------------------------------------------------------------ docker
function cmdDocker(argv) {
  const { flags } = parseFlags(argv);
  const dockerBin = which('docker');
  if (!dockerBin) {
    console.error('Error: Docker is not installed on PATH.');
    console.error('Install Docker Desktop (https://www.docker.com/products/docker-desktop/) and retry,');
    console.error('or run the local server directly with: rtl-graph open');
    process.exit(1);
  }
  const image = typeof flags.image === 'string' ? flags.image : 'rtl-causal-graph:latest';
  const port = typeof flags.port === 'string' ? flags.port : '8000';
  const inspect = spawnSync(dockerBin, ['image', 'inspect', image], { stdio: 'ignore' });
  if (flags.build || inspect.status !== 0) {
    const dockerfile = path.join(PKG_ROOT, 'Dockerfile');
    if (fs.existsSync(dockerfile)) {
      console.log(`Building Docker image ${image} (Icarus + Yosys + Node + Relate)...`);
      const b = spawnSync(dockerBin, ['build', '-t', image, PKG_ROOT], { stdio: 'inherit' });
      if (b.status !== 0) process.exit(b.status ?? 1);
    } else {
      console.log(`Pulling prebuilt Docker image ${image}...`);
      const p = spawnSync(dockerBin, ['pull', image], { stdio: 'inherit' });
      if (p.status !== 0) process.exit(p.status ?? 1);
    }
  }
  const runArgs = ['run', '--rm', '-p', `127.0.0.1:${port}:8000`];
  // Pass the key by name so its value never appears in the docker command line (ps, shell history).
  if (process.env.OPENAI_API_KEY) runArgs.push('-e', 'OPENAI_API_KEY');
  if (process.env.OPENAI_MODEL) runArgs.push('-e', `OPENAI_MODEL=${process.env.OPENAI_MODEL}`);
  if (typeof flags.workspace === 'string') runArgs.push('-v', `${path.resolve(flags.workspace)}:/workspace:ro`);
  runArgs.push(image, 'serve', '--port', '8000');
  if (typeof flags.repo === 'string') runArgs.push('--repo', flags.repo);
  if (flags['skip-tests']) runArgs.push('--skip-tests');

  console.log(`Launching container (${image}) on http://localhost:${port}/ ...`);
  const child = spawn(dockerBin, runArgs, { stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));

  if (!flags['no-browser']) {
    const openUrl = `http://localhost:${port}/`;
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
    const poll = setInterval(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/status`);
        if (res.ok) {
          clearInterval(poll);
          try { spawn(opener, [openUrl], { stdio: 'ignore', detached: true }).unref(); } catch {}
        }
      } catch { /* waiting for container self-test & server boot */ }
    }, 1000);
    child.on('exit', () => clearInterval(poll));
  }
  child.on('exit', code => process.exit(code ?? 0));
}

// ------------------------------------------------------------------ dispatch
const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
  printHelp();
} else if (cmd === '-v' || cmd === '--version') {
  console.log('rtl-causal-graph 0.2.0');
} else if (cmd === 'init') {
  cmdInit(rest);
} else if (cmd === 'build') {
  cmdBuild(rest);
} else if (cmd === 'open') {
  cmdOpen(rest);
} else if (cmd === 'mcp') {
  cmdMcp(rest);
} else if (cmd === 'docker') {
  cmdDocker(rest);
} else if (cmd === 'self-test') {
  cmdSelfTest();
} else {
  console.error(`Unknown command: ${cmd}\n`);
  printHelp();
  process.exit(1);
}
