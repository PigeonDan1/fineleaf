FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node src/core ./src/core
COPY --chown=node:node src/adapters ./src/adapters
COPY --chown=node:node drizzle ./drizzle
COPY --chown=node:node public ./public
RUN mkdir data && chown node:node data
USER node
ENV HOST=0.0.0.0 PORT=3456 FINELEAF_DB_PATH=/app/data/fineleaf.db
EXPOSE 3456
CMD ["node", "src/adapters/node.mjs"]
