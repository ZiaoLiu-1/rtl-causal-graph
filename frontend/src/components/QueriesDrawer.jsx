import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Compass, Copy, FileCode2, FileJson, GitBranch, Moon, Play, Sun, Terminal, X } from 'lucide-react';
import { copyToClipboard, fmt, plural, tidyCypher, tokenizeCypher } from '../engine/runtime.js';

function CypherBlock({ code }) {
  const tokens = tokenizeCypher(tidyCypher(code));
  return (
    <pre>
      {tokens.map((t, i) => {
        if (t.type === 'k') return <span key={i} className="cy-k">{t.value}</span>;
        if (t.type === 'p') return <span key={i} className="cy-p">{t.value}</span>;
        if (t.type === 'c') return <span key={i} className="cy-c">{t.value}</span>;
        return t.value;
      })}
    </pre>
  );
}

export function QueriesDrawer({
  open,
  onClose,
  store,
  highlightIndex,
  desk = 'classic',
  onOpenRtl,
  onOpenGraph,
  onOpenClassicDebug,
  onOpenImportPacket,
  reveal,
  onToggleReveal,
  theme,
  onToggleTheme,
  onStartTour,
}) {
  const isDv = desk === 'dv';
  const isRtl = desk === 'rtl';
  const queries = store.modsRef.current?.Q;
  const canInspectInputs = !isDv && store.agent?.workflowRole !== 'DV';
  const allExamples = store.modsRef.current?.EXAMPLES || [];
  const examples = isDv ? [] : canInspectInputs ? allExamples : allExamples.filter(([, q]) => q !== queries?.recordedDifferences && q !== queries?.compareRecordedWrites);
  const visibleLog = isDv ? store.qlog.filter(q => q.roleScope === 'dv') : store.qlog;
  const [input, setInput] = useState('');
  const [emptyOriginReceipt, setEmptyOriginReceipt] = useState(null);
  const [copiedIdx, setCopiedIdx] = useState(null);
  const listRef = useRef(null);

  useEffect(() => {
    if (!isDv && !input && examples.length) setInput(examples[0][1]);
  }, [isDv, examples, input]);

  useEffect(() => {
    if (!open) return;
    const onKey = e => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    if (highlightIndex != null) {
      const el = listRef.current.querySelector(`[data-qidx="${highlightIndex}"]`);
      if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } else {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [open, highlightIndex, store.queryBump]);

  useEffect(() => {
    setEmptyOriginReceipt(null);
  }, [store.activeCase?.id, store.sel, desk]);

  const runConsoleQuery = cypher => {
    const result = store.runCustomQuery(cypher);
    const emptyOrigin = canInspectInputs && store.sel != null && cypher.trim() === queries?.divergenceOrigin
      && result.ok && result.rows.length === 0;
    setEmptyOriginReceipt(emptyOrigin ? result.receipt : null);
  };

  const handleCopy = async (text, key) => {
    if (await copyToClipboard(text)) {
      setCopiedIdx(key);
      setTimeout(() => setCopiedIdx(prev => (prev === key ? null : prev)), 1400);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            className="drawer-scrim"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
          />
          <motion.aside
            id="queries"
            className="queries-drawer"
            data-desk={desk}
            role="dialog"
            aria-modal="true"
            aria-labelledby="queries-title"
            initial={{ x: 32, opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: 24, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="drawer-head">
              <div>
                <h2 id="queries-title">{isDv ? 'DV Relate Cypher Evidence' : 'Live Relate Cypher Receipts'}</h2>
                <span style={{ fontSize: 11.5, color: 'var(--ink-3)' }}>
                  {isDv
                    ? `DV-scoped Relate WASM views · ${fmt(visibleLog.length)} read queries`
                    : `Read-only in-tab Relate WASM console · ${fmt(store.qbuild.length)} build + ${fmt(visibleLog.length)} read queries`}
                </span>
              </div>
              <button type="button" className="btn xs" onClick={onClose} aria-label="Close queries drawer">
                <X size={14} /> Close
              </button>
            </div>

            {isRtl && (
              <div className="drawer-rtl-tools" aria-label="Secondary RTL tools">
                {onOpenRtl && (
                  <button type="button" id="nav-rtl" className="btn xs" onClick={() => { onClose(); onOpenRtl(); }}>
                    <FileCode2 size={12} aria-hidden="true" /> Browse RTL
                  </button>
                )}
                {onOpenGraph && (
                  <button type="button" id="nav-graph" className="btn xs" onClick={() => { onClose(); onOpenGraph(); }}>
                    <GitBranch size={12} aria-hidden="true" /> Suite Graph
                  </button>
                )}
                {onOpenClassicDebug && (
                  <button type="button" id="nav-debug" className="btn xs" onClick={() => { onClose(); onOpenClassicDebug(); }}>
                    <Terminal size={12} aria-hidden="true" /> Full Debugger
                  </button>
                )}
                {onOpenImportPacket && (
                  <button type="button" id="open-import-packet" className="btn xs" onClick={() => { onClose(); onOpenImportPacket(); }}>
                    <FileJson size={12} aria-hidden="true" /> Import Packet
                  </button>
                )}
                {onToggleReveal && (
                  <label className="check-toggle" style={{ fontSize: 11.5 }}>
                    <input
                      type="checkbox"
                      id="reveal"
                      checked={Boolean(reveal)}
                      onChange={e => onToggleReveal(e.target.checked)}
                    />
                    <span>Planted diff</span>
                  </label>
                )}
                {onStartTour && (
                  <button type="button" id="open-guide" className="btn xs" onClick={() => { onClose(); onStartTour(); }}>
                    <Compass size={12} aria-hidden="true" /> 6-step tour
                  </button>
                )}
                {onToggleTheme && (
                  <button type="button" id="theme-toggle" className="btn xs" onClick={onToggleTheme}>
                    {theme === 'dark' ? <Sun size={12} /> : <Moon size={12} />} {theme === 'dark' ? 'Light' : 'Dark'}
                  </button>
                )}
              </div>
            )}

            <ol ref={listRef} className="qlog-list" id="qlog">
              {!isDv && store.qbuild.length > 0 && (
                <li className="q-item">
                  <details>
                    <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--path-ink)', fontWeight: 500 }}>
                      Built this graph with {plural(store.qbuild.length, 'write query', 'write queries')}: {fmt(store.counts.nodes)} nodes, {fmt(store.counts.rels)} relationships
                    </summary>
                    <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                      {store.qbuild.map((q, bi) => (
                        <div key={bi} style={{ borderTop: '1px solid var(--rule)', paddingTop: 6 }}>
                          <div className="q-item-head"><strong>{q.name}</strong></div>
                          <CypherBlock code={q.cypher} />
                          <div className="q-meta">{plural(q.rows, 'row', 'rows')} written in {q.ms < 10 ? q.ms.toFixed(1) : fmt(Math.round(q.ms))} ms</div>
                        </div>
                      ))}
                    </div>
                  </details>
                </li>
              )}

              {visibleLog.map((q, idx) => (
                <li key={idx} data-qidx={idx} className={`q-item${highlightIndex === idx ? ' is-hi' : ''}`}>
                  <div className="q-item-head">
                    <strong>{q.name}</strong>
                    <button type="button" className="link-btn" onClick={() => handleCopy(q.cypher, idx)}>
                      {copiedIdx === idx ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
                    </button>
                  </div>
                  <CypherBlock code={q.cypher} />
                  {q.params && Object.keys(q.params).length > 0 && (
                    <div className="q-meta">Params: <code>{JSON.stringify(q.params)}</code></div>
                  )}
                  {q.error ? (
                    <div className="q-err">{q.error}</div>
                  ) : (
                    <div className="q-meta">
                      {plural(q.rows, 'row', 'rows')} returned in {q.ms < 10 ? q.ms.toFixed(1) : fmt(Math.round(q.ms))} ms
                    </div>
                  )}
                  {q === emptyOriginReceipt && canInspectInputs && store.ready && store.sel != null &&
                    q.caseId === store.activeCase?.id && q.params?.n === store.sel && (
                      <div className="query-input-coverage">
                        <p>The origin query needs at least one recorded input and all recorded inputs must match the reference.
                          Missing inputs leave the cause unresolved.</p>
                        <button type="button" className="btn xs" onClick={() => {
                          setInput(queries.recordedDifferences);
                          runConsoleQuery(queries.recordedDifferences);
                        }}>Inspect recorded differences</button>
                      </div>
                    )}
                  {q.table && q.table.length > 0 && (
                    <div style={{ overflowX: 'auto', marginTop: 4 }}>
                      <table className="cf-table">
                        <thead>
                          <tr>{Object.keys(q.table[0]).map(col => <th key={col}>{col}</th>)}</tr>
                        </thead>
                        <tbody>
                          {q.table.map((row, ri) => (
                            <tr key={ri}>
                              {Object.keys(q.table[0]).map(col => (
                                <td key={col} className="mono">
                                  {typeof row[col] === 'object' && row[col] !== null ? JSON.stringify(row[col]) : String(row[col])}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </li>
              ))}
            </ol>

            {!isDv && store.sessionTainted && (
              <div
                id="console-tainted-banner"
                role="alert"
                style={{
                  margin: '8px 14px 0', padding: '8px 12px', borderRadius: 8, fontSize: 12,
                  background: 'var(--wrong-tint)', color: 'var(--wrong-ink)', border: '1px solid var(--wrong-border, var(--wrong-ink))',
                }}
              >
                <strong>Session graph modified:</strong> {store.sessionTaintReason || 'A direct write mutated the in-tab graph.'} Handoff export is blocked until you reload.
              </div>
            )}

            {!isDv && (
              <div className="q-console">
                <textarea
                  id="qinput"
                  rows={4}
                  spellCheck={false}
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runConsoleQuery(input); } }}
                  placeholder="Type a read-only Cypher query (MATCH … RETURN …)…"
                />
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button type="button" data-demo="run-cypher" className="btn sm primary" onClick={() => runConsoleQuery(input)}>
                    <Play size={13} /> Run Cypher
                  </button>
                  <select
                    aria-label="Example Cypher queries"
                    value=""
                    onChange={e => { if (e.target.value !== '') setInput(examples[Number(e.target.value)][1]); }}
                    style={{ padding: '4px 8px', borderRadius: 6, background: 'var(--surface-2)', border: '1px solid var(--rule-strong)', fontSize: 12 }}
                  >
                    <option value="">Load example query…</option>
                    {examples.map(([lbl], i) => <option key={lbl} value={i}>{lbl}</option>)}
                  </select>
                  <span style={{ marginLeft: 'auto', fontSize: 11.5, color: 'var(--ink-3)' }}>Ctrl+Enter runs</span>
                </div>
              </div>
            )}
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
}
