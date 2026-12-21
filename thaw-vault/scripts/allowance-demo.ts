// Native Solana Allowances composition demo (devnet only).
// SUPERSEDED by the tested JS version: ../../integrations/allowance/
// allowance-demo.mjs (run 21 Dec 2026, evidence results.md there).
// This TS sketch is kept for reference; it had bugs (un-awaited async
// signerFromFile/connect, un-awaited async instruction builders) and
// assumed Circle devnet USDC + keys/owner.json that don't exist here.
//
// Shows the in-cap half of Thaw Ticket composing on the audited native
// Subscriptions & Allowances program (De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44)
// instead of reinventing capped delegation: owner creates a fixed
// delegation to the agent; agent pulls within cap; over-cap pull is
// refused by the program — that is where a Thaw Vault frozen ticket
// takes over (propose_payment -> owner thaw -> execute_thawed).
//
// Working pins (verified 21 Dec 2026; latest plugins need kit ^8 and
// peer-conflict with subscriptions 0.5.0's kit ^7):
//   @solana/kit 7.0.0, @solana/kit-plugin-rpc 0.15.0,
//   @solana/kit-plugin-signer 0.13.0, @solana/subscriptions 0.5.0,
//   @solana-program/token 0.15.0 — see integrations/allowance/package.json.
import { address, createClient } from "@solana/kit";
import { solanaDevnetRpc } from "@solana/kit-plugin-rpc";
import { signerFromFile } from "@solana/kit-plugin-signer";
import { subscriptionsProgram, findSubscriptionAuthorityPda, findFixedDelegationPda, UNKNOWN_INIT_ID } from "@solana/subscriptions";
import { findAssociatedTokenPda, getCreateAssociatedTokenIdempotentInstructionAsync, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

const USDC = address("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"); // devnet USDC
const connect = (f: string) =>
  createClient().use(signerFromFile(f)).use(solanaDevnetRpc()).use(subscriptionsProgram());

const owner = await connect("keys/owner.json");
const agent = await connect("keys/agent.json");
const nonce = 0n;

// 0. Init Subscription Authority if needed (one-time per owner+mint).
const { initialized } = await owner.subscriptions.queries.isSubscriptionAuthorityInitialized(
  owner.identity.address, USDC);
if (!initialized) {
  const [userAta] = await findAssociatedTokenPda({
    mint: USDC, owner: owner.identity.address, tokenProgram: TOKEN_PROGRAM_ADDRESS });
  await owner.sendTransaction([
    await owner.subscriptions.instructions.initSubscriptionAuthority({
      tokenMint: USDC, tokenProgram: TOKEN_PROGRAM_ADDRESS, userAta }),
  ]);
  console.log("subscription authority initialized");
}

// 1. Owner grants agent a 12 USDC total allowance for 7 days (daily-cap analogue).
await owner.subscriptions.instructions.createFixedDelegation({
  delegatee: agent.identity.address,
  tokenMint: USDC,
  nonce,
  amount: 12_000_000n,
  expiryTs: BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400),
}).sendTransaction();
console.log("fixed delegation created: agent may pull up to 12 USDC");

const [authority] = await findSubscriptionAuthorityPda({ user: owner.identity.address, tokenMint: USDC });
const [delegationPda] = await findFixedDelegationPda({
  subscriptionAuthority: authority, delegator: owner.identity.address,
  delegatee: agent.identity.address, nonce });
const ata = (o: typeof authority) =>
  findAssociatedTokenPda({ mint: USDC, owner: o, tokenProgram: TOKEN_PROGRAM_ADDRESS }).then(([a]) => a);

// 2. Agent pulls 3 USDC in-cap, no new owner signature.
const { context } = await agent.sendTransaction([
  await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer: agent.payer, owner: agent.identity.address, mint: USDC }),
  await agent.subscriptions.instructions.transferFixed({
    amount: 3_000_000n, delegationPda, delegator: owner.identity.address,
    delegatorAta: await ata(owner.identity.address),
    receiverAta: await ata(agent.identity.address),
    tokenMint: USDC, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
]);
console.log("agent pulled 3 USDC in-cap, tx", context.signature);

// 3. Over-cap pull (remaining 9, tries 50) must be refused by the program.
//    In the product this is where propose_payment freezes a Thaw ticket.
try {
  await agent.sendTransaction([
    await agent.subscriptions.instructions.transferFixed({
      amount: 50_000_000n, delegationPda, delegator: owner.identity.address,
      delegatorAta: await ata(owner.identity.address),
      receiverAta: await ata(agent.identity.address),
      tokenMint: USDC, tokenProgram: TOKEN_PROGRAM_ADDRESS }),
  ]);
  console.log("UNEXPECTED: over-cap pull succeeded");
} catch (e) {
  console.log("over-cap pull refused as expected -> freeze a Thaw ticket instead");
}
export { UNKNOWN_INIT_ID }; // referenced for bundled-init variant
