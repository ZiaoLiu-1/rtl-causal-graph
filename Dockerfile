# Lean all-in-one RTL Causal Graph runtime (Relate by Neo4j + Icarus Verilog + Yosys + Node.js)
# Built for zero-setup judge & engineer onboarding: runs live EDA + Relate self-tests on boot,
# then serves the interactive browser debugger and read-only blind MCP server.
FROM ubuntu:24.04

ARG TARGETARCH
ARG NODE_VERSION=22.14.0
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/root/.local/bin:/usr/local/bin:${PATH}"

# 1. Core EDA + Python + Git + signature-verify toolchain (lean apt packages)
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git xz-utils openssh-client \
      python3 python3-pip \
      iverilog yosys \
    && rm -rf /var/lib/apt/lists/*

# 2. Node.js 22 LTS (supports both amd64 and arm64 cleanly)
RUN ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$ARCH" in \
         amd64|x86_64) NODE_ARCH="x64" ;; \
         arm64|aarch64) NODE_ARCH="arm64" ;; \
         *) echo "Unsupported arch: $ARCH" && exit 1 ;; \
       esac \
    && curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
       | tar -xJ -C /usr/local --strip-components=1 \
    && node -v && npm -v

# 3. Relate Python engine (cached layer)
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --break-system-packages -r /tmp/requirements.txt \
    && python3 -c "import relate; print('relate-db:', getattr(relate, '__version__', 'ok'))"

# 4. Official Relate CLI (cryptographically verified release binary, enables native stdio MCP)
RUN curl -sSfL https://relatedb.ai/install.sh | bash \
    && relate --version

# 5. Copy project, cold-build React + Vite + Framer Motion UI, and link global rtl-graph CLI
WORKDIR /opt/rtl-causal-graph
COPY frontend/package.json frontend/package-lock.json /opt/rtl-causal-graph/frontend/
RUN cd /opt/rtl-causal-graph/frontend && npm ci --no-audit --no-fund
COPY . /opt/rtl-causal-graph
RUN rm -rf /opt/rtl-causal-graph/web/app-bundle \
    && cd /opt/rtl-causal-graph/frontend && npm run build \
    && rm -rf /opt/rtl-causal-graph/frontend/node_modules \
    && chmod +x /opt/rtl-causal-graph/scripts/docker-entrypoint.sh /opt/rtl-causal-graph/bin/rtl-graph.mjs \
    && test -s /opt/rtl-causal-graph/stores/picorv32-m06.rl \
    && test -s /opt/rtl-causal-graph/web/index.html \
    && npm link

EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8000/api/status >/dev/null || exit 1

ENTRYPOINT ["/opt/rtl-causal-graph/scripts/docker-entrypoint.sh"]
CMD ["serve"]
