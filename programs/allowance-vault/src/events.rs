//! Events are emitted through a self-call, because log lines can be cut off.

use anchor_lang::prelude::*;

use crate::state::RouteKind;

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
    /// Rent returned to the reserve.
    pub lamports: u64,
    /// When it happened.
    pub time: i64,
}
