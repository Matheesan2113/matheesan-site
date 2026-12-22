FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY --chown=node:node --chmod=0644 server.mjs lookup.mjs ./

USER node
EXPOSE 8788

ENV FOOD_LOOKUP_HOST=0.0.0.0
ENV FOOD_LOOKUP_PORT=8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8788/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]
