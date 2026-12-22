// MCP adapter E2E against the live thaw-vault DEVNET program.
// Fresh owner/agent/alice/merchant keys, fresh mint + vault (2-of-3 quorum,
// agent in approver set on purpose), then drives the real MCP server over
// stdio JSON-RPC and the separate owner CLI as subprocesses:
//   in-cap pay executes -> velocity split slice rejected -> over-cap
//   propose freezes -> execute blocked -> owner approve 1/2 -> execute
//   still blocked -> alice approve 2/2 -> execute + receipt -> verify ok,
//   tamper rejected -> velocity-change propose freezes -> quorum approve
//   -> apply via MCP.
// Usage: FUNDER=../../keys/deployer.json node scripts/mcp-devnet-e2e.mjs
// Devnet only. Leftover SOL swept back to funder; rent stays in accounts.
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateApproverKey } from '../../receipt/receipt.mjs';

const RPC = process.env.THAW_RPC_URL ?? 'https://api.devnet.solana.com';
const conn = new Connection(RPC, 'confirmed');
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(
  await import('node:fs').then((m) => m.readFileSync(process.env.FUNDER, 'utf8')))));
const dir = mkdtempSync(join(tmpdir(), 'thaw-mcp-e2e-'));
const owner = Keypair.generate(), agent = Keypair.generate(), alice = Keypair.generate(), merchant = Keypair.generate();
const save = (name, kp) => { const p = join(dir, name); writeFileSync(p, JSON.stringify([...kp.secretKey])); return p; };
const ownerPath = save('owner.json', owner), agentPath = save('agent.json', agent), alicePath = save('alice.json', alice);
const issuer = generateApproverKey();
const issuerPriv = join(dir, 'issuer.pem'), issuerPub = join(dir, 'issuer.pub.pem');
writeFileSync(issuerPriv, issuer.privateKeyPem); writeFileSync(issuerPub, issuer.publicKeyPem);

let passed = 0, failed = 0; const txs = {};
const check = (label, cond, extra = '') => { cond ? passed++ : failed++; console.log(`${cond ? 'PASS' : 'FAIL'} ${label} ${extra}`); };

const balBefore = await conn.getBalance(funder.publicKey);
console.log(`funder ${funder.publicKey} balance ${(balBefore / LAMPORTS_PER_SOL).toFixed(4)} devnet SOL`);
for (const [kp, sol] of [[owner, 0.04], [agent, 0.04], [alice, 0.01]]) {
  const sig = await sendAndConfirmTransaction(conn, new Transaction().add(
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: sol * LAMPORTS_PER_SOL })),
    [funder], { commitment: 'confirmed' });
  console.log(`funded ${kp.publicKey} ${sol} SOL ${sig}`);
}

// Vault via the partner setup CLI (exactly what a partner runs).
const setupOut = await new Promise((resolve, reject) => execFile('node',
  [new URL('../mcp/src/setup-vault.mjs', import.meta.url).pathname],
  { env: { ...process.env, THAW_OWNER_KEYPAIR: ownerPath, THAW_AGENT_PUBKEY: agent.publicKey.toBase58(),
      THAW_ALLOWLIST: merchant.publicKey.toBase58(),
      THAW_APPROVERS: [owner.publicKey, alice.publicKey, agent.publicKey].join(','),
      THAW_QUORUM: '2', THAW_PER_TX_CAP: '5000000', THAW_DAILY_CAP: '100000000',
      THAW_VELOCITY_WINDOW_SECS: '600', THAW_VELOCITY_THRESHOLD: '10000000', THAW_FUND: '1000000000' } },
  (e, stdout, stderr) => e ? reject(new Error(stderr || e.message)) : resolve(stdout)));
const setup = JSON.parse(setupOut);
txs.setup = setup.signature;
console.log(`vault ${setup.vault} mint ${setup.mint} setup tx ${setup.signature}`);
check('setup vault 2-of-3', setup.quorum === 2 && setup.approvers.length === 3);

// MCP server subprocess (agent environment: agent key ONLY).
const mcp = spawn('node', [new URL('../mcp/src/server.mjs', import.meta.url).pathname], {
  env: { ...process.env, THAW_VAULT: setup.vault, THAW_MINT: setup.mint, THAW_AGENT_KEYPAIR: agentPath,
    THAW_ISSUER_PRIVATE_KEY_PEM: issuerPriv, THAW_ISSUER_PUBLIC_KEY_PEM: issuerPub },
  stdio: ['pipe', 'pipe', 'inherit'] });
let buf = ''; const waiters = new Map();
mcp.stdout.on('data', (d) => { buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue; const msg = JSON.parse(line);
    if (waiters.has(msg.id)) { waiters.get(msg.id)(msg); waiters.delete(msg.id); } } });
let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++; waiters.set(id, resolve);
  setTimeout(() => reject(new Error(`MCP timeout ${method}`)), 90000);
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const ownerCli = (cmd, nonce, keyPath) => new Promise((resolve) => execFile('node',
  [new URL('../mcp/src/owner.mjs', import.meta.url).pathname, cmd, String(nonce)],
  { env: { ...process.env, THAW_VAULT: setup.vault, THAW_APPROVER_KEYPAIR: keyPath } },
  (e, stdout, stderr) => resolve({ ok: !e, stdout, stderr })));

try {
  const init = await rpc('initialize', { protocolVersion: '2024-11-05' });
  check('MCP initialize', init.result.serverInfo.name === 'thaw-ticket-mcp');
  const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
  check('10 agent tools, no approve/deny/owner tool', tools.length === 10 && !tools.some((n) => /approve|deny|owner/.test(n)), tools.join(','));

  const policy = (await call('thaw_policy', {})).structuredContent;
  check('policy reads devnet vault', policy.cluster === 'devnet' && policy.quorum === 2 && policy.perTxCap === '5000000');

  const pay1 = (await call('thaw_pay', { amount: '3.5', recipient: merchant.publicKey.toBase58(), purpose: 'dataset' })).structuredContent;
  txs.payInCap = pay1.signature;
  check('in-cap pay executes onchain', pay1.status === 'executed', pay1.signature);
  const pay2 = (await call('thaw_pay', { amount: '4', recipient: merchant.publicKey.toBase58(), purpose: 'dataset' })).structuredContent;
  txs.payVelocityOk = pay2.signature;
  check('second slice under velocity aggregate executes', pay2.status === 'executed', pay2.signature);
  const pay3 = await call('thaw_pay', { amount: '4', recipient: merchant.publicKey.toBase58(), purpose: 'dataset' });
  check('third slice rejected by velocity aggregate (7.5+4 > 10)', pay3.isError === true, pay3.content[0].text.slice(0, 160));

  const prop = (await call('thaw_propose_payment', { amount: '25', recipient: merchant.publicKey.toBase58(), purpose: 'dataset' })).structuredContent;
  txs.propose = prop.signature;
  check('over-cap propose freezes hash-bound ticket', prop.status === 'frozen' && prop.quorumRequired === 2, `nonce=${prop.nonce} hash=${prop.actionHash}`);
  const execEarly = await call('thaw_execute', { nonce: prop.nonce, recipient: merchant.publicKey.toBase58(), purpose: 'dataset' });
  check('execute blocked pre-thaw', execEarly.isError === true);

  const a1 = await ownerCli('approve', prop.nonce, ownerPath);
  check('owner CLI approve 1/2', a1.ok && /"status": "frozen"/.test(a1.stdout), a1.stderr.slice(0, 200));
  txs.approveOwner = a1.stdout.match(/"signature": "([^"]+)"/)?.[1];
  const execMid = await call('thaw_execute', { nonce: prop.nonce, recipient: merchant.publicKey.toBase58(), purpose: 'dataset' });
  check('execute blocked at 1/2 quorum', execMid.isError === true);
  const agentApprove = await ownerCli('approve', prop.nonce, agentPath);
  check('agent key refused by owner CLI', !agentApprove.ok && /AGENT key/.test(agentApprove.stderr + agentApprove.stdout));
  const a2 = await ownerCli('approve', prop.nonce, alicePath);
  check('alice CLI approve 2/2 thaws', a2.ok && /"status": "thawed"/.test(a2.stdout), a2.stderr.slice(0, 200));
  txs.approveAlice = a2.stdout.match(/"signature": "([^"]+)"/)?.[1];

  const exec = (await call('thaw_execute', { nonce: prop.nonce, recipient: merchant.publicKey.toBase58(), purpose: 'dataset' })).structuredContent;
  txs.execute = exec.signature;
  check('execute after quorum + receipt with executionTx', exec.status === 'executed' && exec.receipt?.payload?.executionTx === exec.signature, exec.signature);
  check('receipt quorum snapshotted 2-of-3, approvers onchain',
    exec.receipt.payload.quorum.required === 2 && exec.receipt.payload.approvals.length === 2);
  const verify = (await call('thaw_verify_receipt', { receipt: exec.receipt })).structuredContent;
  check('receipt verifies via MCP tool', verify.ok === true, JSON.stringify(verify).slice(0, 200));
  const tampered = structuredClone(exec.receipt); tampered.payload.action.amount = '1';
  const verifyBad = (await call('thaw_verify_receipt', { receipt: tampered })).structuredContent;
  check('tampered receipt rejected', verifyBad.ok === false);

  const vel = (await call('thaw_propose_velocity_change', { windowSecs: 60, threshold: '20000000' })).structuredContent;
  txs.proposeVelocity = vel.signature;
  check('velocity-change propose freezes', vel.status === 'frozen' && vel.kind === 'velocity_change', `nonce=${vel.nonce}`);
  await ownerCli('approve', vel.nonce, ownerPath);
  await ownerCli('approve', vel.nonce, alicePath);
  const applied = (await call('thaw_apply_policy_change', { nonce: vel.nonce })).structuredContent;
  txs.applyVelocity = applied.signature;
  check('velocity change applied after quorum', applied.status === 'applied', applied.signature);
  const policy2 = (await call('thaw_policy', {})).structuredContent;
  check('policy reflects new velocity params', policy2.velocityWindowSecs === 60 && policy2.velocityThreshold === '20000000');
} finally {
  mcp.kill();
  // Sweep leftover SOL back to funder (rent in accounts stays locked).
  for (const kp of [owner, agent, alice]) {
    const bal = await conn.getBalance(kp.publicKey);
    if (bal > 10000) await sendAndConfirmTransaction(conn, new Transaction().add(
      SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: funder.publicKey, lamports: bal - 5000 })),
      [kp], { commitment: 'confirmed' }).catch(() => {});
  }
  const balAfter = await conn.getBalance(funder.publicKey);
  console.log(`funder balance ${(balBefore / LAMPORTS_PER_SOL).toFixed(4)} -> ${(balAfter / LAMPORTS_PER_SOL).toFixed(4)} devnet SOL (net ${((balBefore - balAfter) / LAMPORTS_PER_SOL).toFixed(4)}, mostly account rent)`);
  console.log('txs', JSON.stringify(txs, null, 1));
  console.log(`vault ${setup.vault} mint ${setup.mint} merchant ${merchant.publicKey}`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
