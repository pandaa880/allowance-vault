//! Family Allowance Vault: a sender's USDC under rules the program enforces (ADR 0016).

pub mod claim_rules;
pub mod constants;
pub mod error;
pub mod events;
pub mod guardian;
pub mod instructions;
pub mod period;
pub mod release;
pub mod reserve;
pub mod rules;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use error::VaultError;
pub use instructions::*;
pub use state::*;

declare_id!("CQBUdQmDXbYWFPMv6PtuATqj9ACJvKpF3BiRy58fPtqp");

/// Instruction entry points. The rules live in `instructions/`.
#[program]
pub mod allowance_vault {
    use super::*;

    /// Creates an allowance with its vault and rent reserve.
    pub fn create_allowance(
        ctx: Context<CreateAllowance>,
        args: CreateAllowanceArgs,
    ) -> Result<()> {
        handle_create_allowance(ctx, args)
    }

    /// Adds a route while the allowance has never been used.
    pub fn add_initial_route(ctx: Context<AddInitialRoute>, args: AddRouteArgs) -> Result<()> {
        handle_add_initial_route(ctx, args)
    }

    /// Moves USDC from the funder into the vault.
    pub fn fund(ctx: Context<Fund>, amount: u64) -> Result<()> {
        handle_fund(ctx, amount)
    }

    /// Returns USDC to the recorded withdrawal wallet.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        handle_withdraw(ctx, amount)
    }

    /// Returns SOL from the rent reserve to the sender.
    pub fn withdraw_rent(ctx: Context<WithdrawRent>, amount: Option<u64>) -> Result<()> {
        handle_withdraw_rent(ctx, amount)
    }

    /// Sets up the level-2 pause.
    pub fn create_config(ctx: Context<CreateConfig>, pause_authority: Pubkey) -> Result<()> {
        handle_create_config(ctx, pause_authority)
    }

    /// Asks for money on a route.
    pub fn request_claim(
        ctx: Context<RequestClaim>,
        number: u64,
        amount: u64,
        biller_hash: [u8; 32],
    ) -> Result<()> {
        handle_request_claim(ctx, number, amount, biller_hash)
    }

    /// The guardian approves a claim.
    pub fn approve_claim(
        ctx: Context<ApproveClaim>,
        amount: u64,
        route: Pubkey,
        biller_hash: [u8; 32],
    ) -> Result<()> {
        handle_approve_claim(ctx, amount, route, biller_hash)
    }

    /// The guardian refuses a claim.
    pub fn reject_claim(ctx: Context<RejectClaim>) -> Result<()> {
        handle_reject_claim(ctx)
    }

    /// Takes a pending claim back.
    pub fn cancel_claim(ctx: Context<CancelClaim>) -> Result<()> {
        handle_cancel_claim(ctx)
    }

    /// Clears a claim that ran out of time.
    pub fn expire_claim(ctx: Context<ExpireClaim>) -> Result<()> {
        handle_expire_claim(ctx)
    }

    /// The partner takes an approved claim's USDC.
    pub fn capture_claim(ctx: Context<CaptureClaim>, amount: u64) -> Result<()> {
        handle_capture_claim(ctx, amount)
    }

    /// The partner records its receipt.
    pub fn confirm_payout(ctx: Context<ConfirmPayout>, receipt_hash: [u8; 32]) -> Result<()> {
        handle_confirm_payout(ctx, receipt_hash)
    }

    /// The partner reports a failed payout.
    pub fn fail_payout(ctx: Context<FailPayout>, reason: u16) -> Result<()> {
        handle_fail_payout(ctx, reason)
    }

    /// The partner returns a claim's USDC.
    pub fn refund_claim(ctx: Context<RefundClaim>) -> Result<()> {
        handle_refund_claim(ctx)
    }

    /// Closes a finished claim.
    pub fn close_claim(ctx: Context<CloseClaim>) -> Result<()> {
        handle_close_claim(ctx)
    }

    /// Makes the rules stricter at once.
    pub fn tighten(ctx: Context<Tighten>, args: TightenArgs) -> Result<()> {
        handle_tighten(ctx, args)
    }

    /// Switches a route off for good.
    pub fn disable_route(ctx: Context<DisableRoute>) -> Result<()> {
        handle_disable_route(ctx)
    }

    /// Queues looser, or mixed, limits.
    pub fn queue_limits(ctx: Context<QueueChange>, change: LimitsChange) -> Result<()> {
        handle_queue_limits(ctx, change)
    }

    /// Queues a new route.
    pub fn queue_route(ctx: Context<QueueRoute>, args: AddRouteArgs) -> Result<()> {
        handle_queue_route(ctx, args)
    }

    /// Queues a guardian change.
    pub fn queue_guardian(ctx: Context<QueueChange>, guardian: Option<Pubkey>) -> Result<()> {
        handle_queue_guardian(ctx, guardian)
    }

    /// Queues a new withdrawal wallet.
    pub fn queue_withdrawal_wallet(ctx: Context<QueueChange>, wallet: Pubkey) -> Result<()> {
        handle_queue_withdrawal_wallet(ctx, wallet)
    }

    /// Applies queued limits.
    pub fn apply_limits(ctx: Context<ApplyChange>) -> Result<()> {
        handle_apply_limits(ctx)
    }

    /// Adds a queued route.
    pub fn apply_route(ctx: Context<ApplyRoute>) -> Result<()> {
        handle_apply_route(ctx)
    }

    /// Applies a queued guardian change.
    pub fn apply_guardian(ctx: Context<ApplyChange>) -> Result<()> {
        handle_apply_guardian(ctx)
    }

    /// Applies a queued withdrawal wallet.
    pub fn apply_withdrawal_wallet(ctx: Context<ApplyChange>) -> Result<()> {
        handle_apply_withdrawal_wallet(ctx)
    }

    /// Drops a queued change.
    pub fn cancel_change(ctx: Context<CancelChange>) -> Result<()> {
        handle_cancel_change(ctx)
    }

    /// Restores the limits from before a tightening.
    pub fn undo_tightening(ctx: Context<UndoTightening>) -> Result<()> {
        handle_undo_tightening(ctx)
    }

    /// Gives the guardian's notice.
    pub fn resign(ctx: Context<Resign>) -> Result<()> {
        handle_resign(ctx)
    }

    /// Takes the notice back.
    pub fn cancel_resignation(ctx: Context<Resign>) -> Result<()> {
        handle_cancel_resignation(ctx)
    }

    /// Removes a guardian whose notice ended.
    pub fn finish_resignation(ctx: Context<FinishResignation>) -> Result<()> {
        handle_finish_resignation(ctx)
    }

    /// Stops claims for every allowance, for a while.
    pub fn set_program_pause(ctx: Context<ProgramPause>, seconds: i64) -> Result<()> {
        handle_set_program_pause(ctx, seconds)
    }

    /// Ends that pause early.
    pub fn lift_program_pause(ctx: Context<ProgramPause>) -> Result<()> {
        handle_lift_program_pause(ctx)
    }
}
