// Portable DV -> RTL Investigation Handoff Engine (URL + JSON Packet + Markdown Report)
// Strictly separates immutable recorded facts & bound Relate Cypher queries from editable investigator hypotheses.

import { bare, classifyEventDelta, fmt, formatSamplePhase, hexv, isValidFullSha256, sha256HexSync, strip } from './runtime.js';

import { formatAuditedGuard } from './traceEvidence.js';
import { trimWorkflowProvenance } from './portableVerdict.js';

export const HANDOFF_SCHEMA_VERSION = 'rtl-causal-handoff/v1';
export const HANDOFF_QUERY_CONTRACT_VERSION = 2;

export function evidenceScopeKey(activeCase, exportSha256, obs = null, probeRecord = null) {
  const cid = activeCase?.id || 'none';
  const sha = String(exportSha256 || 'nosha').trim().toLowerCase();
  const oid = obs?.id || 'suite';
  const run = probeRecord?.runId || 'archived';
  return `${cid}::${sha}::${oid}::${run}`;
}

export function computeNamedQueryDigest(queryKey, rows, failByN = null) {
  if (!Array.isArray(rows)) return null;
  let canonical = null;
  if (queryKey === 'testcaseSummary') {
    canonical = rows
      .map(r => [
        r.test ?? '',
        Number(r.total_obs ?? 0),
        Number(r.fail_obs ?? 0),
        Number(r.pass_obs ?? 0),
        r.first_out ?? '',
        r.first_edge ?? '',
        r.first_actual ?? '',
        r.first_expected ?? '',
      ].join('\t'))
      .sort()
      .join('\n');
  } else if (queryKey === 'chain') {
    canonical = rows
      .map(r => [
        Number(r.step ?? 0),
        Number(r.edge ?? -1),
        r.signal ?? '',
        r.line ?? '',
        r.kind ?? '',
        r.value ?? '',
        r.pre_value ?? '',
        r.ref_value ?? '',
        r.bit_mask ?? '',
        r.via_kind ?? '',
        r.via_line ?? '',
      ].join('\t'))
      .sort()
      .join('\n');
  } else if (queryKey === 'sharedWriteBreakdown') {
    canonical = rows
      .map(r => `${r.line ?? ''}\t${r.signal ?? ''}\t${failByN?.get(r.obs_n)?.id ?? String(r.obs_n ?? '')}\t${r.delta ?? ''}`)
      .sort()
      .join('\n');
  } else {
    return null;
  }
  return sha256HexSync(canonical);
}

export function evaluateProvenanceStatus({
  activeCase,
  obs = null,
  probeRecord = null,
  stimulusInfo = null,
  stimulusStatus = 'idle',
  isLocalHost = false,
}) {
  if (activeCase?.custom) {
    return {
      oracleStatus: 'custom_store_unspecified',
      reproductionStatus: 'custom_store_unspecified',
      missingOracleDigests: [],
      missingStimulusDigests: [],
    };
  }
  if (probeRecord) {
    const missingProbe = [];
    if (!isValidFullSha256(probeRecord.asmSha256)) missingProbe.push('asm_sha256');
    if (!isValidFullSha256(probeRecord.runDigest)) missingProbe.push('run_digest');
    return {
      oracleStatus: 'live_probe_runner',
      reproductionStatus: missingProbe.length ? 'incomplete_probe_digests' : 'live_probe_runner',
      missingOracleDigests: [],
      missingStimulusDigests: missingProbe,
    };
  }
  if (stimulusStatus === 'loading') {
    return {
      oracleStatus: 'loading',
      reproductionStatus: 'loading',
      missingOracleDigests: [],
      missingStimulusDigests: [],
    };
  }
  if (!isLocalHost) {
    return {
      oracleStatus: 'unavailable_static_host',
      reproductionStatus: 'unavailable_static_host',
      missingOracleDigests: [],
      missingStimulusDigests: [],
    };
  }
  if (stimulusStatus === 'unavailable' || !stimulusInfo?.oracle) {
    return {
      oracleStatus: 'unavailable_local_endpoint',
      reproductionStatus: 'unavailable_local_endpoint',
      missingOracleDigests: [],
      missingStimulusDigests: [],
    };
  }
  const o = stimulusInfo.oracle;
  const s = stimulusInfo.stimulus || {};
  const missingOracleDigests = [];
  if (!isValidFullSha256(o.reference_rtl_sha256)) missingOracleDigests.push('reference_rtl_sha256');
  if (!isValidFullSha256(o.dut_rtl_sha256)) missingOracleDigests.push('dut_rtl_sha256');
  if (!isValidFullSha256(o.config_sha256)) missingOracleDigests.push('config_sha256');
  const missingStimulusDigests = [];
  if (obs && !isValidFullSha256(s.pins_fst_sha256)) missingStimulusDigests.push('pins_fst_sha256');
  if (obs && !isValidFullSha256(s.run_ys_sha256)) missingStimulusDigests.push('run_ys_sha256');
  const oracleStatus = missingOracleDigests.length === 0 ? 'verified_local_files' : 'incomplete_local_files';
  const reproductionStatus = (missingOracleDigests.length === 0 && missingStimulusDigests.length === 0)
    ? 'verified_local_files'
    : 'incomplete_local_files';
  return { oracleStatus, reproductionStatus, missingOracleDigests, missingStimulusDigests };
}

// UTF-8 safe base64url encoding/decoding for compact URL fragments
export function b64urlEncode(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  if (!str) return null;
  const norm = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder().decode(bytes));
}

const PICORV32_DEFAULT_VALID_WHEN = {
  mem_instr: 'mem_valid',
  mem_addr: 'mem_valid',
  mem_wdata: 'mem_valid',
  mem_wstrb: 'mem_valid',
};

function deriveGating(oracleObj, fallbackDefault = false) {
  const vw = oracleObj?.valid_when && typeof oracleObj.valid_when === 'object' && Object.keys(oracleObj.valid_when).length
    ? oracleObj.valid_when
    : (fallbackDefault ? PICORV32_DEFAULT_VALID_WHEN : null);
  const gated = vw
    ? Object.keys(vw)
    : (Array.isArray(oracleObj?.valid_gated) && oracleObj.valid_gated.length
      ? oracleObj.valid_gated
      : (Array.isArray(oracleObj?.gated_outputs) && oracleObj.gated_outputs.length
        ? oracleObj.gated_outputs
        : (fallbackDefault ? Object.keys(PICORV32_DEFAULT_VALID_WHEN) : [])));
  const gateSignals = vw ? [...new Set(Object.values(vw).filter(Boolean))] : [];
  const validSignal = gateSignals.length
    ? gateSignals.join(', ')
    : (oracleObj?.valid_signal || (fallbackDefault ? 'mem_valid' : null));
  return { valid_when: vw || {}, valid_gated: gated, valid_signal: validSignal };
}

export function buildOracleMetadata(activeCase, stimulusInfo = null, probeRecord = null, provenanceInfo = null) {
  if (activeCase?.custom) {
    return {
      type: 'custom_store_unspecified',
      label: 'Custom .rl store (oracle/spec not inherited from bundled PicoRV32 cases)',
      provenance_status: 'custom_store_unspecified',
      missing_required_digests: [],
      reference_rtl: null,
      reference_rtl_sha256: null,
      dut_rtl: null,
      dut_rtl_sha256: null,
      config_path: null,
      config_sha256: null,
      probe_tb_path: null,
      probe_tb_sha256: null,
      valid_when: {},
      valid_signal: null,
      valid_gated: [],
      sample_phase: 'See store build provenance (custom store)',
      spec_clause_linked: false,
    };
  }
  const oStatus = typeof provenanceInfo === 'string'
    ? provenanceInfo
    : (provenanceInfo?.oracleStatus || null);
  const missingOracle = Array.isArray(provenanceInfo?.missingOracleDigests)
    ? provenanceInfo.missingOracleDigests
    : [];
  if (stimulusInfo?.oracle) {
    const gating = deriveGating(stimulusInfo.oracle, true);
    const derivedStatus = oStatus || (
      isValidFullSha256(stimulusInfo.oracle.reference_rtl_sha256)
      && isValidFullSha256(stimulusInfo.oracle.dut_rtl_sha256)
      && isValidFullSha256(stimulusInfo.oracle.config_sha256)
        ? 'verified_local_files'
        : 'incomplete_local_files'
    );
    return {
      ...stimulusInfo.oracle,
      ...gating,
      provenance_status: derivedStatus,
      missing_required_digests: missingOracle,
      label: 'Differential golden RTL (unmodified examples/picorv32/src/picorv32.v)',
    };
  }
  const probeGating = deriveGating(probeRecord?.qualifiers, true);
  return {
    type: 'differential_golden_rtl',
    label: probeRecord
      ? 'Live RV32I probe vs unmodified PicoRV32 golden RTL (examples/picorv32/tb/picorv32_tb.v)'
      : 'Differential golden RTL (unmodified examples/picorv32/src/picorv32.v)',
    provenance_status: oStatus || (probeRecord ? 'live_probe_runner' : 'unavailable_static_host'),
    missing_required_digests: missingOracle,
    reference_rtl: 'examples/picorv32/src/picorv32.v',
    reference_rtl_sha256: null,
    dut_rtl: activeCase?.id ? `examples/picorv32/cases/${activeCase.id.replace(/^picorv32-/, '')}/project.v` : null,
    dut_rtl_sha256: null,
    config_path: 'configs/picorv32.json',
    config_sha256: null,
    probe_tb_path: 'examples/picorv32/tb/picorv32_tb.v',
    probe_tb_sha256: null,
    ...probeGating,
    sample_phase: 'pre-posedge (1 ps before next rising clock edge; UI edge timestamp marks edge start)',
    spec_clause_linked: false,
  };
}

export function buildInvestigationPacket({
  store,
  observation = null,
  includeInternalPath = true,
  windowRange = null,
  displayMode = 'wave',
  showEdgeContext = false,
  stimulusInfo = null,
  stimulusStatus = 'idle',
  provenanceStatus = null,
  namedQueries = [],
  investigatorNotes = null,
  embedBaseExport = false,
  actingRole = null,
  actingActor = null,
  workflowProvenance = null,
}) {
  const activeCase = store.activeCase;
  if (!activeCase) throw new Error('No active case loaded.');
  if (store.sessionTainted) {
    throw new Error(`SESSION_TAINTED: Cannot export verified investigation packet after direct graph modification (${store.sessionTaintReason || 'graph modified'}). Reload the page to restore immutable evidence.`);
  }

  const obs = observation || (store.sel != null ? store.failByN.get(store.sel) : null);
  const probeRecord = obs ? store.generatedTests.get(obs.test) : null;
  const prov = provenanceStatus && typeof provenanceStatus === 'object'
    ? provenanceStatus
    : evaluateProvenanceStatus({
        activeCase,
        obs,
        probeRecord,
        stimulusInfo,
        stimulusStatus,
        isLocalHost: Boolean(store.agent?.local),
      });
  const oracle = buildOracleMetadata(activeCase, stimulusInfo, probeRecord, prov);
  const scopeKey = evidenceScopeKey(activeCase, store.exportSha256, obs, probeRecord);
  const notes = investigatorNotes || store.getHandoffNotes?.(scopeKey) || store.dvHandoff || {};
  // Derive waveform window strictly from the filed observation: NEVER inherit a different active observation's window!
  const win = windowRange
    || (obs && obs.n === store.sel ? store.waveWindow : null)
    || (obs ? { start: Math.max(1, obs.edge - 2), end: obs.edge + 1 } : null);

  const resolvedRole = String(actingRole || notes.role || 'DV').trim().toUpperCase();
  const includeInternal = includeInternalPath && resolvedRole === 'RTL' && store.agent?.workflowRole !== 'DV';
  const hasInternalPath = Boolean(
    includeInternal
    && obs
    && obs.n === store.sel
    && store.pathSource !== 'omitted_by_handoff'
    && Array.isArray(store.path)
    && store.path.length > 1
  );
  const activePath = hasInternalPath
    ? store.path.map(e => {
        const cls = classifyEventDelta(e);
        return {
          event_n: e.n,
          signal: e.signal,
          edge: e.edge,
          time_ns: e.time_ns ?? null,
          line: e.line ?? null,
          code: e.line != null ? strip(store.textMap.get(e.line) || '') : null,
          kind: e.kind,
          value: e.value ?? null,
          pre_value: e.pre_value ?? null,
          ref_value: e.kind === 'pin_mismatch' ? (e.expected_value ?? e.ref_value ?? null) : (e.ref_value ?? null),
          bit_mask: e.bit_mask ?? null,
          delta_class: cls.kind,
          delta_label: cls.label,
          via_kind: e.via_kind ?? null,
          via_line: e.via_line ?? null,
          edge_uid: e.edge_uid ?? null,
          parent_n: e.parent ?? null,
        };
      })
    : [];

  const trace = includeInternal && obs && store.pathSource !== 'omitted_by_handoff'
    ? store.peekInputTrace?.(obs.n)
    : null;
  const endpoint = trace?.originEv;
  const traceEndpoint = endpoint ? {
    event_n: endpoint.n,
    signal: endpoint.signal,
    edge: endpoint.edge,
    kind: endpoint.kind,
    line: endpoint.line ?? null,
    value: endpoint.value ?? null,
    ref_value: endpoint.ref_value ?? null,
    delta: endpoint.delta ?? null,
    verdict: trace.verdict,
    reference_mode: trace.referenceMode,
    ...(trace.audited_guard_receipt ? { audited_guard_receipt: trace.audited_guard_receipt } : {}),
    direct_parents: trace.inputs.map(input => ({
      source_event_n: endpoint.n,
      target_event_n: input.event,
      signal: input.signal,
      edge: input.edge,
      role: input.relation,
      guard: input.guard ?? null,
      line: input.line ?? null,
      value: input.value ?? null,
      ref_value: input.ref_value ?? null,
      delta: input.delta ?? null,
    })),
  } : null;

  const focusEv = (hasInternalPath && store.focus != null)
    ? store.byN.get(store.focus) || null
    : null;

  const mods = store.modsRef?.current;
  const suiteMatchesPacket = store.generatedTests.size === 0 || (store.generatedTests.size === 1 && Boolean(probeRecord));
  const defaultNamedQueries = [];
  if (mods?.Q?.testcaseSummary) {
    defaultNamedQueries.push({
      name: 'Per-testcase pass/fail summary',
      query_key: 'testcaseSummary',
      cypher: mods.Q.testcaseSummary,
      params: {},
      row_count: suiteMatchesPacket ? store.testSummary.length : null,
      result_sha256: suiteMatchesPacket ? computeNamedQueryDigest('testcaseSummary', store.testSummary) : null,
    });
  }
  if (includeInternal && obs && mods?.Q?.chain) {
    const chainRowsForObs = obs.n === store.sel
      ? store.chain
      : (store.peekObsChain ? store.peekObsChain(obs.n) : null);
    defaultNamedQueries.push({
      name: `Causal chain for ${obs.id}`,
      query_key: 'chain',
      cypher: mods.Q.chain,
      params: { n: obs.n, obs_id: obs.id },
      row_count: Array.isArray(chainRowsForObs) ? chainRowsForObs.length : null,
      result_sha256: Array.isArray(chainRowsForObs) ? computeNamedQueryDigest('chain', chainRowsForObs) : null,
    });
  }
  if (includeInternal && mods?.Q?.sharedWriteBreakdown) {
    defaultNamedQueries.push({
      name: 'Shared RTL write sites across failing checks',
      query_key: 'sharedWriteBreakdown',
      cypher: mods.Q.sharedWriteBreakdown,
      params: {},
      row_count: suiteMatchesPacket ? (store.sharedWritesRowCount ?? null) : null,
      result_sha256: suiteMatchesPacket ? (store.sharedWritesDigest ?? null) : null,
    });
  }

  const allNamedQueries = [...defaultNamedQueries, ...(includeInternal ? namedQueries || [] : [])];

  const scopedJudgments = (includeInternal ? store.ruledBranches || [] : []).map(j => ({
    obs_id: j.obsId,
    event_n: j.eventN,
    effect_event_n: j.effectEventN ?? null,
    effect_signal: j.effectSignal ?? null,
    effect_edge: j.effectEdge ?? null,
    edge: j.edge,
    signal: j.signal,
    line: j.line ?? null,
    via_kind: j.viaKind ?? null,
    via_line: j.viaLine ?? null,
    edge_uid: j.edgeUid ?? null,
    actual: j.actual ?? null,
    ref_value: j.refValue ?? null,
    bit_mask: j.bitMask ?? null,
    delta_class: j.deltaClass ?? null,
    verdict: j.verdict || 'matched_reference_ruled_out',
    scope: j.scope || `Observation ${j.obsId}`,
    reason: j.reason || 'Matched reference at this sample',
  }));

  const shortCase = activeCase.id.replace(/^picorv32-/, '');
  const localReplayIncomplete = Boolean(
    !probeRecord
    && !activeCase.custom
    && stimulusStatus === 'ready'
    && prov.reproductionStatus === 'incomplete_local_files'
  );
  const probeAsmInputPath = probeRecord
    ? (store.agent?.local ? `workspace/probes/${activeCase.id}/${probeRecord.name}.s` : `${probeRecord.name}.s`)
    : null;
  const replayCmd = probeRecord
    ? `python3 pipeline/run_testcase.py --case ${activeCase.id} --name ${probeRecord.name} --asm-file ${probeAsmInputPath}`
    : (localReplayIncomplete
        ? null
        : (stimulusInfo?.stimulus?.replay_command || (!activeCase.custom && obs
            ? `cd examples/picorv32/cases/${shortCase}/${obs.test} && yosys -q -s run.ys`
            : 'Re-open matching .rl store via: python3 agent/server.py --store <path-to-store.rl>')));

  const rawBaseText = store.baseExportTextRef?.current || store.baseExportText || null;
  const isCustomOrigin = Boolean(activeCase.custom || store.agent?.customStore);
  const embeddedActive = Boolean(includeInternal && embedBaseExport && rawBaseText);

  const resolvedActor = String(actingActor || notes.actor || '').trim() || null;

  const packet = {
    schema_version: HANDOFF_SCHEMA_VERSION,
    query_contract_version: HANDOFF_QUERY_CONTRACT_VERSION,
    created_at: new Date().toISOString(),
    artifact: {
      case_id: activeCase.id,
      case_name: activeCase.name,
      design: store.meta?.design || activeCase.design || activeCase.id,
      top: store.meta?.top || 'top',
      export_sha256: store.exportSha256 || '',
      export_sha256_short: (store.exportSha256 || '').slice(0, 12),
      dut_rtl_sha256: activeCase.dut_rtl_sha256 || oracle.dut_rtl_sha256 || null,
      base_origin: isCustomOrigin ? 'custom_store' : 'archived_bundled',
      base_export_transport: embeddedActive ? 'embedded_utf8_raw_json' : 'hosted_reference',
      is_custom_store: isCustomOrigin,
      run_identity: probeRecord ? probeRecord.runId : `archived:${activeCase.id}:${(store.exportSha256 || '').slice(0, 12)}`,
      base_export_encoding: embeddedActive ? 'utf8_raw_json' : null,
      base_export_raw_json: embeddedActive ? rawBaseText : null,
      base_export_embedded: null,
    },
    oracle,
    reproduction: {
      mode: probeRecord ? 'live_rv32i_probe' : 'archived_frozen_pins',
      provenance_status: prov.reproductionStatus,
      missing_required_digests: [...prov.missingOracleDigests, ...prov.missingStimulusDigests],
      test: obs?.test || null,
      stimulus_hashes: probeRecord
        ? { asm_sha256: probeRecord.asmSha256 || null, run_digest: probeRecord.runDigest || null }
        : {
            pins_fst_sha256: stimulusInfo?.stimulus?.pins_fst_sha256 || null,
            run_ys_sha256: stimulusInfo?.stimulus?.run_ys_sha256 || null,
            hex_sha256: stimulusInfo?.stimulus?.hex_sha256 || null,
          },
      replay_command: replayCmd,
      required_inputs: probeRecord
        ? ['examples/picorv32/src/picorv32.v', `examples/picorv32/cases/${shortCase}/project.v`, 'examples/picorv32/tb/picorv32_tb.v', 'configs/picorv32.json', probeAsmInputPath]
        : (!activeCase.custom && obs
            ? ['examples/picorv32/src/picorv32.v', `examples/picorv32/cases/${shortCase}/project.v`, `examples/picorv32/cases/${shortCase}/${obs.test}/pins.fst`, `examples/picorv32/cases/${shortCase}/${obs.test}/run.ys`]
            : ['Compatible neutral web export JSON or source .rl store matching export_sha256']),
    },
    immutable_evidence: {
      suite_summary: suiteMatchesPacket ? {
        total_programs: store.testSummary.length,
        failing_programs: store.testSummary.filter(t => t.fail_obs > 0).length,
        total_checks: store.meta?.total_obs ?? 0,
        failing_checks: store.meta?.fail_obs ?? 0,
        passing_checks: store.meta?.pass_obs ?? 0,
      } : null,
      observation: obs ? {
        obs_id: obs.id,
        obs_n: obs.n,
        test: obs.test,
        subcase: obs.subcase ?? null,
        out: obs.out,
        edge: obs.edge,
        end_edge: obs.end_edge ?? null,
        rel_edge: obs.rel_edge ?? null,
        time_ns: obs.time_ns ?? null,
        sample_phase: formatSamplePhase(obs.time_ns),
        actual: obs.actual,
        expected: obs.expected,
        diff_mask: obs.diff_mask ?? null,
      } : null,
      path_supplied_by_sender: hasInternalPath,
      ...(includeInternal ? {
        active_path: activePath,
        trace_endpoint: traceEndpoint,
        ...(focusEv ? { selected_focus: { event_n: focusEv.n, signal: focusEv.signal, edge: focusEv.edge } } : {}),
      } : {}),
      focus_event_n: focusEv?.n ?? null,
      focus_line: focusEv?.line ?? null,
      window: win ? { start_edge: win.start, end_edge: win.end } : null,
      display_mode: displayMode,
      show_edge_context: Boolean(showEdgeContext),
      named_queries: allNamedQueries,
    },
    generated_probe: probeRecord ? {
      run_id: probeRecord.runId,
      run_digest: probeRecord.runDigest,
      asm_sha256: probeRecord.asmSha256,
      name: probeRecord.name,
      description: probeRecord.description,
      asm: probeRecord.asm,
      qualifiers: probeRecord.qualifiers,
      summary: probeRecord.summary,
      ...(includeInternal ? { delta: probeRecord.delta } : {}),
    } : null,
    workflow_provenance: trimWorkflowProvenance(workflowProvenance, includeInternal),
    investigator_notes: {
      role: resolvedRole,
      actor: resolvedActor,
      scope_key: scopeKey,
      disposition: notes.disposition || 'needs_rtl_review',
      checks_performed: Array.isArray(notes.checksPerformed) ? notes.checksPerformed : [],
      remaining_assumptions: Array.isArray(notes.remainingAssumptions) ? notes.remainingAssumptions : [],
      hypothesis: String(notes.hypothesis || '').trim(),
      question_for_rtl: String(notes.questionForRtl || '').trim(),
      scoped_judgments: scopedJudgments,
    },
  };
  return packet;
}

export function buildHandoffUrl(packet, baseHref = window.location.href) {
  const url = new URL(baseHref);
  // Reset previous query params cleanly
  url.search = '';
  url.hash = '';
  const p = url.searchParams;
  p.set('app', '1');
  p.set('handoff', '1');
  p.set('view', 'debug');
  p.set('case', packet.artifact.case_id);
  if (packet.artifact.export_sha256) p.set('sha', packet.artifact.export_sha256);
  const obs = packet.immutable_evidence.observation;
  if (obs?.obs_id) p.set('obsId', obs.obs_id);
  if (packet.immutable_evidence.focus_event_n != null) {
    p.set('focus', String(packet.immutable_evidence.focus_event_n));
  }
  if (packet.immutable_evidence.active_path?.length > 1) {
    // Store target event + ordered path event IDs so exact relationship path is validated & restored
    p.set('path', packet.immutable_evidence.active_path.map(x => x.event_n).join(','));
  }
  const w = packet.immutable_evidence.window;
  if (w && w.start_edge != null && w.end_edge != null) {
    p.set('win', `${w.start_edge}:${w.end_edge}`);
  }
  if (packet.immutable_evidence.display_mode) {
    p.set('mode', packet.immutable_evidence.display_mode);
  }
  if (packet.immutable_evidence.show_edge_context) {
    p.set('ctx', '1');
  }
  const j = packet.investigator_notes?.scoped_judgments || [];
  if (j.length) {
    p.set('judgments', b64urlEncode(j));
  }
  const compactNote = {
    d: packet.investigator_notes?.disposition || 'needs_rtl_review',
    h: packet.investigator_notes?.hypothesis || '',
    q: packet.investigator_notes?.question_for_rtl || '',
    c: packet.investigator_notes?.checks_performed || [],
    a: packet.investigator_notes?.remaining_assumptions || [],
  };
  if (compactNote.h || compactNote.q || compactNote.d !== 'needs_rtl_review' || compactNote.c.length || compactNote.a.length) {
    p.set('note', b64urlEncode(compactNote));
  }
  return url.toString();
}

export function describeHandoffTrace(evidence) {
  const endpoint = evidence.trace_endpoint;
  if (!endpoint) return [];
  const focus = evidence.selected_focus;
  const describe = event => `event #${event.event_n} (${event.signal}@E${event.edge})`;
  return [
    ...(focus ? [`Selected focus: ${describe(focus)}`] : []),
    `Trace endpoint: ${describe(endpoint)}`,
    ...(focus && focus.event_n !== endpoint.event_n ? ['The selected focus differs from the trace endpoint.'] : []),
  ];
}

export function formatHandoffMarkdown(packet, shareUrl = null) {
  const a = packet.artifact || {};
  const ev = packet.immutable_evidence || {};
  const obs = ev.observation;
  const o = packet.oracle || {};
  const r = packet.reproduction || {};
  const n = packet.investigator_notes || {};
  const lines = [];

  lines.push(`# RTL Causal Investigation Report — ${obs ? obs.obs_id : a.case_id}`);
  lines.push('');
  lines.push(`> Schema: \`${packet.schema_version}\` · Generated: ${packet.created_at}`);
  if (shareUrl && !packet.generated_probe) {
    lines.push(`> Direct link (requires matching host artifact): ${shareUrl}`);
  } else if (packet.generated_probe) {
    lines.push('> Note: Contains a live RV32I probe run — import the companion Investigation JSON packet to restore offline.');
  }
  lines.push('');

  lines.push('## 1. Recorded Simulation Facts (Immutable)');
  lines.push('');
  lines.push(`- **Case / Design**: \`${a.case_id}\` (${a.case_name}) · \`${a.design}\` (top: \`${a.top}\`)`);
  lines.push(`- **Neutral Export SHA-256**: \`${a.export_sha256 || 'unavailable'}\``);
  lines.push(`- **Run Identity**: \`${a.run_identity}\``);
  if (ev.suite_summary) {
    const s = ev.suite_summary;
    lines.push(`- **Suite Summary**: ${s.failing_programs} of ${s.total_programs} programs failed; ${fmt(s.failing_checks)} of ${fmt(s.total_checks)} recorded checks mismatched (${fmt(s.passing_checks)} matched).`);
  }
  if (obs) {
    lines.push(`- **Selected Observation**: \`${obs.obs_id}\` — pin \`${obs.out}\` actual \`${hexv(obs.actual)}\` vs expected \`${hexv(obs.expected)}\` (diff mask \`${hexv(obs.diff_mask)}\`)`);
    lines.push(`- **Timing & Phase**: Edge ${obs.edge} (${obs.sample_phase})`);
  }
  if (ev.window) {
    lines.push(`- **Waveform Window**: E${ev.window.start_edge}–E${ev.window.end_edge} (mode: \`${ev.display_mode}\`, edge context: ${ev.show_edge_context ? 'on' : 'off'})`);
  }
  lines.push('');
  lines.push('### Oracle & Reproduction');
  lines.push(`- **Oracle Policy**: ${o.label || o.type}`);
  if (o.valid_gated?.length) {
    lines.push(`- **Gating**: \`${o.valid_gated.join(', ')}\` gated by reference \`${o.valid_signal || 'mem_valid'}\``);
  }
  lines.push(`- **Sampling Phase**: ${o.sample_phase || 'pre-posedge'}`);
  if (o.reference_rtl) lines.push(`- **Reference RTL**: \`${o.reference_rtl}\`${o.reference_rtl_sha256 ? ` (SHA-256 \`${o.reference_rtl_sha256.slice(0, 16)}…\`)` : ''}`);
  if (o.dut_rtl) lines.push(`- **DUT RTL**: \`${o.dut_rtl}\`${o.dut_rtl_sha256 ? ` (SHA-256 \`${o.dut_rtl_sha256.slice(0, 16)}…\`)` : ''}`);
  lines.push(`- **Reproduction Mode**: \`${r.mode}\` (provenance: \`${r.provenance_status || 'unknown'}\`)`);
  lines.push(`- **Replay Command**: ${r.replay_command ? `\`${r.replay_command}\`` : `Unavailable (missing required file digest(s): ${(r.missing_required_digests || []).join(', ') || 'unknown'})`}`);
  lines.push('');

  if (ev.active_path?.length) {
    lines.push('### Recorded Causal Path (Chronological: Earliest → Symptom)');
    lines.push('');
    const chrono = [...ev.active_path].reverse();
    for (const step of chrono) {
      const loc = step.line != null ? `L${step.line} (\`${step.code || ''}\`)` : step.kind;
      lines.push(`- **E${step.edge}** \`${step.signal}\`: actual \`${bare(step.value)}\` vs ref \`${bare(step.ref_value)}\` · ${step.delta_label} · ${loc}`);
    }
    lines.push('');
  } else {
    lines.push('### Recorded Causal Path');
    const signer = `${n.role || 'Investigator'}${n.actor ? ` (\`${n.actor}\`)` : ''}`;
    lines.push(ev.trace_endpoint ? '- No selected internal path accompanies the trace endpoint.'
      : `- ${signer} omitted internal causal evidence.`);
    lines.push('');
  }

  if (ev.trace_endpoint) {
    const endpoint = ev.trace_endpoint;
    lines.push('### Trace Endpoint and All Recorded Direct Parents');
    lines.push('');
    for (const label of describeHandoffTrace(ev)) lines.push(`- ${label}`);
    lines.push(`- **Endpoint classification**: \`${endpoint.verdict}\` · reference mode \`${endpoint.reference_mode}\``);
    if (endpoint.audited_guard_receipt) {
      const audit = endpoint.audited_guard_receipt;
      lines.push(`- **Audited supplemental guard** — ${formatAuditedGuard(audit)}`);
      lines.push(`  - **Recorded inputs** — ${audit.recorded_inputs.map(input => `${input.signal}@E${input.edge} ${input.relation}${input.guard != null ? ` L${input.guard}` : ''} DUT ${hexv(input.value)} / ref ${hexv(input.ref_value)} (${input.delta})`).join(', ')}`);
      lines.push(`  - **Paired traces** — DUT \`${audit.paired_vcd.dut.path}\` and golden \`${audit.paired_vcd.reference.path}\`. Pre-edge ${audit.pre_edge_sample_ps} ps, post-edge ${audit.post_edge_sample_ps} ps.`);
    }
    lines.push('- These are the endpoint’s direct edges from the observation trace, including edges outside the selected path.');
    for (const parent of endpoint.direct_parents) {
      const guard = parent.guard != null ? `, L${parent.guard}` : '';
      lines.push(`  - ${parent.source_event_n} -> ${parent.target_event_n} ${parent.role} (${parent.signal}@${parent.edge}${guard}): value \`${hexv(parent.value)}\`, reference \`${hexv(parent.ref_value)}\`, delta \`${parent.delta ?? 'unrecorded'}\``);
    }
    lines.push('');
  }

  if (packet.generated_probe) {
    const gp = packet.generated_probe;
    lines.push('### Generated Probe Stimulus');
    lines.push(`- **Probe**: \`${gp.name}\` (\`${gp.run_id}\`) · ${gp.summary?.total_obs ?? 0} checks (${gp.summary?.fail_obs ?? 0} mismatched, ${gp.summary?.pass_obs ?? 0} matched)`);
    lines.push(`- **Qualifications**: Live runner emits word-level internal deltas without bit masks and primary-parent edges only; edge numbers differ from frozen-pin archived runs.`);
    lines.push('```asm');
    lines.push(gp.asm || '');
    lines.push('```');
    lines.push('');
  }

  if (ev.named_queries?.length) {
    lines.push('### Bound Relate Cypher Queries');
    for (const q of ev.named_queries) {
      lines.push(`- **${q.name}** (params: \`${JSON.stringify(q.params || {})}\`, rows: ${q.row_count ?? 're-run on load'})`);
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('## 2. Investigator Notes & Hypotheses (Editable — Separate from Recorded Facts)');
  lines.push('');
  lines.push(`- **Acting Investigator**: \`${n.actor || 'unspecified'}\` (\`${n.role || 'DV'}\`)`);
  if (packet.workflow_provenance?.filed_by) {
    const fb = packet.workflow_provenance.filed_by;
    lines.push(`- **Bug Filed By**: \`${fb.actor}\` (\`${fb.role}\`) on \`${packet.workflow_provenance.bug_id}\` (\`${packet.workflow_provenance.status}\`)`);
  }
  if (packet.workflow_provenance?.verdicts?.length) {
    for (const v of packet.workflow_provenance.verdicts) {
      const sender = packet.workflow_provenance.provenance_origin === 'sender_declared';
      const provenance = sender ? 'Sender-declared verdict' : 'Recorded verdict';
      lines.push(`- **${provenance} (\`${v.id}\`)**: \`${v.kind}\` by \`${v.actor}\` (\`${v.role}\`)${v.summary ? ` — ${v.summary}` : ''}`);
      if (v.claim_receipt) {
        const receipt = v.claim_receipt;
        const bind = receipt.bindings || {};
        const citation = sender ? 'Sender-declared claim receipt' : 'Local workspace claim receipt';
        lines.push(`  - **${citation}**: \`${receipt.status}\` / \`${receipt.reason}\` · query_id \`${receipt.query_id}\` · input_source \`${receipt.input_source}\`${receipt.model ? ` · model \`${receipt.model}\`` : ''}${receipt.scope ? ` · scope \`${receipt.scope.kind}\` (store SHA-256 \`${receipt.scope.store_sha256}\`)` : ''}`);
        lines.push(`  - **Bindings**: Bug \`${bind.bug_id}\` · Verdict \`${bind.verdict_id}\` · Run \`${bind.run_id}\` · Revision \`${bind.revision_id}\` (SHA \`${bind.revision_sha}\`) · Obs \`${bind.obs_id}\``);
        lines.push(`  - **Original claim**: \`${JSON.stringify(receipt.claim)}\``);
        lines.push(`  - **Receipt evidence_rows**: \`${JSON.stringify(receipt.evidence_rows)}\``);
      }
      if (v.local_recheck) {
        const check = v.local_recheck;
        lines.push(`  - **Receiver local re-check**: \`${check.status}\` / \`${check.reason}\` · obs \`${check.obs_id ?? 'unknown'}\` · event \`#${check.event_n ?? '?'}\`${check.obs_id && obs?.obs_id && check.obs_id !== obs.obs_id ? ' (different observation from current view)' : ''} · query_id \`${check.query_id}\` · checked_by \`${check.checked_by}\``);
        lines.push(`  - **Receiver evidence_rows**: \`${JSON.stringify(check.evidence_rows)}\``);
      }
    }
  }
  lines.push(`- **Disposition**: \`${n.disposition || 'needs_rtl_review'}\``);
  if (n.question_for_rtl) lines.push(`- **Question for Next Owner**: ${n.question_for_rtl}`);
  if (n.hypothesis) lines.push(`- **Working Hypothesis (Unverified)**: ${n.hypothesis}`);
  if (n.checks_performed?.length) {
    lines.push('- **Checks Performed**:');
    for (const c of n.checks_performed) lines.push(`  - ${c}`);
  }
  if (n.remaining_assumptions?.length) {
    lines.push('- **Remaining Assumptions**:');
    for (const aItem of n.remaining_assumptions) lines.push(`  - ${aItem}`);
  }
  if (n.scoped_judgments?.length) {
    lines.push('- **Scoped Alternative / Guard Judgments**:');
    for (const j of n.scoped_judgments) {
      lines.push(`  - [Scoped to \`${j.obs_id}\`] **${j.signal} @ E${j.edge}${j.line != null ? ` (L${j.line})` : ''}**: actual \`${hexv(j.actual)}\`, ref \`${hexv(j.ref_value)}\` · verdict \`${j.verdict}\` · reason: ${j.reason}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
