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


def wave_names(watch):
    """Identifier-safe names for watched signals, in order: wave columns are `pre_<name>` / `post_<name>` and the page
    and the agent only accept plain identifiers. A flattened register such as `core.v0_reg` becomes `core_v0_reg`;
    names that are already plain are unchanged, and clashes get a numeric suffix."""
    out, seen = [], set()
    for w in watch:
        base = re.sub(r'\W', '_', str(w), flags=re.ASCII)[:55] or '_'
        if base[0].isdigit():
            base = '_' + base[:54]
        name, k = base, 2
        while name in seen:
            name, k = f'{base[:50]}_{k}', k + 1
        seen.add(name)
        out.append(name)
    return out


def cypher_ident(name):
    """A property name quoted for Cypher (backticks doubled), for names read from stores that were built before
    watched names were made identifier-safe."""
    return '`' + str(name).replace('`', '``') + '`'
