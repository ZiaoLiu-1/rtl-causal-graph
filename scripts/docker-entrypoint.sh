#!/usr/bin/env bash
set -euo pipefail

APP_DIR="/opt/rtl-causal-graph"
cd "$APP_DIR"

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

CMD="${1:-serve}"
shift || true

case "$CMD" in
  serve|demo)
    banner
    # Optional: --repo <git-url> clones a repo into /tmp/cloned-repo and scans it with rtl-graph init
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

    if [ "$SKIP_TEST" != "1" ]; then
      run_selftest
    fi

    echo "------------------------------------------------------------------------"
    echo "  Interactive Debugger + Guided Tour : http://localhost:${PORT}/"
    echo "  Read-only Blind MCP (stdio)        : docker exec -i rtl-causal-graph rtl-graph mcp stores/picorv32-m06.rl"
    echo "------------------------------------------------------------------------"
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
