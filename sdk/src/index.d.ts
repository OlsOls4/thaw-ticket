// Type definitions for thaw-ticket SDK 0.1.0 (devnet/demo, unaudited).

export const SDK_VERSION: string;
export const DEVNET_PROGRAM_ID: string;
export const RECEIPT_VERSION: 'thaw-receipt/1';
export const ACTION_HASH_ALG: 'thaw-payment-v1';
export const DEMO_VAULT: string;
export const DEMO_MINT: string;

export interface CatalogItem { id: string; name: string; price: string; resource: string; }
export const CATALOG: CatalogItem[];

export interface GateOptions {
  threshold?: string;
  currency?: string;
  merchantId?: string;
  catalog?: CatalogItem[];
  /** Rolling split-payment window (ms, default 600000 = 10 min; 0 disables).
   *  Released payments to same recipient+purpose aggregate toward threshold. */
  velocityWindowMs?: number;
  /** Optional hard per-UTC-day ceiling (slow-drip bound). */
  dailyCap?: string | null;
  /** Injectable clock (ms epoch) for tests. */
  now?: () => number;
  /** Human approver ids; when set, only they can thaw. */
  approvers?: string[];
  /** Distinct human approvals required to thaw (default 1). */
  quorum?: number;
}

export interface Action {
  type: 'payment'; amount: string; currency: string; recipient: string;
  purpose: string; merchant: string; resource: string;
}

export interface Challenge {
  ticketId: string; action?: Action; actionHash: string;
  reason: string; expiresAt: string; newThreshold?: string;
  triggeredRule?: string;
  rules?: string[];
  velocity?: { windowMs: number; aggregateBeforeBase: number; aggregateAfterBase: number };
  onchain?: Record<string, unknown>;
}

export interface ReceiptPayload {
  version: string; receiptId: string; nonce: string;
  issuedAt: string; expiresAt: string;
  agent: { id: string; wallet: string | null };
  mandate: { id: string; owner: string; description: string };
  policy: { version: string; threshold: string; currency: string; triggeredRule: string };
  action: Action; actionHash: string; actionHashAlg: string;
  onchain: Record<string, unknown> | null;
  approvals: Array<{ approverId: string; approvedAt: string }>;
  quorum: { required: number; of: number };
  executionTx: string | null; issuer: string;
}
export interface Receipt { payload: ReceiptPayload; signature: string; alg: 'Ed25519'; }

export type PurchaseResult =
  | { status: 200; released: string; data: string; autoApproved?: boolean; receiptId?: string }
  | { status: 402; error: 'approval_required'; challenge: Challenge }
  | { status: 403 | 404; error: string };

export type ThawResult =
  | { status: 200; ticketStatus: 'THAWED'; receipt: Receipt }
  | { status: 200; ticketStatus: 'DENIED' }
  | { status: 403 | 404 | 409; error: string };

export interface VerifyOptions {
  issuerPublicKeyPem: string;
  expectedAction?: Partial<Action> & { onchain?: Record<string, unknown> } | null;
  expectedActionHash?: string | null;
  seenNonces?: Set<string> | null;
  now?: number;
}
export type VerifyResult =
  | { ok: true; receiptId: string; actionHash: string; actionHashAlg: string }
  | { ok: false; reason: string };

export interface SubCapEnvelope {
  perTxCap: string; dailyCap: string; velocityThreshold?: string;
  velocityWindowMs?: number; recipients?: string[] | null;
  purposes?: string[] | null; expiresInSeconds?: number;
}
export interface SubCapView extends Required<Omit<SubCapEnvelope, 'velocityWindowMs' | 'expiresInSeconds'>> {
  childId: string; parentId: string; velocityWindowMs: number;
  expiresAt: string; revoked: boolean; expired: boolean; spentToday: string;
  currency: string; registry: string;
}
export type SubCapResult =
  | { status: 200; subcap: SubCapView; heldTickets?: number }
  | { status: 402; error: 'approval_required'; challenge: Challenge }
  | { status: 400 | 403 | 404 | 409; error: string };

export interface Gate {
  gate: unknown;
  issuerPublicKeyPem: string;
  readonly threshold: string;
  readonly policy: { threshold: string; currency: string; version: string; velocityWindowMs: number; dailyCap: string | null };
  purchase(args: { itemId: string; agent: string | { id: string }; receipt?: Receipt | null }): PurchaseResult;
  thaw(args: { ticketId: string; approverId: string; decision?: 'approve' | 'deny'; ttlSeconds?: number }): ThawResult;
  ticketStatus(ticketId: string): { ticketId: string; status: string; actionHash?: string; expiresAt?: string | null };
  proposePolicyChange(args: { agentId: string; newThreshold: string }):
    { status: 402; error: 'approval_required'; challenge: Challenge };
  thawPolicyChange(args: { ticketId: string; approverId: string; decision?: 'approve' | 'deny' }):
    { status: 200; ticketStatus: string; threshold?: string; policyVersion?: string } | { status: 403 | 404 | 409; error: string };
  grantSubCap(args: { parentId: string; childId: string } & SubCapEnvelope): SubCapResult;
  payAsChild(args: { childId: string; amount: string; recipient: string; purpose?: string; receipt?: Receipt | null }): PurchaseResult;
  revokeSubCap(args: { byId: string; childId: string }): SubCapResult;
  proposeSubCapRaise(args: { childId: string; perTxCap: string; dailyCap: string; velocityThreshold?: string }): SubCapResult;
  subCapStatus(childId: string): SubCapResult;
  verifyReceipt(receipt: Receipt, opts?: Omit<VerifyOptions, 'issuerPublicKeyPem'>): VerifyResult;
}

export function createGate(opts?: GateOptions): Gate;

/** Agent side. Deliberately has NO approve/thaw method. */
export interface AgentClient {
  agentId: string;
  purchase(itemId: string, receipt?: Receipt | null): PurchaseResult;
  propose(itemId: string): PurchaseResult;
  execute(itemId: string, receipt: Receipt): PurchaseResult;
  ticketStatus(ticketId: string): ReturnType<Gate['ticketStatus']>;
  proposePolicyChange(newThreshold: string): ReturnType<Gate['proposePolicyChange']>;
  grantSubCap(childId: string, envelope: SubCapEnvelope): SubCapResult;
  revokeSubCap(childId: string): SubCapResult;
  subCapStatus(childId: string): SubCapResult;
  readonly policy: Gate['policy'];
}
export function createAgentClient(gate: Gate, opts: { agentId: string }): AgentClient;

/** Human-owner side: the only surface that can thaw. */
export interface OwnerClient {
  ownerId: string;
  thaw(ticketId: string, opts?: { decision?: 'approve' | 'deny'; ttlSeconds?: number }): ThawResult;
  deny(ticketId: string): ThawResult;
  thawPolicyChange(ticketId: string, opts?: { decision?: 'approve' | 'deny' }): ReturnType<Gate['thawPolicyChange']>;
  denyPolicyChange(ticketId: string): ReturnType<Gate['thawPolicyChange']>;
  revokeSubCap(childId: string): SubCapResult;
  subCapStatus(childId: string): SubCapResult;
  ticketStatus(ticketId: string): ReturnType<Gate['ticketStatus']>;
}
export function createOwnerClient(gate: Gate, opts: { ownerId: string }): OwnerClient;

/** Delegated child: pays in-envelope, raises/grants only freeze. No thaw/revoke. */
export interface ChildClient {
  childId: string; parentId?: string;
  pay(args: { amount: string; recipient: string; purpose?: string; receipt?: Receipt | null }): PurchaseResult;
  execute(args: { amount: string; recipient: string; purpose?: string; receipt: Receipt }): PurchaseResult;
  proposeRaise(envelope: { perTxCap: string; dailyCap: string; velocityThreshold?: string }): SubCapResult;
  grantSubCap(grandchildId: string, envelope: SubCapEnvelope): SubCapResult;
  subCapStatus(): SubCapResult;
  ticketStatus(ticketId: string): ReturnType<Gate['ticketStatus']>;
}
export function createChildClient(gate: Gate, opts: { childId: string; parentId?: string }): ChildClient;

export function verifyReceipt(receipt: Receipt, opts: VerifyOptions): VerifyResult;
export function generateApproverKey(): { publicKeyPem: string; privateKeyPem: string };
export function purposeHash(purpose: string): string;
export function paymentActionHash(args: {
  vault: string; nonce: string | number | bigint; amountBaseUnits: string | number | bigint;
  recipient: string; mint: string; purposeHash: string; expiry: number;
  policyVersion: string | number | bigint;
}): string;
export function policyActionHash(args: {
  vault: string; nonce: string | number | bigint; newPerTxCap: number;
  newDailyCap: number; expiry: number; policyVersion: string | number | bigint;
}): string;
export class MerchantGate {
  constructor(opts?: GateOptions);
  purchase(args: { itemId: string; agent: { id: string }; receipt?: Receipt | null }): PurchaseResult;
  grantSubCap(args: { parentId: string; childId: string } & SubCapEnvelope): SubCapResult;
  payAsChild(args: { childId: string; amount: string; recipient: string; purpose?: string; receipt?: Receipt | null }): PurchaseResult;
  revokeSubCap(args: { byId: string; childId: string }): SubCapResult;
  proposeSubCapRaise(args: { childId: string; perTxCap: string; dailyCap: string; velocityThreshold?: string }): SubCapResult;
  thaw(args: { ticketId: string; approverId: string; decision?: string; ttlSeconds?: number }): ThawResult;
}
