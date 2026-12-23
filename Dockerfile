# Portfolio deployment: one container serves the dApp, the guardian API and a
# Koios proxy from a single origin (see guardian/src/web.ts). Preprod only.
# Secrets (GUARDIAN_MNEMONIC, DEMETER_API_KEY, ANTHROPIC_API_KEY,
# TELEGRAM_BOT_TOKEN, DATABASE_URL) come from the platform's variables, never
# from the image.
FROM node:22-slim
WORKDIR /app

# The off-chain library bundles the blueprint and is linked by the other two.
COPY .env ./.env
COPY blueprint ./blueprint
COPY off-chain ./off-chain
RUN cd off-chain && npm ci --no-fund --no-audit && npm run build

COPY frontend ./frontend
RUN cd frontend && npm ci --no-fund --no-audit && npx vite build

COPY guardian ./guardian
RUN cd guardian && npm ci --no-fund --no-audit

WORKDIR /app/guardian
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    STATIC_DIR=/app/frontend/dist \
    SETTINGS_FILE=/app/off-chain/settings.json \
    TRUST_PROXY=1
CMD ["./node_modules/.bin/tsx", "src/server.ts"]
