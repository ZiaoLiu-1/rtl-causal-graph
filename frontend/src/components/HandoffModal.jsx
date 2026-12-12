import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Download, FileJson, FileText, Link2, Play, ShieldAlert, Upload, X } from 'lucide-react';
import { copyToClipboard, fmt, formatSamplePhase, hexv, resolveAsset } from '../engine/runtime.js';
import {
  buildHandoffUrl, buildInvestigationPacket, evaluateProvenanceStatus, evidenceScopeKey,
  describeHandoffTrace, formatHandoffMarkdown, HANDOFF_SCHEMA_VERSION,
} from '../engine/handoff.js';

import { workspaceWorkflowProvenance } from '../engine/portableVerdict.js';

const NONE_PROVENANCE = '__none__';
const IMPORTED_PROVENANCE = '__imported__';

export function HandoffModal({
  open,
  mode = 'export', // 'export' | 'import'
  onClose,
  store,
  targetObs = null,
  includeInternalPathDefault = true,
  displayMode = 'wave',
  showEdgeContext = false,
  onImportedPacket = null,
  actingRole = 'DV',
  actingActor = '',
  selectedBugId = '',
  restrictToDv = false,
  walkthroughActive = false,
}) {
  const [tab, setTab] = useState(mode);
  const [includePath, setIncludePath] = useState(includeInternalPathDefault);
  const [embedBase, setEmbedBase] = useState(false);
  const [roleOverride, setRoleOverride] = useState(null);
  const exportRole = roleOverride || actingRole || 'DV';
  const [exportActor, setExportActor] = useState(actingActor || '');
  const [provenanceChoice, setProvenanceChoice] = useState(null);
  const [stimulusInfo, setStimulusInfo] = useState(null);
  const [stimulusStatus, setStimulusStatus] = useState('idle'); // idle | loading | ready | unavailable
  const [stimulusLoadedKey, setStimulusLoadedKey] = useState(null);
  const [copiedKey, setCopiedKey] = useState(null);
  const [importText, setImportText] = useState('');
  const [importStatus, setImportStatus] = useState({ kind: '', text: '' });
  const [importing, setImporting] = useState(false);
  const [queryChecks, setQueryChecks] = useState([]);
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const obs = targetObs || (store.sel != null ? store.failByN.get(store.sel) : null);
  const probeRecord = obs ? store.generatedTests.get(obs.test) : null;
  const scopeKey = evidenceScopeKey(store.activeCase, store.exportSha256, obs, probeRecord);
  const notes = store.getHandoffNotes(scopeKey);
  const setNotes = (updater) => store.setHandoffNotesForScope(scopeKey, updater);

  // E2.3: Find all bugs whose EVIDENCED_BY set contains obs.id; bind strictly to selectedBugId when verified,
  // or allow explicit choice when multiple bugs cite this observation (defaulting to none if ambiguous!).
  const matchingBugs = useMemo(() => {
    const ws = store.workflowState;
    if (!ws?.bugs?.length || !obs?.id) return [];
    return ws.bugs.filter(b => Array.isArray(b.obs_ids) && b.obs_ids.includes(obs.id));
  }, [store.workflowState, obs?.id]);

  const importedWorkflow = store.importedWorkflowByScope?.[scopeKey] || null;
  const defaultProvenance = matchingBugs.some(b => b.id === selectedBugId) ? selectedBugId
    : matchingBugs.length === 1 ? matchingBugs[0].id
      : matchingBugs.length === 0 && importedWorkflow ? IMPORTED_PROVENANCE : NONE_PROVENANCE;
  const chosen = provenanceChoice?.scopeKey === scopeKey ? provenanceChoice.id : defaultProvenance;
  const matchedBug = matchingBugs.find(b => b.id === chosen);
  const exportBugId = matchedBug ? chosen
    : chosen === IMPORTED_PROVENANCE && importedWorkflow ? chosen : NONE_PROVENANCE;
  const workflowProvenance = exportBugId === IMPORTED_PROVENANCE ? importedWorkflow
    : workspaceWorkflowProvenance(store.workflowState, matchedBug);

  const effectiveRole = restrictToDv ? 'DV' : exportRole;
  const needsWorkflow = Boolean(store.agent?.local && !store.activeCase?.embedded
    && (store.workflowStateRole !== effectiveRole || store.workflowState?.case_id !== store.activeCase?.id));
  const refreshWorkflow = store.refreshWorkflowState;
  useEffect(() => {
    if (open && tab === 'export' && needsWorkflow) refreshWorkflow({ role: effectiveRole, silent: true });
  }, [open, tab, needsWorkflow, effectiveRole, store.activeCase?.id, refreshWorkflow]);

  // Reset modal transient state ONLY when the modal opens or initial mode changes (NEVER on background workflowState polls!).
  const openSnapshotRef = useRef({ actingRole, actingActor, selectedBugId, matchingBugs, workflowState: store.workflowState });
  openSnapshotRef.current = { actingRole, actingActor, selectedBugId, matchingBugs, workflowState: store.workflowState };
  const wasOpenRef = useRef(false);

  useLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      setRoleOverride(null);
      return;
    }
    const justOpened = !wasOpenRef.current;
    wasOpenRef.current = true;
    if (!justOpened) return;

    const snap = openSnapshotRef.current;
    setTab(mode);
    setIncludePath(Boolean(includeInternalPathDefault && (importedWorkflow || store.snapRef.current.pathSource !== 'omitted_by_handoff')));
    setEmbedBase(Boolean(store.activeCase?.custom));
    setImportStatus({ kind: '', text: '' });
    setQueryChecks([]);

    // E2.3: Bind strictly to selectedBugId when it evidences this obs; single match binds automatically;
    // multiple bugs with no selectedBugId default to observation-only (none) so wrong bug provenance is never attached.
    let initialBugId = '';
    if (snap.selectedBugId && snap.matchingBugs.some(b => b.id === snap.selectedBugId)) {
      initialBugId = snap.selectedBugId;
    } else if (snap.matchingBugs.length === 1) {
      initialBugId = snap.matchingBugs[0].id;
    }
    setProvenanceChoice(null);
    const initialBug = initialBugId ? snap.matchingBugs.find(b => b.id === initialBugId) : null;
    const initialVerdicts = initialBug
      ? (snap.workflowState?.verdicts || []).filter(v => v.bug_id === initialBug.id)
      : [];
    const latestVerdict = initialVerdicts.length ? initialVerdicts[initialVerdicts.length - 1] : null;
    const inferredRole = snap.actingRole === 'RTL'
      ? 'RTL'
      : (snap.actingRole === 'DV' ? 'DV' : (latestVerdict?.role === 'RTL' ? 'RTL' : 'DV'));
    const cleanActingActor = String(snap.actingActor || '').trim();
    const inferredActor = inferredRole === 'RTL'
      ? (cleanActingActor || latestVerdict?.actor || 'rtl_designer')
      : (cleanActingActor || initialBug?.actor || 'dv_engineer');
    setExportActor(inferredActor);
  }, [open, mode, includeInternalPathDefault]);

  const wantStimulusKey = (
    open
    && tab === 'export'
    && obs
    && store.agent?.local
    && !store.activeCase?.custom
    && !store.generatedTests.has(obs.test)
  ) ? `${store.activeCase.id}::${store.exportSha256}::${obs.test}` : null;

  // Fetch local archived stimulus/oracle digests ONLY when exporting an archived bundled observation
  useEffect(() => {
    if (!open) {
      setStimulusInfo(null);
      setStimulusLoadedKey(null);
      setStimulusStatus('idle');
      return;
    }
    if (!wantStimulusKey) {
      setStimulusInfo(null);
      setStimulusLoadedKey(null);
      setStimulusStatus(store.activeCase?.custom ? 'unavailable' : 'idle');
      return;
    }
    let cancelled = false;
    setStimulusInfo(null);
    setStimulusLoadedKey(null);
    setStimulusStatus('loading');
    fetch(resolveAsset(`api/stimulus?case=${encodeURIComponent(store.activeCase.id)}&test=${encodeURIComponent(obs.test)}`), { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(d => {
        if (cancelled) return;
        if (d) {
          setStimulusInfo(d);
          setStimulusLoadedKey(wantStimulusKey);
          setStimulusStatus('ready');
        } else {
          setStimulusLoadedKey(wantStimulusKey);
          setStimulusStatus('unavailable');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStimulusLoadedKey(wantStimulusKey);
          setStimulusStatus('unavailable');
        }
      });
    return () => { cancelled = true; };
  }, [open, wantStimulusKey, store.activeCase?.custom]);

  useEffect(() => {
    if (!open) return;
    const prevFocus = document.activeElement;
    const dlg = dialogRef.current;
    requestAnimationFrame(() => {
      const first = dlg?.querySelector('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])');
      if (walkthroughActive) first?.focus({ preventScroll: true });
      else first?.focus();
    });
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current?.();
      } else if (e.key === 'Tab' && dlg) {
        const selectors = 'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
        const focusables = [...dlg.querySelectorAll(selectors)];
        const coach = walkthroughActive && document.querySelector('[data-demo-coach]');
        if (coach) {
          const combined = [...focusables, ...coach.querySelectorAll(selectors)].filter(el => el.getClientRects().length > 0);
          if (combined.length) {
            const next = (combined.indexOf(document.activeElement) + (e.shiftKey ? -1 : 1) + combined.length) % combined.length;
            e.preventDefault();
            combined[next].focus();
          }
          return;
        }
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || !dlg.contains(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !dlg.contains(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (prevFocus && typeof prevFocus.focus === 'function') {
        if (walkthroughActive) prevFocus.focus({ preventScroll: true });
        else prevFocus.focus();
      }
    };
  }, [open, walkthroughActive]);

  const effectiveStimulusStatus = (wantStimulusKey && stimulusLoadedKey !== wantStimulusKey)
    ? 'loading'
    : stimulusStatus;

  const provInfo = useMemo(() => evaluateProvenanceStatus({
    activeCase: store.activeCase,
    obs,
    probeRecord,
    stimulusInfo: stimulusLoadedKey === wantStimulusKey ? stimulusInfo : null,
    stimulusStatus: effectiveStimulusStatus,
    isLocalHost: Boolean(store.agent?.local),
  }), [store.activeCase, obs, probeRecord, stimulusInfo, stimulusLoadedKey, wantStimulusKey, effectiveStimulusStatus, store.agent?.local]);

  const packet = useMemo(() => {
    if (!open || tab !== 'export' || !store.activeCase) return null;
    try {
      return buildInvestigationPacket({
        store,
        observation: obs,
        includeInternalPath: includePath,
        windowRange: (obs && obs.n === store.sel) ? store.waveWindow : null,
        displayMode,
        showEdgeContext,
        stimulusInfo: stimulusLoadedKey === wantStimulusKey ? stimulusInfo : null,
        stimulusStatus: effectiveStimulusStatus,
        provenanceStatus: provInfo,
        investigatorNotes: notes,
        embedBaseExport: embedBase,
        actingRole: restrictToDv ? 'DV' : exportRole,
        actingActor: exportActor,
        workflowProvenance,
      });
    } catch {
      return null;
    }
  }, [open, tab, store, obs, includePath, displayMode, showEdgeContext, stimulusInfo, stimulusLoadedKey, wantStimulusKey, effectiveStimulusStatus, provInfo, notes, embedBase, exportRole, exportActor, workflowProvenance, restrictToDv]);

  const shareUrl = useMemo(() => (packet ? buildHandoffUrl(packet) : ''), [packet]);
  const markdown = useMemo(() => (packet ? formatHandoffMarkdown(packet, shareUrl) : ''), [packet, shareUrl]);
  const jsonText = useMemo(() => (packet ? JSON.stringify(packet) : ''), [packet]);

  if (!open) return null;

  const copy = async (text, key) => {
    if (await copyToClipboard(text)) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1600);
    }
  };

  const downloadFile = (content, filename, mime) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setImportText(text);
    setImportStatus({ kind: 'info', text: `Loaded ${file.name} (${fmt(text.length)} bytes). Click "Validate & restore investigation" below.` });
  };

  const handleImport = async () => {
    setImportStatus({ kind: '', text: '' });
    setQueryChecks([]);
    let parsed;
    try {
      parsed = JSON.parse(importText);
    } catch (err) {
      setImportStatus({ kind: 'err', text: `Invalid JSON: ${err.message}` });
      return;
    }
    if (!parsed || parsed.schema_version !== HANDOFF_SCHEMA_VERSION) {
      setImportStatus({
        kind: 'err',
        text: `Unsupported or missing schema_version (expected "${HANDOFF_SCHEMA_VERSION}", got "${parsed?.schema_version || 'none'}").`,
      });
      return;
    }
    setImporting(true);
    try {
      const result = await onImportedPacket?.(parsed);
      setQueryChecks(result?.queryResults || []);
      if (result?.error) {
        setImportStatus({ kind: 'err', text: result.error });
      } else {
        setImportStatus({
          kind: 'ok',
          text: result?.message || 'Investigation packet verified and restored.',
        });
      }
    } catch (err) {
      setImportStatus({ kind: 'err', text: String(err?.message || err) });
    } finally {
      setImporting(false);
    }
  };

  const updateListField = (field, raw) => {
    const items = raw.split('\n').map(s => s.trim()).filter(Boolean);
    setNotes(prev => ({ ...prev, [field]: items }));
  };

  const toggleChecklistItem = (field, item) => {
    setNotes(prev => {
      const cur = Array.isArray(prev[field]) ? prev[field] : [];
      const has = cur.includes(item);
      return { ...prev, [field]: has ? cur.filter(x => x !== item) : [...cur, item] };
    });
  };

  const isProbe = Boolean(packet?.generated_probe);
  const provenancePending = effectiveStimulusStatus === 'loading';
  const sessionTainted = Boolean(store.sessionTainted);
  const exportBlocked = provenancePending || sessionTainted || needsWorkflow;
  const suggestedChecks = [
    'Confirmed failing program and earliest recorded external mismatch',
    'Reviewed reference oracle gating (valid_when) and pre-posedge sampling phase',
    'Verified archived stimulus / replay inputs',
  ];
  const suggestedAssumptions = [
    'Reference RTL behavior assumed compliant with architectural spec (no SVA/spec clause linked)',
  ];

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="tc-modal handoff-modal" id="handoff-dialog" role="dialog" aria-modal="true" aria-labelledby="handoff-title">
        <div className="tc-modal-head">
          <div>
            <h2 id="handoff-title">DV → RTL Investigation Handoff</h2>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ink-3)' }}>
              Separates immutable simulation facts, export SHA-256, and bound Relate queries from editable investigator judgments.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <div className="seg-tabs" style={{ margin: 0 }}>
              <button type="button" className="seg-tab" aria-selected={tab === 'export'} onClick={() => setTab('export')}>
                Export / Share
              </button>
              <button type="button" className="seg-tab" aria-selected={tab === 'import'} onClick={() => setTab('import')}>
                Import JSON
              </button>
            </div>
            <button type="button" className="btn xs" onClick={onClose}><X size={14} /> Close</button>
          </div>
        </div>

        {tab === 'export' && sessionTainted && (
          <div className="handoff-body">
            <div
              id="handoff-tainted-banner"
              role="alert"
              style={{
                padding: '12px 14px', borderRadius: 8, fontSize: 13,
                display: 'flex', gap: 10, alignItems: 'flex-start',
                background: 'var(--wrong-tint)', color: 'var(--wrong-ink)',
              }}
            >
              <ShieldAlert size={18} style={{ flexShrink: 0, marginTop: 1 }} />
              <div>
                <strong>Export blocked — session graph was modified.</strong>
                <div style={{ marginTop: 4, fontSize: 12 }}>
                  {store.sessionTaintReason || 'A direct write altered the in-tab Relate graph.'} Reload the page to restore the immutable base evidence before exporting a verified investigation packet.
                </div>
              </div>
            </div>
          </div>
        )}

        {tab === 'export' && !sessionTainted && packet && (
          <div className="handoff-body">
            {/* Immutable recorded facts preview */}
            <section className="handoff-section immutable">
              <div className="handoff-sec-head">
                <strong>1. Immutable Recorded Facts</strong>
                <span className="mono" style={{ fontSize: 11, color: 'var(--ink-3)' }}>
                  SHA {packet.artifact.export_sha256_short || 'none'}… · {packet.artifact.run_identity}
                </span>
              </div>
              <div className="prov-grid">
                <div><span className="prov-k">Case</span><code className="mono">{packet.artifact.case_id} ({packet.artifact.case_name})</code></div>
                <div>
                  <span className="prov-k">Observation</span>
                  <code className="mono">
                    {packet.immutable_evidence.observation
                      ? `${packet.immutable_evidence.observation.obs_id} (${hexv(packet.immutable_evidence.observation.actual)} vs exp ${hexv(packet.immutable_evidence.observation.expected)})`
                      : 'Suite-level triage only (no single observation)'}
                  </code>
                </div>
                {packet.immutable_evidence.observation && (
                  <div><span className="prov-k">Sample phase</span><span>{formatSamplePhase(packet.immutable_evidence.observation.time_ns)}</span></div>
                )}
                {packet.immutable_evidence.window && (
                  <div>
                    <span className="prov-k">Window & view</span>
                    <span className="mono">E{packet.immutable_evidence.window.start_edge}–E{packet.immutable_evidence.window.end_edge} · {packet.immutable_evidence.display_mode}{packet.immutable_evidence.show_edge_context ? ' · edge ctx' : ''}</span>
                  </div>
                )}
                <div><span className="prov-k">Oracle</span><span>{packet.oracle.label}</span></div>
                {packet.oracle.valid_gated?.length > 0 && (
                  <div>
                    <span className="prov-k">Gated outputs</span>
                    <code className="mono">{packet.oracle.valid_gated.join(', ')} (by ref {packet.oracle.valid_signal})</code>
                  </div>
                )}
                <div>
                  <span className="prov-k">File provenance</span>
                  <span id="handoff-provenance-status">
                    {provenancePending
                      ? 'Loading reference, DUT & stimulus SHA-256 digests…'
                      : provInfo.reproductionStatus === 'verified_local_files' && provInfo.oracleStatus === 'verified_local_files'
                        ? `Local file SHA-256 digests verified (ref ${(packet.oracle.reference_rtl_sha256 || '').slice(0, 10)}…, pins ${(packet.reproduction.stimulus_hashes?.pins_fst_sha256 || '').slice(0, 10)}…)`
                        : provInfo.reproductionStatus === 'incomplete_local_files' || provInfo.oracleStatus === 'incomplete_local_files'
                          ? `Incomplete local provenance — missing required digest(s): ${[...provInfo.missingOracleDigests, ...provInfo.missingStimulusDigests].join(', ')}`
                          : provInfo.reproductionStatus === 'unavailable_local_endpoint'
                            ? 'Local provenance endpoint unavailable (file digests could not be verified)'
                            : provInfo.reproductionStatus === 'live_probe_runner'
                              ? `Live probe assembly & run digests verified (${(packet.reproduction.stimulus_hashes?.asm_sha256 || '').slice(0, 10)}…)`
                              : provInfo.reproductionStatus === 'incomplete_probe_digests'
                                ? `Incomplete probe digests — missing: ${provInfo.missingStimulusDigests.join(', ')}`
                                : provInfo.reproductionStatus === 'custom_store_unspecified'
                                  ? 'Custom store (host source/stimulus hashes not bundled)'
                                  : 'Static host (source/stimulus file hashes unavailable offline)'}
                  </span>
                </div>
                <div>
                  <span className="prov-k">Replay</span>
                  {packet.reproduction.replay_command ? (
                    <code className="mono">{packet.reproduction.replay_command}</code>
                  ) : (
                    <span style={{ color: 'var(--wrong-ink)' }}>
                      Unavailable — missing required replay file(s): {(packet.reproduction.missing_required_digests || []).join(', ')}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 8, fontSize: 12 }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={includePath && exportRole === 'RTL' && !restrictToDv} disabled={exportRole !== 'RTL' || restrictToDv} onChange={e => setIncludePath(e.target.checked)} />
                  Include internal causal evidence ({includePath ? (packet.immutable_evidence.active_path?.length || 0) : 0} selected path events plus trace endpoint inputs)
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={embedBase && includePath && exportRole === 'RTL' && !restrictToDv} disabled={!includePath || exportRole !== 'RTL' || restrictToDv} onChange={e => setEmbedBase(e.target.checked)} />
                  Embed neutral base export (for offline custom-store portability)
                </label>
              </div>
              {describeHandoffTrace(packet.immutable_evidence).map(label => <p key={label}>{label}</p>)}
              {packet.immutable_evidence.trace_endpoint?.audited_guard_receipt && (
                <p>{packet.immutable_evidence.trace_endpoint.audited_guard_receipt.scope_note}</p>
              )}
            </section>

            {/* Editable DV / Investigator section */}
            <section className="handoff-section editable">
              <div className="handoff-sec-head">
                <strong>2. Investigator Notes &amp; Judgments (Editable — Separate from Recorded Facts)</strong>
                <span className="pill-amber">Unverified investigator input</span>
              </div>

              <div className="handoff-form-grid">
                <label>
                  Acting role
                  <select value={restrictToDv ? 'DV' : exportRole} disabled={restrictToDv} onChange={e => setRoleOverride(e.target.value)}>
                    <option value="DV">DV Engineer (DV)</option>
                    <option value="RTL">RTL Designer (RTL)</option>
                  </select>
                </label>
                <label>
                  Acting actor (recorded in export)
                  <input
                    type="text"
                    value={exportActor}
                    onChange={e => setExportActor(e.target.value)}
                    placeholder={exportRole === 'RTL' ? 'rtl_designer' : 'dv_engineer'}
                  />
                </label>
              </div>

              <p className="desk-hint">
                {store.agent?.workflowRole === 'DV'
                  ? 'This server enforces DV-only mode (--workflow-role DV). Internal RTL endpoints, source, and causal evidence are blocked server-side and omitted from exports.'
                  : 'On this full server or static host, Acting role = DV trims internal causal evidence from the packet and report. Server-side DV isolation requires starting the server with --workflow-role DV.'}
              </p>
              {workflowProvenance?.provenance_origin === 'sender_declared' && (
                <p>Imported workflow provenance. The report labels sender declarations and receiver checks separately.</p>
              )}
              {(matchingBugs.length > 0 || importedWorkflow) && (
                <label style={{ display: 'grid', gap: 4, fontSize: 12, fontWeight: 500 }}>
                  Linked workflow provenance
                  <select id="handoff-bug-select" value={exportBugId}
                    onChange={e => setProvenanceChoice({ scopeKey, id: e.target.value })}>
                    <option value={NONE_PROVENANCE}>None (export observation evidence only)</option>
                    {importedWorkflow && (
                      <option value={IMPORTED_PROVENANCE}>
                        Imported sender-declared workflow ({importedWorkflow.bug_id || 'unidentified bug'} · {importedWorkflow.verdicts?.length || 0} verdict(s))
                      </option>
                    )}
                    {matchingBugs.map(b => (
                      <option key={b.id} value={b.id}>
                        {b.id} [{b.status}] — filed by {b.actor} ({b.role}): {b.title}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="handoff-form-grid">
                <label>
                  Disposition / next owner
                  <select
                    value={notes.disposition}
                    onChange={e => setNotes(prev => ({ ...prev, disposition: e.target.value }))}
                  >
                    <option value="needs_rtl_review">Hand off to RTL owner (DUT investigation)</option>
                    <option value="suspected_tb_oracle">Route to TB / reference oracle owner</option>
                    <option value="needs_more_repro">Needs additional repro stimulus</option>
                  </select>
                </label>
                <label>
                  Question for RTL / next owner
                  <input
                    type="text"
                    placeholder="e.g. Is entering trap at E171 legal here, or why was BLT not decoded at E170?"
                    value={notes.questionForRtl}
                    onChange={e => setNotes(prev => ({ ...prev, questionForRtl: e.target.value }))}
                  />
                </label>
              </div>

              <label style={{ display: 'grid', gap: 4, fontSize: 12, fontWeight: 500 }}>
                Working hypothesis (clearly separated from recorded facts)
                <textarea
                  rows={2}
                  placeholder="Optional — DV may leave blank and file purely on output observation + oracle + Relate grouping."
                  value={notes.hypothesis}
                  onChange={e => setNotes(prev => ({ ...prev, hypothesis: e.target.value }))}
                />
              </label>

              <div className="handoff-form-grid">
                <label>
                  Checks performed by investigator (leave empty unless verified)
                  <div style={{ display: 'grid', gap: 4, margin: '4px 0', fontWeight: 400 }}>
                    {suggestedChecks.map(item => (
                      <span key={item} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                        <input
                          type="checkbox"
                          style={{ width: 'auto' }}
                          checked={(notes.checksPerformed || []).includes(item)}
                          onChange={() => toggleChecklistItem('checksPerformed', item)}
                        />
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>
                  <textarea
                    rows={2}
                    placeholder="Empty until you check items above or record checks performed (one per line)…"
                    value={(notes.checksPerformed || []).join('\n')}
                    onChange={e => updateListField('checksPerformed', e.target.value)}
                  />
                </label>
                <label>
                  Remaining assumptions (one per line)
                  <div style={{ display: 'grid', gap: 4, margin: '4px 0', fontWeight: 400 }}>
                    {suggestedAssumptions.map(item => (
                      <span key={item} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5 }}>
                        <input
                          type="checkbox"
                          style={{ width: 'auto' }}
                          checked={(notes.remainingAssumptions || []).includes(item)}
                          onChange={() => toggleChecklistItem('remainingAssumptions', item)}
                        />
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>
                  <textarea
                    rows={2}
                    placeholder="Record unverified assumptions (one per line)…"
                    value={(notes.remainingAssumptions || []).join('\n')}
                    onChange={e => updateListField('remainingAssumptions', e.target.value)}
                  />
                </label>
              </div>

              {packet.investigator_notes.scoped_judgments.length > 0 && (
                <div className="scoped-judgments-box">
                  <div style={{ fontSize: 11.5, fontWeight: 600, marginBottom: 4 }}>
                    Scoped alternative / branch judgments attached ({packet.investigator_notes.scoped_judgments.length}):
                  </div>
                  {packet.investigator_notes.scoped_judgments.map((j, i) => (
                    <div key={i} className="scoped-j-row">
                      <span className="mono">[obs {j.obs_id}]</span>{' '}
                      <strong>{j.signal} @ E{j.edge}{j.line != null ? ` L${j.line}` : ''}</strong>:{' '}
                      {j.verdict} — {j.reason}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Export actions */}
            <section className="handoff-actions-bar">
              {isProbe ? (
                <div className="callout-warn" style={{ flex: '1 1 100%', fontSize: 12 }}>
                  This observation belongs to live probe <code className="mono">{packet.generated_probe.name}</code>. Export or copy the <strong>Investigation JSON packet</strong> (contains assembly + immutable delta + export digest) so the recipient can reopen it offline in a clean static or Docker browser.
                </div>
              ) : (
                <div className="handoff-url-row">
                  <input type="text" readOnly className="mono" value={shareUrl} aria-label="Handoff deep-link URL" />
                  <button type="button" className="btn sm primary" id="handoff-copy-url" disabled={exportBlocked} onClick={() => copy(shareUrl, 'url')}>
                    {copiedKey === 'url' ? <><Check size={13} /> Copied link</> : <><Link2 size={13} /> Copy link</>}
                  </button>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <button type="button" className="btn sm" id="handoff-copy-json" disabled={exportBlocked} onClick={() => copy(jsonText, 'json')}>
                  {copiedKey === 'json' ? <><Check size={13} /> Copied JSON</> : <><FileJson size={13} /> {provenancePending ? 'Loading provenance…' : 'Copy JSON packet'}</>}
                </button>
                {needsWorkflow && (
                  <span role="status" id="handoff-workflow-loading">
                    {store.workflowLoading ? `Loading ${effectiveRole} workflow evidence…` : `Waiting for ${effectiveRole} workflow evidence.`}
                    {!store.workflowLoading && (
                      <button type="button" className="btn xs" onClick={() => refreshWorkflow({ role: effectiveRole })}>
                        Retry workflow load
                      </button>
                    )}
                  </span>
                )}
                <button
                  type="button"
                  className="btn sm"
                  id="handoff-download-json"
                  disabled={exportBlocked}
                  onClick={() => downloadFile(jsonText, `investigation-${packet.artifact.case_id}-${obs?.test || 'suite'}.json`, 'application/json')}
                >
                  <Download size={13} /> Download JSON
                </button>
                <button type="button" className="btn sm" id="handoff-copy-md" disabled={exportBlocked} onClick={() => copy(markdown, 'md')}>
                  {copiedKey === 'md' ? <><Check size={13} /> Copied Markdown</> : <><FileText size={13} /> Copy Markdown report</>}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={exportBlocked}
                  onClick={() => downloadFile(markdown, `report-${packet.artifact.case_id}-${obs?.test || 'suite'}.md`, 'text/markdown')}
                >
                  <Download size={13} /> Download .md
                </button>
              </div>
            </section>
          </div>
        )}

        {tab === 'import' && (
          <div className="handoff-body">
            <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-2)' }}>
              Paste or upload an Investigation JSON packet (<code className="mono">{HANDOFF_SCHEMA_VERSION}</code>). The workbench verifies the full neutral export SHA-256, resolves any embedded custom base or generated probe delta, validates every cited relationship, and refuses to fall back to a default failure on mismatch.
            </p>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <label className="btn sm" style={{ cursor: 'pointer' }}>
                <Upload size={13} /> Choose JSON file
                <input type="file" accept=".json,application/json" style={{ display: 'none' }} onChange={handleFileUpload} />
              </label>
            </div>
            <textarea
              id="handoff-import-textarea"
              rows={9}
              className="mono"
              style={{ fontSize: 11.5 }}
              placeholder='Paste rtl-causal-handoff/v1 JSON here…'
              value={importText}
              onChange={e => setImportText(e.target.value)}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn sm" onClick={onClose}>Close</button>
              <button
                type="button"
                className="btn sm primary"
                id="handoff-import-submit"
                disabled={!importText.trim() || importing}
                onClick={handleImport}
              >
                <Play size={13} /> {importing ? 'Validating…' : 'Validate & restore investigation'}
              </button>
            </div>
            {importStatus.text && (
              <div
                id="handoff-import-status"
                style={{
                  padding: '9px 12px', borderRadius: 8, fontSize: 12.5,
                  display: 'flex', gap: 8, alignItems: 'flex-start',
                  background: importStatus.kind === 'err' ? 'var(--wrong-tint)' : importStatus.kind === 'ok' ? 'var(--expected-tint)' : 'var(--path-tint)',
                  color: importStatus.kind === 'err' ? 'var(--wrong-ink)' : importStatus.kind === 'ok' ? 'var(--expected-ink)' : 'var(--path-ink)',
                }}
              >
                {importStatus.kind === 'err' && <ShieldAlert size={16} style={{ flexShrink: 0, marginTop: 1 }} />}
                <span>{importStatus.text}</span>
              </div>
            )}
            {queryChecks.length > 0 && (
              <div className="scoped-judgments-box">
                <strong style={{ fontSize: 12 }}>Re-executed bound Relate Cypher queries against restored artifact:</strong>
                {queryChecks.map((qr, i) => (
                  <div key={i} className="scoped-j-row">
                    <span>{!qr.ok ? '✗' : qr.checkedExpectation === false ? '•' : '✓'}</span> <strong>{qr.name}</strong> —{' '}
                    {!qr.ok
                      ? `Error: ${qr.error}`
                      : qr.checkedExpectation === false
                        ? `${fmt(qr.rows)} rows in ${qr.ms.toFixed(1)} ms (executed; no sender expectation)`
                        : `${fmt(qr.rows)} rows in ${qr.ms.toFixed(1)} ms (matched sender expectation)`}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
