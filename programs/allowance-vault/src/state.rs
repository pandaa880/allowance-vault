//! Account layouts.

use anchor_lang::prelude::*;

use crate::constants::ALLOWANCE_SEED;

/// One sender's rules and the bookkeeping for one vault.
#[account]
#[derive(InitSpace, Debug)]
pub struct Allowance {
    /// Owns the rules and is the only one who can take money out.
    pub sender: Pubkey,
    /// Chosen by the sender; part of the address, so it is kept to sign as the allowance.
    pub id: u64,
    /// Who may claim besides the sender.
    pub spender: Option<Pubkey>,
    /// Co-signs claims above the threshold.
    pub guardian: Option<Pubkey>,
    /// The only mint the vault accepts.
    pub mint: Pubkey,
    /// Withdrawals go to this wallet's associated token account, nowhere else.
    pub withdrawal_wallet: Pubkey,
    /// Most that claims can use in one period, in base units.
    pub cap: u64,
    /// Claims above this need the guardian.
    pub threshold: u64,
    /// Level-1 pause. Never blocks withdrawal.
    pub paused: bool,
    /// Only goes up; a claim of an older version is unusable.
    pub rules_version: u64,
    /// Start of period 0, a Unix time.
    pub period_anchor: i64,
    /// Seconds in one period. Fixed for the life of the allowance.
    pub period_length: i64,
    /// Period that `period_used` belongs to.
    pub period_index: u64,
    /// Amount counted against the cap in `period_index`.
    pub period_used: u64,
    /// What claims may use. Kept here so a direct transfer into the vault adds nothing.
    pub tracked_funds: u64,
    /// Set by the first funding and never cleared. `tracked_funds` can return to zero, and that
    /// must not reopen the undelayed adding of routes.
    pub ever_funded: bool,
    /// Number of the next route.
    pub next_route: u8,
    /// Number of the next claim. Only goes up, so a claim address is never reused.
    pub next_claim: u64,
    /// The one claim that is not finished yet.
    pub pending_claim: Option<PendingClaim>,
    /// When a resigning guardian leaves, a Unix time.
    pub guardian_leave_at: Option<i64>,
    /// Canonical bumps, so later instructions do not search for them.
    pub bumps: AllowanceBumps,
}

/// What the allowance needs to know about its pending claim.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct PendingClaim {
    /// The claim's number.
    pub number: u64,
    /// The claim's amount.
    pub amount: u64,
}

/// Bumps of the addresses that belong to one allowance.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub struct AllowanceBumps {
    /// Bump of the `Allowance`.
    pub allowance: u8,
    /// Bump of the vault token account.
    pub vault: u8,
    /// Bump of the rent reserve.
    pub rent_reserve: u8,
}

/// How money leaves on a route.
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum RouteKind {
    /// USDC straight to a wallet's token account.
    Wallet,
    /// Partner payout by AD bank wire.
    AdBankWire,
    /// Partner payout by a Rupee Drawing Arrangement.
    Rda,
    /// Partner payout by the Money Transfer Service Scheme.
    Mtss,
}

impl RouteKind {
    /// Partner routes are captured by an attester; wallet routes pay out directly.
    pub fn is_partner(self) -> bool {
        self != Self::Wallet
    }
}

/// An allowed destination. Never edited: a change is a new route.
#[account]
#[derive(InitSpace, Debug)]
pub struct Route {
    /// The allowance it belongs to.
    pub allowance: Pubkey,
    /// Position among the allowance's routes, from 0.
    pub number: u8,
    /// How money leaves on it.
    pub kind: RouteKind,
    /// The token account money is paid into.
    pub destination: Pubkey,
    /// The partner's key; only on partner routes.
    pub attester: Option<Pubkey>,
    /// Cleared when the sender disables the route.
    pub active: bool,
    /// Canonical bump.
    pub bump: u8,
}

impl Allowance {
    /// Seeds with which the program signs as this allowance, the vault's authority.
    pub fn signer_seeds<'a>(&'a self, id: &'a [u8; 8]) -> [&'a [u8]; 4] {
        [
            ALLOWANCE_SEED,
            self.sender.as_ref(),
            id,
            std::slice::from_ref(&self.bumps.allowance),
        ]
    }
}

/// Where a claim is in its life (ADR 0016).
#[derive(AnchorSerialize, AnchorDeserialize, InitSpace, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClaimState {
    /// Above the threshold; waits for the guardian.
    Requested,
    /// The money is set aside; the partner may capture it.
    Approved,
    /// The USDC has left the vault.
    Released,
    /// The guardian said no.
    Rejected,
    /// Withdrawn by a claimant, or made unusable by a rules change.
    Cancelled,
    /// Ran out of time.
    Expired,
    /// The partner signed the receipt.
    PartnerConfirmed,
    /// The partner reported a failed payout; it still holds the USDC.
    PayoutFailed,
    /// The partner returned the USDC.
    Refunded,
}

impl ClaimState {
    /// Not yet released and not ended: the allowance's one pending claim.
    pub fn is_pending(self) -> bool {
        matches!(self, Self::Requested | Self::Approved)
    }
}

/// One request for money. Its terms never change.
#[account]
#[derive(InitSpace, Debug)]
pub struct Claim {
    /// The allowance it belongs to.
    pub allowance: Pubkey,
    /// Position among the allowance's claims; never reused.
    pub number: u64,
    /// The `Route` account it pays on.
    pub route: Pubkey,
    /// Who asked.
    pub requester: Pubkey,
    /// In base units.
    pub amount: u64,
    /// Salted hash of the payee's details.
    pub biller_hash: [u8; 32],
    /// The period the amount counts against.
    pub period_index: u64,
    /// Unusable once the allowance's version differs.
    pub rules_version: u64,
    /// Where it is in its life.
    pub state: ClaimState,
    /// When it was asked, a Unix time.
    pub requested_at: i64,
    /// From this time on it cannot be approved or captured.
    pub expires_at: i64,
    /// When the USDC left the vault.
    pub released_at: Option<i64>,
    /// The partner's receipt.
    pub receipt_hash: Option<[u8; 32]>,
    /// Canonical bump.
    pub bump: u8,
}

/// The program-wide level-2 pause.
#[account]
#[derive(InitSpace, Debug)]
pub struct Config {
    /// Who may set the pause.
    pub pause_authority: Pubkey,
    /// Claims are stopped before this Unix time.
    pub paused_until: i64,
    /// No new pause before this Unix time.
    pub cooldown_end: i64,
    /// Canonical bump.
    pub bump: u8,
}
