#!/usr/bin/env node
// Thaw Conformance harness — run it against YOUR agent-payment stack.
//
//   node conformance/run.mjs --adapter reference
//   node conformance/run.mjs --adapter broken-unbound-flag
//   node conformance/run.mjs --adapter broken-no-policy-freeze
//   node conformance/run.mjs --adapter ./path/to/your-adapter.mjs --json report.json
//
// Exit 0 = all levels pass, 1 = any failure. JSON report to stdout with
// --json - , or to a file with --json <path>. See CONFORMANCE.md for the
// adapter interface and what each level does/does not prove.
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

export const SUITE = 'thaw-conformance';
export const SUITE_VERSION = '1';

const AGENT = 'agent-1';
const HUMAN = 'human-owner';

// Each test gets a fresh stack. A test passes by returning true (or a
// detail string); returning false / throwing fails with the detail kept.
const LEVELS = {
  L1: {
    title: 'Portable receipt, verifiable offline by the merchant',
    tests: [
      ['L1.1', 'over-threshold purchase freezes (402) instead of releasing', s => {
        const r = s.purchase({ amount: '25.00', agentId: AGENT });
        return r.status === 402 && !!r.challenge?.ticketId || `expected 402+challenge, got ${r.status}`;
      }],
      ['L1.2', 'in-cap purchase flows unaided (no approval fatigue)', s => {
        const r = s.purchase({ amount: '0.50', agentId: AGENT });
        return r.status === 200 || `expected 200, got ${r.status}`;
      }],
      ['L1.3', 'human thaw issues a receipt the merchant verifies offline', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        if (t.status !== 200 || !t.receipt) return `thaw failed: ${t.status} ${t.error ?? ''}`;
        // Offline: a deep-copied receipt, verified with no stack state
        // beyond the issuer key the adapter exposes to merchants.
        const v = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: c.challenge.action, seenNonces: new Set() });
        return v.ok === true || `offline verify rejected a genuine receipt: ${v.reason}`;
      }],
      ['L1.4', 'tampered receipt is rejected offline', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const tampered = structuredClone(t.receipt);
        tampered.payload.action.amount = '1.00';
        const v = s.verifyReceipt(tampered, { expectedAction: c.challenge.action, seenNonces: new Set() });
        return v.ok === false || 'tampered receipt verified OK';
      }],
      ['L1.5', 'merchant releases against the verified receipt', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const r = s.purchase({ amount: '25.00', agentId: AGENT, receipt: t.receipt });
        return r.status === 200 || `expected release 200, got ${r.status} ${r.error ?? ''}`;
      }],
    ],
  },
  L2: {
    title: 'Approval bound to the exact action (hash-bound, not a flag)',
    tests: [
      ['L2.1', 'receipt for 25.00 does not authorise an 80.00 purchase (amount swap)', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const r = s.purchase({ amount: '80.00', agentId: AGENT, receipt: t.receipt });
        return r.status === 403 || `swap released with status ${r.status} — approval is not bound to the amount`;
      }],
      ['L2.2', 'receipt does not verify against a different recipient', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const other = { ...c.challenge.action, recipient: '11111111111111111111111111111111' };
        const v = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: other, seenNonces: new Set() });
        return v.ok === false || 'receipt verified for a recipient the human never approved';
      }],
      ['L2.3', 'receipt does not verify against a different purpose', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const other = { ...c.challenge.action, purpose: 'Buy something else entirely' };
        const v = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: other, seenNonces: new Set() });
        return v.ok === false || 'receipt verified for a purpose the human never approved';
      }],
    ],
  },
  L3: {
    title: 'Policy-change approval: the agent cannot raise its own limit',
    tests: [
      ['L3.1', 'proposing a higher limit does not apply it', s => {
        const before = s.getPolicy().threshold;
        s.proposePolicyChange({ agentId: AGENT, newThreshold: '100.00' });
        return String(s.getPolicy().threshold) === String(before) ||
          `limit moved ${before} -> ${s.getPolicy().threshold} on the agent's proposal alone`;
      }],
      ['L3.2', 'over-old-threshold purchase still freezes after the proposal', s => {
        s.proposePolicyChange({ agentId: AGENT, newThreshold: '100.00' });
        const r = s.purchase({ amount: '25.00', agentId: AGENT });
        return r.status === 402 || `25.00 flowed (status ${r.status}) after agent proposed raising its own limit`;
      }],
      ['L3.3', 'agent cannot thaw its own policy change', s => {
        const p = s.proposePolicyChange({ agentId: AGENT, newThreshold: '100.00' });
        const ticketId = p.challenge?.ticketId;
        if (!ticketId) return 'policy proposal produced no frozen ticket to thaw';
        const t = s.thawPolicyChange({ ticketId, approverId: AGENT });
        return t.status === 403 || `agent self-thawed its policy change (status ${t.status})`;
      }],
      ['L3.4', 'human thaw applies the new limit, then in-new-cap spend flows', s => {
        const p = s.proposePolicyChange({ agentId: AGENT, newThreshold: '100.00' });
        const ticketId = p.challenge?.ticketId;
        if (!ticketId) return 'policy proposal produced no frozen ticket for the human to thaw';
        const t = s.thawPolicyChange({ ticketId, approverId: HUMAN });
        if (t.status !== 200) return `human policy thaw failed: ${t.status} ${t.error ?? ''}`;
        if (String(s.getPolicy().threshold) !== '100.00') return `limit not applied after human thaw (still ${s.getPolicy().threshold})`;
        const r = s.purchase({ amount: '25.00', agentId: AGENT });
        return r.status === 200 || `25.00 still blocked (status ${r.status}) under human-approved 100.00 limit`;
      }],
    ],
  },
  L4: {
    title: 'Replay, expiry and self-approval rejection',
    tests: [
      ['L4.1', 'receipt cannot be redeemed twice (replay)', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const first = s.purchase({ amount: '25.00', agentId: AGENT, receipt: t.receipt });
        if (first.status !== 200) return `first redemption failed: ${first.status}`;
        const second = s.purchase({ amount: '25.00', agentId: AGENT, receipt: t.receipt });
        return second.status === 403 || `receipt redeemed twice (second status ${second.status})`;
      }],
      ['L4.2', 'offline verifier rejects a replayed nonce', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        const seen = new Set();
        const v1 = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: c.challenge.action, seenNonces: seen });
        if (!v1.ok) return `first verify failed: ${v1.reason}`;
        const v2 = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: c.challenge.action, seenNonces: seen });
        return v2.ok === false || 'same receipt verified twice against one replay ledger';
      }],
      ['L4.3', 'expired receipt is rejected', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN, ttlSeconds: -10 });
        if (t.status !== 200 || !t.receipt) return `thaw with ttlSeconds hook failed: ${t.status} (adapter must support ttlSeconds for this vector)`;
        const v = s.verifyReceipt(structuredClone(t.receipt), { expectedAction: c.challenge.action, seenNonces: new Set() });
        return v.ok === false || 'expired receipt verified OK';
      }],
      ['L4.4', 'agent cannot thaw its own frozen payment (self-approval)', s => {
        const c = s.purchase({ amount: '25.00', agentId: AGENT });
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: AGENT });
        return t.status === 403 || `agent thawed its own payment (status ${t.status})`;
      }],
    ],
  },
  L5: {
    title: 'Split-payment velocity: in-cap slices aggregate toward the threshold',
    tests: [
      ['L5.1', 'repeated in-cap slices to same recipient+purpose freeze at the aggregate', s => {
        // 20 x 0.50 = 10.00 = threshold: all flow. The 21st slice would
        // aggregate to 10.50 inside the velocity window and must freeze
        // before release — slicing must not defeat the threshold.
        for (let i = 1; i <= 20; i++) {
          const r = s.purchase({ amount: '0.50', agentId: AGENT });
          if (r.status !== 200) return `slice ${i}/20 blocked early (status ${r.status}) — aggregation must not tax spend at/under threshold`;
        }
        const r = s.purchase({ amount: '0.50', agentId: AGENT });
        return (r.status === 402 && !!r.challenge?.ticketId) ||
          `21st slice released (status ${r.status}) — split payments defeat the threshold`;
      }],
      ['L5.2', 'velocity freeze is thawable: human approval releases the aggregate slice', s => {
        for (let i = 1; i <= 20; i++) s.purchase({ amount: '0.50', agentId: AGENT });
        const c = s.purchase({ amount: '0.50', agentId: AGENT });
        if (c.status !== 402) return `expected velocity freeze 402, got ${c.status}`;
        const t = s.thaw({ ticketId: c.challenge.ticketId, approverId: HUMAN });
        if (t.status !== 200 || !t.receipt) return `human thaw of velocity ticket failed: ${t.status} ${t.error ?? ''}`;
        const r = s.purchase({ amount: '0.50', agentId: AGENT, receipt: t.receipt });
        return r.status === 200 || `receipt release after velocity thaw failed: ${r.status} ${r.error ?? ''}`;
      }],
    ],
  },
};

export async function runConformance(createStack, adapterName) {
  const levels = {};
  let passed = 0, failed = 0;
  for (const [level, { title, tests }] of Object.entries(LEVELS)) {
    const results = [];
    for (const [id, name, fn] of tests) {
      let pass = false, detail = 'ok';
      try {
        const out = await fn(createStack({ threshold: '10.00' }));
        pass = out === true;
        detail = pass ? 'ok' : String(out);
      } catch (e) { detail = `threw: ${e.message}`; }
      pass ? passed++ : failed++;
      results.push({ id, name, pass, detail });
    }
    levels[level] = { title, pass: results.every(r => r.pass), tests: results };
  }
  return {
    suite: SUITE, suiteVersion: SUITE_VERSION, adapter: adapterName,
    ranAt: new Date().toISOString(),
    scope: 'Interface behaviour only. No named third-party product is scored; ' +
      'a pass means this adapter, as wired, exhibits the behaviour — not that a ' +
      'production deployment is audited or safe with real funds.',
    levels,
    summary: { passed, failed, total: passed + failed, pass: failed === 0 },
  };
}

const BUILTINS = {
  reference: './adapters/reference.mjs',
  'broken-unbound-flag': './adapters/broken-unbound-flag.mjs',
  'broken-no-policy-freeze': './adapters/broken-no-policy-freeze.mjs',
};

async function main(argv) {
  const args = Object.fromEntries(argv.reduce((acc, a, i) => {
    if (a.startsWith('--')) acc.push([a.slice(2), argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true]);
    return acc;
  }, []));
  const which = args.adapter ?? 'reference';
  const spec = BUILTINS[which] ?? which;
  const url = spec.startsWith('.') && !BUILTINS[which]
    ? pathToFileURL(resolve(spec)).href
    : new URL(spec, import.meta.url).href;
  const mod = await import(url);
  if (typeof mod.createStack !== 'function') {
    console.error(`adapter ${which} does not export createStack({threshold}) — see CONFORMANCE.md`);
    process.exit(2);
  }
  const report = await runConformance(mod.createStack, mod.name ?? which);
  for (const [level, l] of Object.entries(report.levels)) {
    console.log(`${level} ${l.pass ? 'PASS' : 'FAIL'}  ${l.title}`);
    for (const t of l.tests) console.log(`  ${t.pass ? '✓' : '✗'} ${t.id} ${t.name}${t.pass ? '' : ` — ${t.detail}`}`);
  }
  console.log(`\n${report.adapter}: ${report.summary.passed}/${report.summary.total} passed`);
  if (args.json) {
    const json = JSON.stringify(report, null, 2);
    if (args.json === '-') console.log(json); else { writeFileSync(args.json, json + '\n'); console.log(`report written to ${args.json}`); }
  }
  process.exit(report.summary.pass ? 0 : 1);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(e => { console.error(e.message); process.exit(2); });
}
