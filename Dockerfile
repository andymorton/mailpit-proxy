# Node 22.18+ runs the TypeScript sources directly; there is no build step.
FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8091 \
    SMTP_HOST=mailpit \
    SMTP_PORT=1025

USER node
EXPOSE 8091
HEALTHCHECK --interval=10s --timeout=3s CMD wget -qO- http://127.0.0.1:${PORT}/health || exit 1
CMD ["node", "src/main.ts"]
