#!/usr/bin/env python3
"""Build a Relate store (.rl) for a Verilog design from a design config, using the repo's pipeline.

The design config (JSON) names the Verilog sources, the top module, its clock, the outputs to check and the
stimulus files. One golden run per stimulus is compared, clock edge by clock edge, with a run of a changed
copy of the design (a planted one-line bug, or replacement source files you supply). The store is written by
the unchanged builder `pipeline/build_graph.py`.

Usage:
  python3 onboard/build_store.py examples/uart/uart_tx.json --out uart_tx-u01.rl
  python3 onboard/build_store.py CONFIG --bug bugs/other.json --out other.rl
  python3 onboard/build_store.py CONFIG --dut-dir my_buggy_rtl/ --case b01 --out b01.rl

See onboard/README.md for the config, bug and stimulus formats.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
BUILDER = REPO / 'pipeline' / 'build_graph.py'
TOOLS = ('iverilog', 'vvp', 'yosys')

# keys of the builder config (configs/picorv32.json) that the design config may override under "graph"
GRAPH_DEFAULTS = dict(valid_when={}, defines=[], case_defines={}, cap=20000, compress='instance',
                      validate_unknowns=True, validation_extra={}, max_truncated_fraction=0.05)


class OnboardError(Exception):
    """A problem the user can fix (missing tool, bad config, bad stimulus); printed without a traceback."""


# ------------------------------------------------------------------ environment and config
def check_tools():
    missing = [t for t in TOOLS if shutil.which(t) is None]
    if missing:
        raise OnboardError(
            f'missing on PATH: {", ".join(missing)}. Install Icarus Verilog (iverilog, vvp) and Yosys, '
            'or run inside the repo Docker image, which has both.')
    try:
        import relate  # noqa: F401
    except ImportError:
        raise OnboardError('python package relate-db is not installed (pip install -r requirements.txt)')


def tool_versions():
    """One line with the Yosys and Icarus Verilog version strings (for bug reports)."""
    def first(cmd):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            return (r.stdout.strip() or r.stderr.strip()).splitlines()[0] or 'unknown'
        except (OSError, subprocess.SubprocessError, IndexError):
            return 'unknown'
    return f'tools: {first(["yosys", "-V"])}; {first(["iverilog", "-V"])}'


def _need(cfg, key, kind, where):
    if key not in cfg:
        raise OnboardError(f'{where}: missing key "{key}"')
    if not isinstance(cfg[key], kind) or (kind in (list, str) and not cfg[key]):
        raise OnboardError(f'{where}: "{key}" must be a non-empty {kind.__name__}')
    return cfg[key]


def load_design(path):
    """Read and check a design config; returns a dict with resolved paths (Path objects)."""
    path = Path(path)
    if not path.is_file():
        raise OnboardError(f'design config not found: {path}')
    try:
        cfg = json.loads(path.read_text())
    except json.JSONDecodeError as e:
        raise OnboardError(f'{path}: not valid JSON ({e})')
    if not isinstance(cfg, dict):
        raise OnboardError(f'{path}: top level must be an object')
    base = path.resolve().parent
    for key, kind in (('name', str), ('sources', list), ('top', str), ('clock', str), ('outputs', list),
                      ('stimuli', list)):
        _need(cfg, key, kind, path)
    known = {'name', 'description', 'sources', 'top', 'clock', 'reset', 'outputs', 'stimuli', 'bug', 'flatten',
             'systemverilog', 'watch', 'watch_short', 'mutate', 'graph', 'include_dirs'}
    unknown = sorted(set(cfg) - known)
    if unknown:
        raise OnboardError(f'{path}: unknown keys {unknown} (known: {sorted(known)})')

    def resolve(rel, what):
        p = (base / rel).resolve()
        if not p.is_file():
            raise OnboardError(f'{path}: {what} not found: {rel} (paths are relative to the config file)')
        return p

    d = dict(cfg)
    d['config_path'] = path.resolve()
    d['base'] = base
    d['source_paths'] = [resolve(s, 'source') for s in cfg['sources']]
    if len({p.name for p in d['source_paths']}) != len(d['source_paths']):
        raise OnboardError(f'{path}: source file names must be distinct')
    d['stim_paths'] = [resolve(s, 'stimulus') for s in cfg['stimuli']]
    inc = cfg.get('include_dirs', [])
    if not isinstance(inc, list) or not all(isinstance(x, str) for x in inc):
        raise OnboardError(f'{path}: "include_dirs" must be a list of folders')
    d['include_paths'] = []
    for rel in inc:
        p = (base / rel).resolve()
        if not p.is_dir():
            raise OnboardError(f'{path}: include folder not found: {rel} (paths are relative to the config file)')
        if re.search(r'\s', str(p)):
            raise OnboardError(f'{path}: include folder {p} contains a space, which Yosys -I cannot take')
        d['include_paths'].append(p)
    stems = [p.stem for p in d['stim_paths']]
    if len(set(stems)) != len(stems):
        raise OnboardError(f'{path}: stimulus file names (test ids) must be distinct: {stems}')
    for s in stems:
        if not re.fullmatch(r'[A-Za-z0-9_]+', s):
            raise OnboardError(f'{path}: stimulus file stem {s!r} is used as a test id: letters, digits, _ only')
    d['bug_path'] = resolve(cfg['bug'], 'bug file') if cfg.get('bug') else None
    if cfg.get('flatten', 'auto') not in ('auto', True, False):
        raise OnboardError(f'{path}: "flatten" must be "auto", true or false')
    mutate = cfg.get('mutate', cfg['sources'])
    bad = [m for m in mutate if m not in cfg['sources']]
    if bad:
        raise OnboardError(f'{path}: "mutate" entries must be listed in "sources": {bad}')
    d['mutate'] = mutate
    graph = cfg.get('graph', {})
    bad = sorted(set(graph) - set(GRAPH_DEFAULTS))
    if bad:
        raise OnboardError(f'{path}: unknown "graph" keys {bad} (known: {sorted(GRAPH_DEFAULTS)})')
    return d


def load_bug(design, bug_path):
    """Planted one-line change: {id, file, line, after, [before], [op]}; file is spelled as in "sources"."""
    bug_path = Path(bug_path)
    try:
        bug = json.loads(bug_path.read_text())
    except (OSError, json.JSONDecodeError) as e:
        raise OnboardError(f'bug file {bug_path}: {e}')
    for key in ('file', 'line', 'after'):
        if key not in bug:
            raise OnboardError(f'bug file {bug_path}: missing key "{key}"')
    if bug['file'] not in design['sources']:
        raise OnboardError(f'bug file {bug_path}: "file" {bug["file"]!r} is not one of the sources {design["sources"]}')
    src = design['source_paths'][design['sources'].index(bug['file'])]
    lines = src.read_text().split('\n')
    no = bug['line']
    if not isinstance(no, int) or not 1 <= no <= len(lines):
        raise OnboardError(f'bug file {bug_path}: "line" must be 1..{len(lines)} in {bug["file"]}')
    old = lines[no - 1]
    if 'before' in bug and bug['before'].strip() != old.strip():
        raise OnboardError(f'bug file {bug_path}: {bug["file"]}:{no} reads {old.strip()!r}, '
                           f'"before" says {bug["before"].strip()!r}')
    if bug['after'].strip() == old.strip():
        raise OnboardError(f'bug file {bug_path}: "after" equals the current line; nothing would change')
    bug = dict(bug)
    bug.setdefault('id', bug_path.stem)
    bug.setdefault('op', 'EDIT')
    bug.setdefault('before', old.strip())
    return bug


def apply_bug(design, bug):
    """{source name: text} for the DUT: the golden sources with the one line replaced (indentation kept)."""
    out = {}
    for rel, p in zip(design['sources'], design['source_paths']):
        text = p.read_text()
        if rel == bug['file']:
            lines = text.split('\n')
            old = lines[bug['line'] - 1]
            lines[bug['line'] - 1] = old[:len(old) - len(old.lstrip())] + bug['after'].strip()
            text = '\n'.join(lines)
        out[rel] = text
    return out


# ------------------------------------------------------------------ helpers
def sh(cmd, cwd, label, timeout=600):
    try:
        r = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise OnboardError(f'{label}: timed out after {timeout}s')
    if r.returncode != 0:
        raise OnboardError(f'{label} failed ({" ".join(map(str, cmd))}):\n{(r.stderr or r.stdout)[-2000:]}')
    return r


def concat(names, texts, out):
    """Write the sources as one file (the builder reads one project.v); returns the line map.

    One source: the file is copied unchanged, so line numbers are the file's own. Several sources: each is
    preceded by a `// ==== file: <name> ====` marker line. Map entries: {file, first, last, offset};
    project line = file line + offset."""
    lines, lm = [], []
    for name, text in zip(names, texts):
        body = text.rstrip('\n').split('\n')
        if len(names) > 1:
            lines.append(f'// ==== file: {name} ====')
        first = len(lines) + 1
        lines += body
        lm.append(dict(file=name, first=first, last=len(lines), offset=first - 1))
    Path(out).write_text('\n'.join(lines) + '\n')
    return lm


def to_project_line(linemap, name, file_line):
    e = next(e for e in linemap if e['file'] == name)
    return file_line + e['offset']


def to_file_line(linemap, no):
    for e in linemap:
        if e['first'] <= no <= e['last']:
            return e['file'], no - e['offset']
    return None, None


def rename_flatten(il):
    r"""$flatten\a.\b.$0\reg[..] -> $0\a.b.reg[..], so flattened process temporaries look like unflattened ones."""
    t = Path(il).read_text()
    t2 = re.sub(r'\$flatten\\((?:\\?[A-Za-z_][\w]*\.)+)\$(\d+)\\',
                lambda m: '$' + m.group(2) + '\\' + m.group(1).replace('\\', ''), t)
    if t2 != t:
        Path(il).write_text(t2)


def read_cmd(design):
    inc = ''.join(f' -I {p}' for p in design.get('include_paths', []))     # Yosys keeps quotes in -I
    return ('read_verilog -sv' if design.get('systemverilog') else 'read_verilog') + inc


def iverilog_flags(design):
    """-g2012 for SystemVerilog and one -I per include folder (`include "x.svh" is searched there)."""
    return (['-g2012'] if design.get('systemverilog') else []) + [f'-I{p}' for p in design.get('include_paths', [])]


def inspect_top(design, project_v):
    """Ports of the top module {name: (direction, width)} and the number of modules below it (incl. itself)."""
    with tempfile.TemporaryDirectory() as td:
        js = Path(td) / 'ports.json'
        try:
            sh(['yosys', '-q', '-p', f'{read_cmd(design)} "{project_v}"; hierarchy -check -top {design["top"]}; proc; '
                f'write_json "{js}"'], td, 'yosys (reading the design)')
        except OnboardError as e:
            text = str(e)
            if "Can't open include file" in text:
                text += ('\nhint: list the folders that hold included files under "include_dirs" in the design '
                         'config (nested includes are searched there too)')
            elif 'syntax error' in text and design.get('systemverilog'):
                text += ('\nhint: Yosys read_verilog -sv supports only part of SystemVerilog; packages with '
                         'functions (automatic variables, return), classes and interfaces are not supported. '
                         'Replace such constructs or leave the module out.')
            raise OnboardError(text)
        mods = json.loads(js.read_text())['modules']
    top = mods.get(design['top'])
    if top is None:
        raise OnboardError(f'top module {design["top"]!r} not found; modules: {sorted(mods)}')
    return {n: (p['direction'], len(p['bits'])) for n, p in top['ports'].items()}, len(mods)


def check_ports(design, ports):
    where = design['config_path']
    ins = {n for n, (d, _) in ports.items() if d == 'input'}
    outs = {n for n, (d, _) in ports.items() if d == 'output'}
    if design['clock'] not in ins:
        raise OnboardError(f'{where}: clock {design["clock"]!r} is not an input of {design["top"]} (inputs: {sorted(ins)})')
    if design.get('reset') and design['reset'] not in ins:
        raise OnboardError(f'{where}: reset {design["reset"]!r} is not an input of {design["top"]}')
    bad = [o for o in design['outputs'] if o not in outs]
    if bad:
        raise OnboardError(f'{where}: outputs {bad} are not outputs of {design["top"]} (outputs: {sorted(outs)})')
    inouts = [n for n, (d, _) in ports.items() if d == 'inout']
    if inouts:
        raise OnboardError(f'{where}: inout ports are not handled: {inouts}')


def parse_stim(path, ports, clock):
    """Stimulus file: `inputs: a b c` then rows `<cycles> <hex a> <hex b> <hex c>`; '#' starts a comment."""
    names, rows = None, []
    for i, raw in enumerate(Path(path).read_text().splitlines(), 1):
        ln = raw.split('#', 1)[0].strip()
        if not ln:
            continue
        if ln.startswith('inputs:'):
            names = ln.split(':', 1)[1].split()
            continue
        f = ln.split()
        if names is None:
            raise OnboardError(f'{path}:{i}: the first non-comment line must be "inputs: <names>"')
        if len(f) != len(names) + 1:
            raise OnboardError(f'{path}:{i}: expected <cycles> and {len(names)} values, got {len(f)} fields')
        if not f[0].isdigit() or int(f[0]) < 1:
            raise OnboardError(f'{path}:{i}: cycle count must be a positive integer, got {f[0]!r}')
        for n, v in zip(names, f[1:]):
            if not re.fullmatch(r'[0-9a-fA-F_]+', v):
                raise OnboardError(f'{path}:{i}: value {v!r} for {n} is not hex')
            if n in ports and int(v.replace('_', ''), 16) >> ports[n][1]:
                raise OnboardError(f'{path}:{i}: value {v} does not fit {n} ({ports[n][1]} bits)')
        rows.append((int(f[0]), f[1:]))
    if names is None or not rows:
        raise OnboardError(f'{path}: no "inputs:" line or no rows')
    ins = [n for n, (d, _) in ports.items() if d == 'input' and n != clock]
    missing, extra = sorted(set(ins) - set(names)), sorted(set(names) - set(ins))
    if missing or extra:
        raise OnboardError(f'{path}: inputs line must list every input except the clock; '
                           f'missing {missing}, not inputs {extra}')
    return names, rows


def make_tb(top, clock, ports, names, rows):
    """Testbench `tb` with instance `dut`: drives inputs on the falling edge, dumps tb.dut to pins.fst."""
    ins = [n for n, (d, _) in ports.items() if d == 'input' and n != clock]
    w = lambda n: f'[{ports[n][1] - 1}:0] ' if ports[n][1] > 1 else ''
    L = ['`timescale 1ns / 1ps', 'module tb;', f'    reg {clock} = 0;']
    L += [f'    reg {w(n)}{n} = 0;' for n in ins]
    L += [f'    wire {w(n)}{n};' for n, (d, _) in ports.items() if d != 'input']
    conn = ',\n'.join(f'        .{n}({n})' for n in ports)
    L += [f'    {top} dut (\n{conn}\n    );', f'    always #5 {clock} = ~{clock};', '    initial begin',
          '        $dumpfile("pins.fst");', '        $dumpvars(0, tb.dut);']
    for cyc, vals in rows:
        L.append('        ' + ' '.join(f"{n} = {ports[n][1]}'h{v};" for n, v in zip(names, vals)))
        L.append(f'        repeat ({cyc}) @(negedge {clock});')
    L += ['        #1 $finish;', '    end', 'endmodule', '']
    return '\n'.join(L)


def run_side(design, project_v, ports, flatten, stim, outdir):
    """One simulation + replay: Icarus records the pins, Yosys writes pre.il / word.json and replays into full.vcd."""
    test = Path(stim).stem
    d = Path(outdir) / test
    d.mkdir(parents=True, exist_ok=True)
    names, rows = parse_stim(stim, ports, design['clock'])
    (d / 'tb.v').write_text(make_tb(design['top'], design['clock'], ports, names, rows))
    iv = ['iverilog'] + iverilog_flags(design) + ['-o', 'sim.vvp', 'tb.v', str(project_v)]
    sh(iv, d, f'iverilog ({test})')
    sh(['vvp', '-n', 'sim.vvp', '-fst'], d, f'vvp ({test})')
    (d / 'sim.vvp').unlink()
    # a relative path: Yosys puts the file name into internal cell names, which end up in the store
    rel = os.path.relpath(project_v, d.resolve())
    ys = [f'{read_cmd(design)} "{rel}"', f'hierarchy -top {design["top"]}']
    if flatten:
        # drop src on user-module instance cells (incl. parameterised ones), else flatten prefixes every inlined
        # cell's src with the instantiation line and the builder attributes writes to that line
        ys += ['setattr -unset src */c:* */t:$* %d */t:$paramod* %u', 'flatten']
    ys += ['write_rtlil pre.il', 'proc -noopt', 'opt_clean', 'write_json word.json',
           'sim -r pins.fst -scope tb.dut -a -vcd full.vcd -q']
    (d / 'run.ys').write_text('\n'.join(ys) + '\n')
    sh(['yosys', '-q', '-s', 'run.ys'], d, f'yosys replay ({test})')
    if flatten:
        rename_flatten(d / 'pre.il')
    return test


def graph_config(design):
    """The builder config (same keys as configs/picorv32.json)."""
    cfg = dict(design=design.get('description', design['name']), top=design['top'], clock=design['clock'],
               test_scopes={p.stem: 'tb.dut' for p in design['stim_paths']}, outputs=list(design['outputs']))
    cfg.update(GRAPH_DEFAULTS)
    cfg.update(design.get('graph', {}))
    cfg['watch'] = list(design.get('watch', []))
    cfg['watch_short'] = dict(design.get('watch_short', {}))
    return cfg


# ------------------------------------------------------------------ steps (used by campaign.py too)
class Golden:
    """Golden runs for every stimulus, built once into <work>/golden."""

    def __init__(self, design, work, log=print):
        self.design, self.work = design, Path(work)
        self.dir = self.work / 'golden'
        self.dir.mkdir(parents=True, exist_ok=True)
        texts = [p.read_text() for p in design['source_paths']]
        self.project_v = self.dir / 'project.v'
        self.linemap = concat(design['sources'], texts, self.project_v)
        self.ports, nmods = inspect_top(design, self.project_v)
        check_ports(design, self.ports)
        fl = design.get('flatten', 'auto')
        self.flatten = nmods > 1 if fl == 'auto' else bool(fl)
        for s in design['stim_paths']:
            parse_stim(s, self.ports, design['clock'])         # report stimulus errors before simulating
        for s in design['stim_paths']:
            run_side(design, self.project_v.resolve(), self.ports, self.flatten, s, self.dir)
        self.config_path = self.work / 'graph_config.json'
        self.config_path.write_text(json.dumps(graph_config(design), indent=1) + '\n')
        log(f'golden: {len(design["stim_paths"])} tests, {nmods} module(s), flatten={self.flatten}')

    def case(self, case_id, dut_texts, bug=None):
        """Produce the DUT runs for one case under <work>/cases/<case_id>; bug in source coordinates or None."""
        cases = self.work / 'cases' / case_id
        cdir = cases / case_id
        cdir.mkdir(parents=True, exist_ok=True)
        project_v = cdir / 'project.v'
        lm = concat(self.design['sources'], [dut_texts[s] for s in self.design['sources']], project_v)
        ports, _ = inspect_top(self.design, project_v.resolve())
        if ports != self.ports:
            raise OnboardError(f'case {case_id}: the changed design has different top-level ports')
        for s in self.design['stim_paths']:
            run_side(self.design, project_v.resolve(), ports, self.flatten, s, cdir)
        muts = []
        if bug:
            rec = dict(id=case_id, line=to_project_line(lm, bug['file'], bug['line']), op=bug['op'],
                       before=bug['before'], after=bug['after'].strip(), file=bug['file'], file_line=bug['line'])
            muts.append(rec)
        (cases / 'mutants.json').write_text(json.dumps(muts, indent=1) + '\n')
        return cases, lm, (muts[0] if muts else None)

    def build(self, case_id, cases, out, linemap, mutant=None, name=None):
        """Run the unchanged builder; write the store and its line-map sidecar. Returns the builder output."""
        out = Path(out).resolve()
        cmd = [sys.executable, str(BUILDER), '--config', str(self.config_path), '--golden', str(self.dir),
               '--cases', str(cases), '--case', case_id, '--out', str(out)]
        if name:
            cmd += ['--name', name]
        r = sh(cmd, REPO, f'pipeline/build_graph.py ({case_id})', timeout=1800)
        write_sidecar(out, self.design, linemap, mutant)
        return r.stdout


def sidecar_path(store):
    store = Path(store)
    return store.with_name(store.name[:-3] + '.files.json' if store.name.endswith('.rl') else store.name + '.files.json')


def write_sidecar(store, design, linemap, mutant):
    """<store>.files.json: which project.v lines (Line.no in the store) come from which source file."""
    data = dict(design=design['name'], top=design['top'], files=linemap)
    if mutant:
        data['planted'] = dict(file=mutant['file'], file_line=mutant['file_line'], line=mutant['line'])
    sidecar_path(store).write_text(json.dumps(data, indent=1) + '\n')


def build(design, out, bug=None, dut_dir=None, case_id=None, work=None, log=print):
    """Build one store. Returns (builder stdout, mutant record or None)."""
    check_tools()
    out = Path(out).resolve()      # relative to the current folder, also for the builder, which runs in the repo
    if bug is None and dut_dir is None:
        if design['bug_path'] is None:
            raise OnboardError('nothing to compare: give --bug, --dut-dir, or a "bug" entry in the config')
        bug = load_bug(design, design['bug_path'])
    if bug is not None and dut_dir is not None:
        raise OnboardError('give either a bug or --dut-dir, not both')
    if bug is not None:
        texts = apply_bug(design, bug)
        case_id = case_id or bug['id']
    else:
        dut_dir = Path(dut_dir)
        texts = {}
        for rel in design['sources']:
            p = dut_dir / Path(rel).name
            if not p.is_file():
                raise OnboardError(f'--dut-dir {dut_dir}: missing {Path(rel).name} (one file per source, same names)')
            texts[rel] = p.read_text()
        case_id = case_id or 'dut'
    if not re.fullmatch(r'[A-Za-z0-9_]+', case_id):
        raise OnboardError(f'case id {case_id!r}: letters, digits, _ only')
    tmp = None
    if work is None:
        tmp = tempfile.TemporaryDirectory(prefix='onboard-')
        work = tmp.name
    try:
        g = Golden(design, work, log=log)
        cases, lm, mut = g.case(case_id, texts, bug)
        Path(out).parent.mkdir(parents=True, exist_ok=True)
        name = f'{design["name"]} {case_id}'
        stdout = g.build(case_id, cases, out, lm, mut, name=name)
        return stdout, mut
    finally:
        if tmp is not None:
            tmp.cleanup()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('config', type=Path, help='design config JSON')
    ap.add_argument('--out', required=True, type=Path, help='store to write, e.g. uart_tx-u01.rl')
    ap.add_argument('--bug', type=Path, help='planted-bug JSON (default: the config\'s "bug")')
    ap.add_argument('--dut-dir', type=Path, help='folder with changed copies of the sources (same file names)')
    ap.add_argument('--case', help='case id (default: the bug id, or "dut")')
    ap.add_argument('--work', type=Path, help='keep intermediate files here (default: a temporary folder)')
    a = ap.parse_args(argv)
    try:
        design = load_design(a.config)
        bug = load_bug(design, a.bug) if a.bug else None
        if a.out.suffix != '.rl':
            raise OnboardError('--out must end in .rl')
        check_tools()
        print(tool_versions())
        stdout, mut = build(design, a.out, bug=bug, dut_dir=a.dut_dir, case_id=a.case, work=a.work)
    except OnboardError as e:
        sys.exit(f'error: {e}')
    sys.stdout.write(stdout)
    warnings = [ln for ln in stdout.splitlines() if ln.startswith('warning: ')]
    for ln in warnings:
        print(ln, file=sys.stderr)
    if mut:
        print(f'planted change: {mut["file"]}:{mut["file_line"]} (store line {mut["line"]})')
    print(f'wrote {a.out} and {sidecar_path(a.out).name}')
    if any('but 0 CAUSED_BY edges' in ln for ln in warnings):
        sys.exit('error: the changed design has failing checks but the graph has no cause edges; '
                 'see the warnings above (the store was written for inspection)')


if __name__ == '__main__':
    main()
