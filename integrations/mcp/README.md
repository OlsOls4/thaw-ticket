# thaw-ticket-mcp
MCP server (stdio): agents spend in-cap on Solana devnet; over-cap payments
freeze until a human thaws that exact ticket. **No approve tool by design.**
Tools: thaw_policy, thaw_pay, thaw_propose_payment, thaw_ticket_status,
thaw_execute, thaw_verify_receipt.
Run: `THAW_DEMO=1 node src/server.mjs` (labelled demo) or set THAW_VAULT,
THAW_MINT, THAW_AGENT_KEYPAIR for devnet. Registry metadata: server.json
(publish pending owner go: npm first with mcpName, then mcp-publisher).
