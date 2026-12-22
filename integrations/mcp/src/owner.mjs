#!/usr/bin/env node
// Thaw Ticket OWNER/APPROVER CLI — the human side, deliberately separate
// from the agent MCP server. Run this yourself; NEVER put the approver
// keypair in the agent's MCP environment, or the agent can approve itself
// and the whole product is void. Devnet only by default.
//
// Usage:
//   THAW_VAULT=<pda> THAW_MINT=<mint> THAW_APPROVER_KEYPAIR=<path> \
//     node src/owner.mjs status <nonce>
//     node src/owner.mjs approve <nonce>   # signs the exact onchain action hash
//     node src/owner.mjs deny <nonce>      # owner key only
// Optional: THAW_RPC_URL (default devnet), THAW_PROGRAM_ID.
import { Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from '@solana/web3.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PROGRAM_ID, DEVNET_RPC, decodeVault, decodeTicket } from '../../thaw-client.mjs';

const [cmd, nonceArg] = process.argv.slice(2);
const env = process.env;
if (!['status', 'approve', 'deny'].includes(cmd) || nonceArg === undefined || !env.THAW_VAULT || !env.THAW_APPROVER_KEYPAIR) {
  console.error('usage: THAW_VAULT=<pda> THAW_APPROVER_KEYPAIR=<path> node src/owner.mjs status|approve|deny <nonce>');
  process.exit(2);
}
const conn = new Connection(env.THAW_RPC_URL ?? DEVNET_RPC, 'confirmed');
const programId = new PublicKey(env.THAW_PROGRAM_ID ?? PROGRAM_ID);
const vault = new PublicKey(env.THAW_VAULT);
const approver = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(env.THAW_APPROVER_KEYPAIR, 'utf8'))));
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const ticketPda = PublicKey.findProgramAddressSync(
  [Buffer.from('ticket'), vault.toBuffer(), u64(nonceArg)], programId)[0];
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const k = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

async function readTicket() {
  const info = await conn.getAccountInfo(ticketPda);
  if (!info) throw new Error(`ticket ${nonceArg} (${ticketPda}) not found on this cluster`);
  return decodeTicket(info.data);
}

const ticket = await readTicket();
console.log(JSON.stringify({ ticket: ticketPda.toBase58(), approver: approver.publicKey.toBase58(), ...ticket }, null, 1));
if (cmd === 'status') process.exit(0);

if (cmd === 'approve') {
  // Show exactly what is being signed; the program re-checks this hash,
  // quorum membership, distinctness, agent!=approver, expiry, policy version.
  const vaultInfo = await conn.getAccountInfo(vault);
  const policy = decodeVault(vaultInfo.data);
  console.log(`Approving ${ticket.kind} ticket ${nonceArg}: amount=${ticket.amount} recipient=${ticket.recipient} ` +
    `actionHash=${ticket.actionHash} approvals=${ticket.approvals.length}/${ticket.quorumRequired} ` +
    `expiry=${new Date(ticket.expiry * 1000).toISOString()} vaultQuorum=${policy.quorum}-of-${policy.approvers.length}`);
  if (approver.publicKey.toBase58() === policy.agent)
    throw new Error('refusing: this key is the AGENT key — agents cannot approve. Use a human approver key.');
  const ix = new TransactionInstruction({ programId,
    keys: [k(approver.publicKey, true, false), k(vault, false, false), k(ticketPda, false, true)],
    data: Buffer.concat([disc('thaw'), Buffer.from(ticket.actionHash, 'hex')]) });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [approver], { commitment: 'confirmed' });
  const after = await readTicket();
  console.log(JSON.stringify({ approved: true, signature: sig, status: after.status,
    approvals: after.approvals, quorumRequired: after.quorumRequired,
    explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet` }, null, 1));
} else { // deny (owner only, enforced onchain)
  const ix = new TransactionInstruction({ programId,
    keys: [k(approver.publicKey, true, false), k(vault, false, false), k(ticketPda, false, true)],
    data: disc('deny') });
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(ix), [approver], { commitment: 'confirmed' });
  console.log(JSON.stringify({ denied: true, signature: sig, status: (await readTicket()).status,
    explorer: `https://explorer.solana.com/tx/${sig}?cluster=devnet` }, null, 1));
}
