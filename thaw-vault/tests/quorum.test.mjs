// Onchain m-of-n quorum thaw tests (distinct approvers, agent can never
// approve even if in the set, duplicate/non-approver rejected, execute
// below quorum rejected, expiry binds, quorum change itself freezes).
// Usage: RPC_URL=http://127.0.0.1:8899 node tests/quorum.test.mjs
//        RPC_URL=https://api.devnet.solana.com FUNDER=../../keys/deployer.json node tests/quorum.test.mjs
// Vault: approvers [owner, alice, agent] quorum 2 (agent in set on
// purpose: its approval must still be rejected and never count).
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
  const bob = Keypair.generate(), merchant = Keypair.generate();
  const funded = [owner, agent, alice, bob];
  if (process.env.FUNDER) {
    const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER, "utf8"))));
    console.log("funder", funder.publicKey.toBase58(), "balance SOL", (await conn.getBalance(funder.publicKey)) / LAMPORTS_PER_SOL);
    for (const kp of funded) {
      await expectOk(`fund ${kp.publicKey.toBase58().slice(0, 6)}`,
        new Transaction().add(SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [funder]);
    }
  } else {
    for (const kp of funded) {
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
    return { kind: d[48], status: d[49], actionHash: d.subarray(154, 186),
      approvalsLen: d[387], quorumRequired: d[388] };
  };
  const readVaultQuorum = async () => {
    const d = (await conn.getAccountInfo(vault)).data;
    return { approversLen: d[779], quorum: d[780],
      approvers: Array.from({ length: d[779] }, (_, i) => new PublicKey(d.subarray(619 + i * 32, 651 + i * 32)).toBase58()) };
  };

  const PER_TX = 5_000_000, DAILY = 100_000_000;
  await expectOk("initialize_vault 2-of-3 (agent in set)", new Transaction().add(ix("initialize_vault",
    [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
     k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
    Buffer.concat([agent.publicKey.toBuffer(), u64(PER_TX), u64(DAILY), i64(0), u64(0),
      vecPk([merchant.publicKey]), vecPk([owner.publicKey, alice.publicKey, agent.publicKey]), Buffer.from([2])]))), [owner]);
  await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000);
  const vq = await readVaultQuorum();
  check("vault quorum state 2-of-3", vq.quorum === 2 && vq.approversLen === 3);

  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const purpose = createHash("sha256").update("quorum dataset").digest();
  const propose = (amount, exp, n) => new Transaction().add(ix("propose_payment",
    [k(agent.publicKey, true, true), k(vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(amount), merchant.publicKey.toBuffer(), purpose, i64(exp)])));
  const thaw = (n, hash, signer) => new Transaction().add(ix("thaw",
    [k(signer.publicKey, true, false), k(vault, false, false), k(ticketPda(n), false, true)], Buffer.from(hash)));
  const execute = (n) => new Transaction().add(ix("execute_thawed",
    [k(agent.publicKey, true, false), k(vault, false, false), k(ticketPda(n), false, true), k(vaultToken, false, true), k(merchantToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.alloc(0)));

  let nonce = 0;
  await expectOk("propose over-cap 50.0 freezes", propose(50_000_000, expiry, nonce), [agent]);
  let t = await readTicket(nonce);
  check("ticket snapshots quorum 2, approvals 0", t.quorumRequired === 2 && t.approvalsLen === 0 && t.status === 0);
  await expectFail("execute at 0/2 approvals", execute(nonce), [agent], "NotThawed");
  await expectFail("agent approve rejected even though in approver set", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectFail("non-approver bob rejected", thaw(nonce, t.actionHash, bob), [bob], "NotApprover");
  await expectOk("owner approves 1/2", thaw(nonce, t.actionHash, owner), [owner]);
  t = await readTicket(nonce);
  check("still frozen at 1/2", t.status === 0 && t.approvalsLen === 1);
  await expectFail("duplicate owner approval rejected", thaw(nonce, t.actionHash, owner), [owner], "DuplicateApproval");
  await expectFail("execute below quorum 1/2", execute(nonce), [agent], "NotThawed");
  await expectOk("alice approves 2/2 (thaws)", thaw(nonce, t.actionHash, alice), [alice]);
  t = await readTicket(nonce);
  check("thawed at 2/2", t.status === 1 && t.approvalsLen === 2);
  await expectOk("execute quorum-thawed payment", execute(nonce), [agent]);
  nonce++;

  // Expiry binds approvals too.
  const shortExpiry = Math.floor(Date.now() / 1000) + 2;
  await expectOk("propose short-expiry ticket", propose(50_000_000, shortExpiry, nonce), [agent]);
  t = await readTicket(nonce);
  await sleep(6000);
  await expectFail("approve after expiry rejected", thaw(nonce, t.actionHash, owner), [owner], "TicketExpired");
  nonce++;

  // Quorum change itself freezes under current quorum; agent proposes
  // removing itself / adding bob, still needs owner+alice.
  await expectOk("agent proposes quorum change (freezes)", new Transaction().add(ix("propose_quorum_change",
    [k(agent.publicKey, true, true), k(vault, false, true), k(ticketPda(nonce), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([vecPk([owner.publicKey, alice.publicKey, bob.publicKey]), Buffer.from([2]), i64(expiry)]))), [agent]);
  t = await readTicket(nonce);
  check("quorum-change ticket kind=2 frozen", t.kind === 2 && t.status === 0);
  await expectFail("agent cannot approve quorum change", thaw(nonce, t.actionHash, agent), [agent], "AgentCannotApprove");
  await expectOk("owner approves quorum change 1/2", thaw(nonce, t.actionHash, owner), [owner]);
  await expectOk("alice approves quorum change 2/2", thaw(nonce, t.actionHash, alice), [alice]);
  await expectOk("apply quorum change", new Transaction().add(ix("apply_policy_change",
    [k(agent.publicKey, true, false), k(vault, false, true), k(ticketPda(nonce), false, true)], Buffer.alloc(0))), [agent]);
  const vq2 = await readVaultQuorum();
  check("approver set now owner/alice/bob quorum 2",
    vq2.quorum === 2 && vq2.approvers.includes(bob.publicKey.toBase58()) && !vq2.approvers.includes(agent.publicKey.toBase58()));
  nonce++;

  // New set works: bob approval counts now.
  await expectOk("propose payment under new quorum", propose(50_000_000, expiry, nonce), [agent]);
  t = await readTicket(nonce);
  await expectOk("bob approves 1/2 under new set", thaw(nonce, t.actionHash, bob), [bob]);
  await expectOk("owner approves 2/2 under new set", thaw(nonce, t.actionHash, owner), [owner]);
  await expectOk("execute under new quorum", execute(nonce), [agent]);
  nonce++;

  console.log(`\n${passed} passed, ${failed} failed`);
  console.log("vault", vault.toBase58(), "mint", mint.toBase58());
  console.log(JSON.stringify(txs, null, 1));
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
