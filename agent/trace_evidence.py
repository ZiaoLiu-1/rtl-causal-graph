"""Conservative statement-local completeness check mirrored by traceEvidence.js."""
import json
import re
from pathlib import Path


def operands(expression):
    # Handle ordinary Verilog literals and operators. Calls, macros, comments
    # spanning lines, and incomplete statements require more source context.
    expression = re.sub(r'"(?:\\.|[^"\\])*"', '0', expression)
    expression = re.sub(r"\b[0-9][0-9_]*'[sS]?[bBoOdDhH][0-9a-fA-FxXzZ?_]+|'[01xXzZ]", '0', expression)
    if (not re.fullmatch(r'[\w\s+*/%<>=!&|^~?:.,()\[\]{}-]+', expression, re.ASCII)
            or re.search(r'\b[A-Za-z_][A-Za-z_0-9]*\s*\(', expression)
            or not re.search(r'[\w)\]}]\s*$', expression, re.ASCII)):
        return None
    stack = []
    closers = {')': '(', ']': '[', '}': '{'}
    for char in expression:
        if char in '([{':
            stack.append(char)
        elif char in closers and (not stack or stack.pop() != closers[char]):
            return None
    if stack:
        return None
    return set(re.findall(r'\b[A-Za-z_][A-Za-z_0-9]*\b', expression))


def source_line(text):
    return re.sub(r'/\*.*?\*/', '', (text or '').split('//', 1)[0]).rstrip()


_IF = re.compile(r'(?:(?:end\s+)?else\s+)?if\s*\((.+)\)\s*(?:begin)?')
_ELSE = re.compile(r'(?:end\s+)?else\s*(?:begin)?')
_CASE = re.compile(r'case(?:z|x)?\s*\((.+)\)')
_AUDITED = json.loads(Path(__file__).with_name('audited_guard_receipts.json').read_text())


def source_rows(line, source):
    for number in range(line - 1, 0, -1):
        text = source_line(source.get(number))
        trimmed = text.lstrip()
        if trimmed and not trimmed.startswith('(*'):
            yield number, len(text) - len(trimmed), trimmed


def preceding_conditions(line, depth, source):
    """Conditions required false to enter an else or else-if arm."""
    result = []
    allow_end = not source_line(source.get(line)).lstrip().startswith('end')
    for number, indent, text in source_rows(line, source):
        if indent > depth:
            continue
        if indent == depth and text == 'end' and allow_end:
            allow_end = False
            continue
        guard = _IF.fullmatch(text)
        if indent != depth or not guard:
            return None
        names = operands(guard[1])
        if not names:
            return None
        result.append((number, names, 'else'))
        if text.startswith('if'):
            return result
        allow_end = not text.startswith('end')
    return None


def arm_inputs(label, line, source):
    if label == 'default' or not re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]*', label):
        return set()
    # A case item can be a signal rather than a literal. Only a simple
    # module-local numeric declaration rules out a dynamic input here.
    declaration = re.compile(r'(?:localparam|parameter)\s+' + re.escape(label)
                             + r"\s*=\s*(?:\d+|\d+'[bBoOdDhH][0-9a-fA-F_]+)\s*;")
    for _, __, text in source_rows(line, source):
        if re.match(r'module\b', text):
            break
        if declaration.fullmatch(text):
            return set()
    return {label}


def control_context(line, source):
    """Walk structured, consistently indented guards up to always @."""
    statement = source_line(source.get(line))
    indent = len(statement) - len(statement.lstrip())
    case_arm = None
    contexts = []
    previous = next((row[0] for row in source_rows(line, source)), None)
    skip_to = line
    for number, depth, text in source_rows(line, source):
        if number >= skip_to:
            continue
        aligned = previous == number and depth == indent
        unbraced_else = aligned and _ELSE.fullmatch(text) and not text.endswith('begin')
        if aligned and not unbraced_else and re.match(r'(?:end\s+else|if|else|for|while|repeat|case\w*|begin)\b', text):
            return None
        previous = None
        if depth >= indent and not unbraced_else:
            continue
        guard = _CASE.fullmatch(text) if case_arm is not None else _IF.fullmatch(text)
        if guard:
            names = operands(guard[1])
            if not names:
                return None
            contexts.append((number, names | (case_arm or set()), 'case' if case_arm is not None else 'if'))
            if case_arm is None and not text.startswith('if'):
                earlier = preceding_conditions(number, depth, source)
                if earlier is None:
                    return None
                contexts.extend(earlier)
                skip_to = earlier[-1][0]
            else:
                previous = next((row[0] for row in source_rows(number, source)), None)
            case_arm, indent = None, depth
            continue
        if case_arm is None and _ELSE.fullmatch(text):
            earlier = preceding_conditions(number, depth, source)
            if earlier is None:
                return None
            contexts.extend(earlier)
            skip_to, indent = earlier[-1][0], depth
            continue
        arm = re.fullmatch(r"(\w+|[0-9][0-9_]*'[bBoOdDhH][0-9a-fA-FxXzZ?_]+)\s*:\s*begin", text)
        if case_arm is None and arm:
            indent, case_arm = depth, arm_inputs(arm[1], number, source)
            continue
        if case_arm is None and re.fullmatch(r'always\s*@\s*\(.+\)\s*(?:begin)?', text):
            return contexts
        return None
    return None


def audited_guard_receipt(event, inputs, source, context=None):
    if not context or any(context.get(k) != _AUDITED[k] for k in ('case_id', 'store_sha256', 'obs_id')):
        return None
    if any(event.get(k) != v for k, v in _AUDITED['event'].items()):
        return None
    if any(source_line(source.get(int(k))).strip() != v for k, v in _AUDITED['source_lines'].items()):
        return None
    if len(inputs) != len(_AUDITED['recorded_inputs']) or any(
        not any(all(row.get(k) == v for k, v in expected.items()) for row in inputs)
        for expected in _AUDITED['recorded_inputs']
    ):
        return None
    guard = _AUDITED['supplemental_guard']
    if (guard['line'], {guard['signal']}, guard['branch']) not in (control_context(event['line'], source) or []):
        return None
    return _AUDITED


def complete_statement(event, inputs, source, context=None):
    if not inputs or any(row['delta'] != 'same' for row in inputs):
        return False
    statement = source_line(source.get(event['line'])).strip()
    assignment = re.fullmatch(r'([A-Za-z_][A-Za-z_0-9]*)\s*(?:<=|=(?!=))\s*(.+);', statement)
    if not assignment or assignment[1] != event['signal']:
        return False
    names = operands(assignment[2])
    data = {row['signal'] for row in inputs if row['relation'] == 'data'}
    if not names or not names <= data:
        return False
    guards = control_context(event['line'], source)
    if guards is None:
        return False
    receipt = audited_guard_receipt(event, inputs, source, context)
    supplemental = receipt['supplemental_guard'] if receipt else None
    for line, required, branch in guards:
        controls = {row['signal'] for row in inputs if row['relation'] == 'control' and row['guard'] == line}
        if supplemental and supplemental['line'] == line and supplemental['branch'] == branch:
            controls.add(supplemental['signal'])
        if not required <= controls:
            return False
    return True
