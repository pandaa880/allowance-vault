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
