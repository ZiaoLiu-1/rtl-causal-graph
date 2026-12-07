"""Conservative statement-local completeness check mirrored by traceEvidence.js."""
import re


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
    return {name for name in re.findall(r'\b[A-Za-z_][A-Za-z_0-9]*\b', expression)
            if not re.fullmatch(r'[A-Z_][A-Z_0-9]*', name)}


def source_line(text):
    return re.sub(r'/\*.*?\*/', '', (text or '').split('//', 1)[0]).rstrip()


def control_context(line, source):
    """Return the nearest enclosing source guard and its line, or fail closed."""
    statement = source_line(source.get(line))
    indent = len(statement) - len(statement.lstrip())
    case_arm = False
    for number in range(line - 1, 0, -1):
        text = source_line(source.get(number))
        if not text or text.lstrip().startswith('(*'):
            continue
        trimmed = text.lstrip()
        depth = len(text) - len(trimmed)
        if depth >= indent:
            continue
        guard = re.fullmatch(r'(if|case|casez|casex)\s*\((.+)\)\s*(?:begin)?', trimmed)
        if guard and (not case_arm or guard[1].startswith('case')):
            names = operands(guard[2])
            return (number, names) if names is not None else None
        if re.fullmatch(r'(?:\w+|default)\s*:\s*begin', trimmed):
            indent, case_arm = depth, True
            continue
        if not case_arm and re.match(r'always\s*@', trimmed):
            return (None, set())
        return None
    return None


def complete_statement(event, inputs, source):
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
    context = control_context(event['line'], source)
    if context is None:
        return False
    guard, required = context
    controls = {row['signal'] for row in inputs if row['relation'] == 'control' and row['guard'] == guard}
    return guard is None or bool(controls and required <= controls)
