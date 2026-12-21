// Example usage (devnet). Requires env: THAW_VAULT, THAW_MINT,
// THAW_AGENT_KEYPAIR (devnet burner path). In a real SAK app:
//   import { SolanaAgentKit, KeypairWallet } from 'solana-agent-kit';
//   import ThawPlugin from 'solana-agent-kit-plugin-thaw';
//   const agent = new SolanaAgentKit(wallet, RPC_URL, {}).use(ThawPlugin);
//   const tools = createVercelAITools(agent, agent.actions);
// Standalone equivalent using the plugin methods directly:
import { createThawPlugin } from '../src/index.mjs';
const plugin = createThawPlugin();
const agent = { methods: {} };
plugin.initialize(agent);
console.log('policy:', await agent.methods.thawPolicy());
// In-cap (executes) / over-cap (freeze for human thaw):
// console.log(await agent.methods.thawPay({ amount: '3.5', recipient: '<merchant pubkey>' }));
// console.log(await agent.methods.thawProposePayment({ amount: '25', recipient: '<merchant pubkey>', purpose: 'dataset' }));
