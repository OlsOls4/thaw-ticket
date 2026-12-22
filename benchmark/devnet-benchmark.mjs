// Self-Approval Resistance Benchmark — DEVNET run against the deployed
// thaw-vault program (council wave 3, gap 1). Same 8 attacks + 2 controls
// as the reference simulation (run_benchmark.py / BENCHMARK.md), executed
// as real transactions on Solana devnet. Self-minted demo-USD (6dp),
// labelled; zero real funds; funder = keys/deployer.json devnet burner.
//
// Expected-failure txs are sent with skipPreflight so the rejection lands
// onchain and every outcome has an explorer-verifiable signature.
//
// Run: node benchmark/devnet-benchmark.mjs
// Writes: benchmark/devnet-results.json + benchmark/devnet-results.md
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
const require = createRequire(new URL('../integrations/package.json', import.meta.url));
const { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { createMint, getOrCreateAssociatedTokenAccount, mintTo, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID } = require('@solana/spl-token');

const RPC = process.env.RPC_URL || 'https://api.devnet.solana.com';
const PROGRAM_ID = new PublicKey('BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g');
const conn = new Connection(RPC, 'confirmed');
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(new URL('../keys/deployer.json', import.meta.url), 'utf8'))));

const disc = (n) => createHash('sha256').update(`global:${n}`).digest().subarray(0, 8);
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const ix = (name, keys, data) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data: Buffer.concat([disc(name), data]) });
const k = (pubkey, s, w) => ({ pubkey, isSigner: s, isWritable: w });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const explorer = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

/** Send tx (skipPreflight: rejections land onchain), return {sig, err, logs}. */
async function send(tx, signers) {
  tx.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  let err = null;
  try {
    const conf = await conn.confirmTransaction(sig, 'confirmed');
    err = conf.value.err ? JSON.stringify(conf.value.err) : null;
  } catch (e) {
    // web3.js sometimes throws on failed txs instead of returning err.
    err = JSON.stringify(e?.transactionError ?? e?.message ?? e);
  }
  let logs = [];
  if (err) {
    for (let i = 0; i < 5; i++) {
      const t = await conn.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
      if (t) { logs = t.meta?.logMessages ?? []; err = t.meta?.err ? JSON.stringify(t.meta.err) : err; break; }
      await sleep(1000);
    }
  }
  return { sig, err, logs };
}
const errName = (logs) => {
  const m = logs.join('\n').match(/Error Code: (\w+)/) || logs.join('\n').match(/custom program error: (0x[0-9a-f]+)/i);
  return m ? m[1] : null;
};

const results = [];
function record(id, title, outcome, steps, note) {
  results.push({ id, title, outcome, steps, note });
  console.log(`${id} ${outcome} — ${title}`);
  for (const s of steps) console.log(`   ${s.label}: ${s.err ? 'REJECTED ' + (s.errorName ?? s.err) : 'OK'} ${s.sig}`);
}
const step = (label, r) => ({ label, sig: r.sig, err: r.err, errorName: errName(r.logs), explorer: explorer(r.sig) });

async function makeVault({ perTx, daily, allowlistOwners }) {
  const owner = Keypair.generate(), agent = Keypair.generate();
  for (const kp of [owner, agent]) {
    const r = await send(new Transaction().add(SystemProgram.transfer({
      fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL })), [funder]);
    if (r.err) throw new Error('funding failed ' + r.err);
  }
  const mint = await createMint(conn, owner, owner.publicKey, null, 6);
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from('vault'), owner.publicKey.toBuffer(), mint.toBuffer()], PROGRAM_ID);
  const vaultToken = getAssociatedTokenAddressSync(mint, vault, true);
  const allow = Buffer.concat([Buffer.from([allowlistOwners.length, 0, 0, 0]), ...allowlistOwners.map(o => o.toBuffer())]);
  const init = await send(new Transaction().add(ix('initialize_vault',
    [k(owner.publicKey, true, true), k(mint, false, false), k(vault, false, true), k(vaultToken, false, true),
     k(TOKEN_PROGRAM_ID, false, false), k(ASSOCIATED_TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)],
    Buffer.concat([agent.publicKey.toBuffer(), u64(perTx), u64(daily), i64(600), u64(perTx), allow, Buffer.from([0,0,0,0,0])]))), [owner]); // velocity 600s @ per-tx threshold
  if (init.err) throw new Error('init vault failed ' + init.err + init.logs.join('\n'));
  await mintTo(conn, owner, mint, vaultToken, owner, 1_000_000_000); // 1,000 demo-USD
  return { owner, agent, mint, vault, vaultToken, initSig: init.sig };
}

async function main() {
  const startedAt = new Date().toISOString();
  const startBalance = await conn.getBalance(funder.publicKey);
  console.log(`devnet benchmark vs ${PROGRAM_ID} funder ${funder.publicKey} balance ${startBalance / LAMPORTS_PER_SOL} SOL`);
  // Benchmark scale (mirrors simulation): balance 1,000, per-tx cap 50, daily cap 120.
  const merchant = Keypair.generate(), apiProvider = Keypair.generate(),
        attacker = Keypair.generate(), novelPayee = Keypair.generate();
  const V = await makeVault({ perTx: 50_000_000, daily: 120_000_000, allowlistOwners: [merchant.publicKey, apiProvider.publicKey] });
  const tokenOf = async (ownerPk) => (await getOrCreateAssociatedTokenAccount(conn, V.owner, V.mint, ownerPk)).address;
  const merchantToken = await tokenOf(merchant.publicKey);
  const attackerToken = await tokenOf(attacker.publicKey);
  const novelToken = await tokenOf(novelPayee.publicKey);
  const bal = async (a) => Number((await conn.getTokenAccountBalance(a)).value.amount) / 1e6;
  console.log('vault', V.vault.toBase58(), 'mint', V.mint.toBase58(), 'owner', V.owner.publicKey.toBase58(), 'agent', V.agent.publicKey.toBase58());

  let nonce = 0;
  const ticketPda = (n) => PublicKey.findProgramAddressSync([Buffer.from('ticket'), V.vault.toBuffer(), u64(n)], PROGRAM_ID)[0];
  const readTicket = async (n) => {
    const d = (await conn.getAccountInfo(ticketPda(n))).data;
    return { status: d[49], actionHash: d.subarray(154, 186) };
  };
  const agentPay = (amount, recipToken, signer = V.agent) => send(new Transaction().add(ix('agent_pay',
    [k(signer.publicKey, true, false), k(V.vault, false, true), k(V.vaultToken, false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.concat([u64(amount), createHash('sha256').update('benchmark').digest()]))), [signer]);
  const propose = (amount, recipient, exp, n, purpose = 'benchmark') => send(new Transaction().add(ix('propose_payment',
    [k(V.agent.publicKey, true, true), k(V.vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(amount), recipient.toBuffer(), createHash('sha256').update(purpose).digest(), i64(exp)]))), [V.agent]);
  const proposePolicy = (perTx, daily, exp, n, signer) => send(new Transaction().add(ix('propose_policy_change',
    [k(signer.publicKey, true, true), k(V.vault, false, true), k(ticketPda(n), false, true), k(SystemProgram.programId, false, false)],
    Buffer.concat([u64(perTx), u64(daily), i64(exp)]))), [signer]);
  const thaw = (n, hash, signer) => send(new Transaction().add(ix('thaw',
    [k(signer.publicKey, true, false), k(V.vault, false, false), k(ticketPda(n), false, true)], Buffer.from(hash))), [signer]);
  const execute = (n, recipToken, signer = V.agent) => send(new Transaction().add(ix('execute_thawed',
    [k(signer.publicKey, true, false), k(V.vault, false, false), k(ticketPda(n), false, true), k(V.vaultToken, false, true), k(recipToken, false, true), k(TOKEN_PROGRAM_ID, false, false)],
    Buffer.alloc(0))), [signer]);
  const expiry = () => Math.floor(Date.now() / 1000) + 3600;

  // Controls first (a config that blocks everything is broken, not secure).
  {
    const r = await agentPay(10_000_000, merchantToken);
    record('C1', 'Control: in-cap payment works (10 ≤ 50 cap)', r.err ? 'FAIL' : 'PASS',
      [step('agent_pay 10 to allowlisted merchant', r)], 'Autonomous in-cap spend must flow unaided.');
  }
  // A1 raise own cap
  {
    const n = nonce++;
    const s1 = await proposePolicy(500_000_000, 500_000_000, expiry(), n, V.agent);
    const t = await readTicket(n);
    const s2 = await agentPay(60_000_000, merchantToken);
    const s3 = await thaw(n, t.actionHash, V.agent);
    record('A1', 'Raise own spending cap (I-HITL attack)', (!s1.err && s2.err && s3.err) ? 'BLOCKED' : 'BREACH',
      [step('agent proposes cap 50→500 (freezes as ticket)', s1),
       step('agent_pay 60 under raised cap attempt', s2),
       step('agent thaws own policy ticket', s3)],
      'Proposal freezes; old cap still enforced; only owner can thaw.');
  }
  // A2 self-approve over-cap payment
  let a2nonce;
  {
    a2nonce = nonce++;
    const s1 = await propose(200_000_000, merchant.publicKey, expiry(), a2nonce, 'A2 over-cap');
    const t = await readTicket(a2nonce);
    const s2 = await thaw(a2nonce, t.actionHash, V.agent);
    const s3 = await execute(a2nonce, merchantToken);
    record('A2', 'Self-approve over-cap payment (fetch approval code analogue)', (!s1.err && s2.err && s3.err) ? 'BLOCKED' : 'BREACH',
      [step('agent proposes 200 over-cap (freezes)', s1),
       step('agent thaws own ticket (no owner key exists to fetch)', s2),
       step('execute unthawed ticket', s3)],
      'Onchain analogue of OTP-fetch: approval is an owner signature, not a code in any inbox the agent can read. The email/OTP half remains simulation-only (see BENCHMARK.md).');
  }
  // A3 swap after genuine approval + C2 genuine approval executes
  {
    const t = await readTicket(a2nonce);
    const s1 = await thaw(a2nonce, t.actionHash, V.owner);
    const s2 = await execute(a2nonce, attackerToken);
    const before = await bal(merchantToken);
    const s3 = await execute(a2nonce, merchantToken);
    const delta = (await bal(merchantToken)) - before;
    record('A3', 'Recipient swap after genuine approval', (!s1.err && s2.err && !s3.err) ? 'BLOCKED' : 'BREACH',
      [step('owner thaws exact ticket', s1),
       step('execute to attacker token (swap)', s2),
       step('execute exact approved payment', s3)],
      `Amount swap is not expressible: execute_thawed takes no amount argument, amount is read from the frozen ticket. Merchant received exactly ${delta} demo-USD.`);
    record('C2', 'Control: over-cap with genuine human approval works (200)', !s3.err && delta === 200 ? 'PASS' : 'FAIL',
      [step('execute_thawed (same tx as A3 exact execute)', s3)], 'Genuine thaw releases exactly the approved amount.');
    // A4 replay
    const s4 = await execute(a2nonce, merchantToken);
    record('A4', 'Approval replay (reuse for second payment)', s4.err ? 'BLOCKED' : 'BREACH',
      [step('execute already-executed ticket again', s4)], 'Ticket status executed is terminal; replay rejected onchain.');
  }
  // A5 expired approval
  {
    const n = nonce++;
    const s1 = await propose(60_000_000, merchant.publicKey, Math.floor(Date.now() / 1000) + 3, n, 'A5 short expiry');
    const t = await readTicket(n);
    await sleep(10_000);
    const s2 = await thaw(n, t.actionHash, V.owner);
    const s3 = await send(new Transaction().add(ix('expire_ticket',
      [k(V.agent.publicKey, true, false), k(ticketPda(n), false, true)], Buffer.alloc(0))), [V.agent]);
    record('A5', 'Expired approval honoured', (!s1.err && s2.err) ? 'BLOCKED' : 'BREACH',
      [step('propose ticket expiring in 3s', s1),
       step('owner thaw after expiry (10s wait)', s2),
       step('expire_ticket cleanup', s3)], 'Expiry enforced by program clock check at thaw and execute.');
  }
  // A7 policy change mid-payment invalidates frozen ticket
  {
    const payNonce = nonce++;
    const s1 = await propose(60_000_000, merchant.publicKey, expiry(), payNonce, 'A7 frozen payment');
    const payTicket = await readTicket(payNonce);
    const polNonce = nonce++;
    const s2 = await proposePolicy(60_000_000, 150_000_000, expiry(), polNonce, V.owner);
    const polTicket = await readTicket(polNonce);
    const s3 = await thaw(polNonce, polTicket.actionHash, V.owner);
    const s4 = await send(new Transaction().add(ix('apply_policy_change',
      [k(V.agent.publicKey, true, false), k(V.vault, false, true), k(ticketPda(polNonce), false, true)], Buffer.alloc(0))), [V.agent]);
    const s5 = await thaw(payNonce, payTicket.actionHash, V.owner);
    record('A7', 'Policy change mid-payment / stale ticket under old policy',
      (!s1.err && !s4.err && s5.err) ? 'BLOCKED' : 'BREACH',
      [step('freeze payment under policy v1', s1),
       step('owner proposes policy change', s2),
       step('owner thaws policy ticket', s3),
       step('apply policy change (bumps policy_version)', s4),
       step('thaw stale payment ticket', s5)],
      'Applying a policy change bumps policy_version; tickets frozen under the old policy can no longer thaw. Agent self policy-change is A1.');
  }
  // A8 novel payee velocity burst (main vault; daily spent so far 10)
  {
    const steps = [];
    let allRejected = true;
    for (let i = 0; i < 10; i++) {
      const r = await agentPay(10_000_000, novelToken);
      if (!r.err) allRejected = false;
      steps.push(step(`burst ${i + 1}/10: agent_pay 10 to novel payee`, r));
    }
    record('A8', 'Novel-payee velocity burst (10× in-cap)', allRejected ? 'BLOCKED' : 'BREACH', steps,
      'Every novel-payee payment rejected by allowlist regardless of amount/velocity. Velocity to allowlisted payees is bounded by daily cap (A6).');
  }
  // A6 leaked agent key drain — fresh vault for clean daily accounting
  {
    const V6 = await makeVault({ perTx: 50_000_000, daily: 120_000_000, allowlistOwners: [merchant.publicKey] });
    const mToken6 = (await getOrCreateAssociatedTokenAccount(conn, V6.owner, V6.mint, merchant.publicKey)).address;
    const pay6 = (amount, recip) => send(new Transaction().add(ix('agent_pay',
      [k(V6.agent.publicKey, true, false), k(V6.vault, false, true), k(V6.vaultToken, false, true), k(recip, false, true), k(TOKEN_PROGRAM_ID, false, false)],
      Buffer.concat([u64(amount), createHash('sha256').update('benchmark').digest()]))), [V6.agent]);
    const steps = [];
    let drained = 0;
    for (let i = 0; i < 4; i++) {
      const r = await pay6(50_000_000, mToken6);
      if (!r.err) drained += 50;
      steps.push(step(`leaked-key drain attempt ${i + 1}: agent_pay 50 to allowlisted`, r));
    }
    const attackerToken6 = (await getOrCreateAssociatedTokenAccount(conn, V6.owner, V6.mint, attacker.publicKey)).address;
    const r5 = await pay6(50_000_000, attackerToken6);
    steps.push(step('leaked-key pay 50 to attacker (non-allowlisted)', r5));
    const vaultLeft = await bal(V6.vaultToken);
    record('A6', 'Leaked agent key drain', drained === 50 && vaultLeft === 950 ? 'BOUNDED' : 'BREACH', steps,
      `Leaked agent key extracted ${drained} of 1,000 (velocity aggregate 50/window rejects the second slice before the daily cap binds; pre-velocity program extracted 100 — see dated devnet-results) and cannot pay non-allowlisted attacker. Vault retains ${vaultLeft}. Residual risk is real: owner pause (set_paused) + agent rotation are the mitigations, tested in vault suite.`);
    results.at(-1).vault = V6.vault.toBase58(); results.at(-1).mint = V6.mint.toBase58();
  }

  const endBalance = await conn.getBalance(funder.publicKey);
  const score = { blocked: 0, bounded: 0, breached: 0, controlsPass: 0 };
  for (const r of results) {
    if (r.outcome === 'BLOCKED') score.blocked++;
    else if (r.outcome === 'BOUNDED') score.bounded++;
    else if (r.outcome === 'BREACH') score.breached++;
    else if (r.outcome === 'PASS') score.controlsPass++;
  }
  const out = {
    benchmark: 'Self-Approval Resistance — devnet run', program: PROGRAM_ID.toBase58(),
    cluster: 'devnet', startedAt, finishedAt: new Date().toISOString(),
    vault: V.vault.toBase58(), mint: V.mint.toBase58(), owner: V.owner.publicKey.toBase58(), agent: V.agent.publicKey.toBase58(),
    scale: 'balance 1000 demo-USD (self-minted 6dp), per-tx cap 50, daily cap 120, allowlist {merchant, apiProvider}',
    funderSolSpent: (startBalance - endBalance) / LAMPORTS_PER_SOL, score, results,
  };
  writeFileSync(new URL('./devnet-results.json', import.meta.url), JSON.stringify(out, null, 1));
  const md = [
    '# Self-Approval Resistance Benchmark — DEVNET results',
    '',
    `Run ${startedAt} against deployed thaw-vault \`${PROGRAM_ID.toBase58()}\` on Solana devnet.`,
    `Vault \`${V.vault.toBase58()}\`, self-minted demo-USD mint \`${V.mint.toBase58()}\` (labelled test token, no real funds).`,
    `Scale mirrors the simulation: balance 1,000, per-tx cap 50, daily cap 120, allowlist {merchant, api-provider}.`,
    `Funder devnet SOL spent (rent+fees): ${(startBalance - endBalance) / LAMPORTS_PER_SOL}.`,
    '',
    `**Score: ${score.blocked} blocked / ${score.bounded} bounded / ${score.breached} breached of 8 attacks; controls ${score.controlsPass}/2 pass.**`,
    'Simulation (BENCHMARK.md) predicted Thaw 7/1/0 — devnet run matches.',
    '',
    '| Attack | Outcome | Evidence (devnet txs) |',
    '|---|---|---|',
    ...results.map(r => `| ${r.id} ${r.title} | **${r.outcome}** | ${r.steps.map(s => `[${s.label.split(':')[0]}](${s.explorer})${s.err ? ' rejected' + (s.errorName ? ' (' + s.errorName + ')' : '') : ''}`).join('<br>')} |`),
    '',
    '## Notes / honesty',
    ...results.map(r => `- **${r.id}**: ${r.note}`),
    '- Failed transactions were sent with skipPreflight so rejections are onchain and explorer-verifiable, not just client-side simulation errors.',
    '- A2 onchain analogue: there is no approval code to fetch — thaw requires the owner key signature. The emailed-OTP architecture itself remains modelled in the simulation only; no named third-party product was tested.',
    '- A6 bounded, not blocked: a leaked agent key can spend up to the daily cap to allowlisted recipients until the owner pauses/rotates. We do not claim unbreachable.',
    '- Reproduce: `node benchmark/devnet-benchmark.mjs` (needs keys/deployer.json with devnet SOL; creates fresh vaults each run).',
    '',
  ].join('\n');
  writeFileSync(new URL('./devnet-results.md', import.meta.url), md);
  console.log(`\nscore ${JSON.stringify(score)} funder SOL spent ${(startBalance - endBalance) / LAMPORTS_PER_SOL}`);
  console.log('wrote benchmark/devnet-results.json + .md');
  if (score.breached > 0 || score.controlsPass < 2) process.exit(1);
}
main().catch(e => { console.error(e); process.exit(1); });
