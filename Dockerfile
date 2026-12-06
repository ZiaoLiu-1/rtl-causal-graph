# Lean all-in-one RTL Causal Graph runtime (Relate by Neo4j + Icarus Verilog + Yosys + Node.js)
# Built for zero-setup judge & engineer onboarding: runs live EDA + Relate self-tests on boot,
# then serves the interactive browser debugger and read-only blind MCP server.
FROM ubuntu:24.04

ARG TARGETARCH
ARG NODE_VERSION=22.14.0
ARG RELATE_CLI_VERSION=v1.5.0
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

# 4. Pinned Relate CLI binary (verified via Relate release SSH signature + SHA256SUMS, zero curl|bash)
RUN ARCH="${TARGETARCH:-$(dpkg --print-architecture)}" \
    && case "$ARCH" in \
         amd64|x86_64) RELATE_ASSET="relate-linux-amd64" ;; \
         arm64|aarch64) RELATE_ASSET="relate-linux-arm64" ;; \
         *) echo "Unsupported arch: $ARCH" && exit 1 ;; \
       esac \
    && TMP="$(mktemp -d)" \
    && BASE_URL="https://github.com/relatedb/relate/releases/download/${RELATE_CLI_VERSION}" \
    && curl -fsSL "${BASE_URL}/SHA256SUMS" -o "${TMP}/SHA256SUMS" \
    && curl -fsSL "${BASE_URL}/SHA256SUMS.sig" -o "${TMP}/SHA256SUMS.sig" \
    && printf '%s\n' 'relate-release ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHgv/GHY5mtv/HopH/J/T7KrTT7eOVFEG2ueT4iRKwbK relate-release' > "${TMP}/allowed_signers" \
    && ssh-keygen -Y verify -f "${TMP}/allowed_signers" -I relate-release -n relate-release -s "${TMP}/SHA256SUMS.sig" < "${TMP}/SHA256SUMS" \
    && head -n 1 "${TMP}/SHA256SUMS" | tr -d '\r' | grep -qx "# relate-release-version: ${RELATE_CLI_VERSION}" \
    && curl -fsSL "${BASE_URL}/${RELATE_ASSET}" -o "${TMP}/${RELATE_ASSET}" \
    && (cd "${TMP}" && tr -d '\r' < SHA256SUMS | grep -E "^[0-9a-fA-F]{64}[[:space:]]+${RELATE_ASSET}\$" | sha256sum -c -) \
    && mkdir -p /root/.local/bin \
    && install -m 0755 "${TMP}/${RELATE_ASSET}" /root/.local/bin/relate \
    && rm -rf "${TMP}" \
    && relate --version | grep -q "${RELATE_CLI_VERSION}"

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
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8000/api/status >/dev/null || exit 1

ENTRYPOINT ["/opt/rtl-causal-graph/scripts/docker-entrypoint.sh"]
CMD ["serve"]
