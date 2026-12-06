import React, { useEffect, useMemo, useRef, useState } from 'react';
import { fmt, plural, tokenizeVerilog } from '../engine/runtime.js';

const LAYOUT_LABELS = {
  custom: 'Custom',
  dagre: 'Dagre (MIT)',
  elk: 'ELK Orthogonal (EPL-2.0)',
};

function graphSelectionType(item) {
  if (!item) return '';
  if (item.type === 'edge') return ['data', 'control'].includes(item.kind) ? `CAUSED_BY · ${item.kind}` : item.kind;
  return {
    group: 'Failing test / pin',
    pin: 'Failing output pin',
    signal: 'Causal signal',
    line: 'Verilog statement',
    event: 'Recorded event',
  }[item.type] || item.type;
}

function CodeSnippet({ lines, line, choices, onChooseLine, supportRow }) {
  const snippet = useMemo(() => {
    const idx = lines.findIndex(l => l.no === line);
    if (idx < 0) return [];
    const start = Math.max(0, Math.min(idx - 5, lines.length - 11));
    const slice = lines.slice(start, start + 11);
    const expanded = slice.map(r => (r.text || '').replaceAll('\t', '  '));
    const indent = Math.min(...expanded.filter(s => s.trim()).map(s => s.match(/^ */)[0].length), 99);
    return slice.map((r, i) => ({ no: r.no, tokens: tokenizeVerilog(expanded[i].slice(indent < 99 ? indent : 0)) }));
  }, [lines, line]);

  return (
    <div className="gx-code-card">
      <div className="gx-code-head">
        <strong>project.v · L{line}</strong>
        {choices.length > 1 && (
          <div className="gx-line-choices">
            {choices.map(ch => (
              <button
                key={ch}
                type="button"
                className="btn xs"
                aria-pressed={ch === line}
                onClick={() => onChooseLine(ch)}
              >
                L{ch}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="gx-code" tabIndex={0} role="region" aria-label={`Verilog around line ${line}`}>
        {snippet.map(row => (
          <div key={row.no} className={`gx-code-line${row.no === line ? ' is-current' : ''}`}>
            <span className="gx-no">{row.no}</span>
            <code>
              {row.tokens.map((tok, i) => {
                if (tok.type === 'kw') return <span key={i} className="tok-k">{tok.value}</span>;
                if (tok.type === 'num') return <span key={i} className="tok-n">{tok.value}</span>;
                if (tok.type === 'comment') return <span key={i} className="tok-c">{tok.value}</span>;
                return tok.value;
              })}
            </code>
          </div>
        ))}
      </div>
      {supportRow && (
        <p className="gx-line-support">
          {plural(supportRow.fails, 'failing check', 'failing checks')} · read by {plural(supportRow.pass_reads, 'passing check', 'passing checks')}
        </p>
      )}
    </div>
  );
}

// Persistent single-instance Graph Explorer host: mounted ONCE outside AnimatePresence so
// explorer.js keeps exactly one ResizeObserver, never leaks listeners, and preserves selection across theme toggles.
export function GraphHost({
  visible,
  store,
  focusRequest,
  onFocusHandled,
  onOpenInDebugger,
  onInspectQuery,
}) {
  const explorerRef = useRef(null);
  const sourcesCacheRef = useRef(new Map());
  const [layoutEngine, setLayoutEngine] = useState(() => {
    try {
      const saved = localStorage.getItem('rtl-gx-layout');
      return Object.hasOwn(LAYOUT_LABELS, saved) ? saved : 'custom';
    } catch { return 'custom'; }
  });
  const [inspectorState, setInspectorState] = useState(null);
  const [chosenLine, setChosenLine] = useState(null);

  // Stable live proxy state passed to createExplorer ONCE
  const proxyStateRef = useRef({
    get fails() { return store.snapRef.current.fails; },
    get failByN() { return store.snapRef.current.failByN; },
    get testSummary() { return store.snapRef.current.testSummary; },
    get sel() { return store.snapRef.current.sel; },
    get path() { return store.snapRef.current.path; },
    get loadToken() { return store.ci; },
  });
  // Keep getter closure bound to current store ref
  const storeRef = useRef(store);
  storeRef.current = store;

  useEffect(() => {
    if (!store.ready || explorerRef.current || !store.modsRef.current?.createExplorer) return;
    const mods = store.modsRef.current;
    const proxyState = {
      get fails() { return storeRef.current.snapRef.current.fails; },
      get failByN() { return storeRef.current.snapRef.current.failByN; },
      get testSummary() { return storeRef.current.snapRef.current.testSummary; },
      get sel() { return storeRef.current.snapRef.current.sel; },
      get path() { return storeRef.current.snapRef.current.path; },
      get loadToken() { return storeRef.current.ci; },
    };

    explorerRef.current = mods.createExplorer({
      state: proxyState,
      getSuite: () => storeRef.current.getSuite(),
      selectObs: obsN => storeRef.current.selectObs(obsN),
      getCone: n => {
        const rows = storeRef.current.runQuery('Event graph · recorded dependencies', mods.Q.causalCone, { n });
        return { rows, receipt: storeRef.current.qlog.length - 1 };
      },
      getFocusedCone: focus => {
        const s = storeRef.current.snapRef.current;
        const rev = [];
        let cur = s.byN.get(focus.n);
        const seen = new Set();
        while (cur && !seen.has(cur.n)) {
          rev.push(cur.n);
          seen.add(cur.n);
          cur = cur.parent != null ? s.byN.get(cur.parent) : null;
        }
        rev.reverse();
        const rows = storeRef.current.runQuery('Event graph · focused event path', mods.Q.graphFocusPath, { n: s.sel, path: rev });
        return { rows, receipt: storeRef.current.qlog.length - 1 };
      },
      inspect: idx => onInspectQuery(idx),
      renderInspector: payload => {
        setInspectorState(payload);
        setChosenLine(null);
      },
    });
    explorerRef.current.setLayout(layoutEngine);
  }, [store.ready]);

  // Reset explorer when switching cases or base export SHA
  useEffect(() => {
    sourcesCacheRef.current = new Map();
    if (explorerRef.current) {
      explorerRef.current.reset();
      setInspectorState(null);
    }
  }, [store.ci, store.exportSha256]);

  useEffect(() => {
    sourcesCacheRef.current = new Map();
  }, [store.suiteRevision]);

  // Show / refresh graph whenever visible AND ready (after layout has non-zero dimensions!)
  useEffect(() => {
    if (!visible || !store.ready || !explorerRef.current) return;
    const raf = requestAnimationFrame(() => {
      explorerRef.current?.show(focusRequest || undefined);
      if (focusRequest) onFocusHandled?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, store.ready, store.ci, store.exportSha256, store.suiteRevision, focusRequest]);

  // Escape clears graph selection when Graph view is active
  useEffect(() => {
    if (!visible) return;
    const onKey = e => {
      if (e.key === 'Escape') explorerRef.current?.clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible]);

  const handleSetLayout = next => {
    setLayoutEngine(next);
    explorerRef.current?.setLayout(next);
    try { localStorage.setItem('rtl-gx-layout', next); } catch {}
  };

  // Compute inspector source line choices when a signal/pin/line is selected
  const selection = inspectorState?.selection || null;
  const mode = inspectorState?.mode || 'suite';
  const nodes = inspectorState?.nodes || [];
  const edges = inspectorState?.edges || [];

  const sourceChoices = useMemo(() => {
    const map = new Map();
    if (!selection || !store.modsRef.current) return map;
    const signal = selection.signal || selection.pin;
    if (selection.line != null) {
      map.set(selection.line, { line: selection.line, signal, obs: selection.sample_obs, event: selection.sample_event, row: null });
    }
    if ((selection.type === 'signal' || selection.type === 'pin') && signal) {
      if (!sourcesCacheRef.current.has(signal)) {
        const rows = store.runQuery(`Source statements for ${signal}`, store.modsRef.current.Q.graphSignalSources, { signal });
        sourcesCacheRef.current.set(signal, { rows, receipt: store.qlog.length - 1 });
      }
      const cached = sourcesCacheRef.current.get(signal);
      for (const row of cached.rows) {
        map.set(row.line, { line: row.line, signal, obs: row.sample_obs, event: row.sample_event, row, receipt: cached.receipt });
      }
    }
    return map;
  }, [selection, store.ci, store.exportSha256, store.suiteRevision]);

  const activeLine = chosenLine != null && sourceChoices.has(chosenLine)
    ? chosenLine
    : (sourceChoices.size ? sourceChoices.keys().next().value : null);
  const activeChoice = activeLine != null ? sourceChoices.get(activeLine) : null;

  const hubs = useMemo(() => {
    return nodes
      .filter(n => (mode === 'suite' ? n.type === 'line' : n.line != null))
      .sort((a, b) => (b.fails - a.fails) || ((a.min_step ?? a.depth ?? 0) - (b.min_step ?? b.depth ?? 0)));
  }, [nodes, mode]);

  const totalFails = store.fails.length;
  const totalFailTests = new Set(store.fails.map(f => f.test)).size;

  return (
    <div id="graph-view" className="graph-view" hidden={!visible} tabIndex={-1}>
      <section className="gx-stage" data-tour="graph-stage" aria-label="Causal graph canvas">
        <div className="gx-toolbar" role="group" aria-label="Graph tools">
          <div className="timing-mode gx-modes" role="group" aria-label="Graph mode">
            <button type="button" id="gx-suite" aria-pressed="true">Suite convergence</button>
            <button type="button" id="gx-event" aria-pressed="false">Event graph</button>
          </div>
          <select id="gx-obs-select" aria-label="Failing check" hidden />
          <div className="timing-mode gx-filters" role="group" aria-label="Causal edge filter">
            <button type="button" data-gx-filter="all" aria-pressed="true">All</button>
            <button type="button" data-gx-filter="data" aria-pressed="false">Data</button>
            <button type="button" data-gx-filter="control" aria-pressed="false">Control</button>
          </div>
          <div className="timing-mode gx-seg" role="group" aria-label="Layout engine">
            {Object.entries(LAYOUT_LABELS).map(([eng, label]) => (
              <button
                key={eng}
                type="button"
                data-layout={eng}
                aria-pressed={layoutEngine === eng}
                onClick={() => handleSetLayout(eng)}
              >
                {eng === 'custom' ? 'Custom' : eng === 'dagre' ? 'Dagre' : 'ELK'}
              </button>
            ))}
          </div>
          <div className="timing-mode gx-zoom" role="group" aria-label="Graph zoom">
            <button type="button" id="gx-out" aria-label="Zoom out">−</button>
            <button type="button" id="gx-fit" aria-label="Fit graph">Fit</button>
            <button type="button" id="gx-in" aria-label="Zoom in">+</button>
          </div>
          <button type="button" className="btn xs" id="gx-query">Inspect Cypher</button>
        </div>
        <div className="gx-legend">
          <span><i className="gx-key data" />Data flow</span>
          <span><i className="gx-key control" />Control guard</span>
          <span>Thickness = shared failing checks</span>
          <span>Click a node or link to spotlight its chain</span>
          <span id="gx-layout-note" style={{ marginLeft: 'auto' }}>Layout: {LAYOUT_LABELS[layoutEngine]}</span>
        </div>
        <div id="gx-disclosures" className="gx-disclosures" />
        <svg id="gx-canvas" className="gx-canvas" role="group" aria-label="Interactive causal graph" />
      </section>

      <aside id="gx-inspector" className="gx-inspector" aria-label="Graph inspector">
        {mode === 'suite' && store.excludedLines.length > 0 && (
          <div className="gx-excluded-bar" role="region" aria-label="Excluded lines filter">
            <span className="gx-excluded-label">Excluded from ranking (reversible in-memory):</span>
            <div className="gx-excluded-chips">
              {store.excludedLines.map(ln => (
                <button
                  key={ln}
                  type="button"
                  className="btn xs"
                  onClick={() => store.toggleExcludeLine(ln)}
                  title={`Restore L${ln}`}
                >
                  L{ln} ×
                </button>
              ))}
              <button type="button" className="link-btn" onClick={store.clearExcludedLines}>
                Restore all
              </button>
            </div>
          </div>
        )}

        {!selection ? (
          <>
            <div className="gx-inspector-head">
              <div>
                <p className="gx-category">{store.activeCase?.name}</p>
                <h2>{mode === 'suite' ? 'Suite convergence' : 'Event graph'}</h2>
              </div>
            </div>
            <p className="gx-summary">
              <strong>{fmt(totalFails)} failing checks</strong> across {plural(totalFailTests, 'test', 'tests')}.{' '}
              {mode === 'suite'
                ? `${plural(hubs.length, 'convergent RTL statement', 'convergent RTL statements')} shown.`
                : `${plural(nodes.length, 'recorded event', 'recorded events')} in view.`}
            </p>
            <p className="gx-instruction">
              Click any node, causal edge, or hub below to spotlight its connected chain, inspect Verilog, or exclude a line in memory.
            </p>
            {hubs.length > 0 && (
              <section className="gx-hubs">
                <h3>{mode === 'suite' ? 'Top convergent RTL hubs' : 'Events with source'}</h3>
                {hubs.map(n => (
                  <button
                    key={n.id}
                    type="button"
                    className="gx-hub"
                    onClick={() => inspectorState?.select?.(n)}
                  >
                    <span className="gx-hub-main">
                      <span className="gx-line-number">L{n.line}</span>
                      <strong>{n.signal}</strong>
                      <span className="gx-hub-count">
                        {mode === 'suite' ? `${fmt(n.fails)} fail` : `Edge ${n.edge}`}
                      </span>
                    </span>
                    <code>{(store.textMap.get(n.line) || '').trim()}</code>
                  </button>
                ))}
              </section>
            )}
          </>
        ) : (
          <>
            <div className="gx-inspector-head">
              <div>
                <p className="gx-category">{graphSelectionType(selection)}</p>
                <h2>{selection.title}</h2>
              </div>
              <button type="button" className="btn xs" onClick={() => inspectorState?.select?.(null)}>
                Clear
              </button>
            </div>

            <div className="gx-support">
              <p><strong>{fmt(selection.fails)} of {fmt(totalFails)}</strong> failing checks</p>
              <p>
                <strong>{fmt(selection.tests)} of {fmt(totalFailTests)}</strong> failing tests
                {selection.test_list?.length ? ` · ${[...new Set(selection.test_list)].sort().join(', ')}` : ''}
              </p>
              {selection.pass_reads != null && (
                <p>Read by {plural(selection.pass_reads, 'passing check', 'passing checks')}</p>
              )}
            </div>

            {activeLine != null ? (
              <CodeSnippet
                lines={store.lines}
                line={activeLine}
                choices={[...sourceChoices.keys()]}
                onChooseLine={setChosenLine}
                supportRow={activeChoice?.row}
              />
            ) : (
              <p className="gx-instruction">This selection has no direct Verilog line recorded.</p>
            )}

            <footer className="gx-actions">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => onOpenInDebugger({
                  obs: activeChoice?.obs ?? selection.sample_obs ?? selection.first_obs ?? store.fails[0]?.n,
                  event: activeChoice?.event ?? selection.sample_event ?? selection.sample_root ?? null,
                  line: activeLine,
                })}
              >
                Open in Debugger →
              </button>
              {mode === 'suite' && activeLine != null && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => store.toggleExcludeLine(activeLine)}
                  title="Temporarily exclude this line from suite ranking using a parameterized Relate query (reversible)"
                >
                  Exclude L{activeLine}
                </button>
              )}
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  if (activeChoice?.receipt != null) onInspectQuery(activeChoice.receipt);
                  else inspectorState?.inspect?.();
                }}
              >
                Inspect query
              </button>
            </footer>
          </>
        )}
      </aside>
    </div>
  );
}
