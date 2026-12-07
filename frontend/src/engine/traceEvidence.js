// Statement-local completeness check mirrored by agent/trace_evidence.py.
function operands(expression) {
  const expr = expression.replace(/"(?:\\.|[^"\\])*"/g, '0')
    .replace(/\b[0-9][0-9_]*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ?_]+|'[01xXzZ]/g, '0');
  if (!/^[\w\s+*/%<>=!&|^~?:.,()\[\]{}-]+$/.test(expr)
      || /\b[A-Za-z_][A-Za-z_0-9]*\s*\(/.test(expr) || !/[\w)\]}]\s*$/.test(expr)) return null;
  const stack = [];
  const closers = { ')': '(', ']': '[', '}': '{' };
  for (const char of expr) {
    if ('([{'.includes(char)) stack.push(char);
    else if (char in closers && stack.pop() !== closers[char]) return null;
  }
  if (stack.length) return null;
  return (expr.match(/\b[A-Za-z_][A-Za-z_0-9]*\b/g) || [])
    .filter(name => !/^[A-Z_][A-Z_0-9]*$/.test(name));
}

function sourceLine(text) {
  return (text || '').split('//', 1)[0].replace(/\/\*.*?\*\//g, '').trimEnd();
}

function controlContext(line, source) {
  const statement = sourceLine(source.get(line));
  let indent = statement.length - statement.trimStart().length;
  let caseArm = false;
  for (let number = line - 1; number > 0; number--) {
    const text = sourceLine(source.get(number));
    const trimmed = text.trimStart();
    if (!trimmed || trimmed.startsWith('(*')) continue;
    const depth = text.length - trimmed.length;
    if (depth >= indent) continue;
    const guard = /^(if|case|casez|casex)\s*\((.+)\)\s*(?:begin)?$/.exec(trimmed);
    if (guard && (!caseArm || guard[1].startsWith('case'))) {
      const names = operands(guard[2]);
      return names ? { guard: number, names } : null;
    }
    if (/^\w+\s*:\s*begin$/.test(trimmed)) {
      indent = depth;
      caseArm = true;
      continue;
    }
    if (!caseArm && /^always\s*@/.test(trimmed)) return { guard: null, names: [] };
    return null;
  }
  return null;
}

function completeStatement(event, inputs, source) {
  if (!source || !inputs.length || inputs.some(input => input.delta !== 'same')) return false;
  const statement = sourceLine(source.get(event.line)).trim();
  const assignment = /^([A-Za-z_][A-Za-z_0-9]*)\s*(?:<=|=(?!=))\s*(.+);$/.exec(statement);
  if (!assignment || assignment[1] !== event.signal) return false;
  const names = operands(assignment[2]);
  const data = new Set(inputs.filter(input => input.relation === 'data').map(input => input.signal));
  if (!names?.length || names.some(name => !data.has(name))) return false;
  const context = controlContext(event.line, source);
  if (!context) return false;
  if (context.guard === null) return true;
  const controls = new Set(inputs.filter(input => input.relation === 'control' && input.guard === context.guard)
    .map(input => input.signal));
  return controls.size > 0 && context.names.every(name => controls.has(name));
}

export function classifyTraceEndpoint(event, inputs, source) {
  if (event?.kind === 'hold') return 'recorded_hold_dependency';
  if (event?.kind === 'pin_mismatch' && event.line != null) return 'structural_pin_driver';
  if (event?.delta !== 'different') return 'unverified_dependency_boundary';
  if (['assign', 'mem_write'].includes(event.kind) && event.line != null
      && completeStatement(event, inputs, source)) {
    return 'reference_divergence_candidate';
  }
  return 'divergent_dependency';
}

export function replayInputTrace(queries, read, lookup, obsN, source) {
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
  const verdict = classifyTraceEndpoint(originEv, inputs, source);
  const referenceMode = [...evIds.slice(1).map(n => lookup.get(n)), ...inputs].some(
    e => e?.ref_value != null || ['same', 'different'].includes(e?.delta),
  ) ? 'internal_reference' : 'no_internal_reference';
  const direct = [...dataInputs, ...ctrlInputs].filter(i => i.delta !== 'same');
  const latestEdge = direct.length ? Math.max(...direct.map(i => i.edge)) : -Infinity;
  const latest = direct.filter(i => i.edge === latestEdge);
  const latestCause = singleEvent && verdict === 'divergent_dependency' && !rejectedSameInputs.length && latest.length === 1 ? latest[0] : null;
  return { evIds, originEv, inputs, dataInputs, ctrlInputs, rejectedSameInputs, singleEvent, latestCause, verdict, structuralPinDriver, referenceMode };
}
