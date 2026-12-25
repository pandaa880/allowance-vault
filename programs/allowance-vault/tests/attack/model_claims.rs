//! The model's rules for money and claims.

use allowance_vault::{ClaimState, CLAIM_LIFETIME_SECONDS, CLOSE_DELAY_SECONDS};
use anchor_lang::prelude::Pubkey;

use super::{
    action::receipt_of,
    model::{require, Model, ModelClaim, Refused, Verdict},
};

impl Model {
    /// The claim, if its account still exists.
    fn open_claim(&self, a: usize, claim: usize) -> Result<ModelClaim, Refused> {
        let claim = self.allowances[a].claims.get(claim).ok_or(Refused)?;
        require(!claim.closed)?;
        Ok(claim.clone())
    }

    fn require_not_paused(&self, a: usize) -> Verdict {
        require(!self.allowances[a].paused && self.now >= self.paused_until)
    }

    fn require_usable(&self, a: usize, claim: &ModelClaim) -> Verdict {
        let allowance = &self.allowances[a];
        require(claim.version == allowance.version)?;
        require(self.now < claim.expires_at)?;
        require(allowance.routes[claim.route].active)
    }

    fn require_attester(&self, a: usize, claim: &ModelClaim, signer: Pubkey) -> Verdict {
        let route = &self.allowances[a].routes[claim.route];
        require(route.partner() && route.attester == Some(signer))
    }

    /// A claim's amount goes back to the cap only within the period it was counted in.
    fn give_back(&mut self, a: usize, claim: &ModelClaim) {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        if claim.period == allowance.period_at(now) {
            *allowance.used.get_mut(&claim.period).unwrap() -= claim.amount;
        }
    }

    fn end_pending(&mut self, a: usize, number: usize, state: ClaimState) -> Verdict {
        let claim = self.open_claim(a, number)?;
        let allowance = &mut self.allowances[a];
        require(allowance.pending == Some(number))?;
        allowance.pending = None;
        allowance.claims[number].state = state;
        self.give_back(a, &claim);
        Ok(())
    }

    fn release(&mut self, a: usize, number: usize) -> Verdict {
        let now = self.now;
        let allowance = &mut self.allowances[a];
        let claim = &mut allowance.claims[number];
        claim.state = ClaimState::Released;
        claim.released_at = Some(now);
        let (amount, route) = (claim.amount, claim.route);
        allowance.pending = None;
        allowance.tracked = allowance.tracked.checked_sub(amount).ok_or(Refused)?;
        let (vault, destination) = (allowance.vault, allowance.routes[route].destination);
        self.transfer(vault, destination, amount)
    }

    pub(super) fn fund(
        &mut self,
        a: usize,
        amount: u64,
        funder: Pubkey,
        source: Pubkey,
    ) -> Verdict {
        let allowance = &self.allowances[a];
        require(amount > 0)?;
        require(allowance.ever_funded || funder == allowance.sender)?;
        let vault = allowance.vault;
        self.transfer(source, vault, amount)?;
        let allowance = &mut self.allowances[a];
        allowance.tracked += amount;
        allowance.ever_funded = true;
        Ok(())
    }

    /// A plain transfer: the only rule is that the reserve may not be left below rent exemption.
    pub(super) fn fund_rent(&mut self, a: usize, lamports: u64, signer: Pubkey) -> Verdict {
        let reserve = self.allowances[a].reserve + lamports;
        require(reserve >= self.rents.empty)?;
        self.pay_lamports(signer, lamports)?;
        self.allowances[a].reserve = reserve;
        Ok(())
    }

    pub(super) fn request(
        &mut self,
        a: usize,
        route: usize,
        amount: u64,
        number: u64,
        biller: [u8; 32],
        signer: Pubkey,
    ) -> Verdict {
        self.require_not_paused(a)?;
        let now = self.now;
        let rents = self.rents;
        let allowance = &mut self.allowances[a];
        require(signer == allowance.sender || allowance.spender == Some(signer))?;
        require(allowance.pending.is_none())?;
        let found = allowance.routes.get(route).ok_or(Refused)?;
        let partner = found.partner();
        require(found.active)?;
        let period = allowance.period_at(now);
        let used = allowance.used_in(period) + amount;
        require(amount > 0 && used <= allowance.cap && amount <= allowance.tracked)?;
        let needs_guardian = amount > allowance.threshold;
        require(!needs_guardian || allowance.current_guardian(now).is_some())?;
        require(number == allowance.claims.len() as u64)?;
        require(allowance.reserve >= rents.claim)?;
        // A rest too small to stay behind goes into the claim and comes back when it closes.
        let left = allowance.reserve - rents.claim;
        let lamports = if left >= rents.empty {
            rents.claim
        } else {
            allowance.reserve
        };
        allowance.reserve -= lamports;
        allowance.used.insert(period, used);
        allowance.period = period;
        let state = if partner && !needs_guardian {
            ClaimState::Approved
        } else {
            ClaimState::Requested
        };
        allowance.claims.push(ModelClaim {
            amount,
            route,
            requester: signer,
            biller,
            period,
            version: allowance.version,
            state,
            requested_at: now,
            expires_at: now + CLAIM_LIFETIME_SECONDS,
            released_at: None,
            receipt: None,
            lamports,
            closed: false,
        });
        let number = allowance.claims.len() - 1;
        allowance.pending = Some(number);
        if !partner && !needs_guardian {
            return self.release(a, number);
        }
        Ok(())
    }

    pub(super) fn approve(
        &mut self,
        a: usize,
        number: usize,
        terms_match: bool,
        signer: Pubkey,
    ) -> Verdict {
        let claim = self.open_claim(a, number)?;
        self.require_not_paused(a)?;
        let allowance = &self.allowances[a];
        require(allowance.current_guardian(self.now) == Some(signer))?;
        require(claim.state == ClaimState::Requested && terms_match)?;
        self.require_usable(a, &claim)?;
        if !allowance.routes[claim.route].partner() {
            return self.release(a, number);
        }
        let expires_at = self.now + CLAIM_LIFETIME_SECONDS;
        let claim = &mut self.allowances[a].claims[number];
        claim.state = ClaimState::Approved;
        claim.expires_at = expires_at;
        Ok(())
    }

    pub(super) fn reject(&mut self, a: usize, number: usize, signer: Pubkey) -> Verdict {
        let claim = self.open_claim(a, number)?;
        require(self.allowances[a].current_guardian(self.now) == Some(signer))?;
        require(claim.state == ClaimState::Requested)?;
        self.end_pending(a, number, ClaimState::Rejected)
    }

    pub(super) fn cancel(&mut self, a: usize, number: usize, signer: Pubkey) -> Verdict {
        let claim = self.open_claim(a, number)?;
        let allowance = &self.allowances[a];
        require(is_pending(claim.state))?;
        let claimant = signer == allowance.sender || allowance.spender == Some(signer);
        require(claim.version != allowance.version || claimant)?;
        self.end_pending(a, number, ClaimState::Cancelled)
    }

    pub(super) fn expire(&mut self, a: usize, number: usize) -> Verdict {
        let claim = self.open_claim(a, number)?;
        require(is_pending(claim.state) && self.now >= claim.expires_at)?;
        self.end_pending(a, number, ClaimState::Expired)
    }

    pub(super) fn capture(
        &mut self,
        a: usize,
        number: usize,
        amount: u64,
        signer: Pubkey,
    ) -> Verdict {
        let claim = self.open_claim(a, number)?;
        self.require_not_paused(a)?;
        self.require_attester(a, &claim, signer)?;
        require(claim.state == ClaimState::Approved && amount == claim.amount)?;
        self.require_usable(a, &claim)?;
        self.release(a, number)
    }

    /// Confirm and fail: the partner's word on a released claim.
    pub(super) fn answer(
        &mut self,
        a: usize,
        number: usize,
        signer: Pubkey,
        state: ClaimState,
    ) -> Verdict {
        let claim = self.open_claim(a, number)?;
        self.require_attester(a, &claim, signer)?;
        require(claim.state == ClaimState::Released)?;
        let claim = &mut self.allowances[a].claims[number];
        claim.state = state;
        if state == ClaimState::PartnerConfirmed {
            claim.receipt = Some(receipt_of(number));
        }
        Ok(())
    }

    pub(super) fn refund(
        &mut self,
        a: usize,
        number: usize,
        signer: Pubkey,
        source: Pubkey,
    ) -> Verdict {
        use ClaimState::{PartnerConfirmed, PayoutFailed, Refunded, Released};
        let claim = self.open_claim(a, number)?;
        self.require_attester(a, &claim, signer)?;
        require(matches!(
            claim.state,
            Released | PayoutFailed | PartnerConfirmed
        ))?;
        let allowance = &mut self.allowances[a];
        allowance.claims[number].state = Refunded;
        allowance.tracked += claim.amount;
        let vault = allowance.vault;
        self.transfer(source, vault, claim.amount)?;
        self.give_back(a, &claim);
        Ok(())
    }

    pub(super) fn close(&mut self, a: usize, number: usize) -> Verdict {
        use ClaimState::*;
        let claim = self.open_claim(a, number)?;
        let partner = self.allowances[a].routes[claim.route].partner();
        require(match claim.state {
            Rejected | Cancelled | Expired | Refunded => true,
            Released => !partner,
            PartnerConfirmed => self.now >= claim.released_at.unwrap() + CLOSE_DELAY_SECONDS,
            _ => false,
        })?;
        let allowance = &mut self.allowances[a];
        allowance.claims[number].closed = true;
        allowance.reserve += claim.lamports;
        Ok(())
    }

    pub(super) fn withdraw(&mut self, a: usize, amount: u64, signer: Pubkey) -> Verdict {
        let allowance = &self.allowances[a];
        require(signer == allowance.sender && amount > 0)?;
        let (vault, wallet) = (allowance.vault, allowance.withdrawal_wallet);
        self.transfer(vault, self.wallet_account(wallet), amount)?;
        let held = self.balance(vault);
        let allowance = &mut self.allowances[a];
        allowance.tracked = allowance.tracked.min(held);
        // A pending claim that no longer fits is dead for good.
        if allowance
            .pending
            .is_some_and(|n| allowance.claims[n].amount > allowance.tracked)
        {
            allowance.raise_version();
        }
        Ok(())
    }

    pub(super) fn withdraw_rent(
        &mut self,
        a: usize,
        amount: Option<u64>,
        signer: Pubkey,
    ) -> Verdict {
        let empty = self.rents.empty;
        let allowance = &mut self.allowances[a];
        require(signer == allowance.sender)?;
        let amount = amount.unwrap_or(allowance.reserve);
        let left = allowance.reserve.checked_sub(amount).ok_or(Refused)?;
        require(amount > 0 && (left == 0 || left >= empty))?;
        allowance.reserve = left;
        *self.lamports.entry(signer).or_default() += amount;
        Ok(())
    }
}

fn is_pending(state: ClaimState) -> bool {
    matches!(state, ClaimState::Requested | ClaimState::Approved)
}
