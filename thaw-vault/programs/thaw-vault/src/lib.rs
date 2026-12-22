//! Thaw Vault — inalienable human approval for agent payments (Solana devnet).
//!
//! Agents can spend. They can't approve themselves.
//!
//! - In-cap payments: the agent key pays autonomously from a vault PDA,
//!   bounded by onchain per-tx + daily caps, a recipient allowlist, and a
//!   rolling velocity window: released slices to the same
//!   recipient+purpose aggregate toward a velocity threshold, so slicing
//!   an over-threshold buy into in-cap pieces freezes (rejected here;
//!   the agent must propose a hash-bound ticket for human thaw).
//!   (Composition note: in-cap spend can alternatively be delegated via the
//!   native Solana Subscriptions & Allowances program; this vault is the
//!   escrow/enforcement adapter for the freeze/thaw path. See BUILD_LOG.md.)
//! - Over-cap payments and ANY policy/limit/quorum/velocity change freeze as a
//!   hash-bound ticket. Thaw requires m-of-n distinct approver signatures
//!   on that exact ticket (default 1-of-1 owner); the agent key is
//!   cryptographically incapable of self-approval, even if it is
//!   (mis)configured into the approver set.
//! - Execution verifies the ticket hash, recipient, mint and expiry
//!   onchain: recipient-swap, amount-swap and replay all fail.

use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("BQUQNQiGZBr8TqByQfZ3EY4fNpBmy1ZuZ9GXcDPdxk4g");

pub const MAX_ALLOWLIST: usize = 8;
pub const WINDOW_SECS: i64 = 86_400;
/// Bounded velocity ledger: fixed slots keyed by
/// hash(recipient || purpose_hash). See VelocitySlot limits below.
pub const MAX_VELOCITY_SLOTS: usize = 4;
pub const MAX_VELOCITY_WINDOW_SECS: i64 = 604_800; // 7 days
/// Bounded approver set for m-of-n quorum thaw.
pub const MAX_APPROVERS: usize = 5;

pub const KIND_PAYMENT: u8 = 0;
pub const KIND_POLICY: u8 = 1;
pub const KIND_QUORUM: u8 = 2;
pub const KIND_VELOCITY: u8 = 3;

pub const STATUS_FROZEN: u8 = 0;
pub const STATUS_THAWED: u8 = 1;
pub const STATUS_EXECUTED: u8 = 2;
pub const STATUS_DENIED: u8 = 3;
pub const STATUS_EXPIRED: u8 = 4;

#[program]
pub mod thaw_vault {
    use super::*;

    /// Create a vault PDA for (owner, mint) with an agent key and caps.
    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        agent: Pubkey,
        per_tx_cap: u64,
        daily_cap: u64,
        velocity_window_secs: i64,
        velocity_threshold: u64,
        allowlist: Vec<Pubkey>,
        approvers: Vec<Pubkey>,
        quorum: u8,
    ) -> Result<()> {
        require!(allowlist.len() <= MAX_ALLOWLIST, ThawError::AllowlistTooBig);
        require!(per_tx_cap > 0 && daily_cap >= per_tx_cap, ThawError::BadCaps);
        // Velocity: window 0 disables. When enabled the threshold is the
        // aggregate ceiling per recipient+purpose per window; requiring
        // threshold >= per_tx_cap keeps a single in-cap payment releasable
        // (it is the *aggregate* of slices that freezes).
        validate_velocity(velocity_window_secs, velocity_threshold, per_tx_cap)?;
        // Quorum: empty approvers + quorum 0 = legacy 1-of-1 owner thaw.
        let (approvers, quorum) = if approvers.is_empty() {
            require!(quorum <= 1, ThawError::BadQuorum);
            (vec![ctx.accounts.owner.key()], 1u8)
        } else {
            (approvers, quorum)
        };
        validate_quorum(&approvers, quorum, &agent)?;
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        vault.owner = ctx.accounts.owner.key();
        vault.agent = agent;
        vault.mint = ctx.accounts.mint.key();
        vault.per_tx_cap = per_tx_cap;
        vault.daily_cap = daily_cap;
        vault.window_start = now;
        vault.spent_in_window = 0;
        vault.paused = false;
        vault.policy_version = 1;
        vault.ticket_nonce = 0;
        vault.allowlist = [Pubkey::default(); MAX_ALLOWLIST];
        for (i, pk) in allowlist.iter().enumerate() {
            vault.allowlist[i] = *pk;
        }
        vault.allowlist_len = allowlist.len() as u8;
        vault.bump = ctx.bumps.vault;
        vault.velocity_window_secs = velocity_window_secs;
        vault.velocity_threshold = velocity_threshold;
        vault.velocity_slots = [VelocitySlot::default(); MAX_VELOCITY_SLOTS];
        vault.approvers = [Pubkey::default(); MAX_APPROVERS];
        for (i, pk) in approvers.iter().enumerate() {
            vault.approvers[i] = *pk;
        }
        vault.approvers_len = approvers.len() as u8;
        vault.quorum = quorum;
        emit!(VaultInitialized {
            vault: vault.key(),
            owner: vault.owner,
            agent,
            per_tx_cap,
            daily_cap,
        });
        Ok(())
    }

    /// Autonomous in-cap payment by the agent key. `purpose_hash` binds
    /// the velocity aggregation key (recipient+purpose), mirroring the
    /// SDK/lab gate; rotating purpose/recipient is a stated residual
    /// bounded by the daily cap.
    pub fn agent_pay(ctx: Context<AgentPay>, amount: u64, purpose_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        require!(!vault.paused, ThawError::Paused);
        require!(amount > 0, ThawError::ZeroAmount);
        require!(amount <= vault.per_tx_cap, ThawError::OverPerTxCap);
        // Recipient must be allowlisted (by token-account owner).
        let recipient_owner = ctx.accounts.recipient_token.owner;
        require!(
            vault.allowlist[..vault.allowlist_len as usize].contains(&recipient_owner),
            ThawError::RecipientNotAllowlisted
        );
        // Daily window (rolling window-start + duration, not calendar day).
        if now >= vault.window_start + WINDOW_SECS {
            vault.window_start = now;
            vault.spent_in_window = 0;
        }
        let new_spent = vault
            .spent_in_window
            .checked_add(amount)
            .ok_or(ThawError::Overflow)?;
        require!(new_spent <= vault.daily_cap, ThawError::OverDailyCap);

        // Velocity aggregation (split-payment defence): released slices
        // to the same recipient+purpose inside the window aggregate
        // toward velocity_threshold. Over-aggregate is rejected before
        // release — the agent must freeze a ticket for human thaw,
        // exactly like OverPerTxCap. Policy changes never touch the
        // slots, so raising caps cannot reset the window.
        let mut velocity_aggregate = 0u64;
        if vault.velocity_window_secs > 0 {
            let key_hash = velocity_key_hash(&recipient_owner, &purpose_hash);
            let slot_idx = vault.velocity_slot_for(&key_hash, now)?;
            let (window_secs, threshold) = (vault.velocity_window_secs, vault.velocity_threshold);
            let slot = &mut vault.velocity_slots[slot_idx];
            if slot.key_hash != key_hash || now >= slot.window_start + window_secs {
                // Fresh or expired slot: anchor a new window at this slice.
                slot.key_hash = key_hash;
                slot.window_start = now;
                slot.aggregate = 0;
            }
            velocity_aggregate = slot
                .aggregate
                .checked_add(amount)
                .ok_or(ThawError::Overflow)?;
            require!(
                velocity_aggregate <= threshold,
                ThawError::OverVelocityAggregate
            );
            slot.aggregate = velocity_aggregate;
        }
        vault.spent_in_window = new_spent;

        let vault_key = vault.key();
        let (owner_key, mint_key, bump, spent) =
            (vault.owner, vault.mint, vault.bump, vault.spent_in_window);
        let seeds: &[&[u8]] = &[b"vault", owner_key.as_ref(), mint_key.as_ref(), &[bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault_token.to_account_info(),
                    to: ctx.accounts.recipient_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        emit!(AgentPaid {
            vault: vault_key,
            recipient: recipient_owner,
            amount,
            spent_in_window: spent,
            velocity_aggregate,
        });
        Ok(())
    }

    /// Freeze an over-cap payment as a hash-bound ticket. Agent-only.
    pub fn propose_payment(
        ctx: Context<ProposePayment>,
        amount: u64,
        recipient: Pubkey,
        purpose_hash: [u8; 32],
        expiry: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(amount > 0, ThawError::ZeroAmount);
        require!(expiry > now, ThawError::BadExpiry);
        let vault = &mut ctx.accounts.vault;
        require!(!vault.paused, ThawError::Paused);
        let nonce = vault.ticket_nonce;
        vault.ticket_nonce = nonce.checked_add(1).ok_or(ThawError::Overflow)?;

        let action_hash = payment_action_hash(
            &vault.key(),
            nonce,
            amount,
            &recipient,
            &vault.mint,
            &purpose_hash,
            expiry,
            vault.policy_version,
        );
        let ticket = &mut ctx.accounts.ticket;
        ticket.vault = vault.key();
        ticket.nonce = nonce;
        ticket.kind = KIND_PAYMENT;
        ticket.status = STATUS_FROZEN;
        ticket.amount = amount;
        ticket.recipient = recipient;
        ticket.mint = vault.mint;
        ticket.purpose_hash = purpose_hash;
        ticket.action_hash = action_hash;
        ticket.expiry = expiry;
        ticket.policy_version = vault.policy_version;
        ticket.created_at = now;
        ticket.new_per_tx_cap = 0;
        ticket.new_daily_cap = 0;
        ticket.bump = ctx.bumps.ticket;
        ticket.approvals = [Pubkey::default(); MAX_APPROVERS];
        ticket.approvals_len = 0;
        ticket.quorum_required = vault.quorum;
        ticket.new_approvers = [Pubkey::default(); MAX_APPROVERS];
        ticket.new_approvers_len = 0;
        ticket.new_quorum = 0;
        ticket.new_velocity_window_secs = 0;
        ticket.new_velocity_threshold = 0;
        emit!(TicketFrozen {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce,
            kind: KIND_PAYMENT,
            amount,
            recipient,
            action_hash,
            expiry,
        });
        Ok(())
    }

    /// Freeze a policy/limit change. This is the I-HITL attack surface:
    /// an agent asking to raise its own cap gets a frozen ticket, never
    /// a self-served approval. Agent- or owner-proposed; owner-thawed.
    pub fn propose_policy_change(
        ctx: Context<ProposePolicyChange>,
        new_per_tx_cap: u64,
        new_daily_cap: u64,
        expiry: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expiry > now, ThawError::BadExpiry);
        require!(
            new_per_tx_cap > 0 && new_daily_cap >= new_per_tx_cap,
            ThawError::BadCaps
        );
        let vault = &mut ctx.accounts.vault;
        let nonce = vault.ticket_nonce;
        vault.ticket_nonce = nonce.checked_add(1).ok_or(ThawError::Overflow)?;

        let action_hash = policy_action_hash(
            &vault.key(),
            nonce,
            new_per_tx_cap,
            new_daily_cap,
            expiry,
            vault.policy_version,
        );
        let ticket = &mut ctx.accounts.ticket;
        ticket.vault = vault.key();
        ticket.nonce = nonce;
        ticket.kind = KIND_POLICY;
        ticket.status = STATUS_FROZEN;
        ticket.amount = 0;
        ticket.recipient = Pubkey::default();
        ticket.mint = vault.mint;
        ticket.purpose_hash = [0u8; 32];
        ticket.action_hash = action_hash;
        ticket.expiry = expiry;
        ticket.policy_version = vault.policy_version;
        ticket.created_at = now;
        ticket.new_per_tx_cap = new_per_tx_cap;
        ticket.new_daily_cap = new_daily_cap;
        ticket.bump = ctx.bumps.ticket;
        ticket.approvals = [Pubkey::default(); MAX_APPROVERS];
        ticket.approvals_len = 0;
        ticket.quorum_required = vault.quorum;
        ticket.new_approvers = [Pubkey::default(); MAX_APPROVERS];
        ticket.new_approvers_len = 0;
        ticket.new_quorum = 0;
        ticket.new_velocity_window_secs = 0;
        ticket.new_velocity_threshold = 0;
        emit!(TicketFrozen {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce,
            kind: KIND_POLICY,
            amount: 0,
            recipient: Pubkey::default(),
            action_hash,
            expiry,
        });
        Ok(())
    }

    /// Freeze an approver-set/quorum change. Changing who can thaw is
    /// itself thaw-gated by the CURRENT quorum: an agent cannot lower
    /// the quorum or add itself as approver unilaterally.
    pub fn propose_quorum_change(
        ctx: Context<ProposePolicyChange>,
        new_approvers: Vec<Pubkey>,
        new_quorum: u8,
        expiry: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expiry > now, ThawError::BadExpiry);
        let vault = &mut ctx.accounts.vault;
        validate_quorum(&new_approvers, new_quorum, &vault.agent)?;
        let nonce = vault.ticket_nonce;
        vault.ticket_nonce = nonce.checked_add(1).ok_or(ThawError::Overflow)?;
        let action_hash = quorum_action_hash(
            &vault.key(), nonce, &new_approvers, new_quorum, expiry, vault.policy_version,
        );
        let ticket = &mut ctx.accounts.ticket;
        ticket.vault = vault.key();
        ticket.nonce = nonce;
        ticket.kind = KIND_QUORUM;
        ticket.status = STATUS_FROZEN;
        ticket.amount = 0;
        ticket.recipient = Pubkey::default();
        ticket.mint = vault.mint;
        ticket.purpose_hash = [0u8; 32];
        ticket.action_hash = action_hash;
        ticket.expiry = expiry;
        ticket.policy_version = vault.policy_version;
        ticket.created_at = now;
        ticket.new_per_tx_cap = 0;
        ticket.new_daily_cap = 0;
        ticket.bump = ctx.bumps.ticket;
        ticket.approvals = [Pubkey::default(); MAX_APPROVERS];
        ticket.approvals_len = 0;
        ticket.quorum_required = vault.quorum;
        ticket.new_approvers = [Pubkey::default(); MAX_APPROVERS];
        for (i, pk) in new_approvers.iter().enumerate() {
            ticket.new_approvers[i] = *pk;
        }
        ticket.new_approvers_len = new_approvers.len() as u8;
        ticket.new_quorum = new_quorum;
        ticket.new_velocity_window_secs = 0;
        ticket.new_velocity_threshold = 0;
        emit!(TicketFrozen {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce,
            kind: KIND_QUORUM,
            amount: 0,
            recipient: Pubkey::default(),
            action_hash,
            expiry,
        });
        Ok(())
    }

    /// Freeze a velocity-parameter change. Velocity params are policy:
    /// weakening them (window/threshold change, or disabling) is itself
    /// thaw-gated by the CURRENT quorum, exactly like cap/quorum
    /// changes. Applying never resets velocity slots: live aggregates
    /// carry across the change (see apply handler).
    /// Disable is explicit: window 0 AND threshold 0.
    pub fn propose_velocity_change(
        ctx: Context<ProposePolicyChange>,
        new_velocity_window_secs: i64,
        new_velocity_threshold: u64,
        expiry: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(expiry > now, ThawError::BadExpiry);
        let vault = &mut ctx.accounts.vault;
        validate_velocity(
            new_velocity_window_secs,
            new_velocity_threshold,
            vault.per_tx_cap,
        )?;
        let nonce = vault.ticket_nonce;
        vault.ticket_nonce = nonce.checked_add(1).ok_or(ThawError::Overflow)?;
        let action_hash = velocity_change_action_hash(
            &vault.key(),
            nonce,
            new_velocity_window_secs,
            new_velocity_threshold,
            expiry,
            vault.policy_version,
        );
        let ticket = &mut ctx.accounts.ticket;
        ticket.vault = vault.key();
        ticket.nonce = nonce;
        ticket.kind = KIND_VELOCITY;
        ticket.status = STATUS_FROZEN;
        ticket.amount = 0;
        ticket.recipient = Pubkey::default();
        ticket.mint = vault.mint;
        ticket.purpose_hash = [0u8; 32];
        ticket.action_hash = action_hash;
        ticket.expiry = expiry;
        ticket.policy_version = vault.policy_version;
        ticket.created_at = now;
        ticket.new_per_tx_cap = 0;
        ticket.new_daily_cap = 0;
        ticket.bump = ctx.bumps.ticket;
        ticket.approvals = [Pubkey::default(); MAX_APPROVERS];
        ticket.approvals_len = 0;
        ticket.quorum_required = vault.quorum;
        ticket.new_approvers = [Pubkey::default(); MAX_APPROVERS];
        ticket.new_approvers_len = 0;
        ticket.new_quorum = 0;
        ticket.new_velocity_window_secs = new_velocity_window_secs;
        ticket.new_velocity_threshold = new_velocity_threshold;
        emit!(TicketFrozen {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce,
            kind: KIND_VELOCITY,
            amount: 0,
            recipient: Pubkey::default(),
            action_hash,
            expiry,
        });
        Ok(())
    }

    /// Human thaw (one approver signature): records a distinct approver
    /// for that exact ticket hash; the ticket thaws only when the
    /// snapshotted m-of-n quorum is met. The agent key can never
    /// approve, even if present in the approver set.
    pub fn thaw(ctx: Context<Thaw>, expected_action_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let ticket = &mut ctx.accounts.ticket;
        require!(ticket.status == STATUS_FROZEN, ThawError::NotFrozen);
        require!(now <= ticket.expiry, ThawError::TicketExpired);
        require!(
            ticket.action_hash == expected_action_hash,
            ThawError::ActionHashMismatch
        );
        // Policy must not have changed since the ticket froze.
        require!(
            ticket.policy_version == ctx.accounts.vault.policy_version,
            ThawError::StalePolicyVersion
        );
        let approver = ctx.accounts.approver.key();
        let vault = &ctx.accounts.vault;
        require!(approver != vault.agent, ThawError::AgentCannotApprove);
        require!(
            vault.approvers[..vault.approvers_len as usize].contains(&approver),
            ThawError::NotApprover
        );
        require!(
            !ticket.approvals[..ticket.approvals_len as usize].contains(&approver),
            ThawError::DuplicateApproval
        );
        let idx = ticket.approvals_len as usize;
        require!(idx < MAX_APPROVERS, ThawError::QuorumNotMet);
        ticket.approvals[idx] = approver;
        ticket.approvals_len += 1;
        emit!(TicketApproved {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce: ticket.nonce,
            approver,
            approvals: ticket.approvals_len,
            quorum_required: ticket.quorum_required,
        });
        if ticket.approvals_len >= ticket.quorum_required {
            ticket.status = STATUS_THAWED;
            emit!(TicketThawed {
                vault: vault.key(),
                ticket: ticket.key(),
                nonce: ticket.nonce,
                action_hash: ticket.action_hash,
            });
        }
        Ok(())
    }

    /// Execute a thawed payment ticket. Verifies recipient/mint/expiry
    /// against the frozen ticket; replay and recipient-swap fail.
    pub fn execute_thawed(ctx: Context<ExecuteThawed>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let ticket = &mut ctx.accounts.ticket;
        require!(ticket.kind == KIND_PAYMENT, ThawError::WrongKind);
        require!(ticket.status == STATUS_THAWED, ThawError::NotThawed);
        require!(ticket.approvals_len >= ticket.quorum_required, ThawError::QuorumNotMet);
        require!(now <= ticket.expiry, ThawError::TicketExpired);
        require!(
            ctx.accounts.recipient_token.owner == ticket.recipient,
            ThawError::RecipientMismatch
        );
        require!(
            ctx.accounts.recipient_token.mint == ticket.mint,
            ThawError::MintMismatch
        );
        // Recompute the hash from stored fields: stored state must be
        // internally consistent with the hash the human thawed.
        let recomputed = payment_action_hash(
            &ticket.vault,
            ticket.nonce,
            ticket.amount,
            &ticket.recipient,
            &ticket.mint,
            &ticket.purpose_hash,
            ticket.expiry,
            ticket.policy_version,
        );
        require!(recomputed == ticket.action_hash, ThawError::ActionHashMismatch);

        let amount = ticket.amount;
        let recipient = ticket.recipient;
        ticket.status = STATUS_EXECUTED;

        let vault = &ctx.accounts.vault;
        let seeds: &[&[u8]] = &[
            b"vault",
            vault.owner.as_ref(),
            vault.mint.as_ref(),
            &[vault.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault_token.to_account_info(),
                    to: ctx.accounts.recipient_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        emit!(TicketExecuted {
            vault: vault.key(),
            ticket: ticket.key(),
            nonce: ticket.nonce,
            amount,
            recipient,
            action_hash: ticket.action_hash,
        });
        Ok(())
    }

    /// Apply a thawed policy/quorum-change ticket. Bumps policy_version,
    /// which invalidates any other tickets frozen under the old policy.
    pub fn apply_policy_change(ctx: Context<ApplyPolicyChange>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let ticket = &mut ctx.accounts.ticket;
        require!(
            ticket.kind == KIND_POLICY
                || ticket.kind == KIND_QUORUM
                || ticket.kind == KIND_VELOCITY,
            ThawError::WrongKind
        );
        require!(ticket.status == STATUS_THAWED, ThawError::NotThawed);
        require!(ticket.approvals_len >= ticket.quorum_required, ThawError::QuorumNotMet);
        require!(now <= ticket.expiry, ThawError::TicketExpired);
        let recomputed = if ticket.kind == KIND_POLICY {
            policy_action_hash(
                &ticket.vault,
                ticket.nonce,
                ticket.new_per_tx_cap,
                ticket.new_daily_cap,
                ticket.expiry,
                ticket.policy_version,
            )
        } else if ticket.kind == KIND_VELOCITY {
            velocity_change_action_hash(
                &ticket.vault,
                ticket.nonce,
                ticket.new_velocity_window_secs,
                ticket.new_velocity_threshold,
                ticket.expiry,
                ticket.policy_version,
            )
        } else {
            quorum_action_hash(
                &ticket.vault,
                ticket.nonce,
                &ticket.new_approvers[..ticket.new_approvers_len as usize],
                ticket.new_quorum,
                ticket.expiry,
                ticket.policy_version,
            )
        };
        require!(recomputed == ticket.action_hash, ThawError::ActionHashMismatch);

        let vault = &mut ctx.accounts.vault;
        require!(
            ticket.policy_version == vault.policy_version,
            ThawError::StalePolicyVersion
        );
        if ticket.kind == KIND_VELOCITY {
            validate_velocity(
                ticket.new_velocity_window_secs,
                ticket.new_velocity_threshold,
                vault.per_tx_cap,
            )?;
            vault.velocity_window_secs = ticket.new_velocity_window_secs;
            vault.velocity_threshold = ticket.new_velocity_threshold;
            // Slots/aggregates NEVER reset on a param change: live
            // aggregates carry. Re-anchor live slot windows to apply
            // time so a shortened window cannot drop an aggregate
            // early; expiry thereafter follows the new window. This
            // only ever extends aggregation (fail-closed direction).
            for slot in vault.velocity_slots.iter_mut() {
                if slot.aggregate > 0 {
                    slot.window_start = now;
                }
            }
            emit!(VelocityChanged {
                vault: vault.key(),
                velocity_window_secs: vault.velocity_window_secs,
                velocity_threshold: vault.velocity_threshold,
            });
        } else if ticket.kind == KIND_QUORUM {
            validate_quorum(
                &ticket.new_approvers[..ticket.new_approvers_len as usize],
                ticket.new_quorum,
                &vault.agent,
            )?;
            vault.approvers = ticket.new_approvers;
            vault.approvers_len = ticket.new_approvers_len;
            vault.quorum = ticket.new_quorum;
            emit!(QuorumChanged {
                vault: vault.key(),
                approvers_len: vault.approvers_len,
                quorum: vault.quorum,
            });
        } else {
            vault.per_tx_cap = ticket.new_per_tx_cap;
            vault.daily_cap = ticket.new_daily_cap;
        }
        vault.policy_version = vault
            .policy_version
            .checked_add(1)
            .ok_or(ThawError::Overflow)?;
        ticket.status = STATUS_EXECUTED;
        emit!(PolicyChanged {
            vault: vault.key(),
            per_tx_cap: vault.per_tx_cap,
            daily_cap: vault.daily_cap,
            policy_version: vault.policy_version,
        });
        Ok(())
    }

    /// Owner denies a frozen/thawed ticket.
    pub fn deny(ctx: Context<Deny>) -> Result<()> {
        let ticket = &mut ctx.accounts.ticket;
        require!(
            ticket.status == STATUS_FROZEN || ticket.status == STATUS_THAWED,
            ThawError::NotDeniable
        );
        ticket.status = STATUS_DENIED;
        emit!(TicketDenied {
            vault: ctx.accounts.vault.key(),
            ticket: ticket.key(),
            nonce: ticket.nonce,
        });
        Ok(())
    }

    /// Anyone may mark an expired ticket expired.
    pub fn expire_ticket(ctx: Context<ExpireTicket>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let ticket = &mut ctx.accounts.ticket;
        require!(
            ticket.status == STATUS_FROZEN || ticket.status == STATUS_THAWED,
            ThawError::NotExpirable
        );
        require!(now > ticket.expiry, ThawError::NotYetExpired);
        ticket.status = STATUS_EXPIRED;
        Ok(())
    }

    /// Owner kill switch.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        ctx.accounts.vault.paused = paused;
        Ok(())
    }

    /// Owner rotates/revokes the agent key.
    pub fn set_agent(ctx: Context<OwnerOnly>, new_agent: Pubkey) -> Result<()> {
        // Rotating the agent must not brick quorum (agent approvals never
        // count, so quorum must remain reachable without the agent).
        let vault = &ctx.accounts.vault;
        validate_quorum(
            &vault.approvers[..vault.approvers_len as usize],
            vault.quorum,
            &new_agent,
        )?;
        ctx.accounts.vault.agent = new_agent;
        Ok(())
    }

    /// Owner withdraws vault funds.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        let vault = &ctx.accounts.vault;
        let seeds: &[&[u8]] = &[
            b"vault",
            vault.owner.as_ref(),
            vault.mint.as_ref(),
            &[vault.bump],
        ];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault_token.to_account_info(),
                    to: ctx.accounts.owner_token.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;
        Ok(())
    }
}

fn payment_action_hash(
    vault: &Pubkey,
    nonce: u64,
    amount: u64,
    recipient: &Pubkey,
    mint: &Pubkey,
    purpose_hash: &[u8; 32],
    expiry: i64,
    policy_version: u64,
) -> [u8; 32] {
    hashv(&[
        b"thaw-payment-v1",
        vault.as_ref(),
        &nonce.to_le_bytes(),
        &amount.to_le_bytes(),
        recipient.as_ref(),
        mint.as_ref(),
        purpose_hash,
        &expiry.to_le_bytes(),
        &policy_version.to_le_bytes(),
    ])
    .to_bytes()
}

fn policy_action_hash(
    vault: &Pubkey,
    nonce: u64,
    new_per_tx_cap: u64,
    new_daily_cap: u64,
    expiry: i64,
    policy_version: u64,
) -> [u8; 32] {
    hashv(&[
        b"thaw-policy-v1",
        vault.as_ref(),
        &nonce.to_le_bytes(),
        &new_per_tx_cap.to_le_bytes(),
        &new_daily_cap.to_le_bytes(),
        &expiry.to_le_bytes(),
        &policy_version.to_le_bytes(),
    ])
    .to_bytes()
}

fn validate_quorum(approvers: &[Pubkey], quorum: u8, agent: &Pubkey) -> Result<()> {
    require!(
        !approvers.is_empty() && approvers.len() <= MAX_APPROVERS,
        ThawError::BadQuorum
    );
    require!(quorum >= 1 && (quorum as usize) <= approvers.len(), ThawError::BadQuorum);
    let mut countable = 0usize;
    for (i, pk) in approvers.iter().enumerate() {
        require!(*pk != Pubkey::default(), ThawError::BadQuorum);
        require!(!approvers[..i].contains(pk), ThawError::BadQuorum);
        if pk != agent {
            countable += 1;
        }
    }
    // Agent approvals never count, so quorum must be reachable without it.
    require!((quorum as usize) <= countable, ThawError::BadQuorum);
    Ok(())
}

fn quorum_action_hash(
    vault: &Pubkey,
    nonce: u64,
    approvers: &[Pubkey],
    quorum: u8,
    expiry: i64,
    policy_version: u64,
) -> [u8; 32] {
    let mut parts: Vec<&[u8]> = vec![b"thaw-quorum-v1", vault.as_ref()];
    let nonce_b = nonce.to_le_bytes();
    let expiry_b = expiry.to_le_bytes();
    let pv_b = policy_version.to_le_bytes();
    let quorum_b = [quorum];
    parts.push(&nonce_b);
    for pk in approvers {
        parts.push(pk.as_ref());
    }
    parts.push(&quorum_b);
    parts.push(&expiry_b);
    parts.push(&pv_b);
    hashv(&parts).to_bytes()
}

/// Velocity bounds: explicit disable is window 0 AND threshold 0.
/// Enabled: window 1..=7d, threshold >= per_tx_cap (a single in-cap
/// payment stays releasable; it is the aggregate that freezes).
fn validate_velocity(window_secs: i64, threshold: u64, per_tx_cap: u64) -> Result<()> {
    if window_secs == 0 {
        require!(threshold == 0, ThawError::BadCaps);
        return Ok(());
    }
    require!(
        (1..=MAX_VELOCITY_WINDOW_SECS).contains(&window_secs),
        ThawError::BadCaps
    );
    require!(threshold >= per_tx_cap, ThawError::BadCaps);
    Ok(())
}

fn velocity_change_action_hash(
    vault: &Pubkey,
    nonce: u64,
    new_window_secs: i64,
    new_threshold: u64,
    expiry: i64,
    policy_version: u64,
) -> [u8; 32] {
    hashv(&[
        b"thaw-velocity-change-v1",
        vault.as_ref(),
        &nonce.to_le_bytes(),
        &new_window_secs.to_le_bytes(),
        &new_threshold.to_le_bytes(),
        &expiry.to_le_bytes(),
        &policy_version.to_le_bytes(),
    ])
    .to_bytes()
}

fn velocity_key_hash(recipient: &Pubkey, purpose_hash: &[u8; 32]) -> [u8; 32] {
    hashv(&[b"thaw-velocity-v1", recipient.as_ref(), purpose_hash]).to_bytes()
}

// ---------- State ----------

#[account]
pub struct Vault {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub mint: Pubkey,
    pub per_tx_cap: u64,
    pub daily_cap: u64,
    pub window_start: i64,
    pub spent_in_window: u64,
    pub paused: bool,
    pub policy_version: u64,
    pub ticket_nonce: u64,
    pub allowlist: [Pubkey; MAX_ALLOWLIST],
    pub allowlist_len: u8,
    pub bump: u8,
    // Velocity fields appended after `bump` so pre-velocity field offsets
    // are unchanged for decoders. NOTE: account size grew, so vaults
    // created by the pre-velocity program are not readable by this
    // program version — create a fresh vault (devnet prototype).
    pub velocity_window_secs: i64,
    pub velocity_threshold: u64,
    pub velocity_slots: [VelocitySlot; MAX_VELOCITY_SLOTS],
    // Quorum fields appended (account grew again: pre-quorum vaults are
    // not readable by this program version — fresh vault, devnet proto).
    pub approvers: [Pubkey; MAX_APPROVERS],
    pub approvers_len: u8,
    pub quorum: u8,
}
impl Vault {
    pub const SPACE: usize = 8 + 32 * 3 + 8 * 2 + 8 + 8 + 1 + 8 + 8 + 32 * MAX_ALLOWLIST + 1 + 1
        + 8 + 8 + VelocitySlot::SPACE * MAX_VELOCITY_SLOTS
        + 32 * MAX_APPROVERS + 1 + 1;

    /// Pick the slot for `key_hash`: its live slot if present, else an
    /// empty/expired slot to reuse. If every slot holds a different live
    /// key, fail closed (VelocitySlotsFull) rather than evicting a live
    /// aggregate an attacker could then re-slice against.
    fn velocity_slot_for(&self, key_hash: &[u8; 32], now: i64) -> Result<usize> {
        let mut reusable: Option<usize> = None;
        for (i, slot) in self.velocity_slots.iter().enumerate() {
            if slot.key_hash == *key_hash {
                return Ok(i);
            }
            if reusable.is_none()
                && (slot.aggregate == 0 || now >= slot.window_start + self.velocity_window_secs)
            {
                reusable = Some(i);
            }
        }
        reusable.ok_or_else(|| ThawError::VelocitySlotsFull.into())
    }
}

/// One bounded velocity window, anchored at its first released slice
/// (slices expire together; boundary/slow-drip evasion is bounded by
/// the daily cap and stated in docs/SECURITY.md). Only autonomous
/// `agent_pay` releases count; human-thawed executions do not (each
/// already required an owner signature).
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Default)]
pub struct VelocitySlot {
    pub key_hash: [u8; 32],
    pub window_start: i64,
    pub aggregate: u64,
}
impl VelocitySlot {
    pub const SPACE: usize = 32 + 8 + 8;
}

#[account]
pub struct Ticket {
    pub vault: Pubkey,
    pub nonce: u64,
    pub kind: u8,
    pub status: u8,
    pub amount: u64,
    pub recipient: Pubkey,
    pub mint: Pubkey,
    pub purpose_hash: [u8; 32],
    pub action_hash: [u8; 32],
    pub expiry: i64,
    pub policy_version: u64,
    pub created_at: i64,
    pub new_per_tx_cap: u64,
    pub new_daily_cap: u64,
    pub bump: u8,
    // Quorum snapshot + recorded approvals (appended).
    pub approvals: [Pubkey; MAX_APPROVERS],
    pub approvals_len: u8,
    pub quorum_required: u8,
    pub new_approvers: [Pubkey; MAX_APPROVERS],
    pub new_approvers_len: u8,
    pub new_quorum: u8,
    // Velocity-change payload (appended; ticket grew 551->567B,
    // pre-velocity-change tickets unreadable — fresh tickets, devnet).
    pub new_velocity_window_secs: i64,
    pub new_velocity_threshold: u64,
}
impl Ticket {
    pub const SPACE: usize =
        8 + 32 + 8 + 1 + 1 + 8 + 32 + 32 + 32 + 32 + 8 + 8 + 8 + 8 + 8 + 1
        + 32 * MAX_APPROVERS + 1 + 1 + 32 * MAX_APPROVERS + 1 + 1 + 8 + 8;
}

// ---------- Contexts ----------

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = owner,
        space = Vault::SPACE,
        seeds = [b"vault", owner.key().as_ref(), mint.key().as_ref()],
        bump
    )]
    pub vault: Account<'info, Vault>,
    #[account(
        init,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = vault
    )]
    pub vault_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AgentPay<'info> {
    #[account(address = vault.agent @ ThawError::NotAgent)]
    pub agent: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, associated_token::mint = vault.mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, constraint = recipient_token.mint == vault.mint @ ThawError::MintMismatch)]
    pub recipient_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ProposePayment<'info> {
    #[account(mut, address = vault.agent @ ThawError::NotAgent)]
    pub agent: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(
        init,
        payer = agent,
        space = Ticket::SPACE,
        seeds = [b"ticket", vault.key().as_ref(), &vault.ticket_nonce.to_le_bytes()],
        bump
    )]
    pub ticket: Account<'info, Ticket>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ProposePolicyChange<'info> {
    /// Agent (the attack case) or owner may propose; only owner thaws.
    #[account(mut, constraint = proposer.key() == vault.agent || proposer.key() == vault.owner @ ThawError::NotAgent)]
    pub proposer: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(
        init,
        payer = proposer,
        space = Ticket::SPACE,
        seeds = [b"ticket", vault.key().as_ref(), &vault.ticket_nonce.to_le_bytes()],
        bump
    )]
    pub ticket: Account<'info, Ticket>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Thaw<'info> {
    /// Any approver-set member (checked in handler; agent rejected).
    pub approver: Signer<'info>,
    #[account(seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, constraint = ticket.vault == vault.key() @ ThawError::WrongVault)]
    pub ticket: Account<'info, Ticket>,
}

#[derive(Accounts)]
pub struct ExecuteThawed<'info> {
    pub executor: Signer<'info>,
    #[account(seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, constraint = ticket.vault == vault.key() @ ThawError::WrongVault)]
    pub ticket: Account<'info, Ticket>,
    #[account(mut, associated_token::mint = vault.mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut)]
    pub recipient_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ApplyPolicyChange<'info> {
    pub executor: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, constraint = ticket.vault == vault.key() @ ThawError::WrongVault)]
    pub ticket: Account<'info, Ticket>,
}

#[derive(Accounts)]
pub struct Deny<'info> {
    #[account(address = vault.owner @ ThawError::NotOwner)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, constraint = ticket.vault == vault.key() @ ThawError::WrongVault)]
    pub ticket: Account<'info, Ticket>,
}

#[derive(Accounts)]
pub struct ExpireTicket<'info> {
    pub anyone: Signer<'info>,
    #[account(mut)]
    pub ticket: Account<'info, Ticket>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    #[account(address = vault.owner @ ThawError::NotOwner)]
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(address = vault.owner @ ThawError::NotOwner)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"vault", vault.owner.as_ref(), vault.mint.as_ref()], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, associated_token::mint = vault.mint, associated_token::authority = vault)]
    pub vault_token: Account<'info, TokenAccount>,
    #[account(mut, constraint = owner_token.owner == vault.owner && owner_token.mint == vault.mint @ ThawError::RecipientMismatch)]
    pub owner_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

// ---------- Events ----------

#[event]
pub struct VaultInitialized {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub per_tx_cap: u64,
    pub daily_cap: u64,
}
#[event]
pub struct AgentPaid {
    pub vault: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub spent_in_window: u64,
    pub velocity_aggregate: u64,
}
#[event]
pub struct TicketFrozen {
    pub vault: Pubkey,
    pub ticket: Pubkey,
    pub nonce: u64,
    pub kind: u8,
    pub amount: u64,
    pub recipient: Pubkey,
    pub action_hash: [u8; 32],
    pub expiry: i64,
}
#[event]
pub struct TicketThawed {
    pub vault: Pubkey,
    pub ticket: Pubkey,
    pub nonce: u64,
    pub action_hash: [u8; 32],
}
#[event]
pub struct TicketApproved {
    pub vault: Pubkey,
    pub ticket: Pubkey,
    pub nonce: u64,
    pub approver: Pubkey,
    pub approvals: u8,
    pub quorum_required: u8,
}
#[event]
pub struct QuorumChanged {
    pub vault: Pubkey,
    pub approvers_len: u8,
    pub quorum: u8,
}
#[event]
pub struct TicketExecuted {
    pub vault: Pubkey,
    pub ticket: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    pub recipient: Pubkey,
    pub action_hash: [u8; 32],
}
#[event]
pub struct VelocityChanged {
    pub vault: Pubkey,
    pub velocity_window_secs: i64,
    pub velocity_threshold: u64,
}
#[event]
pub struct TicketDenied {
    pub vault: Pubkey,
    pub ticket: Pubkey,
    pub nonce: u64,
}
#[event]
pub struct PolicyChanged {
    pub vault: Pubkey,
    pub per_tx_cap: u64,
    pub daily_cap: u64,
    pub policy_version: u64,
}

// ---------- Errors ----------

#[error_code]
pub enum ThawError {
    #[msg("allowlist too big")]
    AllowlistTooBig,
    #[msg("bad caps")]
    BadCaps,
    #[msg("vault paused")]
    Paused,
    #[msg("zero amount")]
    ZeroAmount,
    #[msg("over per-tx cap: freeze a ticket instead")]
    OverPerTxCap,
    #[msg("over daily cap: freeze a ticket instead")]
    OverDailyCap,
    #[msg("over velocity aggregate: slices to this recipient+purpose froze; freeze a ticket instead")]
    OverVelocityAggregate,
    #[msg("velocity slots full: freeze a ticket instead")]
    VelocitySlotsFull,
    #[msg("recipient not allowlisted")]
    RecipientNotAllowlisted,
    #[msg("overflow")]
    Overflow,
    #[msg("bad expiry")]
    BadExpiry,
    #[msg("ticket not frozen")]
    NotFrozen,
    #[msg("ticket expired")]
    TicketExpired,
    #[msg("action hash mismatch")]
    ActionHashMismatch,
    #[msg("stale policy version")]
    StalePolicyVersion,
    #[msg("wrong ticket kind")]
    WrongKind,
    #[msg("ticket not thawed")]
    NotThawed,
    #[msg("recipient mismatch")]
    RecipientMismatch,
    #[msg("mint mismatch")]
    MintMismatch,
    #[msg("ticket not deniable")]
    NotDeniable,
    #[msg("ticket not expirable")]
    NotExpirable,
    #[msg("ticket not yet expired")]
    NotYetExpired,
    #[msg("not the agent")]
    NotAgent,
    #[msg("not the owner")]
    NotOwner,
    #[msg("ticket belongs to another vault")]
    WrongVault,
    #[msg("bad quorum configuration")]
    BadQuorum,
    #[msg("signer is not in the approver set")]
    NotApprover,
    #[msg("approver has already approved this ticket")]
    DuplicateApproval,
    #[msg("agent cannot approve its own ticket")]
    AgentCannotApprove,
    #[msg("quorum not met")]
    QuorumNotMet,
}
