# Integrations (prepared locally; nothing submitted externally)
- `thaw-client.mjs` — shared devnet client (pay/propose/status/execute+receipt)
- `mcp/` — MCP server + server.json (Registry-ready, pending owner go)
- `sak-plugin/` — Solana Agent Kit plugin (pending owner go for upstream PR)
- `scripts/devnet-receipt-demo.mjs` — full devnet arc; output `devnet-receipt.json`
Tests: `npm test` (client + MCP protocol/demo + SAK plugin, mocks labelled).
