# Your own Sigil node for Telegram: sigil-connector running with --telegram and
# --self, on a server in your own cloud account, so your AI self answers in
# Telegram around the clock. It holds one app key you made for it in your vault;
# Sigil does not run it and holds none of its keys. Build from the repository's
# root:
#
#   docker build -f deploy/node/Dockerfile -t sigil-node .
#   docker run -d --restart unless-stopped -e SIGIL_APP_KEY=... -e SIGIL_URL=https://your-sigil-site sigil-node
#
# Nothing secret is in the image: the app key and the site's address are given
# when it starts.

FROM node:22.13-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY connector/package.json connector/
RUN npm ci --workspace sigil-connector --workspace @sigil/core --include-workspace-root --no-audit --no-fund
COPY packages/core packages/core
COPY connector connector
RUN npm run build -w sigil-connector && npm prune --omit=dev --workspace sigil-connector --include-workspace-root

FROM node:22.13-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    SIGIL_SEMANTIC=on \
    SIGIL_MODEL_DIR=/home/sigil/.cache/sigil
RUN useradd --system --uid 10001 --create-home --home-dir /home/sigil sigil && mkdir -p /home/sigil/.cache/sigil && chown -R sigil:sigil /home/sigil
COPY --from=build --chown=sigil:sigil /app/node_modules /app/node_modules
COPY --from=build --chown=sigil:sigil /app/connector/dist /app/connector/dist
COPY --from=build --chown=sigil:sigil /app/connector/package.json /app/connector/package.json
USER sigil
STOPSIGNAL SIGTERM
# SIGIL_APP_KEY and SIGIL_URL must be set when it starts; without them it says so and stops.
CMD ["node", "connector/dist/index.js", "--telegram", "--self"]
