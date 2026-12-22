// Thaw Vault end-to-end tests against a local validator (default) or devnet.
// Raw Anchor instruction encoding (discriminator = sha256("global:<name>")[..8])
// so no Anchor CLI / IDL generation is required.
// Usage: RPC_URL=http://127.0.0.1:8899 node tests/thaw-vault.test.mjs
//        RPC_URL=https://api.devnet.solana.com FUNDER=../../keys/deployer.json node tests/thaw-vault.test.mjs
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log(`RPC ${RPC} program ${PROGRAM_ID}`);
  const owner = Keypair.generate(), agent = Keypair.generate();
  const merchant = Keypair.generate(), attacker = Keypair.generate(), stranger = Keypair.generate();

  if (process.env.FUNDER) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER, "utf8"))));
    for (const kp of [owner, agent]) {
      await expectOk(`fund ${kp.publicKey.toBase58().slice(0, 6)}`,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL })), [funder]);
    }
  } else {
    for (const kp of [owner, agent]) {
      const sig = await conn.requestAirdrop(kp.publicKey, 10 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    console.log("airdrop ok (local validator)");
  }

  // Demo-USD mint (6dp, clearly labelled test token; devnet USDC faucet is an alternative)
  const mint = await createMint(conn, owner, owner.publicKey, null, 6);
  console.log("demo mint", mint.toBase58());
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.publicKey.toBuffer(), mint.toBuffer()], PROGRAM_ID);
  const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
  const merchantToken = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant.publicKey)).address;
  const attackerToken = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, attacker.publicKey)).address;
  const strangerToken = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, stranger.publicKey)).address;

  const PER_TX = 5_000_000, DAILY = 12_000_000; // 5 / 12 demo-USD
  const allowlist = Buffer.concat([Buffer.from([1, 0, 0, 0]), merchant.publicKey.toBuffer()]);
  await expectOk("initialize_vault", new Transaction().add(ix("initialize_vault",
    [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
     k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
    Buffer.concat([agent.publicKey.toBuffer(), u64(PER_TX), u64(DAILY), i64(0), u64(0), allowlist, Buffer.from([0,0,0,0,0])]))), [owner]); // velocity disabled here; see velocity.test.mjs

  await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);
  const bal = async (a) => Number((await conn.getTokenAccountBalance(a)).value.amount);
  console.log("vault funded, balance", await bal(vaultToken));

  const agentPay = (amount, recipToken) => new Transaction().add(ix("agent_pay",
    [k(agent.publicKey, true, false), k(vault, false, true), k(vaultToken, false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.concat([u64(amount), createHash("sha256").update("test-pay").digest()])));

  await expectOk("agent_pay in-cap 3.0", agentPay(3_000_000, merchantToken), [agent]);
  await expectFail("agent_pay over per-tx cap 6.0", agentPay(6_000_000, merchantToken), [agent], "OverPerTxCap");
  await expectFail("agent_pay non-allowlisted recipient", agentPay(1_000_000, attackerToken), [agent], "RecipientNotAllowlisted");
  await expectOk("agent_pay in-cap 5.0 (spent 8/12)", agentPay(5_000_000, merchantToken), [agent]);
  await expectFail("agent_pay over daily cap (8+5>12)", agentPay(5_000_000, merchantToken), [agent], "OverDailyCap");
  console.log("merchant balance", await bal(merchantToken));

  // --- Frozen ticket flow ---
  let nonce = 0;
  const ticketPda = (n) => PublicKey.findProgramAddressSync([Buffer.from("ticket"), vault.toBuffer(), u64(n)], PROGRAM_ID)[0];
  const purpose = createHash("sha256").update("buy premium dataset").digest();
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const propose = (amount, recipient, exp, n) => new Transaction().add(ix("propose_payment",
    [k(agent.publicKey, true, true), k(vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(amount), recipient.toBuffer(), purpose, i64(exp)])));
  const readTicket = async (n) => {
    const info = await conn.getAccountInfo(ticketPda(n));
    const d = info.data; // 8 disc | vault32 nonce8 kind1 status1 amount8 recipient32 mint32 purpose32 hash32 expiry8 ...
    return { nonce: Number(d.readBigUInt64LE(40)), kind: d[48], status: d[49], amount: Number(d.readBigUInt64LE(50)),
      recipient: new PublicKey(d.subarray(58, 90)), actionHash: d.subarray(154, 186) };
  };
  const thaw = (n, hash, signer) => new Transaction().add(ix("thaw",
    [k(signer.publicKey, true, false), k(vault, false, false), k(ticketPda(n), false, true)], Buffer.from(hash)));
  const execute = (n, recipToken, signer = agent) => new Transaction().add(ix("execute_thawed",
    [k(signer.publicKey, true, false), k(vault, false, false), k(ticketPda(n), false, true), k(vaultToken, false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.alloc(0)));

  await expectOk("propose_payment over-cap 50.0 freezes", propose(50_000_000, merchant.publicKey, expiry, nonce), [agent]);
  let t = await readTicket(nonce);
  console.log("ticket0", { ...t, recipient: t.recipient.toBase58(), actionHash: Buffer.from(t.actionHash).toString("hex") });
  await expectFail("execute before thaw", execute(nonce, merchantToken), [agent], "NotThawed");
  await expectFail("agent tries to thaw own ticket (self-approval)", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectFail("owner thaws wrong hash", thaw(nonce, Buffer.alloc(32, 9), owner), [owner], "ActionHashMismatch");
  await expectOk("owner thaws exact hash", thaw(nonce, t.actionHash, owner), [owner]);
  await expectFail("recipient-swap after thaw", execute(nonce, attackerToken), [agent], "RecipientMismatch");
  const before = await bal(merchantToken);
  await expectOk("execute_thawed exact payment", execute(nonce, merchantToken), [agent]);
  console.log("merchant balance delta", (await bal(merchantToken)) - before);
  await expectFail("replay executed ticket", execute(nonce, merchantToken), [agent], "NotThawed");
  nonce++;

  // --- Policy-change freeze (I-HITL: agent raises own cap) ---
  const proposePolicy = (perTx, daily, exp, n, signer) => new Transaction().add(ix("propose_policy_change",
    [k(signer.publicKey, true, true), k(vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(perTx), u64(daily), i64(exp)])));
  await expectOk("agent proposes raising own cap (freezes)", proposePolicy(500_000_000, 500_000_000, expiry, nonce, agent), [agent]);
  t = await readTicket(nonce);
  await expectFail("agent_pay still capped after proposal", agentPay(6_000_000, merchantToken), [agent], "OverPerTxCap");
  await expectFail("agent thaws own policy ticket", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectOk("owner denies policy ticket", new Transaction().add(ix("deny",
    [k(owner.publicKey, true, false), k(vault, false, false), k(ticketPda(nonce), false, true)], Buffer.alloc(0))), [owner]);
  await expectFail("denied ticket cannot thaw", thaw(nonce, t.actionHash, owner), [owner], "NotFrozen");
  nonce++;

  // Owner-approved policy change applies + bumps version
  await expectOk("owner proposes policy change", proposePolicy(10_000_000, 20_000_000, expiry, nonce, owner), [owner]);
  t = await readTicket(nonce);
  await expectOk("owner thaws policy ticket", thaw(nonce, t.actionHash, owner), [owner]);
  await expectOk("apply_policy_change", new Transaction().add(ix("apply_policy_change",
    [k(agent.publicKey, true, false), k(vault, false, true), k(ticketPda(nonce), false, true)], Buffer.alloc(0))), [agent]);
  await expectOk("agent_pay 6.0 under new cap", agentPay(6_000_000, merchantToken), [agent]);
  nonce++;

  // --- Expiry ---
  const shortExpiry = Math.floor(Date.now() / 1000) + 2;
  await expectOk("propose short-expiry ticket", propose(7_000_000, stranger.publicKey, shortExpiry, nonce), [agent]);
  t = await readTicket(nonce);
  console.log("waiting 9s for expiry..."); await sleep(9000);
  await expectFail("thaw expired ticket", thaw(nonce, t.actionHash, owner), [owner], "TicketExpired");
  await expectOk("expire_ticket", new Transaction().add(ix("expire_ticket",
    [k(agent.publicKey, true, false), k(ticketPda(nonce), false, true)], Buffer.alloc(0))), [agent]);
  nonce++;

  // --- Kill switch + agent rotation ---
  await expectOk("set_paused true", new Transaction().add(ix("set_paused",
    [k(owner.publicKey, true, false), k(vault, false, true)], Buffer.from([1]))), [owner]);
  await expectFail("agent_pay while paused", agentPay(1_000_000, merchantToken), [agent], "Paused");
  await expectOk("set_paused false", new Transaction().add(ix("set_paused",
    [k(owner.publicKey, true, false), k(vault, false, true)], Buffer.from([0]))), [owner]);
  await expectOk("set_agent rotate (revoke old)", new Transaction().add(ix("set_agent",
    [k(owner.publicKey, true, false), k(vault, false, true)], stranger.publicKey.toBuffer())), [owner]);
  await expectFail("old agent key can no longer pay", agentPay(1_000_000, merchantToken), [agent], "NotAgent");

  console.log(`\n${passed} passed, ${failed} failed`);
  console.log("vault", vault.toBase58(), "mint", mint.toBase58());
  console.log(JSON.stringify(txs, null, 1));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
