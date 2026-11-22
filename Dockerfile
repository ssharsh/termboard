FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4173 \
    TERMBOARD_DB_PATH=/app/.data/termboard.sqlite

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY --chown=node:node . .
RUN mkdir -p /app/.data && chown -R node:node /app/.data

USER node
VOLUME ["/app/.data"]
EXPOSE 4173
CMD ["node", "server.mjs"]
