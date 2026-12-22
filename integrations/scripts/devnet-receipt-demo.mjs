// Devnet end-to-end: vault -> in-cap pay -> over-cap freeze -> OWNER thaw
// (outside agent session) -> agent executes -> Thaw Receipt with real
// executionTx -> open verify. Devnet only, demo-USD mint, zero real cost.
// Funder/owner = keys/deployer.json (devnet burner, fauceted by Olly).
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { ThawClient, PROGRAM_ID, DEVNET_RPC } from '../thaw-client.mjs';
import { generateApproverKey, verifyReceipt } from '../../receipt/receipt.mjs';

const conn = new Connection(DEVNET_RPC, 'confirmed');
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../../keys/deployer.json', import.meta.url), 'utf8'))));
const agent = Keypair.generate(), merchant = Keypair.generate();
const log = (...a) => console.log(...a);
log('owner/funder', owner.publicKey.toBase58(), 'balance SOL', (await conn.getBalance(owner.publicKey)) / LAMPORTS_PER_SOL);

await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({
  fromPubkey: owner.publicKey, toPubkey: agent.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [owner], { commitment: 'confirmed' });
const mint = await createMint(conn, owner, owner.publicKey, null, 6);
const programId = new PublicKey(PROGRAM_ID);
const [vault] = PublicKey.findProgramAddressSync([Buffer.from('vault'), owner.publicKey.toBuffer(), mint.toBuffer()], programId);
const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant.publicKey);
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const k = (pubkey, s, w) => ({ pubkey, isSigner: s, isWritable: w });
const allowlist = Buffer.concat([Buffer.from([1, 0, 0, 0]), merchant.publicKey.toBuffer()]);
await sendAndConfirmTransaction(conn, new Transaction().add(new TransactionInstruction({
  programId, keys: [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
    k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
  data: Buffer.concat([disc('initialize_vault'), agent.publicKey.toBuffer(), u64(5_000_000), u64(12_000_000), i64(600), u64(5_000_000), allowlist, Buffer.from([0,0,0,0,0])]),
})), [owner], { commitment: 'confirmed' });
await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);
log('vault', vault.toBase58(), 'mint', mint.toBase58(), 'agent', agent.publicKey.toBase58(), 'merchant', merchant.publicKey.toBase58());

const issuerKey = generateApproverKey();
const client = new ThawClient({ vault: vault.toBase58(), mint: mint.toBase58(), agentKeypair: agent,
  issuer: { privateKeyPem: issuerKey.privateKeyPem, id: 'thaw-devnet-demo-issuer' },
  ownerId: owner.publicKey.toBase58(), agentId: agent.publicKey.toBase58() });

log('policy', JSON.stringify(await client.getPolicy()));
log('in-cap pay 3.0:', JSON.stringify(await client.pay({ amount: '3000000', recipient: merchant.publicKey.toBase58() })));
const frozen = await client.proposePayment({ amount: '25000000', recipient: merchant.publicKey.toBase58(), purpose: 'buy premium dataset (devnet demo)' });
log('frozen ticket:', JSON.stringify(frozen));
// OWNER thaw — separate signer, exact action hash. Never available to agent/MCP.
const thawTx = new Transaction().add(new TransactionInstruction({
  programId, keys: [k(owner.publicKey, true, false), k(vault, false, false), k(client.ticketPda(frozen.nonce), false, true)],
  data: Buffer.concat([disc('thaw'), Buffer.from(frozen.actionHash, 'hex')]) }));
log('owner thaw tx:', await sendAndConfirmTransaction(conn, thawTx, [owner], { commitment: 'confirmed' }));
log('status after thaw:', JSON.stringify(await client.ticketStatus(frozen.nonce)));
const executed = await client.execute({ nonce: frozen.nonce, recipient: merchant.publicKey.toBase58(), purpose: 'buy premium dataset (devnet demo)', amountDisplay: '25.00' });
log('executed:', executed.signature, executed.explorer);
const verdict = verifyReceipt(executed.receipt, { issuerPublicKeyPem: issuerKey.publicKeyPem });
log('receipt verify:', JSON.stringify(verdict), 'executionTx in receipt:', executed.receipt.payload.executionTx);
writeFileSync(new URL('../devnet-receipt.json', import.meta.url),
  JSON.stringify({ receipt: executed.receipt, issuerPublicKeyPem: issuerKey.publicKeyPem, vault: vault.toBase58(), mint: mint.toBase58() }, null, 1));
log('wrote integrations/devnet-receipt.json; owner balance SOL', (await conn.getBalance(owner.publicKey)) / LAMPORTS_PER_SOL);
