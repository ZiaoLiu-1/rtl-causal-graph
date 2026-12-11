import React, { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowLeftRight, Compass, Database, FileCode2, FileJson, GitBranch, Layers, Moon, Sun, Terminal } from 'lucide-react';
import { fmt } from '../engine/runtime.js';

const SPRING_SNAPPY = { type: 'spring', stiffness: 420, damping: 36, mass: 0.85 };

const VIEWS = [
  { id: 'overview', label: 'Triage', Icon: Layers },
  { id: 'debug', label: 'Debug', Icon: Terminal },
  { id: 'graph', label: 'Graph', Icon: GitBranch },
];

export function Header({
  deskMode = 'classic',
  onSwitchDesk,
  onExportHandoff,
  dvQueryCount = 0,
  view,
  onSetView,
  cases,
  ci,
  onSelectCase,
  reveal,
  onToggleReveal,
  theme,
  onToggleTheme,
  totalQueries,
  queryBump,
  queriesOpen,
  onToggleQueries,
  onStartTour,
  ready,
  counts,
  buildMs,
  activeCase,
  onBackHome,
  onOpenImportPacket,
  modelControl = null,
}) {
  const [bumpKey, setBumpKey] = useState(0);
  useEffect(() => {
    if (queryBump > 0) setBumpKey(k => k + 1);
  }, [queryBump]);

  if (deskMode === 'role' || deskMode === 'dv' || deskMode === 'rtl') {
    const isDv = deskMode === 'dv';
    const isRtl = deskMode === 'rtl';
    const badgeCount = isDv ? dvQueryCount : totalQueries;

    return (
      <header className="bar bar-desk" data-desk-mode={deskMode}>
        <button
          type="button"
          className="brand brand-home-btn"
          onClick={() => onBackHome?.()}
          title={onBackHome ? 'Return to Hero landing page' : undefined}
        >
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 26 16" width="22" height="14">
              <path d="M1 12H6V4H13V12H19V4H25" fill="none" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.5" />
              <path d="M13 12C15 8.5 16.5 6 19 4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
              <circle cx="19" cy="4" r="2.2" fill="currentColor" />
            </svg>
          </span>
          <span className="brand-names">
            <span className="brand-name">RTL Causal Graph</span>
            <span className="brand-design">{activeCase?.design || 'PicoRV32'}</span>
          </span>
        </button>

        {cases.length > 0 && (
          <div className="desk-case-picker">
            <select
              id="desk-case-select"
              className="desk-header-select"
              aria-label="Active design case"
              value={ci >= 0 ? ci : 0}
              disabled={!ready}
              onChange={e => onSelectCase(Number(e.target.value))}
            >
              {cases.map((c, idx) => (
                <option key={c.uiKey || c.id || idx} value={idx} data-case-id={c.id}>
                  {c.name} ({c.id})
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="bar-tools">
          {(isDv || isRtl) && (
            <button
              type="button"
              id="switch-desk-btn"
              className="btn sm"
              disabled={!ready}
              onClick={() => onSwitchDesk?.(isDv ? 'rtl' : 'dv')}
            >
              <ArrowLeftRight size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{isDv ? 'RTL Desk' : 'DV Desk'}</span>
            </button>
          )}

          {modelControl}

          {(isDv || isRtl) && (
            <button type="button" id="desk-export-handoff" className="btn sm" disabled={!ready}
              onClick={onExportHandoff}>
              Export handoff
            </button>
          )}

          {(isDv || isRtl) && (
            <button
              type="button"
              id="open-queries"
              className="btn sm"
              disabled={!ready}
              aria-expanded={queriesOpen}
              aria-controls="queries"
              onClick={onToggleQueries}
              title={isDv ? 'Inspect DV-scoped Relate Cypher evidence queries' : 'Inspect live Relate Cypher queries and RTL tools'}
            >
              <Database size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>{isDv ? 'Evidence' : 'Evidence & Tools'}</span>
              <motion.span
                key={bumpKey}
                id="query-count"
                className="count-badge"
                initial={{ scale: 1 }}
                animate={bumpKey > 0 ? { scale: [1, 1.14, 1] } : { scale: 1 }}
                transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              >
                {fmt(badgeCount)}
              </motion.span>
            </button>
          )}

          <span
            className="engine-pill"
            id="engine"
            data-ready={ready ? '1' : undefined}
            title={ready
              ? `Relate WASM in-tab (${(buildMs / 1000).toFixed(1)} s)`
              : 'Initializing Relate WASM'}
          >
            <span className="engine-dot" aria-hidden="true" />
            <span>{ready ? <><span className="engine-prefix">Relate </span>WASM</> : 'Loading…'}</span>
          </span>
        </div>
      </header>
    );
  }

  return (
    <header className="bar">
      <button
        type="button"
        className="brand brand-home-btn"
        onClick={() => onBackHome?.()}
        title={onBackHome ? 'Return to Hero landing page' : undefined}
      >
        <span className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 26 16" width="22" height="14">
            <path d="M1 12H6V4H13V12H19V4H25" fill="none" stroke="currentColor" strokeOpacity="0.4" strokeWidth="1.5" />
            <path d="M13 12C15 8.5 16.5 6 19 4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            <circle cx="19" cy="4" r="2.2" fill="currentColor" />
          </svg>
        </span>
        <span className="brand-names">
          <span className="brand-name">RTL Causal Graph</span>
          <span className="brand-design">{activeCase?.design || 'Relate Debugger'}</span>
        </span>
      </button>

      <nav className="view-nav" aria-label="Primary workspace">
        {VIEWS.map(({ id, label, Icon }) => {
          const active = view === id;
          return (
            <button
              key={id}
              type="button"
              id={`nav-${id}`}
              className="nav-tab"
              aria-current={active ? 'page' : undefined}
              disabled={!ready}
              onClick={() => onSetView(id)}
            >
              {active && <motion.span layoutId="nav-active-pill" className="nav-pill" transition={SPRING_SNAPPY} />}
              <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
        <button
          type="button"
          id="nav-rtl"
          className="nav-tab nav-tab-rtl"
          aria-current={view === 'rtl' ? 'page' : undefined}
          disabled={!ready}
          onClick={() => onSetView('rtl')}
          title="Open full-width Verilog source without selecting a failure"
        >
          {view === 'rtl' && <motion.span layoutId="nav-active-pill" className="nav-pill" transition={SPRING_SNAPPY} />}
          <FileCode2 size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>Browse RTL</span>
        </button>
      </nav>

      <nav className="cases-bar" id="cases" aria-label="Example cases">
        {cases.map((c, idx) => {
          const active = idx === ci;
          const hasNameOrIdCollision = Boolean(c.embedded) && cases.some((o, j) => j !== idx && (o.id === c.id || o.name === c.name));
          const btnKey = c.uiKey || (c.embedded ? `${c.id}::${c.export_sha256 || idx}` : c.id);
          return (
            <button
              key={btnKey}
              type="button"
              className="case-btn"
              data-case-id={c.id}
              data-custom={c.custom ? 'true' : 'false'}
              data-embedded={c.embedded ? 'true' : 'false'}
              aria-pressed={active}
              onClick={() => { if (!active) onSelectCase(idx); }}
            >
              {active && <motion.span layoutId="case-active-pill" className="case-pill" transition={SPRING_SNAPPY} />}
              <span>{hasNameOrIdCollision ? `${c.name} (custom)` : c.name}</span>
            </button>
          );
        })}
      </nav>

      <div className="bar-tools">
        {modelControl}
        {onOpenImportPacket && (
          <button
            type="button"
            id="open-import-packet"
            className="btn sm"
            disabled={!ready}
            onClick={onOpenImportPacket}
            title="Import a DV->RTL Investigation JSON packet offline"
          >
            <FileJson size={13} aria-hidden="true" />
            <span>Import</span>
          </button>
        )}
        <label className="check-toggle" title="Reveal the sealed planted mutation diff for this case">
          <input
            type="checkbox"
            id="reveal"
            checked={reveal}
            disabled={!ready}
            onChange={e => onToggleReveal(e.target.checked)}
          />
          <span>Planted diff</span>
        </label>

        <button
          type="button"
          id="open-guide"
          className="btn sm btn-tour"
          disabled={!ready}
          onClick={onStartTour}
          title="Start the 6-step spotlight interactive tour"
        >
          <Compass size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>6-step tour</span>
        </button>

        <button
          type="button"
          id="open-queries"
          data-testid="open-queries"
          className="btn sm"
          disabled={!ready}
          aria-expanded={queriesOpen}
          aria-controls="queries"
          onClick={onToggleQueries}
          title="Inspect every live Relate Cypher query run in this tab"
        >
          <Database size={13} strokeWidth={1.75} aria-hidden="true" />
          <span>Queries</span>
          <motion.span
            key={bumpKey}
            id="query-count"
            className="count-badge"
            initial={{ scale: 1 }}
            animate={bumpKey > 0 ? { scale: [1, 1.14, 1] } : { scale: 1 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          >
            {fmt(totalQueries)}
          </motion.span>
        </button>

        <button
          type="button"
          id="theme-toggle"
          className="btn icon-only"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark oscilloscope theme'}
          title={theme === 'dark' ? 'Switch to Daylight Light' : 'Switch to Oscilloscope Dark'}
        >
          {theme === 'dark' ? <Sun size={15} strokeWidth={1.75} /> : <Moon size={15} strokeWidth={1.75} />}
        </button>

        <span
          className="engine-pill"
          id="engine"
          data-ready={ready ? '1' : undefined}
          title={ready
            ? `Relate WASM in-tab: ${fmt(counts.nodes)} nodes, ${fmt(counts.rels)} relationships (${(buildMs / 1000).toFixed(1)} s)`
            : 'Initializing Relate WASM'}
        >
          <span className="engine-dot" aria-hidden="true" />
          <span>{ready ? <><span className="engine-prefix">Relate </span>WASM</> : 'Loading…'}</span>
        </span>
      </div>
    </header>
  );
}
