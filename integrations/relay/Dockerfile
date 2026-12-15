FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && install -d -m 0700 -o node -g node /app/state
COPY --chown=node:node relay.mjs registry.mjs registry-sqlite.mjs protocol.mjs admin.mjs ops-check.mjs registry-recovery.mjs portal-store.mjs portal-http.mjs portal-ui.mjs portal-telemetry.mjs central-mcp.mjs oauth-callbacks.mjs ./
COPY --chown=node:node icons ./icons
ENV NODE_ENV=production RELAY_STATE=/app/state RELAY_PORT=44080
USER node
EXPOSE 44080
CMD ["node","relay.mjs"]
