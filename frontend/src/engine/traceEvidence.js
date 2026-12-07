import audited from '../../../agent/audited_guard_receipts.json' with { type: 'json' };

export function auditedGuardReceipt(event, inputs, source, context = null) {
  if (!source || !context || ['case_id', 'export_sha256', 'obs_id'].some(key => context[key] !== audited[key])) return null;
  if (event?.n !== audited.event_n || Object.entries(audited.event).some(([key, value]) => event?.[key] !== value)) return null;
  if (Object.entries(audited.source_lines).some(([line, text]) => (source.get(Number(line)) || '').trim() !== text)) return null;
  if (inputs.length !== audited.recorded_inputs.length || audited.recorded_inputs.some(expected =>
    !inputs.some(row => Object.entries(expected).every(([key, value]) => (row[key] ?? null) === value)))) return null;
  return audited;
}

export function traceArchiveContext(state, obs) {
  const activeCase = state.cases[state.ci];
  if (!obs || !activeCase || activeCase.custom || activeCase.embedded
      || state.sessionTainted || state.generatedTests?.has(obs.test)) return null;
  return { case_id: activeCase.id, export_sha256: state.exportSha256, obs_id: obs.id };
}

function completeStatement(event, inputs, source, context) {
  return Boolean(inputs.length && inputs.every(input => input.delta === 'same')
    && auditedGuardReceipt(event, inputs, source, context));
}

export function classifyTraceEndpoint(event, inputs, source, context = null) {
  if (event?.uncertainty?.length) return 'uncertain_dependency';
  if (event?.kind === 'hold') return 'recorded_hold_dependency';
  if (event?.kind === 'pin_mismatch' && event.line != null) return 'structural_pin_driver';
  if (event?.delta !== 'different') return 'unverified_dependency_boundary';
  if (['assign', 'mem_write'].includes(event.kind) && event.line != null
      && completeStatement(event, inputs, source, context)) {
    return 'reference_divergence_candidate';
  }
  return 'divergent_dependency';
}

export function replayInputTrace(queries, read, lookup, obsN, source, context = null) {
  let event = read('Find the output event', queries.rootEvent, obsN)[0]?.root;
  const evIds = [];
  const seen = new Set();
  while (event != null && evIds.length < 40 && !seen.has(event)) {
    evIds.push(event);
    seen.add(event);
    event = read('Follow an equal-valued data input', queries.traceValueStep, event)[0]?.event;
  }
  const originEv = lookup.get(evIds.at(-1)) || null;
  const inputs = originEv ? read('Read the inputs to the write', queries.writeInputs, originEv.n) : [];
  const dataInputs = inputs.filter(i => i.relation === 'data');
  const ctrlInputs = inputs.filter(i => i.relation === 'control');
  const singleEvent = evIds.length === 1;
  const rejectedSameInputs = dataInputs.filter(i => originEv && i.value === originEv.value && i.delta === 'same');
  const root = lookup.get(evIds[0]);
  const structuralPinDriver = root?.kind === 'pin_mismatch' && root.line != null ? root : null;
  const steps = evIds.map(n => lookup.get(n));
  const uncertainty = [...new Set(steps.flatMap(e => e?.uncertainty ?? []))].sort();
  const input_ports = [...new Set(steps.flatMap(e => e?.input_ports ?? []))].sort();
  const verdict = uncertainty.length ? 'uncertain_dependency' : classifyTraceEndpoint(originEv, inputs, source, context);
  const note = uncertainty.length ? formatTraceUncertainty(uncertainty) : null;
  const referenceMode = [...evIds.slice(1).map(n => lookup.get(n)), ...inputs].some(
    e => e?.ref_value != null || ['same', 'different'].includes(e?.delta),
  ) ? 'internal_reference' : 'no_internal_reference';
  const direct = [...dataInputs, ...ctrlInputs].filter(i => i.delta !== 'same');
  const latestEdge = direct.length ? Math.max(...direct.map(i => i.edge)) : -Infinity;
  const latest = direct.filter(i => i.edge === latestEdge);
  const latestCause = singleEvent && verdict === 'divergent_dependency' && !rejectedSameInputs.length && latest.length === 1 ? latest[0] : null;
  const audited_guard_receipt = verdict === 'reference_divergence_candidate'
    ? auditedGuardReceipt(originEv, inputs, source, context) : null;
  return { audited_guard_receipt, evIds, originEv, inputs, dataInputs, ctrlInputs, rejectedSameInputs,
    singleEvent, latestCause, verdict, structuralPinDriver, referenceMode, uncertainty, input_ports, note };
}

export function formatTraceUncertainty(uncertainty) {
  const decisions = uncertainty.map(entry => entry.replaceAll('_', ' ').replace('@', ' at '));
  return `The recorded path passes ${decisions.join(', ')}. The graph keeps candidates and names no single source.`;
}

export function formatAuditedGuard(receipt) {
  const guard = receipt.supplemental_guard;
  return `Paired VCD replay, ${receipt.edge_time_ps} ps · L${guard.line} ${guard.branch} branch · pre-edge ${guard.signal} DUT ${guard.value} / ref ${guard.ref_value}. ${receipt.scope_note || ''}`.trimEnd();
}
