# Build and run with Bun for Dokku (or any Docker host)
FROM oven/bun:1 AS base
WORKDIR /app

# Install dependencies (root + dashboard workspace). Optional dependencies must stay on:
# the Claude Agent SDK ships its native binary as one.
COPY package.json bun.lock* ./
COPY dashboard/package.json dashboard/
RUN bun install --frozen-lockfile

# Copy source
COPY src ./src
COPY scripts ./scripts
COPY drizzle ./drizzle
COPY tsconfig.json drizzle.config.ts ./
COPY dashboard ./dashboard

# Build dashboard and typecheck
RUN bun run build

# Production: run server (serves dashboard from dashboard/dist, uses PORT from env)
ENV NODE_ENV=production
ENV DATA_DIR=/app/data
EXPOSE 4108
CMD ["bun", "run", "start"]
