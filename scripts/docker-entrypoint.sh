#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/rtl-causal-graph"
cd "$APP_DIR"

SELFTEST_STATUS_FILE="${RTL_SELFTEST_STATUS_FILE:-/tmp/rtl-selftest-status.json}"
SELFTEST_LOG_FILE="/tmp/rtl-selftest.log"

banner() {
  echo ""
  echo "========================================================================"
  echo "  RTL Causal Graph  |  Powered by Relate (Neo4j) + Icarus + Yosys"
  echo "========================================================================"
  printf "  %-12s : %s\n" "iverilog" "$(iverilog -V 2>&1 | head -n 1)"
  printf "  %-12s : %s\n" "yosys" "$(yosys -V 2>&1 | head -n 1)"
  printf "  %-12s : %s\n" "python3" "$(python3 --version)"
  printf "  %-12s : %s\n" "relate-db" "$(python3 -c 'import relate; print(getattr(relate, "__version__", "installed"))')"
  printf "  %-12s : %s\n" "relate CLI" "$(relate --version 2>&1 | head -n 1)"
  printf "  %-12s : %s\n" "node" "$(node -v)"
  echo "========================================================================"
  echo ""
}

write_status() {
  python3 - "$SELFTEST_STATUS_FILE" "$1" "${2:-}" "${3:-}" "${4:-}" <<'PY'
import json, os, sys, tempfile, time
path, state, cur_step, failed_step, err_msg = sys.argv[1:6]
payload = {
    'state': state,
    'current_step': cur_step or None,
    'failed_step': failed_step or None,
    'error': err_msg or None,
    'updated_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
}
d = os.path.dirname(path) or '/tmp'
fd, tmp = tempfile.mkstemp(prefix='.st-', dir=d)
with os.fdopen(fd, 'w') as f:
    json.dump(payload, f)
os.replace(tmp, path)
PY
}

run_selftest() {
  echo "[1/3] Verifying Relate WASM queries against bundled PicoRV32 graphs..."
  node tests/test_web_queries.mjs
  echo ""
  echo "[2/3] Verifying blind MCP snapshot isolation & live Icarus+Yosys runner..."
  python3 -m unittest discover -s tests -v
  echo ""
  if [ -f tests/witness_gate.py ]; then
    echo "[3/3] Running independent Icarus counterfactual & graph witness gate..."
    python3 tests/witness_gate.py quick
    echo ""
  else
    echo "[3/3] Verifying blind MCP store integrity..."
    python3 pipeline/mcp_blind.py stores/picorv32-m06.rl --check-only
    echo ""
  fi
  echo "ALL LIVE CHECKS PASSED."
}

run_selftest_background() {
  set +e
  : > "$SELFTEST_LOG_FILE"
  if [ "${RTL_GRAPH_FORCE_SELFTEST_FAIL:-0}" = "1" ]; then
    write_status "failed" "" "forced_check" "Simulated self-test failure (RTL_GRAPH_FORCE_SELFTEST_FAIL=1)"
    echo "[self-test] FAILED (forced_check)" >> "$SELFTEST_LOG_FILE"
    return 0
  fi

  # Delay & nice background self-tests so initial browser load gets uncontended CPU (Claude Day-1 guardrail #5).
  # Initial "running" status was already written atomically via POSIX printf before spawning this subshell.
  sleep "${RTL_GRAPH_SELFTEST_DELAY:-12}"

  write_status "running" "1/3 Relate WASM queries" "" ""
  if ! nice -n 19 node tests/test_web_queries.mjs >> "$SELFTEST_LOG_FILE" 2>&1; then
    ERR="$(tail -n 3 "$SELFTEST_LOG_FILE" | tr '\n' ' ' | cut -c1-240)"
    write_status "failed" "" "test_web_queries.mjs" "$ERR"
    return 0
  fi

  write_status "running" "2/3 Python unit tests" "" ""
  if ! nice -n 19 python3 -m unittest discover -s tests -v >> "$SELFTEST_LOG_FILE" 2>&1; then
    ERR="$(tail -n 3 "$SELFTEST_LOG_FILE" | tr '\n' ' ' | cut -c1-240)"
    write_status "failed" "" "python unittest" "$ERR"
    return 0
  fi

  write_status "running" "3/3 Witness & counterfactual gate" "" ""
  if [ -f tests/witness_gate.py ]; then
    if ! nice -n 19 python3 tests/witness_gate.py quick >> "$SELFTEST_LOG_FILE" 2>&1; then
      ERR="$(tail -n 3 "$SELFTEST_LOG_FILE" | tr '\n' ' ' | cut -c1-240)"
      write_status "failed" "" "witness_gate.py quick" "$ERR"
      return 0
    fi
  else
    if ! nice -n 19 python3 pipeline/mcp_blind.py stores/picorv32-m06.rl --check-only >> "$SELFTEST_LOG_FILE" 2>&1; then
      ERR="$(tail -n 3 "$SELFTEST_LOG_FILE" | tr '\n' ' ' | cut -c1-240)"
      write_status "failed" "" "mcp_blind.py" "$ERR"
      return 0
    fi
  fi

  write_status "passed" "" "" ""
}

CMD="${1:-serve}"
shift || true

case "$CMD" in
  serve|demo)
    REPO_URL=""
    PORT="8000"
    SKIP_TEST="${RTL_GRAPH_SKIP_SELFTEST:-0}"
    while [ $# -gt 0 ]; do
      case "$1" in
        --repo) REPO_URL="${2:-}"; shift 2 ;;
        --port) PORT="${2:-8000}"; shift 2 ;;
        --skip-tests) SKIP_TEST="1"; shift ;;
        *) shift ;;
      esac
    done

    if [ -n "$REPO_URL" ]; then
      echo "[repo] Cloning $REPO_URL into /tmp/cloned-repo ..."
      rm -rf /tmp/cloned-repo
      git clone --depth 1 "$REPO_URL" /tmp/cloned-repo
      rtl-graph init /tmp/cloned-repo --out /tmp/cloned-repo/rtl-graph.config.json || true
    fi

    export RTL_SELFTEST_STATUS_FILE="$SELFTEST_STATUS_FILE"
    mkdir -p "$(dirname "$SELFTEST_STATUS_FILE")"
    if [ "$SKIP_TEST" != "1" ]; then
      if [ "${RTL_GRAPH_FORCE_SELFTEST_FAIL:-0}" = "1" ]; then
        printf '{"state":"failed","current_step":null,"failed_step":"forced_check","error":"Simulated self-test failure (RTL_GRAPH_FORCE_SELFTEST_FAIL=1)","updated_at":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${SELFTEST_STATUS_FILE}.tmp"
        mv -f "${SELFTEST_STATUS_FILE}.tmp" "$SELFTEST_STATUS_FILE"
      else
        printf '{"state":"running","current_step":"starting","failed_step":null,"error":null,"updated_at":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${SELFTEST_STATUS_FILE}.tmp"
        mv -f "${SELFTEST_STATUS_FILE}.tmp" "$SELFTEST_STATUS_FILE"
        run_selftest_background &
      fi
    else
      printf '{"state":"skipped","current_step":null,"failed_step":null,"error":null,"updated_at":"%s"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${SELFTEST_STATUS_FILE}.tmp"
      mv -f "${SELFTEST_STATUS_FILE}.tmp" "$SELFTEST_STATUS_FILE"
    fi

    echo "========================================================================"
    echo "  RTL Causal Graph  |  http://localhost:${PORT}/  |  status: /api/status"
    echo "========================================================================"
    exec python3 agent/server.py --host 0.0.0.0 --port "$PORT"
    ;;
  self-test|test)
    banner
    run_selftest
    ;;
  mcp)
    exec node bin/rtl-graph.mjs mcp "$@"
    ;;
  rtl-graph)
    exec node bin/rtl-graph.mjs "$@"
    ;;
  *)
    exec "$CMD" "$@"
    ;;
esac
