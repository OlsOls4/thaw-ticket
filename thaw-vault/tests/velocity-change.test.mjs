// Velocity-parameter policy-ticket tests: velocity params are policy,
// so changing/disabling them freezes under the CURRENT quorum; the
// agent can propose but never approve; bounds validated; applying
// never resets velocity slots/aggregates; expiry binds.
// Usage: RPC_URL=http://127.0.0.1:8899 node tests/velocity-change.test.mjs
//        RPC_URL=https://api.devnet.solana.com FUNDER=../../keys/deployer.json node tests/velocity-change.test.mjs
// Vault: per-tx 10, daily 100, velocity 600s/threshold 10,
// approvers [owner, alice, agent] quorum 2 (agent in set on purpose).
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
const vecPk = (pks) => Buffer.concat([Buffer.from([pks.length, 0, 0, 0]), ...pks.map((p) => p.toBuffer())]);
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
function check(label, cond) {
  if (cond) { passed++; console.log(`PASS ${label}`); } else { failed++; console.log(`FAIL ${label}`); }
}

async function main() {
  console.log(`RPC ${RPC} program ${PROGRAM_ID}`);
  const owner = Keypair.generate(), agent = Keypair.generate(), alice = Keypair.generate();
  const merchant = Keypair.generate();
  if (process.env.FUNDER) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER, "utf8"))));
    console.log("funder", funder.publicKey.toBase58(), "balance SOL", (await conn.getBalance(funder.publicKey)) / LAMPORTS_PER_SOL);
    for (const kp of [owner, agent, alice]) {
      await expectOk(`fund ${kp.publicKey.toBase58().slice(0, 6)}`,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: 0.04 * LAMPORTS_PER_SOL })), [funder]);
    }
  } else {
    for (const kp of [owner, agent, alice]) {
      const sig = await conn.requestAirdrop(kp.publicKey, 10 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
    }
    console.log("airdrop ok (local validator)");
  }

  const mint = await createMint(conn, owner, owner.publicKey, null, 6);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.publicKey.toBuffer(), mint.toBuffer()], PROGRAM_ID);
  const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
  const merchantToken = (await getOrCreateAssociatedTokenAccount(conn, owner, mint, merchant.publicKey)).address;
  const ticketPda = (n) => PublicKey.findProgramAddressSync([Buffer.from("ticket"), vault.toBuffer(), u64(n)], PROGRAM_ID)[0];
  const readTicket = async (n) => {
    const d = (await conn.getAccountInfo(ticketPda(n))).data;
    return { len: d.length, kind: d[48], status: d[49], actionHash: d.subarray(154, 186),
      approvalsLen: d[387], quorumRequired: d[388],
      newVelocityWindowSecs: Number(d.readBigInt64LE(551)),
      newVelocityThreshold: d.readBigUInt64LE(559).toString() };
  };
  const readVault = async () => {
    const d = (await conn.getAccountInfo(vault)).data;
    const slots = Array.from({ length: 4 }, (_, i) => {
      const o = 427 + i * 48;
      return { windowStart: Number(d.readBigInt64LE(o + 32)), aggregate: d.readBigUInt64LE(o + 40).toString() };
    });
    return { velocityWindowSecs: Number(d.readBigInt64LE(411)),
      velocityThreshold: d.readBigUInt64LE(419).toString(), slots };
  };

  const PER_TX = 10_000_000, DAILY = 100_000_000, SLICE = 9_990_000;
  await expectOk("initialize_vault velocity 600s/10 quorum 2-of-3", new Transaction().add(ix("initialize_vault",
    [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
     k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
    Buffer.concat([agent.publicKey.toBuffer(), u64(PER_TX), u64(DAILY), i64(600), u64(10_000_000),
      vecPk([merchant.publicKey]), vecPk([owner.publicKey, alice.publicKey, agent.publicKey]), Buffer.from([2])]))), [owner]);
  await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);

  const pay = (amount) => new Transaction().add(ix("agent_pay",
    [k(agent.publicKey, true, false), k(vault, false, true), k(vaultToken, false, true), k(merchantToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.concat([u64(amount), purposeHash("dataset")])));
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  let nonce = 0;
  const proposeVel = (window, threshold, exp, n, signer = agent) => new Transaction().add(ix("propose_velocity_change",
    [k(signer.publicKey, true, true), k(vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([i64(window), u64(threshold), i64(exp)])));
  const thaw = (n, hash, signer) => new Transaction().add(ix("thaw",
    [k(signer.publicKey, true, false), k(vault, false, false), k(ticketPda(n), false, true)], Buffer.from(hash)));
  const apply = (n) => new Transaction().add(ix("apply_policy_change",
    [k(agent.publicKey, true, false), k(vault, false, true), k(ticketPda(n), false, true)], Buffer.alloc(0)));

  // Baseline aggregate: first slice releases, second freezes.
  await expectOk("slice 1: 9.99 releases (aggregate 9.99)", pay(SLICE), [agent]);
  await expectFail("slice 2: 9.99 freezes at aggregate", pay(SLICE), [agent], "OverVelocityAggregate");

  // Bounds validated at propose time (failed proposes consume no nonce).
  await expectFail("window > 7d rejected", proposeVel(604_801, 10_000_000, expiry, nonce), [agent], "BadCaps");
  await expectFail("negative window rejected", proposeVel(-1, 10_000_000, expiry, nonce), [agent], "BadCaps");
  await expectFail("window 0 with threshold (non-explicit disable) rejected", proposeVel(0, 10_000_000, expiry, nonce), [agent], "BadCaps");
  await expectFail("enabled window with threshold 0 rejected", proposeVel(600, 0, expiry, nonce), [agent], "BadCaps");
  await expectFail("threshold below per-tx cap rejected", proposeVel(600, 5_000_000, expiry, nonce), [agent], "BadCaps");

  // Agent proposes weakening (60s window, threshold 20): freezes.
  await expectOk("agent proposes velocity weaken 60s/20 (freezes)", proposeVel(60, 20_000_000, expiry, nonce), [agent]);
  let t = await readTicket(nonce);
  check("velocity ticket kind=3 frozen, payload 60/20, quorum snapshot 2",
    t.kind === 3 && t.status === 0 && t.newVelocityWindowSecs === 60 &&
    t.newVelocityThreshold === "20000000" && t.quorumRequired === 2 && t.len === 567);
  await expectFail("apply before thaw rejected", apply(nonce), [agent], "NotThawed");
  await expectFail("agent cannot approve own velocity change", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectOk("owner approves velocity change 1/2", thaw(nonce, t.actionHash, owner), [owner]);
  await expectFail("apply below quorum 1/2 rejected", apply(nonce), [agent], "NotThawed");
  await expectOk("alice approves velocity change 2/2 (thaws)", thaw(nonce, t.actionHash, alice), [alice]);
  await expectOk("apply velocity change 60s/20", apply(nonce), [agent]);
  nonce++;
  let v = await readVault();
  check("vault velocity params now 60/20", v.velocityWindowSecs === 60 && v.velocityThreshold === "20000000");
  check("aggregate carried across param change (9.99 not reset)",
    v.slots.some((s) => s.aggregate === "9990000"));

  // Carry is behavioural, not just stored: next slice aggregates to
  // 19.98 (releases under new threshold 20), the one after freezes.
  // Had the aggregate reset, both would have released.
  await expectOk("slice releases aggregating to 19.98 under new threshold", pay(SLICE), [agent]);
  await expectFail("next slice freezes at aggregate 29.97 > 20 (carry pinned)", pay(SLICE), [agent], "OverVelocityAggregate");

  // Shortening the window must not drop the live aggregate either.
  await expectOk("agent proposes shorten window to 5s (freezes)", proposeVel(5, 20_000_000, expiry, nonce), [agent]);
  t = await readTicket(nonce);
  await expectOk("owner approves shorten 1/2", thaw(nonce, t.actionHash, owner), [owner]);
  await expectOk("alice approves shorten 2/2", thaw(nonce, t.actionHash, alice), [alice]);
  await expectOk("apply shorten to 5s", apply(nonce), [agent]);
  nonce++;
  v = await readVault();
  check("aggregate 19.98 survives window shortening (re-anchored)",
    v.velocityWindowSecs === 5 && v.slots.some((s) => s.aggregate === "19980000"));

  // Explicit disable (0/0) also freezes under quorum.
  await expectOk("agent proposes explicit disable 0/0 (freezes)", proposeVel(0, 0, expiry, nonce), [agent]);
  t = await readTicket(nonce);
  check("disable ticket payload 0/0 frozen", t.kind === 3 && t.status === 0 &&
    t.newVelocityWindowSecs === 0 && t.newVelocityThreshold === "0");
  await expectFail("agent cannot approve disable", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectOk("owner approves disable 1/2", thaw(nonce, t.actionHash, owner), [owner]);
  await expectOk("alice approves disable 2/2", thaw(nonce, t.actionHash, alice), [alice]);
  await expectOk("apply disable", apply(nonce), [agent]);
  nonce++;
  v = await readVault();
  check("velocity disabled 0/0 after quorum apply", v.velocityWindowSecs === 0 && v.velocityThreshold === "0");
  await expectOk("slice releases with velocity disabled", pay(SLICE), [agent]);
  await expectOk("second slice releases with velocity disabled", pay(SLICE), [agent]);

  // Expiry binds velocity-change approvals.
  const shortExpiry = Math.floor(Date.now() / 1000) + 2;
  await expectOk("propose short-expiry velocity change", proposeVel(600, 10_000_000, shortExpiry, nonce), [agent]);
  t = await readTicket(nonce);
  await sleep(6000);
  await expectFail("approve velocity change after expiry rejected", thaw(nonce, t.actionHash, owner), [owner], "TicketExpired");
  nonce++;

  console.log(`\n${passed} passed, ${failed} failed`);
  console.log("vault", vault.toBase58(), "mint", mint.toBase58());
  console.log(JSON.stringify(txs, null, 1));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
