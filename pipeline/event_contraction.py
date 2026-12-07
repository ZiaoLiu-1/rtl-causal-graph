"""Contract a slicer graph into observation-scoped causal events."""
from typing import NamedTuple


class EventContraction(NamedTuple):
    nodes: dict
    edges: dict
    bits: dict
    lines: dict
    steps: dict
    parents: dict
    folded_write: tuple | None
    evidence: dict


def contract_events(graph, cells, output, edge):
    """Merge write bit groups and collect the uncertainty and input ports of each event."""
    nodes = graph['nodes']
    adj = {}
    for u, v, dep in graph['edges']:
        adj.setdefault(u, []).append((v, dep))

    def is_ev(key):
        return key == 0 or nodes[key]['kind'] in ('assign', 'hold', 'mem')

    def first_line(key, roles):
        return next((ln for ln, rl in nodes[key]['lines'] if rl in roles), None)

    contracted, uncertainties, input_ports = {}, {}, {}

    def add_uncertainty(ev, key, kind):
        line = first_line(key, ('decision', 'select', 'read', 'mem_write'))
        uncertainties.setdefault(ev, set()).add(f'{kind}@L{line}' if line is not None else kind)

    for ev in [key for key in nodes if is_ev(key)]:
        # 0/1 BFS through combinational nodes: weight 1 for a control step
        dist = {ev: (0, None)}
        dq = [ev]
        reached = {}
        event_node = nodes[ev]
        if event_node.get('ambiguous_write'):
            add_uncertainty(ev, ev, event_node['ambiguous_write'])
        q_bits = set()
        if event_node['kind'] in ('assign', 'hold'):
            q_bits.update(cells[event_node['cell']]['connections']['Q'])
        while dq:
            u = dq.pop(0)
            du, vl = dist[u]
            row = nodes[u]
            if row['kind'] == 'input':
                input_ports.setdefault(ev, set()).add(row['signal'])
            if row.get('ambiguous_select'):
                conn = cells[row['cell']]['connections']
                feedback = q_bits.intersection(conn['A'] + conn['B'])
                add_uncertainty(ev, u, 'unknown_enable' if feedback else 'unknown_select')
            if row.get('address_unresolved'):
                add_uncertainty(ev, u, 'unknown_address')
            if row.get('unwritten_bits'):
                add_uncertainty(ev, u, 'unwritten_memory')
            for v, dep in adj.get(u, ()):
                w = 1 if dep == 'control' else 0
                nvl = vl if (vl is not None or dep != 'control') else first_line(u, ('decision', 'select', 'read', 'index'))
                cand = (du + w, nvl)
                if is_ev(v):
                    if v != ev and (v not in reached or cand[0] < reached[v][0]):
                        reached[v] = cand
                    continue
                if v not in dist or cand[0] < dist[v][0]:
                    dist[v] = cand
                    (dq.insert(0, v) if w == 0 else dq.append(v))
        contracted[ev] = reached

    # one event per register (or memory word) write: bit groups of the same write are merged
    def canon(key):
        return key if key == 0 else (nodes[key]['kind'], nodes[key]['cell'], nodes[key]['k'])

    rep_of, merged, merged_bits = {}, {}, {}
    merged_uncertainties, merged_ports = {}, {}
    for u, reached in contracted.items():
        cu = canon(u)
        rep_of.setdefault(cu, u)
        merged_uncertainties.setdefault(cu, set()).update(uncertainties.get(u, ()))
        merged_ports.setdefault(cu, set()).update(input_ports.get(u, ()))
        if u != 0:
            merged_bits.setdefault(cu, set()).update(nodes[u].get('bits') or ())
        for v, (hop, vl) in reached.items():
            cv = canon(v)
            rep_of.setdefault(cv, v)
            if v != 0:
                merged_bits.setdefault(cv, set()).update(nodes[v].get('bits') or ())
            if cu == cv:
                continue
            cur = merged.setdefault(cu, {})
            if cv not in cur or hop < cur[cv][0]:
                cur[cv] = (hop, vl)

    def write_line(key):
        """The statement that made this write: its assignment line, or else the first expression reached
        through the data inputs of the write (the slicer does not always tag the assignment itself)."""
        l_ = first_line(key, ('assign', 'mem_write'))
        if l_:
            return l_
        seen, dq = {key}, [key]
        while dq:
            u = dq.pop(0)
            for v, dep in adj.get(u, ()):
                if dep != 'data' or v in seen or is_ev(v):
                    continue
                seen.add(v)
                l2 = first_line(v, ('assign', 'expr', 'mem_write'))
                if l2:
                    return l2
                dq.append(v)
        return None

    ev_lines = {}
    for key in nodes:
        if is_ev(key) and key != 0:
            l_ = write_line(key)
            if l_:
                ev_lines.setdefault(canon(key), l_)
    contracted = merged
    nodes = dict(nodes)
    nodes.update({cu: nodes[rv] for cu, rv in rep_of.items() if cu != 0})
    # shortest-step tree from the root; among parents prefer data, then the latest event
    step, parent = {0: 0}, {}
    frontier = [0]
    while frontier:
        nxt_f = []
        for u in frontier:
            for v, (hop, vl) in sorted(contracted.get(u, {}).items(),
                                       key=lambda kv: (kv[1][0], -nodes[kv[0]].get('k', 0))):
                if v not in step:
                    step[v] = step[u] + 1
                    parent[v] = (u, hop, vl)
                    nxt_f.append(v)
        frontier = nxt_f
    # an output that is itself a register: the wrong pin value and the write that produced it are one step
    fold = None
    kids0 = [v for v, (pu, _, _) in parent.items() if pu == 0]
    if len(kids0) == 1:
        c0 = kids0[0]
        n0 = nodes[c0]
        is_write = n0['kind'] == 'assign' or (n0['kind'] == 'hold' and merged_uncertainties[c0])
        if is_write and n0.get('reg') == output and n0['k'] + 1 == edge and parent[c0][1] == 0:
            fold = c0
            merged_uncertainties[0].update(merged_uncertainties[fold])
            merged_ports[0].update(merged_ports[fold])
            for v, (pu, hop, vl) in list(parent.items()):
                if pu == fold:
                    parent[v] = (0, hop, vl)
            del parent[fold], step[fold]
            for v in step:
                if v != 0:
                    step[v] -= 1
    evidence = {
        key: dict(uncertainty=sorted(merged_uncertainties[key]) or None,
                  input_ports=sorted(merged_ports[key]) or None)
        for key in step
    }
    return EventContraction(nodes, contracted, merged_bits, ev_lines, step, parent, fold, evidence)
