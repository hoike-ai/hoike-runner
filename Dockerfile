# The Hoʻike runner image: `hoike-runner serve` (the hosted runner's container, and the one a customer runs) and `hoike-runner mcp`.
# Build from the repository root:   docker build -t hoike/runner .
# Debian Chromium and a pinned agent-browser, run as a non-root user under tini. Alpine is out: agent-browser and
# Chromium expect glibc. No secret is in the image: the runner's key is mounted as a file (HOIKE_RUNNER_KEY_FILE) or passed in the environment when it starts;
# test passwords likewise (HOIKE_SECRETS_FILE, or HOIKE_SECRET_<NAME>).
# A runner that makes test accounts writes their passwords: HOIKE_SECRETS_FILE then names a file in a folder on a volume that lasts, shared by the replicas of one key.
# arm64 is built and run; amd64 builds from this same file but is gated on a real x86 machine (Chromium will not start under QEMU).

# Chromium and agent-browser (stage `browser`) rarely change: whoever builds often can keep them as an image and pass it in. Without the argument this file installs them itself.
ARG BROWSER_IMAGE=browser

FROM node:22-bookworm-slim AS builder
WORKDIR /app
# pnpm's release-age policy (minimumReleaseAge in pnpm-workspace.yaml) and version (packageManager in package.json) come from the repo; no build argument can change them.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY src ./src
COPY scripts ./scripts
# Tests and their throwaway certificate (src/serve/test-tls) must not ship: it holds a private key.
RUN pnpm bundle \
    && pnpm deploy --legacy --prod /out

FROM node:22-bookworm-slim AS browser
# tini is process 1: the browser layer kills daemons and Chromes on purpose, and a killed process stays a zombie until its parent collects it.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
# Pinned: the snapshot parser reads output verified against 0.45.1. Bump deliberately, with the parser tests.
RUN npm install -g agent-browser@0.45.1
ENV CHROME_PATH=/usr/bin/chromium

FROM ${BROWSER_IMAGE} AS runtime
ENV NODE_ENV=production
ENV CHROME_PATH=/usr/bin/chromium AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
# A customer's runner passes `localhost` on to the computer it runs on, on the ports in HOIKE_HOST_PORTS (default 3000), and reaches nothing else of it (src/net/host-forwarder.ts).
# On Linux, start it with --add-host=host.docker.internal:host-gateway. The hosted type does none of this.
ENV HOIKE_IN_CONTAINER=1

WORKDIR /app
COPY --from=builder /out/package.json ./package.json
COPY --from=builder /app/bin ./bin
COPY --from=builder /out/node_modules ./node_modules

# Not root. The base image's `node` user is uid 1000; its home holds Chromium's and agent-browser's per-job state.
USER node
WORKDIR /home/node
ENTRYPOINT ["tini", "--", "node", "/app/bin/hoike-runner.mjs"]
CMD ["serve"]
