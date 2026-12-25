//! Events are emitted through a self-call, because log lines can be cut off.

use anchor_lang::prelude::*;

use crate::state::{ChangeKind, ClaimState, RouteKind};

/// An allowance, its vault and its rent reserve were created.
#[event]
pub struct AllowanceCreated {
    /// The new allowance.
    pub allowance: Pubkey,
    /// Its sender.
    pub sender: Pubkey,
    /// The sender's id for it.
    pub id: u64,
    /// The vault's mint.
    pub mint: Pubkey,
    /// Spender, if any.
    pub spender: Option<Pubkey>,
    /// Guardian, if any.
    pub guardian: Option<Pubkey>,
    /// Where withdrawals go.
    pub withdrawal_wallet: Pubkey,
    /// Cap per period.
    pub cap: u64,
    /// Guardian threshold.
    pub threshold: u64,
    /// Start of period 0.
    pub period_anchor: i64,
    /// Seconds in one period.
    pub period_length: i64,
    /// Lamports the sender put into the rent reserve.
    pub rent_lamports: u64,
    /// When it happened.
    pub time: i64,
}

/// A route was added.
#[event]
pub struct RouteAdded {
    /// The allowance.
    pub allowance: Pubkey,
    /// The route account.
    pub route: Pubkey,
    /// Its number.
    pub number: u8,
    /// How money leaves on it.
    pub kind: RouteKind,
    /// Where it pays.
    pub destination: Pubkey,
    /// The partner's key, on partner routes.
    pub attester: Option<Pubkey>,
    /// When it happened.
    pub time: i64,
}

/// The vault was funded.
#[event]
pub struct Funded {
    /// The allowance.
    pub allowance: Pubkey,
    /// Who paid.
    pub funder: Pubkey,
    /// What the vault received.
    pub amount: u64,
    /// Tracked funds afterwards.
    pub tracked_funds: u64,
    /// When it happened.
    pub time: i64,
}

/// The sender took USDC out.
#[event]
pub struct Withdrawn {
    /// The allowance.
    pub allowance: Pubkey,
    /// The token account that received it.
    pub destination: Pubkey,
    /// How much.
    pub amount: u64,
    /// Tracked funds afterwards.
    pub tracked_funds: u64,
    /// Rules version afterwards; higher if the pending claim can no longer be paid.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// The sender took SOL out of the rent reserve.
#[event]
pub struct RentWithdrawn {
    /// The allowance.
    pub allowance: Pubkey,
    /// How many lamports.
    pub amount: u64,
    /// Lamports left in the reserve.
    pub remaining: u64,
    /// When it happened.
    pub time: i64,
}

/// The level-2 pause was set up.
#[event]
pub struct ConfigCreated {
    /// The config account.
    pub config: Pubkey,
    /// Who may set the pause.
    pub pause_authority: Pubkey,
    /// When it happened.
    pub time: i64,
}

/// A claim was made.
#[event]
pub struct ClaimRequested {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// Its route.
    pub route: Pubkey,
    /// Who asked.
    pub requester: Pubkey,
    /// How much.
    pub amount: u64,
    /// Salted hash of the payee.
    pub biller_hash: [u8; 32],
    /// The period it counts against.
    pub period_index: u64,
    /// The rules it was made under.
    pub rules_version: u64,
    /// When it lapses.
    pub expires_at: i64,
    /// When it happened.
    pub time: i64,
}

/// A claim may now be captured by the partner.
#[event]
pub struct ClaimApproved {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// Its route.
    pub route: Pubkey,
    /// The claim's amount.
    pub amount: u64,
    /// Salted hash of the payee.
    pub biller_hash: [u8; 32],
    /// The rules it was made under.
    pub rules_version: u64,
    /// When it lapses.
    pub expires_at: i64,
    /// When it happened.
    pub time: i64,
}

/// A claim's USDC left the vault.
#[event]
pub struct ClaimReleased {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// Its route.
    pub route: Pubkey,
    /// The token account paid.
    pub destination: Pubkey,
    /// The claim's amount.
    pub amount: u64,
    /// Tracked funds afterwards.
    pub tracked_funds: u64,
    /// When it happened.
    pub time: i64,
}

/// The guardian refused a claim.
#[event]
pub struct ClaimRejected {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// The claim's amount.
    pub amount: u64,
    /// When it happened.
    pub time: i64,
}

/// A pending claim was cancelled.
#[event]
pub struct ClaimCancelled {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// The claim's amount.
    pub amount: u64,
    /// Who cleared it: a claimant, or anyone once the rules had changed.
    pub canceller: Pubkey,
    /// When it happened.
    pub time: i64,
}

/// A pending claim ran out of time.
#[event]
pub struct ClaimExpired {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// The claim's amount.
    pub amount: u64,
    /// When it happened.
    pub time: i64,
}

/// The partner paid and signed the receipt.
#[event]
pub struct PayoutConfirmed {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// Hash of the receipt.
    pub receipt_hash: [u8; 32],
    /// When it happened.
    pub time: i64,
}

/// The partner could not pay; it still holds the USDC.
#[event]
pub struct PayoutFailed {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// The partner's reason code.
    pub reason: u16,
    /// When it happened.
    pub time: i64,
}

/// The partner returned the USDC.
#[event]
pub struct ClaimRefunded {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// The claim's amount.
    pub amount: u64,
    /// Tracked funds afterwards.
    pub tracked_funds: u64,
    /// When it happened.
    pub time: i64,
}

/// A finished claim account was closed.
#[event]
pub struct ClaimClosed {
    /// The allowance.
    pub allowance: Pubkey,
    /// The claim account.
    pub claim: Pubkey,
    /// Its number.
    pub number: u64,
    /// How it ended. The account is gone, so this is the last record of it.
    pub state: ClaimState,
    /// Rent returned to the reserve.
    pub lamports: u64,
    /// When it happened.
    pub time: i64,
}

/// The sender made the rules stricter.
#[event]
pub struct RulesTightened {
    /// The allowance.
    pub allowance: Pubkey,
    /// Cap afterwards.
    pub cap: u64,
    /// Threshold afterwards.
    pub threshold: u64,
    /// Level-1 pause afterwards.
    pub paused: bool,
    /// Spender afterwards.
    pub spender: Option<Pubkey>,
    /// The queued change this dropped.
    pub dropped: Option<ChangeKind>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A route was switched off.
#[event]
pub struct RouteDisabled {
    /// The allowance.
    pub allowance: Pubkey,
    /// The route account.
    pub route: Pubkey,
    /// Its number.
    pub number: u8,
    /// The queued change this dropped.
    pub dropped: Option<ChangeKind>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// New limits were queued. An absent value would stay as it is.
#[event]
pub struct LimitsQueued {
    /// The allowance.
    pub allowance: Pubkey,
    /// New cap.
    pub cap: Option<u64>,
    /// New threshold.
    pub threshold: Option<u64>,
    /// Whether the pause would end.
    pub resume: bool,
    /// New spender.
    pub spender: Option<Pubkey>,
    /// From when it can be applied.
    pub applies_at: i64,
    /// When it happened.
    pub time: i64,
}

/// A route was queued.
#[event]
pub struct RouteQueued {
    /// The allowance.
    pub allowance: Pubkey,
    /// How money leaves on it.
    pub kind: RouteKind,
    /// Where it pays.
    pub destination: Pubkey,
    /// The partner's key, on partner routes.
    pub attester: Option<Pubkey>,
    /// From when it can be applied.
    pub applies_at: i64,
    /// When it happened.
    pub time: i64,
}

/// A guardian change was queued.
#[event]
pub struct GuardianQueued {
    /// The allowance.
    pub allowance: Pubkey,
    /// The new guardian; none removes the current one.
    pub guardian: Option<Pubkey>,
    /// From when it can be applied.
    pub applies_at: i64,
    /// When it happened.
    pub time: i64,
}

/// A new withdrawal wallet was queued.
#[event]
pub struct WithdrawalWalletQueued {
    /// The allowance.
    pub allowance: Pubkey,
    /// The new withdrawal wallet.
    pub withdrawal_wallet: Pubkey,
    /// From when it can be applied.
    pub applies_at: i64,
    /// When it happened.
    pub time: i64,
}

/// Queued limits took effect.
#[event]
pub struct LimitsApplied {
    /// The allowance.
    pub allowance: Pubkey,
    /// Cap afterwards.
    pub cap: u64,
    /// Threshold afterwards.
    pub threshold: u64,
    /// Level-1 pause afterwards.
    pub paused: bool,
    /// Spender afterwards.
    pub spender: Option<Pubkey>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A queued route was added.
#[event]
pub struct RouteApplied {
    /// The allowance.
    pub allowance: Pubkey,
    /// The route account.
    pub route: Pubkey,
    /// Its number.
    pub number: u8,
    /// How money leaves on it.
    pub kind: RouteKind,
    /// Where it pays.
    pub destination: Pubkey,
    /// The partner's key, on partner routes.
    pub attester: Option<Pubkey>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A queued guardian change took effect.
#[event]
pub struct GuardianApplied {
    /// The allowance.
    pub allowance: Pubkey,
    /// The guardian afterwards.
    pub guardian: Option<Pubkey>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A queued withdrawal wallet took effect.
#[event]
pub struct WithdrawalWalletApplied {
    /// The allowance.
    pub allowance: Pubkey,
    /// The new withdrawal wallet.
    pub withdrawal_wallet: Pubkey,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A queued change was dropped before it applied.
#[event]
pub struct ChangeCancelled {
    /// The allowance.
    pub allowance: Pubkey,
    /// What it was.
    pub kind: ChangeKind,
    /// Who dropped it.
    pub canceller: Pubkey,
    /// When it happened.
    pub time: i64,
}

/// The guardian restored the limits from before a tightening.
#[event]
pub struct TighteningUndone {
    /// The allowance.
    pub allowance: Pubkey,
    /// Cap afterwards.
    pub cap: u64,
    /// Threshold afterwards.
    pub threshold: u64,
    /// Level-1 pause afterwards.
    pub paused: bool,
    /// The queued change this dropped.
    pub dropped: Option<ChangeKind>,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// The guardian gave notice.
#[event]
pub struct GuardianResigning {
    /// The allowance.
    pub allowance: Pubkey,
    /// Who is leaving.
    pub guardian: Pubkey,
    /// From when they no longer count.
    pub leave_at: i64,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// The guardian took the notice back.
#[event]
pub struct ResignationCancelled {
    /// The allowance.
    pub allowance: Pubkey,
    /// Who stays.
    pub guardian: Pubkey,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// A resignation ended and the guardian was removed.
#[event]
pub struct GuardianLeft {
    /// The allowance.
    pub allowance: Pubkey,
    /// Who left.
    pub guardian: Pubkey,
    /// Rules version afterwards.
    pub rules_version: u64,
    /// When it happened.
    pub time: i64,
}

/// The level-2 pause was set.
#[event]
pub struct ProgramPauseSet {
    /// The config account.
    pub config: Pubkey,
    /// Claims are stopped before this time.
    pub paused_until: i64,
    /// No new pause before this time.
    pub cooldown_end: i64,
    /// When it happened.
    pub time: i64,
}

/// The level-2 pause was lifted early.
#[event]
pub struct ProgramPauseLifted {
    /// The config account.
    pub config: Pubkey,
    /// Claims are stopped before this time.
    pub paused_until: i64,
    /// No new pause before this time.
    pub cooldown_end: i64,
    /// When it happened.
    pub time: i64,
}
