#!/usr/bin/env node
// Create a thaw-vault on Solana DEVNET and print the env block for the
// agent MCP server + owner CLI. Human-run, once per vault. The owner key
// stays with the human; only the agent key goes in the MCP environment.
//
// Required env: THAW_OWNER_KEYPAIR (path), THAW_AGENT_PUBKEY,
//   THAW_ALLOWLIST (comma-separated recipient pubkeys)
// Optional: THAW_MINT (existing mint; omit to create a 6-dec demo mint),
//   THAW_PER_TX_CAP (base units, default 5000000 = 5.0),
//   THAW_DAILY_CAP (default 100000000), THAW_VELOCITY_WINDOW_SECS (600),
//   THAW_VELOCITY_THRESHOLD (10000000; 0/0 disables),
//   THAW_APPROVERS (comma-separated; default owner only = 1-of-1),
//   THAW_QUORUM (default 1), THAW_FUND (base units to mint into vault,
//   only when this owner is mint authority), THAW_RPC_URL, THAW_PROGRAM_ID.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PROGRAM_ID, DEVNET_RPC } from '../../thaw-client.mjs';

const env = process.env;
if (!env.THAW_OWNER_KEYPAIR || !env.THAW_AGENT_PUBKEY || !env.THAW_ALLOWLIST) {
  console.error('required: THAW_OWNER_KEYPAIR, THAW_AGENT_PUBKEY, THAW_ALLOWLIST (comma-separated pubkeys)');
  process.exit(2);
}
const conn = new Connection(env.THAW_RPC_URL ?? DEVNET_RPC, 'confirmed');
const programId = new PublicKey(env.THAW_PROGRAM_ID ?? PROGRAM_ID);
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env.THAW_OWNER_KEYPAIR, 'utf8'))));
const agent = new PublicKey(env.THAW_AGENT_PUBKEY);
const allowlist = env.THAW_ALLOWLIST.split(',').map((s) => new PublicKey(s.trim()));
const approvers = env.THAW_APPROVERS ? env.THAW_APPROVERS.split(',').map((s) => new PublicKey(s.trim())) : [owner.publicKey];
const quorum = Number(env.THAW_QUORUM ?? 1);
const perTxCap = BigInt(env.THAW_PER_TX_CAP ?? '5000000');
const dailyCap = BigInt(env.THAW_DAILY_CAP ?? '100000000');
const velocityWindowSecs = BigInt(env.THAW_VELOCITY_WINDOW_SECS ?? '600');
const velocityThreshold = BigInt(env.THAW_VELOCITY_THRESHOLD ?? '10000000');

const mint = env.THAW_MINT ? new PublicKey(env.THAW_MINT)
  : await createMint(conn, owner, owner.publicKey, null, 6);
const [vault] = PublicKey.findProgramAddressSync(
  [Buffer.from('vault'), owner.publicKey.toBuffer(), mint.toBuffer()], programId);
const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
for (const recip of allowlist) await getOrCreateAssociatedTokenAccount(conn, owner, mint, recip);

const disc = createHash('sha256').update('global:initialize_vault').digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const vecPk = (pks) => Buffer.concat([Buffer.from([pks.length, 0, 0, 0]), ...pks.map((p) => p.toBuffer())]);
const k = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const ix = new TransactionInstruction({ programId,
  keys: [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
    k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
  data: Buffer.concat([disc, agent.toBuffer(), u64(perTxCap), u64(dailyCap), i64(velocityWindowSecs),
    u64(velocityThreshold), vecPk(allowlist), vecPk(approvers), Buffer.from([quorum])]) });
const signature = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [owner], { commitment: 'confirmed' });
let fundSignature = null;
if (env.THAW_FUND) fundSignature = await mintTo(conn, owner, mint, vaultToken, owner, BigInt(env.THAW_FUND));

console.log(JSON.stringify({
  cluster: 'devnet', programId: programId.toBase58(), vault: vault.toBase58(), mint: mint.toBase58(),
  owner: owner.publicKey.toBase58(), agent: agent.toBase58(), approvers: approvers.map(String), quorum,
  perTxCap: String(perTxCap), dailyCap: String(dailyCap),
  velocityWindowSecs: String(velocityWindowSecs), velocityThreshold: String(velocityThreshold),
  allowlist: allowlist.map(String), signature, fundSignature,
  explorer: `https://explorer.solana.com/address/${vault}?cluster=devnet`,
  agentMcpEnv: { THAW_VAULT: vault.toBase58(), THAW_MINT: mint.toBase58(),
    THAW_AGENT_KEYPAIR: '<path to agent keypair — agent key only, never an approver key>' },
  ownerCliEnv: { THAW_VAULT: vault.toBase58(), THAW_APPROVER_KEYPAIR: '<path to YOUR approver keypair — keep out of the agent environment>' },
}, null, 1));
