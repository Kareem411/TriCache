FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
WORKDIR /workspace
ENV CI=true PNPM_SKIP_UPDATE_CHECK=true
RUN npm install --global pnpm@11.22.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY bench/compare/package.json ./bench/compare/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
CMD ["sh", "-lc", "pnpm typecheck:all && pnpm lint && pnpm lint:bench && pnpm test --reporter=dot && pnpm build && pnpm check:package && node scripts/check-production-start.mjs && node scripts/check-spill-crash.mjs"]
