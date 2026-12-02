# The MCP server over streamable HTTP (src/http.ts), run from source by bun.
FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
ENV MCP_PORT=8765 OVERLEAF_HOME_DIR=/data
EXPOSE 8765
# Numeric ids (hadolint DL3066): 1000:1000 is the bun user in oven/bun.
RUN mkdir -p /data && chown 1000:1000 /data
USER 1000:1000
CMD ["bun", "src/http.ts"]
