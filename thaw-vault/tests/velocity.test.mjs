// Onchain velocity aggregation tests (split-payment defence in the
// program itself, not just SDK/lab). Local validator (default) or devnet.
// Usage: RPC_URL=http://127.0.0.1:8899 node tests/velocity.test.mjs
//        RPC_URL=https://api.devnet.solana.com FUNDER=../../keys/deployer.json node tests/velocity.test.mjs
// Vault policy: per-tx cap 10, daily cap 100, velocity window 30s,
// velocity threshold 10 (all demo-USD base units x1e6). Slices of 9.99
// to the same recipient+purpose must aggregate and freeze; different
// recipient/purpose and post-expiry payments must pass; a thawed policy
// raise must NOT reset the window; a 5th live key must fail closed.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID || "BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g");
const conn = new Connection(RPC, "confirmed");
const disc = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const ix = (name, keys, data) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([disc(name), data]) });
const k = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });
const purposeHash = (p) => createHash("sha256").update(p).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const txs = {};
async function expectOk(label, tx, signers) {
  try {
    const sig = await sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
    txs[label] = sig; passed++; console.log(`PASS ${label}  ${sig}`); return sig;
  } catch (e) { failed++; console.log(`FAIL ${label}: ${e.message?.slice(0, 300)}`); if (e.logs) console.log(e.logs.slice(-6).join("\n")); return null; }
}
async function expectFail(label, tx, signers, needle) {
  try {
    const sig = await sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
    failed++; console.log(`FAIL ${label}: unexpectedly succeeded ${sig}`);
  } catch (e) {
    const logs = (e.logs || []).join("\n") + e.message;
    if (needle && !logs.includes(needle)) { failed++; console.log(`FAIL ${label}: failed but without "${needle}": ${logs.slice(-300)}`); }
    else { passed++; console.log(`PASS ${label} (rejected as expected)`); }
  }
}

async function main() {
  console.log(`RPC ${RPC} program ${PROGRAM_ID}`);
  const owner = Keypair.generate(), agent = Keypair.generate();
  const merchant = Keypair.generate(), merchant2 = Keypair.generate();

  if (process.env.FUNDER) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER, "utf8"))));
    console.log("funder", funder.publicKey.toBase58(), "balance SOL", (await conn.getBalance(funder.publicKey)) / LAMPORTS_PER_SOL);
    for (const kp of [owner, agent]) {
      await expectOk(`fund ${kp.publicKey.toBase58().slice(0, 6)}`,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: 0.06 * LAMPORTS_PER_SOL })), [funder]);
    }
  } else {
    for (const kp of [owner, agent]) {
      const sig = await conn.requestAirdrop(kp.publicKey, 10 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    console.log("airdrop ok (local validator)");
  }

  const mint = await createMint(conn, owner, owner.publicKey, null, 6);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.publicKey.toBuffer(), mint.toBuffer()], PROGRAM_ID);
  const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
  const merchantToken = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant.publicKey)).address;
  const merchant2Token = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant2.publicKey)).address;

  const PER_TX = 10_000_000, DAILY = 100_000_000, VEL_WINDOW = 30, VEL_THRESHOLD = 10_000_000;
  const allowlist = Buffer.concat([Buffer.from([2, 0, 0, 0]), merchant.publicKey.toBuffer(), merchant2.publicKey.toBuffer()]);
  await expectOk("initialize_vault velocity 30s threshold 10", new Transaction().add(ix("initialize_vault",
    [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
     k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
    Buffer.concat([agent.publicKey.toBuffer(), u64(PER_TX), u64(DAILY), i64(VEL_WINDOW), u64(VEL_THRESHOLD), allowlist, Buffer.from([0,0,0,0,0])]))), [owner]);
  await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);
  const bal = async (a) => Number((await conn.getTokenAccountBalance(a)).value.amount);

  const pay = (amount, recipToken, purpose) => new Transaction().add(ix("agent_pay",
    [k(agent.publicKey, true, false), k(vault, false, true), k(vaultToken, false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.concat([u64(amount), purposeHash(purpose)])));
  const SLICE = 9_990_000;

  // Split-payment: first slice releases, second aggregates over threshold.
  await expectOk("slice 1: 9.99 merchant/dataset releases", pay(SLICE, merchantToken, "dataset"), [agent]);
  await expectFail("slice 2: 9.99 same recipient+purpose freezes", pay(SLICE, merchantToken, "dataset"), [agent], "OverVelocityAggregate");

  // Frozen path: agent proposes the slice as a ticket, owner thaws, executes.
  let nonce = 0;
  const ticketPda = (n) => PublicKey.findProgramAddressSync([Buffer.from("ticket"), vault.toBuffer(), u64(n)], PROGRAM_ID)[0];
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  await expectOk("propose frozen slice as ticket", new Transaction().add(ix("propose_payment",
    [k(agent.publicKey, true, true), k(vault, false, true), k(ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(SLICE), merchant.publicKey.toBuffer(), purposeHash("dataset"), i64(expiry)]))), [agent]);
  const ticketData = (await conn.getAccountInfo(ticketPda(nonce))).data;
  const actionHash = ticketData.subarray(154, 186);
  await expectOk("owner thaws frozen slice", new Transaction().add(ix("thaw",
    [k(owner.publicKey, true, false), k(vault, false, false), k(ticketPda(nonce), false, true)], Buffer.from(actionHash))), [owner]);
  await expectOk("execute thawed slice", new Transaction().add(ix("execute_thawed",
    [k(agent.publicKey, true, false), k(vault, false, false), k(ticketPda(nonce), false, true), k(vaultToken, false, true), k(merchantToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.alloc(0))), [agent]);
  nonce++;

  // Spaced by key: different recipient and different purpose pass.
  await expectOk("9.99 merchant2/dataset passes (different recipient)", pay(SLICE, merchant2Token, "dataset"), [agent]);
  await expectOk("9.99 merchant/other passes (different purpose)", pay(SLICE, merchantToken, "other"), [agent]);
  const slot4At = Date.now();
  await expectOk("9.99 merchant2/expiry passes (4th slot)", pay(SLICE, merchant2Token, "expiry"), [agent]);
  await expectFail("5th live velocity key fails closed", pay(1_000_000, merchantToken, "third"), [agent], "VelocitySlotsFull");

  // Policy raise must not reset the window.
  await expectOk("agent proposes cap raise", new Transaction().add(ix("propose_policy_change",
    [k(agent.publicKey, true, true), k(vault, false, true), k(ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(20_000_000), u64(200_000_000), i64(expiry)]))), [agent]);
  const policyHash = (await conn.getAccountInfo(ticketPda(nonce))).data.subarray(154, 186);
  await expectOk("owner thaws cap raise", new Transaction().add(ix("thaw",
    [k(owner.publicKey, true, false), k(vault, false, false), k(ticketPda(nonce), false, true)], Buffer.from(policyHash))), [owner]);
  await expectOk("apply cap raise", new Transaction().add(ix("apply_policy_change",
    [k(agent.publicKey, true, false), k(vault, false, true), k(ticketPda(nonce), false, true)], Buffer.alloc(0))), [agent]);
  nonce++;
  await expectFail("slice still frozen after cap raise (window not reset)", pay(SLICE, merchantToken, "dataset"), [agent], "OverVelocityAggregate");

  // Expiry: after the anchored window, the same key releases again.
  const waitMs = slot4At + (VEL_WINDOW + 2) * 1000 - Date.now();
  if (waitMs > 0) { console.log(`waiting ${Math.ceil(waitMs / 1000)}s for velocity window expiry...`); await sleep(waitMs); }
  await expectOk("9.99 merchant2/expiry passes after window expiry", pay(SLICE, merchant2Token, "expiry"), [agent]);

  console.log("merchant balance", await bal(merchantToken), "merchant2 balance", await bal(merchant2Token));
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log("vault", vault.toBase58(), "mint", mint.toBase58());
  console.log(JSON.stringify(txs, null, 1));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
