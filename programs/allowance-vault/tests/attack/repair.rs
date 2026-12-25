//! Whether a refused step reached the rule it attacks. A step with a bad value is often refused for
//! something else (wrong state, wrong signer), which says nothing about the check on that value.
//! Here the bad value alone is put right: if the model then accepts, only that check stood between
//! the step and the chain.

use allowance_vault::LimitsChange;
use anchor_lang::prelude::Pubkey;
use solana_signer::Signer;

use super::{
    action::*,
    harness::{Harness, Resolved},
    model::is_partner,
};
use crate::support::*;

/// Every rule [`Harness::decisive`] can name.
pub const DECISIVE: [&str; 11] = [
    "approve with another amount",
    "approve with another route",
    "approve with another biller hash",
    "another mint's accounts",
    "payee of another mint",
    "payee the allowance owns",
    "payee that is no token account",
    "bad withdrawal wallet",
    "default guardian",
    "default spender",
    "default attester",
];

impl Harness {
    /// The rule that alone refuses this step, if the step attacks one.
    pub fn decisive(&self, step: &Resolved) -> Option<&'static str> {
        let (rule, intent) = match step.swapped {
            Some(AccountSwap::WrongMint) => ("another mint's accounts", step.intent),
            Some(AccountSwap::Foreign(_)) => return None,
            None => self.repaired(step.target, step.intent)?,
        };
        let source = ata(step.signer, self.world.mint);
        let accepted = self
            .model
            .clone()
            .apply(step.target, intent, step.signer, source);
        accepted.is_ok().then_some(rule)
    }

    /// The same step with its bad value made good, and the rule that value attacks.
    fn repaired(&self, x: usize, intent: Intent) -> Option<(&'static str, Intent)> {
        match intent {
            Intent::Approve {
                claim,
                wrong: Some(term),
            } => {
                let rule = match term {
                    Term::Amount => "approve with another amount",
                    Term::Route => "approve with another route",
                    Term::Biller => "approve with another biller hash",
                };
                Some((rule, Intent::Approve { claim, wrong: None }))
            }
            Intent::QueueRoute(route) => self.repaired_payee(x, route),
            Intent::QueueWallet(wallet) => self.repaired_wallet(x, wallet),
            Intent::QueueGuardian(Some(guardian)) if guardian == Pubkey::default() => {
                let spare = Some(self.cast.spare.pubkey());
                Some(("default guardian", Intent::QueueGuardian(spare)))
            }
            Intent::QueueLimits(change) if change.spender == Some(Pubkey::default()) => {
                let spender = Some(self.cast.stranger.pubkey());
                let fixed = LimitsChange { spender, ..change };
                Some(("default spender", Intent::QueueLimits(fixed)))
            }
            _ => None,
        }
    }

    fn repaired_payee(&self, x: usize, route: NewRoute) -> Option<(&'static str, Intent)> {
        let p = &self.parties[x];
        let attester = p.attester.pubkey();
        let destination = route.destination;
        if is_partner(route.kind) && route.attester == Some(Pubkey::default()) {
            let fixed = NewRoute {
                attester: Some(attester),
                ..route
            };
            return Some(("default attester", Intent::QueueRoute(fixed)));
        }
        let rule = if destination == ata(attester, self.other_mint) {
            "payee of another mint"
        } else if self.model.allowances[x].own_payees[1..].contains(&destination) {
            "payee the allowance owns"
        } else if destination == attester {
            "payee that is no token account"
        } else {
            return None;
        };
        let fixed = NewRoute {
            destination: ata(attester, self.world.mint),
            ..route
        };
        Some((rule, Intent::QueueRoute(fixed)))
    }

    fn repaired_wallet(&self, x: usize, wallet: Pubkey) -> Option<(&'static str, Intent)> {
        let allowance = &self.model.allowances[x];
        if wallet != Pubkey::default() && !allowance.own.contains(&wallet) {
            return None;
        }
        let spare = self.cast.spare.pubkey();
        let good = if allowance.withdrawal_wallet == spare {
            self.cast.stranger.pubkey()
        } else {
            spare
        };
        Some(("bad withdrawal wallet", Intent::QueueWallet(good)))
    }
}
