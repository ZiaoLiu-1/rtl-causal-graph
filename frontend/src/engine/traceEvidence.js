import audited from '../../../agent/audited_guard_receipts.json' with { type: 'json' };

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
  return [...new Set(expr.match(/\b[A-Za-z_][A-Za-z_0-9]*\b/g) || [])];
}

function sourceLine(text) {
  return (text || '').split('//', 1)[0].replace(/\/\*.*?\*\//g, '').trimEnd();
}

const IF = /^(?:(?:end\s+)?else\s+)?if\s*\((.+)\)\s*(?:begin)?$/;
const ELSE = /^(?:end\s+)?else\s*(?:begin)?$/;
const CASE = /^case(?:z|x)?\s*\((.+)\)$/;

function* sourceRows(line, source) {
  for (let number = line - 1; number > 0; number--) {
    const text = sourceLine(source.get(number));
    const trimmed = text.trimStart();
    if (trimmed && !trimmed.startsWith('(*')) {
      yield { number, depth: text.length - trimmed.length, text: trimmed };
    }
  }
}

function precedingConditions(line, depth, source) {
  const result = [];
  let allowEnd = !sourceLine(source.get(line)).trimStart().startsWith('end');
  for (const row of sourceRows(line, source)) {
    if (row.depth > depth) continue;
    if (row.depth === depth && row.text === 'end' && allowEnd) {
      allowEnd = false;
      continue;
    }
    const match = IF.exec(row.text);
    if (row.depth !== depth || !match) return null;
    const names = operands(match[1]);
    if (!names?.length) return null;
    result.push({ line: row.number, names, branch: 'else' });
    if (row.text.startsWith('if')) return result;
    allowEnd = !row.text.startsWith('end');
  }
  return null;
}

function armInputs(label, line, source) {
  if (label === 'default' || !/^[A-Za-z_][A-Za-z_0-9]*$/.test(label)) return [];
  const declaration = new RegExp('^(?:localparam|parameter)\\s+' + label
    + "\\s*=\\s*(?:\\d+|\\d+'[bBoOdDhH][0-9a-fA-F_]+)\\s*;$");
  for (const row of sourceRows(line, source)) {
    if (/^module\b/.test(row.text)) break;
    if (declaration.test(row.text)) return [];
  }
  return [label];
}

function controlContext(line, source) {
  const statement = sourceLine(source.get(line));
  let indent = statement.length - statement.trimStart().length;
  let caseArm = null;
  let previous = sourceRows(line, source).next().value?.number;
  let skipTo = line;
  const guards = [];
  for (const { number, depth, text } of sourceRows(line, source)) {
    if (number >= skipTo) continue;
    const aligned = previous === number && depth === indent;
    const unbracedElse = aligned && ELSE.test(text) && !text.endsWith('begin');
    if (aligned && !unbracedElse && /^(?:end\s+else|if|else|for|while|repeat|case\w*|begin)\b/.test(text)) return null;
    previous = undefined;
    if (depth >= indent && !unbracedElse) continue;
    const match = (caseArm ? CASE : IF).exec(text);
    if (match) {
      const names = operands(match[1]);
      if (!names?.length) return null;
      guards.push({ line: number, names: [...names, ...(caseArm || [])], branch: caseArm ? 'case' : 'if' });
      if (!caseArm && !text.startsWith('if')) {
        const earlier = precedingConditions(number, depth, source);
        if (!earlier) return null;
        guards.push(...earlier);
        skipTo = earlier.at(-1).line;
      } else {
        previous = sourceRows(number, source).next().value?.number;
      }
      caseArm = null;
      indent = depth;
      continue;
    }
    if (!caseArm && ELSE.test(text)) {
      const earlier = precedingConditions(number, depth, source);
      if (!earlier) return null;
      guards.push(...earlier);
      skipTo = earlier.at(-1).line;
      indent = depth;
      continue;
    }
    const arm = /^(\w+|[0-9][0-9_]*'[bBoOdDhH][0-9a-fA-FxXzZ?_]+)\s*:\s*begin$/.exec(text);
    if (!caseArm && arm) {
      indent = depth;
      caseArm = armInputs(arm[1], number, source);
      continue;
    }
    if (!caseArm && /^always\s*@\s*\(.+\)\s*(?:begin)?$/.test(text)) return guards;
    return null;
  }
  return null;
}

export function auditedGuardReceipt(event, inputs, source, context = null) {
  if (!source || !context || ['case_id', 'export_sha256', 'obs_id'].some(key => context[key] !== audited[key])) return null;
  if (Object.entries(audited.event).some(([key, value]) => event?.[key] !== value)) return null;
  if (Object.entries(audited.source_lines).some(([line, text]) => sourceLine(source.get(Number(line))).trim() !== text)) return null;
  if (inputs.length !== audited.recorded_inputs.length || audited.recorded_inputs.some(expected =>
    !inputs.some(row => Object.entries(expected).every(([key, value]) => (row[key] ?? null) === value)))) return null;
  const guard = audited.supplemental_guard;
  return controlContext(event.line, source)?.some(context => context.line === guard.line
    && context.names.length === 1 && context.names[0] === guard.signal && context.branch === guard.branch)
    ? audited : null;
}

export function traceArchiveContext(state, obs) {
  const activeCase = state.cases[state.ci];
  if (!obs || !activeCase || activeCase.custom || activeCase.embedded
      || state.sessionTainted || state.generatedTests?.size) return null;
  return { case_id: activeCase.id, export_sha256: state.exportSha256, obs_id: obs.id };
}

function completeStatement(event, inputs, source, context) {
  if (!source || !inputs.length || inputs.some(input => input.delta !== 'same')) return false;
  const statement = sourceLine(source.get(event.line)).trim();
  const assignment = /^([A-Za-z_][A-Za-z_0-9]*)\s*(?:<=|=(?!=))\s*(.+);$/.exec(statement);
  if (!assignment || assignment[1] !== event.signal) return false;
  const names = operands(assignment[2]);
  const data = new Set(inputs.filter(input => input.relation === 'data').map(input => input.signal));
  if (!names?.length || names.some(name => !data.has(name))) return false;
  const guards = controlContext(event.line, source);
  if (!guards) return false;
  const supplemental = auditedGuardReceipt(event, inputs, source, context)?.supplemental_guard;
  return guards.every(guard => {
    const controls = new Set(inputs.filter(input => input.relation === 'control' && input.guard === guard.line)
      .map(input => input.signal));
    if (supplemental?.line === guard.line && supplemental.branch === guard.branch) {
      controls.add(supplemental.signal);
    }
    return guard.names.every(name => controls.has(name));
  });
}

export function classifyTraceEndpoint(event, inputs, source, context = null) {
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
  const verdict = classifyTraceEndpoint(originEv, inputs, source, context);
  const referenceMode = [...evIds.slice(1).map(n => lookup.get(n)), ...inputs].some(
    e => e?.ref_value != null || ['same', 'different'].includes(e?.delta),
  ) ? 'internal_reference' : 'no_internal_reference';
  const direct = [...dataInputs, ...ctrlInputs].filter(i => i.delta !== 'same');
  const latestEdge = direct.length ? Math.max(...direct.map(i => i.edge)) : -Infinity;
  const latest = direct.filter(i => i.edge === latestEdge);
  const latestCause = singleEvent && verdict === 'divergent_dependency' && !rejectedSameInputs.length && latest.length === 1 ? latest[0] : null;
  const audited_guard_receipt = verdict === 'reference_divergence_candidate'
    ? auditedGuardReceipt(originEv, inputs, source, context) : null;
  return { audited_guard_receipt, evIds, originEv, inputs, dataInputs, ctrlInputs, rejectedSameInputs, singleEvent, latestCause, verdict, structuralPinDriver, referenceMode };
}

export function formatAuditedGuard(receipt) {
  const guard = receipt.supplemental_guard;
  return `Paired VCD replay, ${receipt.edge_time_ps} ps · L${guard.line} ${guard.branch} branch · pre-edge ${guard.signal} DUT ${guard.value} / ref ${guard.ref_value}.`;
}
