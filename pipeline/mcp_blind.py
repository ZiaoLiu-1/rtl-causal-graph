"""Serve a disposable, reference-free native Relate database over stdio MCP."""
import argparse
import mmap
from contextlib import closing, contextmanager
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

import relate

from case_metadata import LINE_HINT, PUBLIC_FIELDS, REFERENCE_FIELDS, public_case


def validate(db):
    rows = list(db.execute('''
        MATCH (m:CaseMeta)
        RETURN keys(m) AS fields, m.name AS name, m.has_ground_truth AS truth,
               m.mutated_lines AS lines, m.mutant_note AS note'''))
    if len(rows) != 1:
        raise ValueError('Expected one case metadata node in the investigation database')
    row = rows[0]
    if (any(row[k] is not None for k in ('truth', 'lines', 'note'))
            or not set(row['fields']).issubset(PUBLIC_FIELDS)
            or not row['name'] or LINE_HINT.search(row['name'])):
        raise ValueError('Private case metadata remains in the investigation database')


def batches(cursor, size=5000):
    while rows := cursor.fetchmany(size):
        yield [dict(row) for row in rows]


def compact(source, destination):
    """Re-serialize the live graph. In-place SET leaves obsolete plaintext in old .rl pages."""
    node_ids = {}
    for rows in batches(source.execute('''
            MATCH (n) RETURN id(n) AS old, labels(n) AS labels, properties(n) AS props
            ORDER BY old''')):
        mapped = destination.execute('''
            UNWIND $rows AS r CREATE (n:$(r.labels)) SET n = r.props
            RETURN r.old AS old, id(n) AS new''', {'rows': rows})
        node_ids.update((r['old'], r['new']) for r in mapped)
    for rows in batches(source.execute('''
            MATCH (a)-[c]->(b) RETURN id(a) AS a, id(b) AS b, type(c) AS kind,
                                      properties(c) AS props ORDER BY id(c)''')):
        for r in rows:
            r['a'], r['b'] = node_ids[r['a']], node_ids[r['b']]
        destination.execute('''
            UNWIND $rows AS r MATCH (a) WHERE id(a) = r.a MATCH (b) WHERE id(b) = r.b
            CREATE (a)-[c:$(r.kind)]->(b) SET c = r.props''', {'rows': rows})

    for query in ('SHOW CONSTRAINTS YIELD createStatement RETURN createStatement',
                  "SHOW INDEXES YIELD type, owningConstraint, createStatement "
                  "WHERE type <> 'LOOKUP' AND owningConstraint IS NULL RETURN createStatement"):
        for row in source.execute(query):
            destination.execute(row['createStatement'])
    destination.commit()


@contextmanager
def blind_snapshot(store):
    with tempfile.TemporaryDirectory(prefix='rtl-graph-blind-') as directory:
        stage = Path(directory) / 'working.rl'
        snapshot = Path(directory) / 'investigation.rl'
        with closing(relate.connect(str(store), read_only=True)):
            shutil.copyfile(store, stage)
        with closing(relate.connect(str(stage))) as working:
            cases = list(working.execute('MATCH (m:CaseMeta) RETURN properties(m) AS meta'))
            if len(cases) != 1:
                raise ValueError('Expected a single CaseMeta node')
            working.execute('MATCH (m:CaseMeta) SET m = $public',
                            {'public': public_case(cases[0]['meta'])})
            working.commit()
            validate(working)
        cli = shutil.which('relate')
        if cli:
            subprocess.run([cli, 'clone', str(stage), str(snapshot)], check=True, stdout=subprocess.DEVNULL)
        else:
            # Python-only agent installations have no native clone command.
            with closing(relate.connect(str(stage), read_only=True)) as source, \
                    closing(relate.connect(str(snapshot))) as clean:
                compact(source, clean)
        stage.unlink()
        with closing(relate.connect(str(snapshot), read_only=True)) as readonly:
            validate(readonly)
        with snapshot.open('rb') as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as data:
            if any(data.find(field.encode()) >= 0 for field in REFERENCE_FIELDS):
                raise ValueError('Obsolete reference metadata found in the snapshot file')
        yield snapshot


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('store', type=Path)
    parser.add_argument('--check-only', action='store_true', help='validate the blind snapshot and exit')
    args = parser.parse_args()

    # MCP clients can stop their stdio server with SIGTERM instead of EOF.
    def stop(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, stop)
    with blind_snapshot(args.store) as snapshot:
        if args.check_only:
            return 0
        command = ['relate', 'serve', '--mcp', 'stdio', '--database', str(snapshot), '--read-only']
        with subprocess.Popen(command) as server:
            try:
                return server.wait()
            finally:
                if server.poll() is None:
                    server.terminate()


if __name__ == '__main__':
    raise SystemExit(main())
