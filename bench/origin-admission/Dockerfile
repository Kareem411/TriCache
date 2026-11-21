FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /workspace
COPY bench/origin-admission/package.json bench/origin-admission/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY dist ./dist
COPY bench/origin-admission ./bench/origin-admission
WORKDIR /workspace/bench/origin-admission
ENTRYPOINT ["node", "--max-old-space-size=96"]
