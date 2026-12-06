import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { detectRtlBlocks, fmt, tokenizeVerilog } from '../engine/runtime.js';

const VerilogLine = React.memo(function VerilogLine({
  line, hot, heat, onTrail, selected, isMatch, isCurMatch, onSelect,
}) {
  const tokens = useMemo(() => tokenizeVerilog(line.text), [line.text]);
  const cls = 'ln rtl-clickable'
    + (hot ? ' hot' : '')
    + (onTrail ? ' trail' : '')
    + (selected ? ' focus' : '')
    + (isMatch ? ' rtl-match' : '')
    + (isCurMatch ? ' rtl-match-cur' : '');
  return (
    <div className={cls} id={`RTL_L${line.no}`} data-no={line.no} onClick={() => onSelect(line.no)}>
      <span className="gut">
        {hot ? <i className="heat" style={{ opacity: heat.toFixed(2) }} /> : null}
      </span>
      <span className="no">{line.no}</span>
      <span className="tx">
        {tokens.map((tok, idx) => {
          if (tok.type === 'kw') return <span key={idx} className="tok-k">{tok.value}</span>;
          if (tok.type === 'num') return <span key={idx} className="tok-n">{tok.value}</span>;
          if (tok.type === 'comment') return <span key={idx} className="tok-c">{tok.value}</span>;
          return tok.value;
        })}
      </span>
    </div>
  );
});

export function RtlSourceView({
  store,
  jumpTargetLine,
  savedLine = null,
  onRememberLine = null,
  onJumpHandled,
  onInspectLineInDebugger,
  onOpenDebug,
  onOpenGraph,
}) {
  const { activeCase, meta, lines, textMap, suspects, susByLine, failLines, getLineFourMetrics } = store;
  const codeRef = useRef(null);
  const [query, setQuery] = useState('');
  const [matchIdx, setMatchIdx] = useState(-1);
  const [selectedLine, setSelectedLine] = useState(null);
  const [lineMetrics, setLineMetrics] = useState(null);
  const [wrap, setWrap] = useState(false);

  const trailLines = useMemo(() => {
    const s = new Set();
    for (const arr of failLines.values()) for (const ln of arr) s.add(ln);
    return s;
  }, [failLines]);

  const blocks = useMemo(() => detectRtlBlocks(lines, textMap), [lines, textMap]);

  const matches = useMemo(() => {
    const q = query.trim();
    if (!q) return [];
    const lineJump = q.match(/^L?(\d+)$/i);
    if (lineJump) {
      const ln = Number(lineJump[1]);
      if (textMap.has(ln)) return [ln];
    }
    const low = q.toLowerCase();
    const out = [];
    for (const l of lines) {
      if ((l.text || '').toLowerCase().includes(low)) out.push(l.no);
    }
    return out;
  }, [query, lines, textMap]);

  const matchSet = useMemo(() => new Set(matches), [matches]);

  const scrollToLine = (ln, behavior = 'auto') => {
    const box = codeRef.current;
    const row = box?.querySelector(`#RTL_L${ln}`);
    if (!box || !row) return;
    const y = row.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    const top = Math.max(0, y - box.clientHeight / 2 + row.offsetHeight / 2);
    box.scrollTo({ top, behavior });
  };

  const selectLine = ln => {
    setSelectedLine(ln);
    setLineMetrics(getLineFourMetrics(ln));
    onRememberLine?.(ln);
  };

  const jumpToLine = ln => {
    selectLine(ln);
    requestAnimationFrame(() => scrollToLine(ln, 'auto'));
  };

  // Reset search when switching case
  useEffect(() => {
    setQuery('');
    setMatchIdx(-1);
    setSelectedLine(null);
    setLineMetrics(null);
  }, [activeCase?.id]);

  // Restore saved reader position on re-entry when no explicit external jump is pending
  useEffect(() => {
    if (jumpTargetLine == null && savedLine != null && textMap.has(savedLine)) {
      selectLine(savedLine);
      requestAnimationFrame(() => scrollToLine(savedLine, 'auto'));
    }
  }, [savedLine, textMap]);

  // Honor external jump request (e.g. from Spotlight Tour)
  useEffect(() => {
    if (jumpTargetLine != null && textMap.has(jumpTargetLine)) {
      jumpToLine(jumpTargetLine);
      onJumpHandled?.();
    }
  }, [jumpTargetLine, textMap]);

  // Sync first search match
  useEffect(() => {
    if (matches.length > 0) {
      setMatchIdx(0);
      jumpToLine(matches[0]);
    } else {
      setMatchIdx(-1);
    }
  }, [matches]);

  const stepMatch = delta => {
    if (!matches.length) return;
    const next = (matchIdx + delta + matches.length) % matches.length;
    setMatchIdx(next);
    jumpToLine(matches[next]);
  };

  const activeBlock = useMemo(() => {
    if (selectedLine != null) {
      const found = blocks.find(b => selectedLine >= b.start && selectedLine <= b.end);
      if (found) return found;
    }
    return blocks[0] || null;
  }, [blocks, selectedLine]);

  const top = suspects[0];
  const hasCoverage = lineMetrics && (lineMetrics.write_failures > 0 || lineMetrics.slice_touches > 0 || lineMetrics.control_guards > 0);

  return (
    <div id="rtl-view" className="rtl-view" tabIndex={-1}>
      <aside className="rtl-rail" aria-label="RTL design architecture and search">
        <div className="rtl-rail-head">
          <h1 id="rtl-title">{activeCase?.design || meta?.design || 'RTL'} — original source</h1>
          <p className="rtl-meta" id="rtl-meta">
            Module {meta?.top || 'top'} · {fmt(lines.length)} Verilog lines · {fmt(trailLines.size)} lines on failing trails
          </p>
        </div>

        <div className="rtl-search-box">
          <div style={{ position: 'relative' }}>
            <Search size={13} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--ink-4)', pointerEvents: 'none' }} />
            <input
              type="search"
              id="rtl-search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); stepMatch(e.shiftKey ? -1 : 1); } }}
              placeholder="Search signal, keyword, or line # (e.g. mem_valid, 400)"
              style={{ paddingLeft: 28 }}
              autoComplete="off"
              aria-label="Search RTL source by signal, keyword, or line number"
            />
          </div>
          <div className="rtl-search-row">
            <span id="rtl-search-count" aria-live="polite">
              {!query.trim()
                ? 'Type signal name or line #'
                : matches.length
                  ? `${fmt(matchIdx + 1)} of ${fmt(matches.length)} matches`
                  : `No matches for "${query.trim()}"`}
            </span>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              <button type="button" id="rtl-prev" className="btn xs" disabled={matches.length <= 1} onClick={() => stepMatch(-1)} aria-label="Previous match">
                <ChevronUp size={13} />
              </button>
              <button type="button" id="rtl-next" className="btn xs" disabled={matches.length <= 1} onClick={() => stepMatch(1)} aria-label="Next match">
                <ChevronDown size={13} />
              </button>
              {query && (
                <button type="button" id="rtl-clear" className="btn xs ghost" onClick={() => setQuery('')} aria-label="Clear search">
                  <X size={12} />
                </button>
              )}
            </div>
          </div>
        </div>

        <section className="rtl-blocks-sec" aria-label="Hardware blocks">
          <h2>Hardware blocks</h2>
          <div className="rtl-blocks" id="rtl-blocks">
            {blocks.map(b => {
              let hits = 0;
              for (const ln of trailLines) if (ln >= b.start && ln <= b.end) hits++;
              const isAct = activeBlock?.id === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  className={`rtl-block-card${isAct ? ' is-active' : ''}`}
                  onClick={() => jumpToLine(b.start)}
                >
                  <div className="rtl-block-top">
                    <strong>{b.title}</strong>
                    <span className="rtl-block-range">L{b.start}–{b.end}</span>
                  </div>
                  <p className="rtl-block-desc">{b.desc}</p>
                  {hits > 0 && <span className="rtl-block-hits">{fmt(hits)} lines on failing trails</span>}
                </button>
              );
            })}
          </div>
        </section>

        <div className="rtl-rail-foot">
          <button type="button" className="btn primary sm" onClick={onOpenDebug}>Inspect traces →</button>
          <button type="button" className="btn sm" onClick={onOpenGraph}>Causal graph</button>
        </div>
      </aside>

      <section className="rtl-stage" data-tour="rtl-stage" aria-label="Full Verilog source file">
        <div className="rtl-code-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="source-file">project.v</span>
            {activeBlock && (
              <span className="rtl-active-block" id="rtl-active-block">
                {activeBlock.title} (L{activeBlock.start}–{activeBlock.end})
              </span>
            )}
          </div>
          <div className="source-controls">
            <span><span style={{ color: 'var(--path)' }}>■</span> on failing trail</span>
            <span><span style={{ color: 'var(--decision)' }}>▮</span> top-10 hint</span>
            <button type="button" className="btn xs" aria-pressed={wrap} onClick={() => setWrap(w => !w)}>
              Wrap
            </button>
          </div>
        </div>

        <div className="rtl-line-bar">
          <span id="rtl-line-summary">
            {selectedLine == null
              ? 'Click any Verilog line to run live Relate Q.lineFourMetrics coverage and jump straight into Debugger.'
              : hasCoverage
                ? `L${selectedLine}: ${fmt(lineMetrics.write_failures)} write fails · ${fmt(lineMetrics.slice_touches)} slice touches · ${fmt(lineMetrics.control_guards)} control guards · ${fmt(lineMetrics.pass_reads)} passing reads`
                : `L${selectedLine}: Not on any failing causal trail in ${activeCase?.name || 'this case'}.`}
          </span>
          {hasCoverage && (
            <button
              type="button"
              id="rtl-inspect-line"
              className="btn xs primary"
              onClick={() => onInspectLineInDebugger(selectedLine)}
            >
              Inspect L{selectedLine} in Debugger →
            </button>
          )}
        </div>

        <div ref={codeRef} id="rtl-code" className={`code-scroll${wrap ? ' wrap' : ''}`} tabIndex={0}>
          {lines.map(l => {
            const s = susByLine.get(l.no);
            const hot = Boolean(s && s.best <= 10);
            const heat = hot && top ? Math.max(0.28, 1 - (s.best - 1) / 10) : 0;
            return (
              <VerilogLine
                key={l.no}
                line={l}
                hot={hot}
                heat={heat}
                onTrail={trailLines.has(l.no)}
                selected={selectedLine === l.no}
                isMatch={matchSet.has(l.no)}
                isCurMatch={matchIdx >= 0 && matches[matchIdx] === l.no}
                onSelect={selectLine}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
}
