// Delegated sub-caps registry wrapping any MCP backend (demo or devnet
// ThawClient). Parent agent grants a child a narrower envelope; child
// pays inside it settle through the PARENT vault (child never holds the
// parent key), over-envelope freezes an onchain hash-bound ticket under
// the same human quorum. Parent cannot approve child tickets (no such
// method; owner CLI also refuses the agent/parent key onchain).
//
// HONEST LIMIT: the registry itself is MCP-process-local (optional JSON
// state file), NOT onchain — an onchain child registry is sprint work.
// It is sound only while children reach the vault exclusively through
// this MCP server and never hold the parent agent key. Child self-raise
// / further-grant tickets are local frozen records requiring human
// operator approval (humanThawSubCapTicket, not an MCP tool) until the
// onchain registry lands.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

export class SubCapBackend {
  constructor(backend, { parentId = 'parent-agent', stateFile = null, now = null } = {}) {
    this.backend = backend; this.parentId = parentId; this.stateFile = stateFile;
    this.now = now ?? (() => Date.now());
    this.grants = new Map();      // childId -> grant
    this.childTickets = new Map(); // String(nonce) -> {childId, parentId, held}
    this.localTickets = new Map(); // local subcap grant/raise tickets
    this.localSeq = 0;
    if (stateFile && existsSync(stateFile)) this.load();
  }
  save() {
    if (!this.stateFile) return;
    const grants = [...this.grants.values()].map(g => ({ ...g,
      spentByDay: [...g.spentByDay.entries()].map(([d, v]) => [d, String(v)]),
      velocity: [...g.velocity.entries()].map(([k, slot]) => [k, { start: slot.start, aggregate: String(slot.aggregate) }]) }));
    writeFileSync(this.stateFile, JSON.stringify({ grants,
      childTickets: [...this.childTickets.entries()], localSeq: this.localSeq }, null, 1));
  }
  load() {
    const d = JSON.parse(readFileSync(this.stateFile, 'utf8'));
    for (const g of d.grants ?? []) this.grants.set(g.childId, { ...g,
      spentByDay: new Map((g.spentByDay ?? []).map(([d, v]) => [d, BigInt(v)])),
      velocity: new Map((g.velocity ?? []).map(([k, slot]) => [k, { start: slot.start, aggregate: BigInt(slot.aggregate) }])) });
    this.childTickets = new Map(d.childTickets ?? []);
    this.localSeq = d.localSeq ?? 0;
  }
  // Delegate the existing agent surface unchanged.
  getPolicy() { return this.backend.getPolicy(); }
  pay(a) { return this.backend.pay(a); }
  proposePayment(a) { return this.backend.proposePayment(a); }
  proposePolicyChange(a) { return this.backend.proposePolicyChange(a); }
  proposeQuorumChange(a) { return this.backend.proposeQuorumChange(a); }
  proposeVelocityChange(a) { return this.backend.proposeVelocityChange(a); }
  ticketStatus(n) { return this.backend.ticketStatus(n); }
  execute(a) { return this.backend.execute(a); }
  applyPolicyChange(a) { return this.backend.applyPolicyChange(a); }
  verifyReceipt(r, k, e) { return this.backend.verifyReceipt(r, k, e); }
  ownerThaw(...a) { return this.backend.ownerThaw?.(...a); } // demo only, not a tool

  view(g) {
    if (!g) return null;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    return { childId: g.childId, parentId: g.parentId, perTxCap: g.perTxCap, dailyCap: g.dailyCap,
      velocityThreshold: g.velocityThreshold, velocityWindowSecs: g.velocityWindowSecs,
      recipients: g.recipients, purposes: g.purposes, expiresAt: new Date(g.expiresAtMs).toISOString(),
      revoked: g.revoked, expired: this.now() >= g.expiresAtMs,
      spentToday: String(g.spentByDay.get(day) ?? 0n),
      registry: 'mcp-local (onchain child registry: sprint work)' };
  }
  async validateEnvelope({ perTxCap, dailyCap, velocityThreshold }) {
    const policy = await this.backend.getPolicy();
    const perTx = BigInt(perTxCap), daily = BigInt(dailyCap), vel = BigInt(velocityThreshold ?? perTxCap);
    if (perTx <= 0n || daily <= 0n || vel <= 0n) throw new Error('sub-cap amounts must be positive (base units)');
    if (perTx > BigInt(policy.perTxCap)) throw new Error(`child perTxCap ${perTxCap} exceeds parent perTxCap ${policy.perTxCap} — envelope must be narrower`);
    if (daily > BigInt(policy.dailyCap)) throw new Error(`child dailyCap ${dailyCap} exceeds parent dailyCap ${policy.dailyCap} — envelope must be narrower`);
    if (vel > BigInt(policy.velocityThreshold)) throw new Error(`child velocityThreshold exceeds parent velocityThreshold ${policy.velocityThreshold} — envelope must be narrower`);
    if (perTx > daily) throw new Error('child perTxCap cannot exceed child dailyCap');
  }
  makeGrant(args) {
    const g = { childId: args.childId, parentId: args.parentId ?? this.parentId,
      perTxCap: String(args.perTxCap), dailyCap: String(args.dailyCap),
      velocityThreshold: String(args.velocityThreshold ?? args.perTxCap),
      velocityWindowSecs: args.velocityWindowSecs ?? 600,
      recipients: args.recipients ?? null, purposes: args.purposes ?? null,
      expiresAtMs: this.now() + (args.expiresInSeconds ?? 3600) * 1000,
      revoked: false, spentByDay: new Map(), velocity: new Map() };
    this.grants.set(g.childId, g); this.save();
    return g;
  }
  freezeLocal(kind, { actorId, childId, payload, reason }) {
    const id = `subcap-local-${this.localSeq++}`;
    const t = { id, kind, actorId, childId, payload, status: 'frozen', approvals: [],
      expiresAt: new Date(this.now() + 600_000).toISOString() };
    this.localTickets.set(id, t); this.save();
    return { status: 'frozen', ticketId: id, kind, reason,
      approval: 'Human operator approval required outside the agent session (local registry ticket; onchain child registry is sprint work).' };
  }
  /** Parent grants. A registered child attempting to grant further only
   *  freezes a local ticket for human operator approval. */
  async grantSubCap({ actorId = this.parentId, childId, ...envelope }) {
    if (!childId || childId === actorId) throw new Error('distinct childId required');
    const existing = this.grants.get(childId);
    if (existing && !existing.revoked && this.now() < existing.expiresAtMs)
      throw new Error(`child ${childId} already has an active sub-cap (revoke first)`);
    if (this.grants.has(actorId) && !this.grants.get(actorId).revoked)
      return this.freezeLocal('subcap_grant', { actorId, childId,
        payload: { parentId: actorId, childId, ...envelope },
        reason: 'A child agent cannot grant further delegation unilaterally — frozen for human approval' });
    await this.validateEnvelope(envelope);
    return { status: 'granted', subcap: this.view(this.makeGrant({ parentId: actorId, childId, ...envelope })) };
  }
  async proposeSubCapRaise({ childId, perTxCap, dailyCap, velocityThreshold = null }) {
    const g = this.grants.get(childId);
    if (!g) throw new Error('unknown child');
    if (g.revoked) throw new Error('sub-cap revoked');
    return this.freezeLocal('subcap_raise', { actorId: childId, childId,
      payload: { perTxCap: String(perTxCap), dailyCap: String(dailyCap),
        velocityThreshold: String(velocityThreshold ?? g.velocityThreshold) },
      reason: 'A child agent cannot raise its own sub-cap — frozen for human approval; current envelope still applies' });
  }
  /** Human operator only — deliberately NOT exposed as an MCP tool.
   *  Parent/child ids are rejected; distinct approvers to quorum. */
  async humanThawSubCapTicket(ticketId, approverId) {
    const t = this.localTickets.get(ticketId);
    if (!t || t.status !== 'frozen') throw new Error('local sub-cap ticket not frozen');
    if (approverId === t.actorId || approverId === t.childId || approverId === this.parentId)
      throw new Error('parent/child agents cannot approve sub-cap tickets — human approvers only');
    if (t.approvals.includes(approverId)) throw new Error('duplicate approver');
    const policy = await this.backend.getPolicy();
    const quorum = policy.quorum ?? 1;
    if (policy.approvers?.length && !policy.approvers.includes(approverId))
      throw new Error('not a human approver for this vault');
    t.approvals.push(approverId);
    if (t.approvals.length < quorum) return { status: 'frozen', approvals: t.approvals.length, quorum };
    if (t.kind === 'subcap_grant') { await this.validateEnvelope(t.payload); this.makeGrant(t.payload); }
    if (t.kind === 'subcap_raise') {
      await this.validateEnvelope(t.payload);
      const g = this.grants.get(t.childId);
      g.perTxCap = t.payload.perTxCap; g.dailyCap = t.payload.dailyCap; g.velocityThreshold = t.payload.velocityThreshold;
    }
    t.status = 'thawed'; this.save();
    return { status: 'thawed', subcap: this.view(this.grants.get(t.childId)) };
  }
  subCapStatus(childId) {
    const g = this.grants.get(childId);
    return g ? { status: 'ok', subcap: this.view(g) } : { status: 'not_found', childId };
  }
  revokeSubCap({ byId = this.parentId, childId }) {
    const g = this.grants.get(childId);
    if (!g) throw new Error('unknown child');
    if (byId === childId) throw new Error('child cannot revoke/alter its own sub-cap via this route');
    g.revoked = true;
    let heldTickets = 0;
    for (const t of this.childTickets.values())
      if (t.childId === childId && !t.held && !t.executed) { t.held = true; heldTickets++; }
    this.save();
    return { status: 'revoked', subcap: this.view(g), heldTickets };
  }
  /** Child pay: in-envelope settles via parent backend; over-envelope
   *  freezes an onchain (devnet) / demo hash-bound ticket for quorum. */
  async payAsChild({ childId, amount, recipient, purpose = '' }) {
    const g = this.grants.get(childId);
    if (!g) throw new Error('unknown child (no sub-cap granted)');
    if (g.revoked) throw new Error('SubCapRevoked: child payments blocked');
    if (this.now() >= g.expiresAtMs) throw new Error('SubCapExpired: parent must re-grant');
    amount = BigInt(amount);
    if (amount <= 0n) throw new Error('amount must be positive');
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const spent = g.spentByDay.get(day) ?? 0n;
    const vkey = `${recipient}|${purpose}`;
    const nowSecs = Math.floor(this.now() / 1000);
    let slot = g.velocity.get(vkey);
    if (!slot || nowSecs >= slot.start + g.velocityWindowSecs) slot = { start: nowSecs, aggregate: 0n };
    const rules = [];
    if ((g.recipients && !g.recipients.includes(recipient)) || (g.purposes && !g.purposes.includes(purpose))) rules.push('subcap-scope');
    if (amount > BigInt(g.perTxCap)) rules.push('subcap-per-tx');
    if (spent + amount > BigInt(g.dailyCap)) rules.push('subcap-daily');
    if (g.velocityWindowSecs > 0 && slot.aggregate + amount > BigInt(g.velocityThreshold)) rules.push('subcap-velocity');

    if (!rules.length) {
      try {
        const out = await this.backend.pay({ amount: String(amount), recipient, purpose });
        slot.aggregate += amount; g.velocity.set(vkey, slot);
        g.spentByDay.set(day, spent + amount); this.save();
        return { ...out, childId, subcap: this.view(g) };
      } catch (e) {
        if (!/Over|velocity|cap/i.test(String(e.message))) throw e;
        rules.push('parent-envelope'); // parent vault rejected: freeze instead
      }
    }
    const frozen = await this.backend.proposePayment({ amount: String(amount), recipient, purpose, expirySeconds: 3600 });
    this.childTickets.set(String(frozen.nonce), { childId, parentId: g.parentId, held: false });
    this.save();
    return { ...frozen, childId, rules, triggeredRule: rules[0],
      approval: 'Over delegated envelope: human approvers must thaw this exact ticket (m-of-n quorum) outside the agent session. Parent agent cannot approve it.' };
  }
  /** Execute a quorum-thawed child ticket. Revoked/held tickets and
   *  tickets belonging to another child are rejected here; onchain
   *  quorum state is enforced by the backend/program. */
  async executeAsChild({ childId, nonce, recipient, purpose = '' }) {
    const t = this.childTickets.get(String(nonce));
    if (!t || t.childId !== childId) throw new Error('ticket does not belong to this child');
    const g = this.grants.get(childId);
    if (!g || g.revoked || t.held) throw new Error('SubCapRevoked: in-flight child ticket held by revocation');
    if (this.now() >= g.expiresAtMs) throw new Error('SubCapExpired: in-flight child ticket cannot execute');
    const out = await this.backend.execute({ nonce, recipient, purpose });
    t.executed = true;
    const day = new Date(this.now()).toISOString().slice(0, 10);
    // amount unknown here (ticket amount); daily accounting for thawed
    // executions is recorded by the vault itself — local view is advisory.
    g.spentByDay.set(day, (g.spentByDay.get(day) ?? 0n));
    this.save();
    return { ...out, childId };
  }
}
