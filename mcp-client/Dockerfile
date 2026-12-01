# The MCP server over streamable HTTP (src/http.ts), run from source by bun.
FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
ENV MCP_PORT=8765 OVERLEAF_HOME_DIR=/data
EXPOSE 8765
RUN mkdir -p /data && chown bun:bun /data
USER bun
CMD ["bun", "src/http.ts"]
