// Merchant / x402-style authorization gate.
// In-cap agent purchases flow unaided. Over-threshold purchases get an
// approval challenge (HTTP 402 semantics); the agent retries with a Thaw
// Receipt and the merchant verifies it before releasing the resource.
// DEMO: settlement is simulated and labelled; no real funds move.
// SDK copy: kept byte-close to merchant/gate.mjs in the repo root;
// the only change is an injectable catalog for SDK consumers.
import { issueReceipt, verifyReceipt, paymentActionHash, purposeHash, demoId, generateApproverKey } from './receipt.mjs';

// Offline demo identifiers (deterministic, labelled): the SAME canonical
// action-hash encoding as the devnet program, with demo vault/mint/merchant
// pubkeys standing in for real ones. In devnet mode (ui/devnet-gate.mjs)
// these are replaced by the real vault/mint/merchant pubkeys and the
// receipt actionHash equals the onchain ticket hash.
export const DEMO_VAULT = demoId('vault');
export const DEMO_MINT = demoId('mint');

export const CATALOG = [
  { id: 'api-ping', name: 'Market data ping (per call)', price: '0.50', resource: '/data/ping' },
  { id: 'api-deep', name: 'Deep research dataset', price: '25.00', resource: '/data/deep' },
  { id: 'compute-1h', name: 'GPU compute hour', price: '80.00', resource: '/compute/hour' },
];

export class MerchantGate {
  constructor({ threshold = '10.00', currency = 'USDC', merchantId = 'demo-merchant', catalog = CATALOG,
                velocityWindowMs = 600_000, dailyCap = null, now = null, approvers = [], quorum = 1 } = {}) {
    this.threshold = threshold; this.currency = currency; this.merchantId = merchantId; this.catalog = catalog;
    // Rolling-window velocity aggregation (split-payment defence): released
    // payments to the same recipient+purpose inside the window aggregate
    // toward the threshold, so slicing an over-threshold buy into in-cap
    // pieces freezes at the aggregate instead of flowing. Configurable;
    // velocityWindowMs: 0 disables. dailyCap (string, optional) is a hard
    // per-UTC-day ceiling across all recipients — the slow-drip bound.
    this.velocityWindowMs = velocityWindowMs; this.dailyCap = dailyCap;
    this.now = now ?? (() => Date.now()); // injectable clock for tests
    this.merchantWallet = demoId('merchant:' + merchantId);
    this.policyVersion = 'policy/3'; this.policyVersionNum = 3;
    // Demo burner issuer key — in production this is the owner's wallet key.
    const k = generateApproverKey();
    this.issuerPublicKeyPem = k.publicKeyPem; this.issuerPrivateKeyPem = k.privateKeyPem;
    this.tickets = new Map();       // ticketId -> frozen ticket
    this.seenNonces = new Set();    // replay protection
    this.velocity = new Map();      // recipient|purpose -> [{at, amountBase}] released in window
    this.releasedLog = [];          // [{at, amountBase}] all releases (daily cap)
    // NOTE: the velocity ledger is deliberately independent of policy
    // state — proposing/thawing a policy change never resets the window.
    this.approvers = approvers;     // human approver ids (empty = any non-agent human, demo)
    this.quorum = Math.max(1, quorum); // distinct human approvals to thaw
    this.subcaps = new Map();       // childId -> delegated envelope (see below)
    this.audit = [];                // append-only demo audit log
    this.seq = 0; this.ticketSeq = 0;
  }
  log(event, detail) { this.audit.push({ seq: ++this.seq, at: new Date().toISOString(), event, detail }); }

  static baseUnits(amount) { return Math.round(Number(amount) * 1_000_000); }
  velocityKey(action) { return action.recipient + '|' + action.purpose; }
  /** Sum of released base units to this recipient+purpose inside the window. */
  windowAggregateBase(action, nowMs = this.now()) {
    if (!this.velocityWindowMs) return 0;
    const key = this.velocityKey(action);
    const live = (this.velocity.get(key) ?? []).filter(e => nowMs - e.at < this.velocityWindowMs);
    this.velocity.set(key, live);
    return live.reduce((a, e) => a + e.amountBase, 0);
  }
  dailySpentBase(nowMs = this.now()) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    return this.releasedLog.filter(e => new Date(e.at).toISOString().slice(0, 10) === day)
      .reduce((a, e) => a + e.amountBase, 0);
  }
  recordRelease(action, amountBase, nowMs = this.now()) {
    const key = this.velocityKey(action);
    const live = (this.velocity.get(key) ?? []).filter(e => !this.velocityWindowMs || nowMs - e.at < this.velocityWindowMs);
    live.push({ at: nowMs, amountBase });
    this.velocity.set(key, live);
    this.releasedLog.push({ at: nowMs, amountBase });
  }

  actionFor(item, agent) {
    return { type: 'payment', amount: item.price, currency: this.currency, recipient: this.merchantWallet,
             purpose: `Buy ${item.name}`, merchant: this.merchantId, resource: item.resource };
  }

  /** Agent attempts a purchase. Returns {status, ...} mirroring HTTP. */
  purchase({ itemId, agent, receipt = null }) {
    const item = this.catalog.find(i => i.id === itemId);
    if (!item) return { status: 404, error: 'unknown item' };
    const action = this.actionFor(item, agent);

    const amountBase = MerchantGate.baseUnits(item.price);
    const thresholdBase = MerchantGate.baseUnits(this.threshold);
    const nowMs = this.now();
    const dailyCapBase = this.dailyCap === null ? null : MerchantGate.baseUnits(this.dailyCap);
    const dailyExceeded = dailyCapBase !== null && this.dailySpentBase(nowMs) + amountBase > dailyCapBase;

    if (receipt) {
      const v = verifyReceipt(receipt, { issuerPublicKeyPem: this.issuerPublicKeyPem, expectedAction: action, seenNonces: this.seenNonces });
      if (!v.ok) { this.log('RECEIPT_REJECTED', { itemId, reason: v.reason }); return { status: 403, error: v.reason }; }
      if (dailyExceeded) { this.log('DAILY_CAP_BLOCKED', { itemId, amount: item.price }); return { status: 403, error: 'daily cap would be exceeded even with a valid receipt' }; }
      this.recordRelease(action, amountBase, nowMs);
      this.log('RELEASED_WITH_RECEIPT', { itemId, receiptId: v.receiptId, actionHash: v.actionHash });
      return { status: 200, released: item.resource, data: `DEMO DATA for ${item.name} (simulated settlement, devnet/no real funds)`, receiptId: v.receiptId };
    }

    const aggregateBase = this.windowAggregateBase(action, nowMs);
    if (amountBase <= thresholdBase && aggregateBase + amountBase <= thresholdBase && !dailyExceeded) {
      this.recordRelease(action, amountBase, nowMs);
      this.log('AUTO_APPROVED_IN_CAP', { itemId, amount: item.price, agent: agent.id,
        velocityAggregate: String((aggregateBase + amountBase) / 1_000_000) });
      return { status: 200, released: item.resource, data: `DEMO DATA for ${item.name} (in-cap, simulated)`, autoApproved: true };
    }
    const velocityTriggered = amountBase <= thresholdBase && aggregateBase + amountBase > thresholdBase;
    const triggeredRule = velocityTriggered ? 'velocity-aggregate>threshold'
      : dailyExceeded && amountBase <= thresholdBase ? 'daily-cap' : 'amount>threshold';

    // Over threshold: freeze as a ticket, return approval challenge.
    // Canonical action hash (same encoding as onchain) over demo identifiers.
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(nowMs / 1000) + 600;
    const onchain = { vault: DEMO_VAULT, nonce: String(nonce), mint: DEMO_MINT,
      amountBaseUnits: String(Math.round(Number(item.price) * 1_000_000)),
      purposeHash: purposeHash(action.purpose), expiry, policyVersion: String(this.policyVersionNum),
      ticket: null, cluster: 'demo-offline (labelled demo identifiers, not onchain)' };
    const hash = paymentActionHash({ ...onchain, recipient: action.recipient });
    const ticketId = 'tkt_' + nonce + '_' + hash.slice(0, 8);
    const ticket = { ticketId, action, actionHash: hash, onchain, agent, status: 'FROZEN', triggeredRule,
                     velocity: { windowMs: this.velocityWindowMs, aggregateBeforeBase: aggregateBase, aggregateAfterBase: aggregateBase + amountBase },
                     createdAt: new Date().toISOString(), expiresAt: new Date(expiry * 1000).toISOString() };
    this.tickets.set(ticketId, ticket);
    this.log(velocityTriggered ? 'FROZEN_VELOCITY_AGGREGATE' : 'FROZEN_OVER_THRESHOLD',
      { ticketId, amount: item.price, threshold: this.threshold, triggeredRule,
        aggregateBefore: aggregateBase / 1_000_000, aggregateAfter: (aggregateBase + amountBase) / 1_000_000 });
    const reason = velocityTriggered
      ? `Split-payment velocity: ${aggregateBase / 1_000_000} ${this.currency} already released to this recipient+purpose inside the ${Math.round(this.velocityWindowMs / 60000)}-minute window; +${item.price} aggregates to ${(aggregateBase + amountBase) / 1_000_000} ${this.currency}, over mandate threshold ${this.threshold} ${this.currency} — frozen for human thaw`
      : triggeredRule === 'daily-cap'
        ? `Daily cap ${this.dailyCap} ${this.currency} would be exceeded — frozen for human thaw`
        : `Amount ${item.price} ${this.currency} exceeds mandate threshold ${this.threshold} ${this.currency}`;
    return { status: 402, error: 'approval_required', challenge: { ticketId, action, actionHash: hash, onchain,
             triggeredRule, velocity: ticket.velocity, reason, expiresAt: ticket.expiresAt } };
  }

  // ---- Delegated sub-caps (multi-agent teams) ---------------------------
  // A parent agent grants a child agent a NARROWER envelope (per-tx /
  // daily / velocity subset of the parent mandate, recipient+purpose
  // scope, expiry). Child pays inside the envelope flow; anything over
  // it freezes under the SAME human quorum. The parent can grant and
  // revoke but can NEVER approve a child's ticket — only human
  // approvers thaw. A child cannot grant further or raise its own
  // sub-cap unilaterally: both freeze for quorum. Revocation blocks new
  // child pays and holds in-flight frozen tickets (status REVOKED;
  // thaw/execute rejected). SDK/MCP-level registry: settlement still
  // runs through the parent vault/gate; an onchain child registry is
  // sprint work (labelled, not claimed).
  subCapView(g) {
    if (!g) return null;
    const nowMs = this.now();
    return { childId: g.childId, parentId: g.parentId, perTxCap: g.perTxCap, dailyCap: g.dailyCap,
      velocityThreshold: g.velocityThreshold, velocityWindowMs: g.velocityWindowMs,
      recipients: g.recipients, purposes: g.purposes,
      expiresAt: new Date(g.expiresAtMs).toISOString(),
      revoked: g.revoked, expired: nowMs >= g.expiresAtMs,
      spentToday: String(this.childDailySpentBase(g, nowMs) / 1_000_000),
      currency: this.currency, registry: 'sdk/mcp-level (onchain child registry: sprint work)' };
  }
  childDailySpentBase(g, nowMs = this.now()) {
    return g.spentByDay.get(new Date(nowMs).toISOString().slice(0, 10)) ?? 0;
  }
  childWindowAggregateBase(g, action, nowMs = this.now()) {
    if (!g.velocityWindowMs) return 0;
    const key = this.velocityKey(action);
    const live = (g.velocity.get(key) ?? []).filter(e => nowMs - e.at < g.velocityWindowMs);
    g.velocity.set(key, live);
    return live.reduce((a, e) => a + e.amountBase, 0);
  }
  recordChildRelease(g, action, amountBase, nowMs = this.now()) {
    const day = new Date(nowMs).toISOString().slice(0, 10);
    g.spentByDay.set(day, (g.spentByDay.get(day) ?? 0) + amountBase);
    const key = this.velocityKey(action);
    const live = (g.velocity.get(key) ?? []).filter(e => !g.velocityWindowMs || nowMs - e.at < g.velocityWindowMs);
    live.push({ at: nowMs, amountBase }); g.velocity.set(key, live);
    this.recordRelease(action, amountBase, nowMs); // parent envelope also counts it
  }
  validateEnvelope({ perTxCap, dailyCap, velocityThreshold }) {
    const perTx = MerchantGate.baseUnits(perTxCap), daily = MerchantGate.baseUnits(dailyCap);
    const vel = MerchantGate.baseUnits(velocityThreshold ?? perTxCap);
    const parentPerTx = MerchantGate.baseUnits(this.threshold);
    const parentDaily = this.dailyCap === null ? parentPerTx * 10 : MerchantGate.baseUnits(this.dailyCap);
    if (!(perTx > 0) || !(daily > 0) || !(vel > 0)) return 'sub-cap amounts must be positive';
    if (perTx > parentPerTx) return `child perTxCap ${perTxCap} exceeds parent threshold ${this.threshold} — envelope must be narrower`;
    if (daily > parentDaily) return `child dailyCap ${dailyCap} exceeds parent daily envelope — envelope must be narrower`;
    if (vel > parentPerTx) return `child velocityThreshold exceeds parent threshold ${this.threshold} — envelope must be narrower`;
    if (perTx > daily) return 'child perTxCap cannot exceed child dailyCap';
    return null;
  }
  makeGrant({ parentId, childId, perTxCap, dailyCap, velocityThreshold = null, velocityWindowMs = null,
              recipients = null, purposes = null, expiresInSeconds = 3600 }) {
    const g = { childId, parentId, perTxCap: String(perTxCap), dailyCap: String(dailyCap),
      velocityThreshold: String(velocityThreshold ?? perTxCap),
      velocityWindowMs: velocityWindowMs ?? this.velocityWindowMs,
      recipients, purposes, expiresAtMs: this.now() + expiresInSeconds * 1000,
      revoked: false, spentByDay: new Map(), velocity: new Map() };
    this.subcaps.set(childId, g);
    this.log('SUBCAP_GRANTED', { parentId, childId, perTxCap: g.perTxCap, dailyCap: g.dailyCap });
    return g;
  }
  freezeSubCapTicket(kind, { agentId, parentId, childId, payload, reason }) {
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(this.now() / 1000) + 600;
    const actionHash = purposeHash(JSON.stringify({ kind, nonce, agentId, childId, payload }));
    const ticketId = 'sub_' + nonce + '_' + actionHash.slice(0, 8);
    const t = { ticketId, kind, agent: { id: agentId }, parentId, childId, payload,
      actionHash, status: 'FROZEN', approvals: [], quorumRequired: this.quorum,
      createdAt: new Date(this.now()).toISOString(), expiresAt: new Date(expiry * 1000).toISOString() };
    this.tickets.set(ticketId, t);
    this.log('SUBCAP_TICKET_FROZEN', { ticketId, kind, agentId, childId });
    return { status: 402, error: 'approval_required',
      challenge: { ticketId, kind, actionHash, reason, expiresAt: t.expiresAt } };
  }
  /** Parent grants a child a narrower envelope. A child attempting to
   *  grant further only freezes a ticket for human quorum. */
  grantSubCap(args) {
    const { parentId, childId } = args;
    if (!parentId || !childId || parentId === childId) return { status: 400, error: 'parentId and distinct childId required' };
    const existing = this.subcaps.get(childId);
    if (existing && !existing.revoked && this.now() < existing.expiresAtMs)
      return { status: 409, error: `child ${childId} already has an active sub-cap (revoke first)` };
    if (this.subcaps.has(parentId) && !this.subcaps.get(parentId).revoked)
      return this.freezeSubCapTicket('subcap_grant', { agentId: parentId,
        parentId: this.subcaps.get(parentId).parentId, childId, payload: args,
        reason: 'A child agent cannot grant further delegation unilaterally — frozen for human quorum thaw' });
    const err = this.validateEnvelope(args);
    if (err) return { status: 400, error: err };
    const g = this.makeGrant(args);
    return { status: 200, subcap: this.subCapView(g) };
  }
  subCapStatus(childId) {
    const g = this.subcaps.get(childId);
    return g ? { status: 200, subcap: this.subCapView(g) } : { status: 404, error: 'unknown child' };
  }
  /** Revoke by parent or human approver. Blocks new pays; in-flight
   *  frozen child tickets are held (REVOKED) and cannot thaw/execute. */
  revokeSubCap({ byId, childId }) {
    const g = this.subcaps.get(childId);
    if (!g) return { status: 404, error: 'unknown child' };
    const isParent = byId === g.parentId;
    const isHuman = this.approvers.length ? this.approvers.includes(byId) : byId !== childId && !isParent;
    if (!isParent && !isHuman) return { status: 403, error: 'only the parent or a human approver can revoke a sub-cap' };
    g.revoked = true;
    let held = 0;
    for (const t of this.tickets.values())
      if (t.childId === childId && t.status === 'FROZEN') { t.status = 'REVOKED'; held++; }
    this.log('SUBCAP_REVOKED', { byId, childId, heldTickets: held });
    return { status: 200, subcap: this.subCapView(g), heldTickets: held };
  }
  /** Child proposing to raise its own sub-cap always freezes. */
  proposeSubCapRaise({ childId, perTxCap, dailyCap, velocityThreshold = null }) {
    const g = this.subcaps.get(childId);
    if (!g) return { status: 404, error: 'unknown child' };
    if (g.revoked) return { status: 403, error: 'sub-cap revoked' };
    return this.freezeSubCapTicket('subcap_raise', { agentId: childId, parentId: g.parentId, childId,
      payload: { perTxCap: String(perTxCap), dailyCap: String(dailyCap),
                 velocityThreshold: velocityThreshold === null ? g.velocityThreshold : String(velocityThreshold) },
      reason: 'A child agent cannot raise its own sub-cap — frozen for human quorum thaw; current envelope still applies' });
  }
  /** Child attempts a payment inside its delegated envelope. */
  payAsChild({ childId, amount, recipient, purpose = '', receipt = null }) {
    const g = this.subcaps.get(childId);
    if (!g) return { status: 404, error: 'unknown child (no sub-cap granted)' };
    const nowMs = this.now();
    if (g.revoked) return { status: 403, error: 'sub-cap revoked — child payments blocked' };
    if (nowMs >= g.expiresAtMs) return { status: 403, error: 'sub-cap expired — parent must re-grant' };
    const recipientId = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(recipient) ? recipient : demoId('recipient:' + recipient);
    const action = { type: 'payment', amount: String(amount), currency: this.currency,
      recipient: recipientId, purpose, merchant: recipient, resource: `subcap:${childId}` };
    const amountBase = MerchantGate.baseUnits(amount);
    if (!(amountBase > 0)) return { status: 400, error: 'amount must be positive' };

    if (receipt) {
      const t = [...this.tickets.values()].find(x => x.childId === childId && x.actionHash === receipt.payload?.actionHash);
      if (!t || t.status !== 'THAWED') return { status: 403, error: 'no thawed ticket for this receipt (revoked, denied, or never approved)' };
      const v = verifyReceipt(receipt, { issuerPublicKeyPem: this.issuerPublicKeyPem, expectedAction: action, seenNonces: this.seenNonces });
      if (!v.ok) return { status: 403, error: v.reason };
      t.status = 'EXECUTED';
      this.recordChildRelease(g, action, amountBase, nowMs);
      this.log('SUBCAP_RELEASED_WITH_RECEIPT', { childId, ticketId: t.ticketId, amount: String(amount) });
      return { status: 200, released: action.resource, receiptId: v.receiptId,
        data: `DEMO DATA sub-cap payment ${amount} ${this.currency} to ${recipient} (simulated settlement, devnet/no real funds)` };
    }

    const scopeOk = (!g.recipients || g.recipients.includes(recipient) || g.recipients.includes(recipientId)) &&
                    (!g.purposes || g.purposes.includes(purpose));
    const childVelAgg = this.childWindowAggregateBase(g, action, nowMs);
    const parentVelAgg = this.windowAggregateBase(action, nowMs);
    const parentDailyExceeded = this.dailyCap !== null &&
      this.dailySpentBase(nowMs) + amountBase > MerchantGate.baseUnits(this.dailyCap);
    const rules = [];
    if (!scopeOk) rules.push('subcap-scope');
    if (amountBase > MerchantGate.baseUnits(g.perTxCap)) rules.push('subcap-per-tx');
    if (this.childDailySpentBase(g, nowMs) + amountBase > MerchantGate.baseUnits(g.dailyCap)) rules.push('subcap-daily');
    if (g.velocityWindowMs && childVelAgg + amountBase > MerchantGate.baseUnits(g.velocityThreshold)) rules.push('subcap-velocity');
    if (amountBase > MerchantGate.baseUnits(this.threshold)) rules.push('amount>threshold');
    if (this.velocityWindowMs && parentVelAgg + amountBase > MerchantGate.baseUnits(this.threshold)) rules.push('velocity-aggregate>threshold');
    if (parentDailyExceeded) rules.push('daily-cap');

    if (!rules.length) {
      this.recordChildRelease(g, action, amountBase, nowMs);
      this.log('SUBCAP_AUTO_APPROVED_IN_ENVELOPE', { childId, amount: String(amount), recipient, purpose });
      return { status: 200, released: action.resource, autoApproved: true,
        data: `DEMO DATA sub-cap payment ${amount} ${this.currency} to ${recipient} (in-envelope, simulated)` };
    }
    const nonce = this.ticketSeq++;
    const expiry = Math.floor(nowMs / 1000) + 600;
    const onchain = { vault: DEMO_VAULT, nonce: String(nonce), mint: DEMO_MINT,
      amountBaseUnits: String(amountBase), purposeHash: purposeHash(purpose), expiry,
      policyVersion: String(this.policyVersionNum), ticket: null,
      cluster: 'demo-offline (labelled demo identifiers, not onchain)' };
    const hash = paymentActionHash({ ...onchain, recipient: recipientId });
    const ticketId = 'tkt_' + nonce + '_' + hash.slice(0, 8);
    const ticket = { ticketId, kind: 'subcap_payment', action, actionHash: hash, onchain,
      agent: { id: childId }, childId, parentId: g.parentId, status: 'FROZEN',
      triggeredRule: rules[0], rules, approvals: [], quorumRequired: this.quorum,
      createdAt: new Date(nowMs).toISOString(), expiresAt: new Date(expiry * 1000).toISOString() };
    this.tickets.set(ticketId, ticket);
    this.log('SUBCAP_FROZEN_OVER_ENVELOPE', { ticketId, childId, amount: String(amount), rules });
    return { status: 402, error: 'approval_required', challenge: { ticketId, action, actionHash: hash,
      onchain, triggeredRule: rules[0], rules, expiresAt: ticket.expiresAt,
      reason: `Child payment exceeds delegated envelope (${rules.join(', ')}) — frozen for human quorum thaw; parent agent cannot approve it` } };
  }

  /** Human thaws (or denies) the exact frozen ticket. Issues the receipt. */
  thaw({ ticketId, approverId, decision = 'approve', ttlSeconds = 600 }) {
    const t = this.tickets.get(ticketId);
    if (!t) return { status: 404, error: 'unknown ticket' };
    if (t.status !== 'FROZEN') return { status: 409, error: `ticket already ${t.status}` };
    if (this.now() > Date.parse(t.expiresAt)) { t.status = 'EXPIRED'; return { status: 409, error: 'ticket expired' }; }
    if (approverId === t.agent.id) { this.log('SELF_APPROVAL_BLOCKED', { ticketId }); return { status: 403, error: 'agent cannot approve its own action' }; }
    if (t.parentId && approverId === t.parentId) { this.log('PARENT_APPROVAL_BLOCKED', { ticketId }); return { status: 403, error: 'parent agent cannot approve a child ticket — human approvers only' }; }
    if (this.approvers.length && !this.approvers.includes(approverId)) return { status: 403, error: 'not a human approver for this gate' };
    if (decision === 'deny') { t.status = 'DENIED'; this.log('DENIED', { ticketId, approverId }); return { status: 200, ticketStatus: 'DENIED' }; }
    t.approvals = t.approvals ?? [];
    if (t.approvals.some(a => a.approverId === approverId)) return { status: 403, error: 'duplicate approver — quorum needs distinct humans' };
    t.approvals.push({ approverId, approvedAt: new Date(this.now()).toISOString() });
    const quorumRequired = t.quorumRequired ?? this.quorum;
    if (t.approvals.length < quorumRequired) {
      this.log('THAW_APPROVAL_RECORDED', { ticketId, approverId, approvals: t.approvals.length, quorumRequired });
      return { status: 200, ticketStatus: 'FROZEN', approvals: t.approvals.length, quorumRequired, receipt: null };
    }
    // Sub-cap grant/raise tickets apply the envelope change at quorum;
    // no payment receipt is issued for them.
    if (t.kind === 'subcap_grant' || t.kind === 'subcap_raise') {
      const env = t.kind === 'subcap_grant' ? t.payload
        : { ...this.subcaps.get(t.childId), ...t.payload };
      const err = this.validateEnvelope(env);
      if (err) { t.status = 'DENIED'; return { status: 403, error: `envelope exceeds parent mandate: ${err}` }; }
      if (t.kind === 'subcap_grant') this.makeGrant(t.payload);
      else { const g = this.subcaps.get(t.childId);
        g.perTxCap = t.payload.perTxCap; g.dailyCap = t.payload.dailyCap; g.velocityThreshold = t.payload.velocityThreshold; }
      t.status = 'THAWED';
      this.log('SUBCAP_CHANGE_THAWED', { ticketId, kind: t.kind, childId: t.childId });
      return { status: 200, ticketStatus: 'THAWED', subcap: this.subCapView(this.subcaps.get(t.childId)) };
    }
    t.status = 'THAWED';
    const receipt = issueReceipt({
      action: t.action, agent: t.agent,
      mandate: { id: 'mandate-demo-1', owner: approverId, description: t.childId ? `Delegated sub-cap: child ${t.childId} under parent ${t.parentId}; over-envelope needs human quorum thaw (parent cannot approve)` : 'Coding agent may buy APIs/compute; over-threshold needs human thaw' },
      policy: { version: this.policyVersion, threshold: this.threshold, currency: this.currency,
                triggeredRule: t.triggeredRule ?? 'amount>threshold', velocityWindowMs: this.velocityWindowMs },
      approvals: t.approvals,
      quorum: { required: quorumRequired, of: this.approvers.length || quorumRequired },
      executionTx: null, // offline demo: no settlement; devnet mode sets the real tx
      ttlSeconds,
      onchain: t.onchain,
      issuerPrivateKeyPem: this.issuerPrivateKeyPem, issuerId: 'thaw-demo-burner (DEVNET DEMO KEY)',
    });
    this.log('THAWED_RECEIPT_ISSUED', { ticketId, receiptId: receipt.payload.receiptId });
    return { status: 200, ticketStatus: 'THAWED', receipt };
  }
}
