// One-time devnet demo setup for the UI devnet mode (gap 3):
// creates/reuses demo agent+merchant burners (keys/, gitignored), a
// self-minted demo-USD mint and a thaw-vault (per-tx cap 5, daily 12,
// allowlist = merchant) funded with 1,000 demo-USD. Writes
// ui/devnet-config.json. Devnet only, zero real cost; owner/funder =
// keys/deployer.json. Idempotent: reuses existing config if vault lives.
// Run: node ui/devnet-setup.mjs   then   THAW_MODE=devnet npm run demo
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const require = createRequire(new URL('../integrations/package.json', import.meta.url));
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require('@solana/spl-token');
import { PROGRAM_ID, DEVNET_RPC } from '../integrations/thaw-client.mjs';

const conn = new Connection(DEVNET_RPC, 'confirmed');
const programId = new PublicKey(PROGRAM_ID);
const configUrl = new URL('./devnet-config.json', import.meta.url);
const loadOrCreate = (name) => {
  const url = new URL(`../keys/${name}`, import.meta.url);
  if (existsSync(url)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(url, 'utf8'))));
  const kp = Keypair.generate();
  writeFileSync(url, JSON.stringify([...kp.secretKey]));
  console.log('created burner', name, kp.publicKey.toBase58());
  return kp;
};
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../keys/deployer.json', import.meta.url), 'utf8'))));
const agent = loadOrCreate('devnet-demo-agent.json');
const merchant = loadOrCreate('devnet-demo-merchant.json');

if (existsSync(configUrl)) {
  const cfg = JSON.parse(readFileSync(configUrl, 'utf8'));
  const info = await conn.getAccountInfo(new PublicKey(cfg.vault));
  // Pre-velocity vaults (411B layout) are unreadable by the upgraded
  // program (781B); recreate instead of reusing a broken demo vault.
  if (info && info.data.length >= 781) { console.log('reusing existing devnet demo vault', cfg.vault, 'mint', cfg.mint); process.exit(0); }
  console.log(info ? 'config vault is pre-velocity layout; recreating' : 'config vault not onchain; recreating');
}
console.log('owner/funder', owner.publicKey.toBase58(), 'balance', (await conn.getBalance(owner.publicKey)) / LAMPORTS_PER_SOL, 'SOL');
if ((await conn.getBalance(agent.publicKey)) < 0.02 * LAMPORTS_PER_SOL) {
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({
    fromPubkey: owner.publicKey, toPubkey: agent.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [owner], { commitment: 'confirmed' });
  console.log('funded agent 0.05 devnet SOL');
}
const mint = await createMint(conn, owner, owner.publicKey, null, 6);
const [vault] = PublicKey.findProgramAddressSync([Buffer.from('vault'), owner.publicKey.toBuffer(), mint.toBuffer()], programId);
const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant.publicKey);
const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const k = (pubkey, s, w) => ({ pubkey, isSigner: s, isWritable: w });
const allowlist = Buffer.concat([Buffer.from([1, 0, 0, 0]), merchant.publicKey.toBuffer()]);
const initSig = await sendAndConfirmTransaction(conn, new Transaction().add(new TransactionInstruction({
  programId,
  keys: [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
         k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
  data: Buffer.concat([disc('initialize_vault'), agent.publicKey.toBuffer(), u64(5_000_000), u64(12_000_000), i64(600), u64(5_000_000), allowlist, Buffer.from([0,0,0,0,0])]), // velocity 600s, threshold = per-tx cap
})), [owner], { commitment: 'confirmed' });
await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);
const config = { mode: 'devnet', rpcUrl: DEVNET_RPC, programId: PROGRAM_ID, vault: vault.toBase58(),
  mint: mint.toBase58(), threshold: '5.00', perTxCapBaseUnits: '5000000', dailyCapBaseUnits: '12000000', velocityWindowSecs: 600, velocityThresholdBaseUnits: '5000000',
  owner: owner.publicKey.toBase58(), agent: agent.publicKey.toBase58(), merchant: merchant.publicKey.toBase58(),
  initTx: initSig, createdAt: new Date().toISOString(),
  note: 'Devnet demo: self-minted demo-USD, demo burner keys, no real funds.' };
writeFileSync(configUrl, JSON.stringify(config, null, 1));
console.log('devnet demo vault', config.vault, 'mint', config.mint, 'init tx', initSig);
console.log('wrote ui/devnet-config.json — run: THAW_MODE=devnet npm run demo');
