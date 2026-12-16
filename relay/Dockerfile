FROM node:24-alpine

LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
LABEL org.opencontainers.image.description="learnharness remote access relay"

WORKDIR /app
COPY relay/package.json relay/package-lock.json relay/
RUN cd relay && npm ci --omit=dev
COPY relay/server.ts relay/
COPY src/remote/protocol.ts src/remote/

ARG SOURCE_URL=""
ENV NODE_ENV=production PORT=8080 SOURCE_URL=$SOURCE_URL
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
	CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "relay/server.ts"]
