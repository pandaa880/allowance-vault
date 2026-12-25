//! The model's rules for routes, rule changes, the guardian and the program pause.

use allowance_vault::{
    Change, ChangeKind, LimitsChange, TightenArgs, UndoSnapshot, LONG_DELAY_SECONDS, MAX_CAP,
    MAX_PROGRAM_PAUSE_SECONDS, MAX_ROUTES, PROGRAM_PAUSE_GAP_SECONDS, SHORT_DELAY_SECONDS,
    UNDO_WINDOW_SECONDS,
};
use anchor_lang::prelude::Pubkey;
use anchor_spl::associated_token::get_associated_token_address;

use super::{
    action::NewRoute,
    model::{require, Model, ModelAllowance, ModelRoute, Queued, Refused, Verdict},
};

fn require_sender(allowance: &ModelAllowance, signer: Pubkey) -> Verdict {
    require(signer == allowance.sender)
}

fn check_limits(cap: u64, threshold: u64) -> Verdict {
    require(cap > 0 && cap <= MAX_CAP && threshold <= cap)
}

fn check_independent(
    allowance: &ModelAllowance,
    guardian: Option<Pubkey>,
    spender: Option<Pubkey>,
) -> Verdict {
    require(guardian.is_none_or(|g| g != allowance.sender && spender != Some(g)))
}

fn check_limits_change(allowance: &ModelAllowance, change: &LimitsChange) -> Verdict {
    let changes = change.cap.is_some_and(|cap| cap != allowance.cap)
        || change.threshold.is_some_and(|t| t != allowance.threshold)
        || (change.resume && allowance.paused)
        || change.spender.is_some_and(|s| allowance.spender != Some(s));
    require(changes)?;
    check_limits(
        change.cap.unwrap_or(allowance.cap),
        change.threshold.unwrap_or(allowance.threshold),
    )?;
    check_independent(
        allowance,
        allowance.guardian,
        change.spender.or(allowance.spender),
    )
}

fn check_guardian_change(allowance: &ModelAllowance, guardian: Option<Pubkey>) -> Verdict {
    require(guardian != allowance.guardian)?;
    check_independent(allowance, guardian, allowance.spender)
}

fn guardian_delay(allowance: &ModelAllowance) -> i64 {
    match allowance.guardian {
        Some(_) => LONG_DELAY_SECONDS,
        None => SHORT_DELAY_SECONDS,
    }
}

/// A tightening drops a queued limits or route change, never a guardian or wallet one.
fn drop_queued(allowance: &mut ModelAllowance) {
    let dropped = allowance
        .queued
        .is_some_and(|queued| matches!(queued.change, Change::Limits(_) | Change::Route { .. }));
    if dropped {
        allowance.queued = None;
    }
}

impl Model {
    /// Where a withdrawal to `wallet` lands.
    pub fn wallet_account(&self, wallet: Pubkey) -> Pubkey {
        get_associated_token_address(&wallet, &self.mint)
    }

    fn check_new_route(&self, a: usize, route: NewRoute) -> Verdict {
        let allowance = &self.allowances[a];
        // Among the accounts a test can pick, only the vault belongs to the allowance.
        require(route.destination != allowance.vault)?;
        require(allowance.routes.len() < usize::from(MAX_ROUTES))?;
        require(route.kind.is_partner() == route.attester.is_some())
    }

    fn push_route(&mut self, a: usize, route: NewRoute) {
        self.allowances[a].routes.push(ModelRoute {
            partner: route.kind.is_partner(),
            destination: route.destination,
            attester: route.attester,
            active: true,
        });
    }

    pub(super) fn add_initial_route(
        &mut self,
        a: usize,
        route: NewRoute,
        signer: Pubkey,
    ) -> Verdict {
        let allowance = &self.allowances[a];
        require_sender(allowance, signer)?;
        require(!allowance.ever_funded && allowance.claims.is_empty())?;
        self.check_new_route(a, route)?;
        self.push_route(a, route);
        Ok(())
    }

    pub(super) fn tighten(&mut self, a: usize, args: TightenArgs, signer: Pubkey) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require_sender(allowance, signer)?;
        let cap = args.cap.unwrap_or(allowance.cap);
        let threshold = args.threshold.unwrap_or(allowance.threshold);
        require(cap <= allowance.cap && threshold <= allowance.threshold)?;
        let limits = cap < allowance.cap
            || threshold < allowance.threshold
            || (args.pause && !allowance.paused);
        let revokes = args.revoke_spender && allowance.spender.is_some();
        require(limits || revokes)?;
        check_limits(cap, threshold)?;
        let live = allowance
            .undo
            .is_some_and(|undo| now < undo.taken_at + UNDO_WINDOW_SECONDS);
        if limits && !live {
            allowance.undo = Some(UndoSnapshot {
                cap: allowance.cap,
                threshold: allowance.threshold,
                paused: allowance.paused,
                taken_at: now,
            });
        }
        allowance.cap = cap;
        allowance.threshold = threshold;
        allowance.paused |= args.pause;
        if args.revoke_spender {
            allowance.spender = None;
        }
        allowance.raise_version();
        drop_queued(allowance);
        Ok(())
    }

    pub(super) fn disable_route(&mut self, a: usize, route: usize, signer: Pubkey) -> Verdict {
        let allowance = &mut self.allowances[a];
        require_sender(allowance, signer)?;
        let found = allowance.routes.get_mut(route).ok_or(Refused)?;
        require(found.active)?;
        found.active = false;
        allowance.raise_version();
        drop_queued(allowance);
        Ok(())
    }

    pub(super) fn undo(&mut self, a: usize, signer: Pubkey) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require(allowance.current_guardian(now) == Some(signer))?;
        let undo = allowance.undo.take().ok_or(Refused)?;
        require(now < undo.taken_at + UNDO_WINDOW_SECONDS)?;
        allowance.cap = undo.cap;
        allowance.threshold = undo.threshold;
        allowance.paused = undo.paused;
        allowance.raise_version();
        drop_queued(allowance);
        Ok(())
    }

    fn queue(&mut self, a: usize, change: Change, delay: i64) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require(allowance.queued.is_none())?;
        allowance.queued = Some(Queued {
            change,
            queued_at: now,
            applies_at: now + delay,
        });
        Ok(())
    }

    pub(super) fn queue_limits(
        &mut self,
        a: usize,
        change: LimitsChange,
        signer: Pubkey,
    ) -> Verdict {
        require_sender(&self.allowances[a], signer)?;
        check_limits_change(&self.allowances[a], &change)?;
        self.queue(a, Change::Limits(change), SHORT_DELAY_SECONDS)
    }

    pub(super) fn queue_route(&mut self, a: usize, route: NewRoute, signer: Pubkey) -> Verdict {
        require_sender(&self.allowances[a], signer)?;
        self.check_new_route(a, route)?;
        let change = Change::Route {
            kind: route.kind,
            destination: route.destination,
            attester: route.attester,
        };
        self.queue(a, change, SHORT_DELAY_SECONDS)
    }

    pub(super) fn queue_guardian(
        &mut self,
        a: usize,
        guardian: Option<Pubkey>,
        signer: Pubkey,
    ) -> Verdict {
        let allowance = &self.allowances[a];
        require_sender(allowance, signer)?;
        check_guardian_change(allowance, guardian)?;
        let delay = guardian_delay(allowance);
        self.queue(a, Change::Guardian(guardian), delay)
    }

    pub(super) fn queue_wallet(&mut self, a: usize, wallet: Pubkey, signer: Pubkey) -> Verdict {
        let allowance = &self.allowances[a];
        require_sender(allowance, signer)?;
        require(wallet != allowance.withdrawal_wallet && !allowance.own.contains(&wallet))?;
        self.queue(a, Change::WithdrawalWallet(wallet), LONG_DELAY_SECONDS)
    }

    /// The apply instruction for `kind`; anyone may send it.
    pub(super) fn apply_change(&mut self, a: usize, kind: ChangeKind) -> Verdict {
        let now = self.now;
        let queued = self.allowances[a].queued.ok_or(Refused)?;
        require(queued.change.kind() == kind && now >= queued.applies_at)?;
        match queued.change {
            Change::Limits(change) => {
                let allowance = &mut self.allowances[a];
                check_limits_change(allowance, &change)?;
                allowance.cap = change.cap.unwrap_or(allowance.cap);
                allowance.threshold = change.threshold.unwrap_or(allowance.threshold);
                allowance.paused &= !change.resume;
                allowance.spender = change.spender.or(allowance.spender);
            }
            Change::Route {
                kind,
                destination,
                attester,
            } => {
                let route = NewRoute {
                    kind,
                    destination,
                    attester,
                };
                self.check_new_route(a, route)?;
                self.push_route(a, route);
            }
            Change::Guardian(guardian) => {
                let allowance = &mut self.allowances[a];
                // Queued as an addition, with the short wait, it must not replace anyone.
                require(queued.applies_at - queued.queued_at >= guardian_delay(allowance))?;
                check_guardian_change(allowance, guardian)?;
                allowance.guardian = guardian;
                allowance.leave_at = None;
            }
            Change::WithdrawalWallet(wallet) => {
                let allowance = &mut self.allowances[a];
                require(wallet != allowance.withdrawal_wallet)?;
                allowance.withdrawal_wallet = wallet;
            }
        }
        let allowance = &mut self.allowances[a];
        allowance.queued = None;
        allowance.undo = None;
        allowance.raise_version();
        Ok(())
    }

    pub(super) fn cancel_change(&mut self, a: usize, signer: Pubkey) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        let queued = allowance.queued.ok_or(Refused)?;
        if signer != allowance.sender {
            require(allowance.current_guardian(now) == Some(signer))?;
            require(queued.change.kind() != ChangeKind::Guardian)?;
        }
        allowance.queued = None;
        Ok(())
    }

    pub(super) fn resign(&mut self, a: usize, signer: Pubkey) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require(allowance.current_guardian(now) == Some(signer))?;
        require(allowance.leave_at.is_none())?;
        allowance.leave_at = Some(now + LONG_DELAY_SECONDS);
        Ok(())
    }

    pub(super) fn cancel_resignation(&mut self, a: usize, signer: Pubkey) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require(allowance.current_guardian(now) == Some(signer))?;
        allowance.leave_at.take().map(|_| ()).ok_or(Refused)
    }

    pub(super) fn finish_resignation(&mut self, a: usize) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        require(allowance.leave_at.is_some_and(|leave_at| now >= leave_at))?;
        require(allowance.guardian.take().is_some())?;
        allowance.leave_at = None;
        allowance.undo = None;
        allowance.raise_version();
        Ok(())
    }

    pub(super) fn set_pause(&mut self, seconds: i64, signer: Pubkey) -> Verdict {
        require(signer == self.pause_authority)?;
        require(seconds > 0 && seconds <= MAX_PROGRAM_PAUSE_SECONDS)?;
        require(self.now >= self.cooldown_end)?;
        self.paused_until = self.now + seconds;
        self.cooldown_end = self.paused_until + PROGRAM_PAUSE_GAP_SECONDS;
        Ok(())
    }

    pub(super) fn lift_pause(&mut self, signer: Pubkey) -> Verdict {
        require(signer == self.pause_authority)?;
        require(self.now < self.paused_until)?;
        self.paused_until = self.now;
        self.cooldown_end = self.now + PROGRAM_PAUSE_GAP_SECONDS;
        Ok(())
    }
}
