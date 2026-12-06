"""Public case properties shared by the browser export and native investigation snapshots."""
import re

PUBLIC_FIELDS = ('id', 'name', 'design', 'top', 'tests', 'outputs', 'watch',
                 'total_tests', 'total_obs', 'fail_obs', 'pass_obs')
REFERENCE_FIELDS = ('has_ground_truth', 'mutated_lines', 'mutant_note')
LINE_HINT = re.compile(r'\bat\s+L\d+', re.IGNORECASE)


def public_case(case, name=None):
    result = {key: case[key] for key in PUBLIC_FIELDS if key in case}
    display_name = name or case.get('name') or case['id']
    if LINE_HINT.search(display_name):
        display_name = case['id']
    if LINE_HINT.search(display_name):
        raise ValueError('Case identifier contains a source-line hint')
    result['name'] = display_name
    return result
