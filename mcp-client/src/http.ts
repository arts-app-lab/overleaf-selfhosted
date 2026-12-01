#!/usr/bin/env node
// Streamable-HTTP entry point for hosting the MCP server next to Overleaf (the `mcp`
// container). See hosted.ts for the two ways in: OAuth with each person's own
// Overleaf account, or the shared MCP_TOKEN for admin / automation.
import { HOME_DIR } from "./config.js";
import { createHostedServer } from "./hosted.js";

const PORT = Number(process.env.MCP_PORT ?? 8765);
const HOST = process.env.MCP_HOST ?? "0.0.0.0";
const TOKEN = process.env.MCP_TOKEN ?? "";
if (TOKEN.length < 16) {
  process.stderr.write("MCP_TOKEN must be set (16+ characters); `bun run setup` generates one.\n");
  process.exit(1);
}
const domain = process.env.OVERLEAF_DOMAIN;
const publicUrl =
  process.env.MCP_PUBLIC_URL || process.env.OVERLEAF_SITE_URL || (domain ? `https://${domain}` : "") || `http://127.0.0.1:${PORT}`;

const { server } = createHostedServer({ token: TOKEN, publicUrl, homeDir: HOME_DIR });
server.listen(PORT, HOST, () =>
  process.stderr.write(`overleaf MCP on http://${HOST}:${PORT}/mcp (public ${publicUrl}/mcp, OAuth issuer ${publicUrl})\n`),
);
