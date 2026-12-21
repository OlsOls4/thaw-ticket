// Native Solana Allowances composition demo — TESTED on devnet
// (council wave 3, gap 4). In-cap half of Thaw Ticket composing on the
// audited Subscriptions & Allowances program
// (De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44, same ID devnet/mainnet)
// instead of reinventing capped delegation: owner creates a fixed
// delegation to the agent; agent pulls within cap unaided; over-cap pull
// is refused by the program — that is where a Thaw Vault frozen ticket
// takes over (propose_payment -> owner thaw -> execute_thawed).
//
// Self-minted demo-USD (6dp, labelled) instead of Circle devnet USDC so
// the demo is self-contained zero-cost. Devnet only, no real funds.
// Pinned: @solana/kit 7.0.0, @solana/subscriptions 0.5.0,
// kit-plugin-rpc 0.15.0, kit-plugin-signer 0.13.0, @solana-program/token
// 0.15.0 (latest plugins require kit ^8 — peer conflict, hence pins).
// Run: cd integrations/allowance && npm i && npm run demo
// Writes results.json + results.md next to this script.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { address, createClient } from '@solana/kit';
import { solanaDevnetRpc } from '@solana/kit-plugin-rpc';
import { signerFromFile } from '@solana/kit-plugin-signer';
import { subscriptionsProgram, findSubscriptionAuthorityPda, findFixedDelegationPda } from '@solana/subscriptions';
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';

const require = createRequire(new URL('../package.json', import.meta.url));
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync } = require('@solana/spl-token');

const conn = new Connection('https://api.devnet.solana.com', 'confirmed');
const ownerKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../../keys/deployer.json', import.meta.url), 'utf8'))));
const agentKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../../keys/devnet-demo-agent.json', import.meta.url), 'utf8'))));
const merchantKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../../keys/devnet-demo-merchant.json', import.meta.url), 'utf8'))));
const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
const sigOf = (r) => r?.context?.signature ?? r?.signature ?? String(r);
const steps = [];
const record = (label, ok, detail, sig = null) => {
  steps.push({ label, ok, detail, sig, explorer: sig ? explorer(sig) : null });
  console.log(`${ok ? 'OK  ' : 'FAIL'} ${label} — ${detail}${sig ? ' ' + sig : ''}`);
};

const startBalance = await conn.getBalance(ownerKp.publicKey);
console.log('owner', ownerKp.publicKey.toBase58(), 'agent', agentKp.publicKey.toBase58(), 'merchant', merchantKp.publicKey.toBase58());
if ((await conn.getBalance(agentKp.publicKey)) < 0.02 * LAMPORTS_PER_SOL) {
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({
    fromPubkey: ownerKp.publicKey, toPubkey: agentKp.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [ownerKp], { commitment: 'confirmed' });
  console.log('funded agent 0.05 devnet SOL');
}
// Self-minted demo-USD; owner holds 1,000.
const mint = await createMint(conn, ownerKp, ownerKp.publicKey, null, 6);
const ownerAta = (await getOrCreateAssociatedTokenAccount(conn, ownerKp, mint, ownerKp.publicKey)).address;
await mintTo(conn, ownerKp, mint, ownerAta, ownerKp, 1_000_000_000);
const merchantAta = getAssociatedTokenAddressSync(mint, merchantKp.publicKey);
console.log('demo mint', mint.toBase58(), 'owner ATA funded 1000 demo-USD');

const connect = async (file) => await createClient()
  .use(signerFromFile(fileURLToPath(new URL(file, import.meta.url))))
  .use(solanaDevnetRpc()).use(subscriptionsProgram());
const owner = await connect('../../keys/deployer.json');
const agent = await connect('../../keys/devnet-demo-agent.json');
const MINT = address(mint.toBase58());
const nonce = BigInt(Date.now()); // fresh delegation per run

// 0. Init Subscription Authority if needed (once per owner+mint; new mint each run).
const { initialized } = await owner.subscriptions.queries.isSubscriptionAuthorityInitialized(owner.identity.address, MINT);
if (!initialized) {
  const r = await owner.subscriptions.instructions.initSubscriptionAuthority({
    tokenMint: MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS, userAta: address(ownerAta.toBase58()) }).sendTransaction();
  record('initSubscriptionAuthority', true, 'per-mint authority PDA + SPL delegate approval', sigOf(r));
} else record('initSubscriptionAuthority', true, 'already initialized for this mint');

// 1. Owner grants agent a 12 demo-USD fixed allowance for 7 days.
{
  const r = await owner.subscriptions.instructions.createFixedDelegation({
    delegatee: agent.identity.address, tokenMint: MINT, nonce,
    amount: 12_000_000n, expiryTs: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400),
  }).sendTransaction();
  record('createFixedDelegation 12 demo-USD / 7d', true, 'agent may pull up to 12 total, no per-pull owner signature', sigOf(r));
}
const [authority] = await findSubscriptionAuthorityPda({ user: owner.identity.address, tokenMint: MINT });
const [delegationPda] = await findFixedDelegationPda({
  subscriptionAuthority: authority, delegator: owner.identity.address, delegatee: agent.identity.address, nonce });
const pull = async (amount) => agent.sendTransaction([
  await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: agent.payer, owner: address(merchantKp.publicKey.toBase58()), mint: MINT }),
  await agent.subscriptions.instructions.transferFixed({
    amount, delegationPda, delegator: owner.identity.address,
    delegatorAta: address(ownerAta.toBase58()), receiverAta: address(merchantAta.toBase58()),
    tokenMint: MINT, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
]);
const bal = async (a) => Number((await conn.getTokenAccountBalance(a)).value.amount) / 1e6;

// 2. Agent pulls 3 in-cap, unaided.
{
  const before = await bal(merchantAta).catch(() => 0);
  const r = await pull(3_000_000n);
  const delta = (await bal(merchantAta)) - before;
  record('transferFixed 3 in-cap (agent unaided)', delta === 3, `merchant received ${delta} demo-USD`, sigOf(r));
}
// 3. Over-cap pull (remaining 9, tries 50) refused -> Thaw ticket territory.
try {
  const r = await pull(50_000_000n);
  record('transferFixed 50 over-cap', false, 'UNEXPECTED: over-cap pull succeeded', sigOf(r));
} catch (e) {
  record('transferFixed 50 over-cap refused', true,
    `program refused (${String(e?.message ?? e).slice(0, 140)}); in product, propose_payment freezes a Thaw ticket for human thaw`);
}
// 4. Pull remaining 9 exactly, then 1 more must refuse (allowance exhausted).
{
  const r = await pull(9_000_000n);
  record('transferFixed 9 (remaining allowance)', true, 'allowance now exhausted (12/12)', sigOf(r));
  try {
    const r2 = await pull(1_000_000n);
    record('transferFixed 1 after exhaustion', false, 'UNEXPECTED: pull past allowance succeeded', sigOf(r2));
  } catch (e) {
    record('transferFixed 1 after exhaustion refused', true, `program refused (${String(e?.message ?? e).slice(0, 140)})`);
  }
}
const endBalance = await conn.getBalance(ownerKp.publicKey);
const out = {
  demo: 'Native Solana Allowances composition (Subscriptions program)', cluster: 'devnet',
  program: 'De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44', mint: mint.toBase58(),
  owner: ownerKp.publicKey.toBase58(), agent: agentKp.publicKey.toBase58(), merchant: merchantKp.publicKey.toBase58(),
  delegationPda: String(delegationPda), nonce: String(nonce),
  merchantBalanceDemoUsd: await bal(merchantAta),
  ownerSolSpent: (startBalance - endBalance) / LAMPORTS_PER_SOL,
  ranAt: new Date().toISOString(), steps,
};
writeFileSync(new URL('./results.json', import.meta.url), JSON.stringify(out, null, 1));
writeFileSync(new URL('./results.md', import.meta.url), [
  '# Native Allowances composition — devnet evidence',
  '',
  `Run ${out.ranAt}. Subscriptions program \`${out.program}\`, self-minted demo-USD mint \`${out.mint}\` (labelled, no real funds).`,
  `Owner \`${out.owner}\` → agent \`${out.agent}\` fixed delegation 12 demo-USD/7d, delegation PDA \`${out.delegationPda}\`.`,
  `Merchant final balance ${out.merchantBalanceDemoUsd} demo-USD (3 + 9 pulled; 50 over-cap and post-exhaustion 1 refused).`,
  `Owner devnet SOL spent (rent+fees): ${out.ownerSolSpent}.`,
  '',
  ...steps.map(s => `- ${s.ok ? '✅' : '❌'} **${s.label}** — ${s.detail}${s.sig ? ` ([tx](${s.explorer}))` : ''}`),
  '',
  'Composition story: Allowances covers capped in-cap delegation from the owner wallet;',
  'Thaw Vault is the freeze/thaw adapter for over-cap exact-action approval and policy-change',
  'freeze, which Allowances does not provide. Reproduce: `cd integrations/allowance && npm i && npm run demo`.',
  '',
].join('\n'));
console.log('wrote integrations/allowance/results.json + .md; owner SOL spent', out.ownerSolSpent);
if (steps.some(s => !s.ok)) process.exit(1);
