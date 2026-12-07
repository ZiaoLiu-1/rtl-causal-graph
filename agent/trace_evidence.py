"""Match independently audited archive evidence without interpreting RTL syntax."""
import json
from pathlib import Path

_AUDITED = json.loads(Path(__file__).with_name('audited_guard_receipts.json').read_text())


def audited_guard_receipt(event, inputs, source, context=None):
    if not event or not source or not context or any(
        context.get(k) != _AUDITED[k] for k in ('case_id', 'store_sha256', 'obs_id')
    ):
        return None
    if event.get('event') != _AUDITED['event_n'] or any(
        event.get(k) != v for k, v in _AUDITED['event'].items()
    ):
        return None
    if any((source.get(int(k)) or '').strip() != v for k, v in _AUDITED['source_lines'].items()):
        return None
    if len(inputs) != len(_AUDITED['recorded_inputs']) or any(
        not any(all(row.get(k) == v for k, v in expected.items()) for row in inputs)
        for expected in _AUDITED['recorded_inputs']
    ):
        return None
    return _AUDITED


def complete_statement(event, inputs, source, context=None):
    return bool(inputs and all(row.get('delta') == 'same' for row in inputs)
                and audited_guard_receipt(event, inputs, source, context))
