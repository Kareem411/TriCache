FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /workspace
ENV CI=true PNPM_SKIP_UPDATE_CHECK=true
RUN npm install --global pnpm@11.22.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY bench/compare/package.json ./bench/compare/package.json
RUN pnpm --filter @tricache/benchmark... install --prod --frozen-lockfile --ignore-scripts
COPY dist ./dist
COPY bench/compare ./bench/compare
COPY examples/production-service ./examples/production-service
WORKDIR /workspace/examples/production-service
USER 1000:1000
ENTRYPOINT ["node", "--max-old-space-size=96"]
