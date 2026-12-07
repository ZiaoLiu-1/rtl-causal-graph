export function classifyTraceEndpoint(event, inputs) {
  if (event?.kind === 'hold') return 'recorded_hold_dependency';
  if (event?.kind === 'pin_mismatch' && event.line != null) return 'structural_pin_driver';
  if (event?.delta !== 'different') return 'unverified_dependency_boundary';
  if (['assign', 'mem_write'].includes(event.kind) && event.line != null
      && inputs.length && inputs.every(input => input.delta === 'same')) {
    return 'reference_divergence_candidate';
  }
  return 'divergent_dependency';
}

export function replayInputTrace(queries, read, lookup, obsN) {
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
  const verdict = classifyTraceEndpoint(originEv, inputs);
  const referenceMode = [...evIds.slice(1).map(n => lookup.get(n)), ...inputs].some(
    e => e?.ref_value != null || ['same', 'different'].includes(e?.delta),
  ) ? 'internal_reference' : 'no_internal_reference';
  const direct = [...dataInputs, ...ctrlInputs].filter(i => i.delta !== 'same');
  const latestEdge = direct.length ? Math.max(...direct.map(i => i.edge)) : -Infinity;
  const latest = direct.filter(i => i.edge === latestEdge);
  const latestCause = singleEvent && verdict === 'divergent_dependency' && !rejectedSameInputs.length && latest.length === 1 ? latest[0] : null;
  return { evIds, originEv, inputs, dataInputs, ctrlInputs, rejectedSameInputs, singleEvent, latestCause, verdict, structuralPinDriver, referenceMode };
}
