// Delegated sub-caps E2E against the live thaw-vault DEVNET program.
// Parent agent (MCP session, agent key only) grants a child a narrower
// envelope; child in-envelope pay settles onchain via the parent vault;
// over-envelope child pay freezes an onchain hash-bound ticket; parent
// (agent) key is refused approval; human quorum thaws; child executes;
// revocation blocks new child pays; child self-raise freezes locally.
// Registry is MCP-local (onchain child registry = sprint work, labelled).
// Usage: FUNDER=../../keys/deployer.json node scripts/subcap-devnet-e2e.mjs
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL } from '@solana/web3.js';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateApproverKey } from '../../receipt/receipt.mjs';

const RPC = process.env.THAW_RPC_URL ?? 'https://api.devnet.solana.com';
const conn = new Connection(RPC, 'confirmed');
const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER, 'utf8'))));
const dir = mkdtempSync(join(tmpdir(), 'thaw-subcap-e2e-'));
const owner = Keypair.generate(), agent = Keypair.generate(), alice = Keypair.generate(), merchant = Keypair.generate();
const save = (n, kp) => { const p = join(dir, n); writeFileSync(p, JSON.stringify([...kp.secretKey])); return p; };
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
const setupOut = await new Promise((resolve, reject) => execFile('node',
  [new URL('../mcp/src/setup-vault.mjs', import.meta.url).pathname],
  { env: { ...process.env, THAW_OWNER_KEYPAIR: ownerPath, THAW_AGENT_PUBKEY: agent.publicKey.toBase58(),
      THAW_ALLOWLIST: merchant.publicKey.toBase58(),
      THAW_APPROVERS: [owner.publicKey, alice.publicKey, agent.publicKey].join(','),
      THAW_QUORUM: '2', THAW_PER_TX_CAP: '5000000', THAW_DAILY_CAP: '100000000',
      THAW_VELOCITY_WINDOW_SECS: '600', THAW_VELOCITY_THRESHOLD: '10000000', THAW_FUND: '1000000000' } },
  (e, stdout, stderr) => e ? reject(new Error(stderr || e.message)) : resolve(stdout)));
const setup = JSON.parse(setupOut); txs.setup = setup.signature;
console.log(`vault ${setup.vault} mint ${setup.mint} setup tx ${setup.signature}`);

const mcp = spawn('node', [new URL('../mcp/src/server.mjs', import.meta.url).pathname], {
  env: { ...process.env, THAW_VAULT: setup.vault, THAW_MINT: setup.mint, THAW_AGENT_KEYPAIR: agentPath,
    THAW_PARENT_ID: 'parent-agent', THAW_SUBCAPS_FILE: join(dir, 'subcaps.json'),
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
const M = merchant.publicKey.toBase58();

try {
  const tools = (await rpc('tools/list')).result.tools.map(t => t.name);
  check('16 agent tools incl subcap, no approve/deny/owner tool',
    tools.length === 16 && tools.includes('thaw_grant_subcap') && !tools.some(n => /approve|deny|owner/.test(n)), tools.join(','));

  const tooWide = await call('thaw_grant_subcap', { childId: 'child', perTxCap: '9000000', dailyCap: '5000000' });
  check('grant wider than parent rejected', tooWide.isError === true, tooWide.content[0].text.slice(0, 140));

  const grant = (await call('thaw_grant_subcap', { childId: 'child', perTxCap: '2000000', dailyCap: '5000000',
    velocityThreshold: '3000000', recipients: [M], purposes: ['data'], expiresInSeconds: 3600 })).structuredContent;
  check('parent grants narrower child envelope', grant.status === 'granted' && grant.subcap.perTxCap === '2000000');

  const pay1 = (await call('thaw_child_pay', { childId: 'child', amount: '1.5', recipient: M, purpose: 'data' })).structuredContent;
  txs.childPayInEnvelope = pay1.signature;
  check('child in-envelope pay executes onchain via parent vault', pay1.status === 'executed', pay1.signature);

  const frozen = (await call('thaw_child_pay', { childId: 'child', amount: '2', recipient: M, purpose: 'data' })).structuredContent;
  txs.childFreeze = frozen.signature;
  check('child velocity over-envelope freezes onchain ticket', frozen.status === 'frozen' &&
    frozen.rules?.includes('subcap-velocity') && frozen.quorumRequired === 2, `nonce=${frozen.nonce} hash=${frozen.actionHash}`);

  const execEarly = await call('thaw_child_execute', { childId: 'child', nonce: frozen.nonce, recipient: M, purpose: 'data' });
  check('child execute blocked pre-thaw', execEarly.isError === true);

  const parentApprove = await ownerCli('approve', frozen.nonce, agentPath);
  check('parent (agent) key refused approval of child ticket', !parentApprove.ok && /AGENT key/.test(parentApprove.stderr + parentApprove.stdout));

  const a1 = await ownerCli('approve', frozen.nonce, ownerPath);
  check('owner approve 1/2', a1.ok && /"status": "frozen"/.test(a1.stdout), a1.stderr.slice(0, 160));
  txs.approveOwner = a1.stdout.match(/"signature": "([^"]+)"/)?.[1];
  const a2 = await ownerCli('approve', frozen.nonce, alicePath);
  check('alice approve 2/2 thaws', a2.ok && /"status": "thawed"/.test(a2.stdout), a2.stderr.slice(0, 160));
  txs.approveAlice = a2.stdout.match(/"signature": "([^"]+)"/)?.[1];

  const exec = (await call('thaw_child_execute', { childId: 'child', nonce: frozen.nonce, recipient: M, purpose: 'data' })).structuredContent;
  txs.childExecute = exec.signature;
  check('child execute after quorum + receipt', exec.status === 'executed' && exec.receipt?.payload?.executionTx === exec.signature, exec.signature);

  const raise = (await call('thaw_propose_subcap_raise', { childId: 'child', perTxCap: '4000000', dailyCap: '9000000' })).structuredContent;
  check('child self-raise freezes, envelope unchanged', raise.status === 'frozen');
  const st = (await call('thaw_subcap_status', { childId: 'child' })).structuredContent;
  check('subcap status still original envelope', st.subcap.perTxCap === '2000000' && st.subcap.spentToday === '1500000');

  const frozen2 = (await call('thaw_child_pay', { childId: 'child', amount: '4', recipient: M, purpose: 'data' })).structuredContent;
  check('second over-envelope child pay freezes', frozen2.status === 'frozen', `nonce=${frozen2.nonce}`);
  const rev = (await call('thaw_revoke_subcap', { childId: 'child' })).structuredContent;
  check('revocation holds in-flight ticket', rev.status === 'revoked' && rev.heldTickets >= 1, JSON.stringify(rev));
  const execHeld = await call('thaw_child_execute', { childId: 'child', nonce: frozen2.nonce, recipient: M, purpose: 'data' });
  check('held ticket execute rejected after revocation', execHeld.isError === true && /SubCapRevoked/.test(execHeld.content[0].text));
  const payAfter = await call('thaw_child_pay', { childId: 'child', amount: '0.5', recipient: M, purpose: 'data' });
  check('child pay blocked after revocation', payAfter.isError === true && /SubCapRevoked/.test(payAfter.content[0].text));
} catch (e) { failed++; console.log('FAIL exception', e.stack ?? e); } finally {
  mcp.kill();
  for (const kp of [owner, agent, alice]) {
    const bal = await conn.getBalance(kp.publicKey);
    if (bal > 10000) await sendAndConfirmTransaction(conn, new Transaction().add(
      SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: funder.publicKey, lamports: bal - 5000 })),
      [kp], { commitment: 'confirmed' }).catch(() => {});
  }
  const balAfter = await conn.getBalance(funder.publicKey);
  console.log(`funder balance ${(balBefore / LAMPORTS_PER_SOL).toFixed(4)} -> ${(balAfter / LAMPORTS_PER_SOL).toFixed(4)} devnet SOL (net ${((balBefore - balAfter) / LAMPORTS_PER_SOL).toFixed(4)}, mostly account rent)`);
  console.log('txs', JSON.stringify(txs, null, 1));
  console.log(`vault ${setup.vault} mint ${setup.mint} merchant ${M}`);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
