// Demo server: real UI + merchant gate API.
// Offline mode (default): zero dependencies, simulated settlement.
//   node ui/server.mjs  -> http://localhost:8787
// Devnet mode: settlement against deployed thaw-vault on Solana devnet
// (labelled, demo-USD, no real funds). One-time setup first:
//   node ui/devnet-setup.mjs && THAW_MODE=devnet npm run demo
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MerchantGate, CATALOG } from '../merchant/gate.mjs';

const MODE = process.env.THAW_MODE === 'devnet' ? 'devnet' : 'offline';
let gate;
if (MODE === 'devnet') {
  const { DevnetGate } = await import('./devnet-gate.mjs');
  gate = DevnetGate.fromConfigFile();
} else gate = new MerchantGate();
const agent = { id: 'agent-1', wallet: 'demo-agent-wallet (devnet burner)' };
const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'public/index.html'), 'utf8');

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
const readBody = req => new Promise(r => { let d = ''; req.on('data', c => d += c); req.on('end', () => r(d ? JSON.parse(d) : {})); });

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/') return send(res, 200, html, 'text/html');
    if (url.pathname === '/api/reset' && req.method === 'POST') {
      if (MODE === 'devnet') gate.reset(); else gate = new MerchantGate();
      return send(res, 200, { ok: true, mode: MODE });
    }
    if (url.pathname === '/api/catalog') return send(res, 200, { catalog: CATALOG, threshold: gate.threshold, currency: gate.currency, mode: MODE, ...(gate.info ? gate.info() : {}) });
    if (url.pathname === '/api/audit') return send(res, 200, { audit: gate.audit });
    if (url.pathname === '/api/issuer-key') return send(res, 200, { issuerPublicKeyPem: gate.issuerPublicKeyPem });
    if (url.pathname === '/api/purchase' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await gate.purchase({ itemId: b.itemId, agent, receipt: b.receipt ?? null });
      return send(res, r.status, r);
    }
    if (url.pathname === '/api/thaw' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await gate.thaw({ ticketId: b.ticketId, approverId: b.approverId || 'olly (demo burner)', decision: b.decision || 'approve' });
      return send(res, r.status, r);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) { send(res, 500, { error: String(e.message || e) }); }
}).listen(process.env.PORT || 8787, () => console.log(`Thaw demo UI: http://localhost:${process.env.PORT || 8787} (${MODE === 'devnet' ? 'DEVNET LIVE settlement, demo-USD' : 'OFFLINE simulated settlement'} — no real funds)`));
