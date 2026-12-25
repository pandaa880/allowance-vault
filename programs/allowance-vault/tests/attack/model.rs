//! What ADR 0016 says should happen, kept apart from the program: it never calls the program's
//! rule functions. It reads the program's constants and account types only.

use std::collections::HashMap;

use allowance_vault::{Change, ClaimState, RouteKind, UndoSnapshot};
use anchor_lang::prelude::Pubkey;

use super::action::Intent;

/// A refused action; the model does not care which error the program names.
pub type Verdict = Result<(), Refused>;

#[derive(Clone, Copy, Debug)]
pub struct Refused;

pub fn require(rule: bool) -> Verdict {
    rule.then_some(()).ok_or(Refused)
}

#[derive(Clone, Debug)]
pub struct ModelRoute {
    pub kind: RouteKind,
    pub destination: Pubkey,
    pub attester: Option<Pubkey>,
    pub active: bool,
}

impl ModelRoute {
    pub fn partner(&self) -> bool {
        is_partner(self.kind)
    }
}

pub fn is_partner(kind: RouteKind) -> bool {
    kind != RouteKind::Wallet
}

#[derive(Clone, Debug)]
pub struct ModelClaim {
    pub amount: u64,
    pub route: usize,
    pub requester: Pubkey,
    pub biller: [u8; 32],
    pub period: u64,
    pub version: u64,
    pub state: ClaimState,
    pub requested_at: i64,
    pub expires_at: i64,
    pub released_at: Option<i64>,
    pub receipt: Option<[u8; 32]>,
    pub lamports: u64,
    pub closed: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct Queued {
    pub change: Change,
    pub queued_at: i64,
    pub applies_at: i64,
    /// What the change account holds: its own rent, and a queued route's.
    pub lamports: u64,
}

#[derive(Clone, Debug)]
pub struct ModelAllowance {
    pub sender: Pubkey,
    pub spender: Option<Pubkey>,
    pub guardian: Option<Pubkey>,
    pub leave_at: Option<i64>,
    pub withdrawal_wallet: Pubkey,
    pub cap: u64,
    pub threshold: u64,
    pub paused: bool,
    pub version: u64,
    pub anchor: i64,
    pub length: i64,
    /// The last period a claim was counted in.
    pub period: u64,
    /// What claims use of each period.
    pub used: HashMap<u64, u64>,
    pub tracked: u64,
    pub ever_funded: bool,
    pub reserve: u64,
    pub routes: Vec<ModelRoute>,
    pub claims: Vec<ModelClaim>,
    pub pending: Option<usize>,
    pub queued: Option<Queued>,
    pub undo: Option<UndoSnapshot>,
    /// The vault token account.
    pub vault: Pubkey,
    /// The addresses of this allowance: itself, vault, rent reserve, change.
    pub own: [Pubkey; 4],
    /// The vault and the token accounts those addresses own; no route may pay them.
    pub own_payees: [Pubkey; 4],
}

impl ModelAllowance {
    /// A resigning guardian stops counting at the leave date.
    pub fn current_guardian(&self, now: i64) -> Option<Pubkey> {
        match self.leave_at {
            Some(leave_at) if now >= leave_at => None,
            _ => self.guardian,
        }
    }

    pub fn period_at(&self, now: i64) -> u64 {
        u64::try_from((now - self.anchor) / self.length).unwrap()
    }

    pub fn used_in(&self, period: u64) -> u64 {
        self.used.get(&period).copied().unwrap_or(0)
    }

    pub fn raise_version(&mut self) {
        self.version += 1;
    }
}

/// Rent amounts the model needs, taken from the runtime rather than the program.
#[derive(Clone, Copy, Debug)]
pub struct Rents {
    pub claim: u64,
    pub route: u64,
    /// A change account without a route's rent.
    pub change: u64,
    pub empty: u64,
}

#[derive(Clone, Debug)]
pub struct Model {
    pub now: i64,
    pub paused_until: i64,
    pub cooldown_end: i64,
    pub pause_authority: Pubkey,
    pub mint: Pubkey,
    pub rents: Rents,
    pub allowances: [ModelAllowance; 2],
    /// Every token account's balance.
    pub balances: HashMap<Pubkey, u64>,
    /// The SOL of every key that can sign. None of them pays a fee.
    pub lamports: HashMap<Pubkey, u64>,
}

impl Model {
    pub fn balance(&self, account: Pubkey) -> u64 {
        self.balances.get(&account).copied().unwrap_or(0)
    }

    pub fn transfer(&mut self, from: Pubkey, to: Pubkey, amount: u64) -> Verdict {
        require(self.balance(from) >= amount)?;
        *self.balances.entry(from).or_default() -= amount;
        *self.balances.entry(to).or_default() += amount;
        Ok(())
    }

    pub fn pay_lamports(&mut self, from: Pubkey, lamports: u64) -> Verdict {
        let held = self.lamports.get_mut(&from).ok_or(Refused)?;
        *held = held.checked_sub(lamports).ok_or(Refused)?;
        Ok(())
    }

    /// Applies `intent` on allowance `a` as signed by `signer`. A refusal changes nothing.
    /// `source` is the signer's own token account.
    pub fn apply(&mut self, a: usize, intent: Intent, signer: Pubkey, source: Pubkey) -> Verdict {
        let mut next = self.clone();
        next.judge(a, intent, signer, source)?;
        *self = next;
        Ok(())
    }

    fn judge(&mut self, a: usize, intent: Intent, signer: Pubkey, source: Pubkey) -> Verdict {
        use Intent::*;
        match intent {
            Fund(amount) => self.fund(a, amount, signer, source),
            DirectTransfer(amount) => {
                let vault = self.allowances[a].vault;
                *self.balances.entry(vault).or_default() += amount;
                Ok(())
            }
            FundRent(lamports) => self.fund_rent(a, lamports, signer),
            AddRoute(route) => self.add_initial_route(a, route, signer),
            Request {
                route,
                amount,
                number,
                biller,
            } => self.request(a, route, amount, number, biller, signer),
            Approve { claim, wrong } => self.approve(a, claim, wrong.is_none(), signer),
            Reject(claim) => self.reject(a, claim, signer),
            Cancel(claim) => self.cancel(a, claim, signer),
            Expire(claim) => self.expire(a, claim),
            Capture { claim, amount } => self.capture(a, claim, amount, signer),
            Confirm(claim) => self.answer(a, claim, signer, ClaimState::PartnerConfirmed),
            Fail(claim) => self.answer(a, claim, signer, ClaimState::PayoutFailed),
            Refund(claim) => self.refund(a, claim, signer, source),
            Close(claim) => self.close(a, claim),
            Withdraw(amount) => self.withdraw(a, amount, signer),
            WithdrawRent(amount) => self.withdraw_rent(a, amount, signer),
            Tighten(args) => self.tighten(a, args, signer),
            DisableRoute(route) => self.disable_route(a, route, signer),
            QueueLimits(change) => self.queue_limits(a, change, signer),
            QueueRoute(route) => self.queue_route(a, route, signer),
            QueueGuardian(guardian) => self.queue_guardian(a, guardian, signer),
            QueueWallet(wallet) => self.queue_wallet(a, wallet, signer),
            Apply(kind) => self.apply_change(a, kind),
            CancelChange => self.cancel_change(a, signer),
            Undo => self.undo(a, signer),
            Resign => self.resign(a, signer),
            CancelResignation => self.cancel_resignation(a, signer),
            FinishResignation => self.finish_resignation(a),
            SetPause(seconds) => self.set_pause(seconds, signer),
            LiftPause => self.lift_pause(signer),
            Advance(seconds) => {
                self.now += seconds;
                Ok(())
            }
        }
    }
}
