# Dockerfile for InfluxDB MCP Server
# Both stages use the same base image, pinned by digest (node:26-trixie-slim,
# multi-arch index); update the tag and digest together. The runtime stage also
# applies Debian security updates, so builds are not bit-for-bit reproducible.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS build

WORKDIR /app

# Install production dependencies only; none of them need install scripts
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

ENV NODE_ENV=production

WORKDIR /app

# The base digest can lag Debian security fixes. Dependabot bumps the digest and
# this picks up fixes released in between. The server needs neither npm nor
# corepack, and their bundled packages carry most of the image's known
# vulnerabilities.
RUN DEBIAN_FRONTEND=noninteractive apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/* \
        /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# Files are owned by root, so the runtime user cannot modify them.
# package.json is read at runtime for the server version.
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src

# Run as the unprivileged `node` user of the base image (uid/gid 1000). The
# numeric ID lets Kubernetes verify runAsNonRoot.
USER 1000:1000

# Entrypoint for MCP server (using stdio transport). For HTTP inside a
# container, pass e.g. `--http 3000 --host 0.0.0.0` and set MCP_AUTH_TOKEN.
ENTRYPOINT ["node", "src/index.js"]
