//! Two allowances in one LiteSVM world, and the turning of random steps into instructions.

use std::collections::HashMap;

use allowance_vault::{
    Change, ChangeKind, LimitsChange, RouteKind, TightenArgs, CLAIM_LIFETIME_SECONDS,
    CLOSE_DELAY_SECONDS, LONG_DELAY_SECONDS, UNDO_WINDOW_SECONDS,
};
use anchor_lang::{
    prelude::Pubkey,
    solana_program::{instruction::Instruction, system_instruction},
};
use solana_keypair::Keypair;
use solana_signer::Signer;

use super::{
    action::*,
    model::{Model, ModelAllowance, ModelRoute, Rents},
};
use crate::support::*;

/// What every key of the cast holds at the start, to fund and refund from.
const PURSE: u64 = 1_000_000 * USDC;

/// Keys that are no role of either allowance at the start.
pub struct Cast {
    /// Can be named as a new spender or guardian.
    pub spare: Keypair,
    pub stranger: Keypair,
    pub pause_authority: Keypair,
    pub relayer: Keypair,
}

/// The queued route's and the added routes' numbers start here.
pub const INITIAL_ROUTES: usize = 3;

/// A step resolved against the state, ready to send.
pub struct Resolved {
    pub target: usize,
    pub intent: Intent,
    pub signer: Pubkey,
    /// Absent for steps that only move the clock or mint.
    pub instruction: Option<Instruction>,
    /// The accounts that were put in place of the right ones, if any was.
    pub swapped: Option<AccountSwap>,
}

pub struct Harness {
    pub world: World,
    pub parties: [Party; 2],
    pub cast: Cast,
    pub model: Model,
    /// Every token account that can hold the mint.
    pub token_accounts: Vec<Pubkey>,
    /// A second mint that looks like the first.
    pub other_mint: Pubkey,
    /// Every signing key's token account of the other mint.
    pub other_mint_accounts: Vec<Pubkey>,
}

impl Harness {
    pub fn new() -> Self {
        let (mut world, pause_authority) = World::with_pause_authority();
        let parties = [world.party(), world.party()];
        let cast = Cast {
            spare: world.funded_keypair(),
            stranger: world.funded_keypair(),
            pause_authority,
            relayer: world.funded_keypair(),
        };
        let other_mint = world.create_mint(TOKEN, 6);
        let mut other_mint_accounts = Vec::new();
        let mut token_accounts = Vec::new();
        for owner in signing_keys(&parties, &cast).iter().map(|k| k.pubkey()) {
            world.airdrop(owner);
            let account = ensure_ata(&mut world, owner);
            let mint = world.mint;
            world.mint_to(mint, account, PURSE);
            token_accounts.push(account);
            // Funded too, so that only the program's mint checks stand in the way.
            let other = world.create_ata(owner, other_mint);
            world.mint_to(other_mint, other, PURSE);
            other_mint_accounts.push(other);
        }
        for p in &parties {
            for own in [p.f.allowance, p.f.reserve, change_address(p.f.allowance)] {
                token_accounts.push(ensure_ata(&mut world, own));
            }
            token_accounts.push(ensure_ata(&mut world, p.f.wallet));
            token_accounts.push(world.destination_of(p, WALLET));
            token_accounts.push(p.f.vault);
        }
        let model = initial_model(&world, &parties, &cast, &token_accounts);
        Self {
            world,
            parties,
            cast,
            model,
            token_accounts,
            other_mint,
            other_mint_accounts,
        }
    }

    /// Every key that can sign, in the order [`Who::Key`] indexes.
    pub fn keys(&self) -> Vec<&Keypair> {
        signing_keys(&self.parties, &self.cast)
    }

    fn keypair(&self, address: Pubkey) -> &Keypair {
        self.keys()
            .into_iter()
            .find(|key| key.pubkey() == address)
            .expect("a signer outside the cast")
    }

    pub fn resolve(&self, step: &Step) -> Resolved {
        let target = step.target % 2;
        let intent = self.intent(target, &step.act);
        let signer = match step.who {
            Who::Right => self.rightful(target, intent, &step.act),
            Who::Key(k) => {
                let keys = self.keys();
                keys[usize::from(k) % keys.len()].pubkey()
            }
        };
        let mut instruction = self.instruction(target, intent, signer);
        let swapped = step.swap.filter(|&swap| {
            instruction.as_mut().is_some_and(|ix| match swap {
                AccountSwap::Foreign(pick) => self.tamper(ix, target, intent, signer, pick),
                AccountSwap::WrongMint => self.use_other_mint(ix, intent, signer),
            })
        });
        Resolved {
            target,
            intent,
            signer,
            instruction,
            swapped,
        }
    }

    /// `intent` on allowance `x`, signed by its sender, with nothing swapped.
    pub fn rightful_step(&self, x: usize, intent: Intent) -> Resolved {
        let signer = self.model.allowances[x].sender;
        Resolved {
            target: x,
            intent,
            signer,
            instruction: self.instruction(x, intent, signer),
            swapped: None,
        }
    }

    /// Sends a resolved step. Steps without an instruction always work.
    pub fn execute(&mut self, step: &Resolved) -> bool {
        match step.intent {
            Intent::Advance(seconds) => self.world.advance(seconds),
            Intent::DirectTransfer(amount) => {
                let vault = self.parties[step.target].f.vault;
                let mint = self.world.mint;
                self.world.mint_to(mint, vault, amount);
            }
            _ => {
                let ix = step.instruction.clone().expect("an instruction");
                let signs = ix.accounts.iter().any(|meta| meta.is_signer);
                let relayer = self.cast.relayer.insecure_clone();
                let signer = signs.then(|| self.keypair(step.signer).insecure_clone());
                let mut signers = vec![&relayer];
                signers.extend(signer.as_ref());
                return self.world.send(&[ix], &signers).is_ok();
            }
        }
        true
    }

    /// Replaces one account with the one the same instruction would take for the other allowance.
    /// The allowance itself stays, or this would only be the same step on the other allowance.
    fn tamper(
        &self,
        ix: &mut Instruction,
        target: usize,
        intent: Intent,
        signer: Pubkey,
        pick: u8,
    ) -> bool {
        // A system transfer to the other reserve is only a different, valid transfer.
        if matches!(intent, Intent::FundRent(_)) {
            return false;
        }
        let other = self
            .instruction(1 - target, intent, signer)
            .expect("the same kind of step");
        let allowance = self.parties[target].f.allowance;
        let foreign: Vec<usize> = (0..ix.accounts.len())
            .filter(|&i| {
                let meta = &ix.accounts[i];
                !meta.is_signer
                    && meta.pubkey != allowance
                    && meta.pubkey != other.accounts[i].pubkey
            })
            .collect();
        if foreign.is_empty() {
            return false;
        }
        let i = foreign[usize::from(pick) % foreign.len()];
        ix.accounts[i].pubkey = other.accounts[i].pubkey;
        true
    }

    /// Puts the other mint where the instruction names the mint. False if it names none.
    fn use_other_mint(&self, ix: &mut Instruction, intent: Intent, signer: Pubkey) -> bool {
        let mint = self.world.mint;
        let pays = matches!(intent, Intent::Fund(_) | Intent::Refund(_));
        let source = pays.then(|| ata(signer, mint));
        if !ix.accounts.iter().any(|meta| meta.pubkey == mint) {
            return false;
        }
        for meta in &mut ix.accounts {
            if meta.pubkey == mint {
                meta.pubkey = self.other_mint;
            } else if Some(meta.pubkey) == source {
                meta.pubkey = ata(signer, self.other_mint);
            }
        }
        true
    }

    fn rightful(&self, x: usize, intent: Intent, act: &Act) -> Pubkey {
        let allowance = &self.model.allowances[x];
        let nobody = self.cast.stranger.pubkey();
        let guardian = allowance.guardian.unwrap_or(nobody);
        let attester = |claim: usize| {
            allowance
                .claims
                .get(claim)
                .and_then(|c| allowance.routes[c.route].attester)
                .unwrap_or(self.parties[x].attester.pubkey())
        };
        match intent {
            Intent::Request { .. } => match act {
                Act::Request {
                    as_sender: false, ..
                } => allowance.spender.unwrap_or(allowance.sender),
                _ => allowance.sender,
            },
            Intent::Approve { .. }
            | Intent::Reject(_)
            | Intent::Undo
            | Intent::Resign
            | Intent::CancelResignation => guardian,
            Intent::CancelChange => match act {
                Act::CancelChange { by_guardian: true } => guardian,
                _ => allowance.sender,
            },
            Intent::Capture { claim, .. }
            | Intent::Confirm(claim)
            | Intent::Fail(claim)
            | Intent::Refund(claim) => attester(claim),
            Intent::SetPause(_) | Intent::LiftPause => self.cast.pause_authority.pubkey(),
            _ => allowance.sender,
        }
    }

    fn intent(&self, x: usize, act: &Act) -> Intent {
        let allowance = &self.model.allowances[x];
        match *act {
            Act::Fund(amount) => Intent::Fund(self.amount(x, amount)),
            Act::DirectTransfer(n) => Intent::DirectTransfer(small(n)),
            Act::FundRent(amount) => Intent::FundRent(self.rent_amount(amount)),
            Act::AddRoute {
                kind,
                payee,
                attester,
            } => Intent::AddRoute(self.new_route(x, kind, payee, attester)),
            Act::Request {
                route,
                amount,
                number_off,
                biller,
                ..
            } => Intent::Request {
                route: route_index(allowance, route),
                amount: self.amount(x, amount),
                number: allowance.claims.len() as u64 + u64::from(number_off),
                biller: [biller; 32],
            },
            Act::Approve { claim, wrong } => Intent::Approve {
                claim: claim_index(allowance, claim),
                wrong,
            },
            Act::Reject(claim) => Intent::Reject(claim_index(allowance, claim)),
            Act::Cancel(claim) => Intent::Cancel(claim_index(allowance, claim)),
            Act::Expire(claim) => Intent::Expire(claim_index(allowance, claim)),
            Act::Capture { claim, off } => {
                let claim = claim_index(allowance, claim);
                let exact = allowance.claims.get(claim).map_or(1, |c| c.amount);
                // 1 is one unit short, 2 one unit more.
                let amount = match off {
                    1 => exact - 1,
                    2 => exact + 1,
                    _ => exact,
                };
                Intent::Capture { claim, amount }
            }
            Act::Confirm(claim) => Intent::Confirm(claim_index(allowance, claim)),
            Act::Fail(claim) => Intent::Fail(claim_index(allowance, claim)),
            Act::Refund(claim) => Intent::Refund(claim_index(allowance, claim)),
            Act::Close(claim) => Intent::Close(claim_index(allowance, claim)),
            Act::Withdraw(amount) => Intent::Withdraw(self.amount(x, amount)),
            Act::WithdrawRent(part) => Intent::WithdrawRent(part.map(|permille| {
                // Up to a little more than the reserve holds.
                allowance.reserve * u64::from(permille % 1_100) / 1_000
            })),
            Act::Tighten {
                cap,
                threshold,
                pause,
                revoke,
            } => Intent::Tighten(TightenArgs {
                cap: cap.map(|l| limit(allowance.cap, l)),
                threshold: threshold.map(|l| limit(allowance.threshold, l)),
                pause,
                revoke_spender: revoke,
            }),
            Act::DisableRoute(route) => Intent::DisableRoute(route_index(allowance, route)),
            Act::QueueLimits {
                cap,
                threshold,
                resume,
                spender,
            } => Intent::QueueLimits(LimitsChange {
                cap: cap.map(|l| limit(allowance.cap, l)),
                threshold: threshold.map(|l| limit(allowance.threshold, l)),
                resume,
                spender: spender.map(|c| self.candidate(x, c)),
            }),
            Act::QueueRoute {
                kind,
                payee,
                attester,
            } => Intent::QueueRoute(self.new_route(x, kind, payee, attester)),
            Act::QueueGuardian(who) => Intent::QueueGuardian(who.map(|c| self.candidate(x, c))),
            Act::QueueWallet(wallet) => Intent::QueueWallet(self.wallet(x, wallet)),
            Act::Apply(wrong) => {
                const KINDS: [ChangeKind; 4] = [
                    ChangeKind::Limits,
                    ChangeKind::Route,
                    ChangeKind::Guardian,
                    ChangeKind::WithdrawalWallet,
                ];
                let queued = allowance.queued.map(|q| q.change.kind());
                Intent::Apply(match wrong {
                    Some(k) => KINDS[usize::from(k) % 4],
                    None => queued.unwrap_or(ChangeKind::Limits),
                })
            }
            Act::CancelChange { .. } => Intent::CancelChange,
            Act::Undo => Intent::Undo,
            Act::Resign => Intent::Resign,
            Act::CancelResignation => Intent::CancelResignation,
            Act::FinishResignation => Intent::FinishResignation,
            Act::SetPause(n) => {
                // Now and then one second too long, or nothing.
                let longest = allowance_vault::MAX_PROGRAM_PAUSE_SECONDS;
                Intent::SetPause(i64::from(n) % (longest + 2))
            }
            Act::LiftPause => Intent::LiftPause,
            Act::Advance(clock) => Intent::Advance(self.seconds(x, clock)),
        }
    }

    fn amount(&self, x: usize, pick: Amount) -> u64 {
        let allowance = &self.model.allowances[x];
        let used = allowance.used_in(allowance.period_at(self.model.now));
        let left = allowance.cap.saturating_sub(used);
        let vault = self.model.balance(allowance.vault);
        match pick {
            Amount::Zero => 0,
            Amount::Small(n) => small(n),
            Amount::Threshold => allowance.threshold,
            Amount::AboveThreshold => allowance.threshold + 1,
            Amount::LeftOfCap => left,
            Amount::OverCap => left + 1,
            Amount::Tracked => allowance.tracked,
            Amount::OverTracked => allowance.tracked + 1,
            Amount::Vault => vault,
            Amount::OverVault => vault + 1,
        }
    }

    fn candidate(&self, x: usize, who: Candidate) -> Pubkey {
        let p = &self.parties[x];
        match who {
            Candidate::Spender => p.spender.pubkey(),
            Candidate::Guardian => p.guardian.pubkey(),
            Candidate::Sender => p.f.sender.pubkey(),
            Candidate::Spare => self.cast.spare.pubkey(),
            Candidate::Stranger => self.cast.stranger.pubkey(),
            Candidate::Default => Pubkey::default(),
        }
    }

    fn rent_amount(&self, pick: RentAmount) -> u64 {
        let rents = self.model.rents;
        match pick {
            RentAmount::Dust(n) => u64::from(n) + 1,
            RentAmount::Claim => rents.claim,
            RentAmount::Plenty(n) => rents.empty + u64::from(n) * 1_000,
        }
    }

    fn wallet(&self, x: usize, pick: WalletPick) -> Pubkey {
        match pick {
            WalletPick::Original => self.parties[x].f.wallet,
            WalletPick::Spare => self.cast.spare.pubkey(),
            WalletPick::Stranger => self.cast.stranger.pubkey(),
            WalletPick::OwnReserve => self.parties[x].f.reserve,
            WalletPick::OwnAllowance => self.parties[x].f.allowance,
            WalletPick::OwnVault => self.parties[x].f.vault,
            WalletPick::OwnChange => change_address(self.parties[x].f.allowance),
            WalletPick::Default => Pubkey::default(),
        }
    }

    fn new_route(&self, x: usize, kind: u8, payee: Payee, attester: AttesterPick) -> NewRoute {
        let p = &self.parties[x];
        let mint = self.world.mint;
        let kind = [
            RouteKind::Wallet,
            RouteKind::AdBankWire,
            RouteKind::Rda,
            RouteKind::Mtss,
        ][usize::from(kind) % 4];
        let (destination, key) = match payee {
            Payee::Partner => (ata(p.attester.pubkey(), mint), p.attester.pubkey()),
            Payee::Wallet => (self.world.destination_of(p, WALLET), p.attester.pubkey()),
            Payee::OtherPartner => (
                ata(p.other_attester.pubkey(), mint),
                p.other_attester.pubkey(),
            ),
            Payee::Stranger => (
                ata(self.cast.stranger.pubkey(), mint),
                self.cast.stranger.pubkey(),
            ),
            Payee::OwnVault => (p.f.vault, p.attester.pubkey()),
            Payee::OwnedBy(own) => (ata(self.own_address(x, own), mint), p.attester.pubkey()),
            Payee::OtherMint => (
                ata(p.attester.pubkey(), self.other_mint),
                p.attester.pubkey(),
            ),
            Payee::NotAToken => (p.attester.pubkey(), p.attester.pubkey()),
        };
        let attester = match attester {
            AttesterPick::AsTheKindNeeds => kind.is_partner().then_some(key),
            AttesterPick::TheOtherWayRound => (!kind.is_partner()).then_some(key),
            AttesterPick::Default => Some(Pubkey::default()),
        };
        NewRoute {
            kind,
            destination,
            attester,
        }
    }

    fn own_address(&self, x: usize, own: Own) -> Pubkey {
        let f = &self.parties[x].f;
        match own {
            Own::Allowance => f.allowance,
            Own::Reserve => f.reserve,
            Own::Change => change_address(f.allowance),
        }
    }

    /// The free-sized steps are measured against the program's waits, so that the demo build, with
    /// waits of minutes, is exercised the same way. In the normal build they are what they say.
    fn seconds(&self, x: usize, clock: Clock) -> i64 {
        let hour = CLAIM_LIFETIME_SECONDS / 24;
        let day = LONG_DELAY_SECONDS / 7;
        match clock {
            Clock::Seconds(n) => i64::from(n) * CLAIM_LIFETIME_SECONDS / DAY,
            Clock::Hours(n) => i64::from(n % 48 + 1) * hour,
            Clock::Days(n) => i64::from(n % 9 + 1) * day,
            Clock::Near(boundary, off) => match self.boundary(x, boundary) {
                // The clock only goes forward.
                Some(at) => (at + i64::from(off) - self.model.now).max(0),
                None => hour,
            },
        }
    }

    fn boundary(&self, x: usize, boundary: Boundary) -> Option<i64> {
        let a = &self.model.allowances[x];
        let now = self.model.now;
        let ahead = |at: i64| (at >= now).then_some(at);
        match boundary {
            Boundary::PeriodEnd => {
                let next = i64::try_from(a.period_at(now)).unwrap() + 1;
                Some(a.anchor + next * a.length)
            }
            Boundary::ClaimExpiry => a.claims.last().map(|c| c.expires_at).and_then(ahead),
            Boundary::ChangeDue => a.queued.map(|q| q.applies_at).and_then(ahead),
            Boundary::ResignationDue => a.leave_at.and_then(ahead),
            Boundary::UndoEnd => a
                .undo
                .map(|u| u.taken_at + UNDO_WINDOW_SECONDS)
                .and_then(ahead),
            Boundary::PauseEnd => ahead(self.model.paused_until),
            Boundary::CooldownEnd => ahead(self.model.cooldown_end),
            Boundary::CloseDue => a
                .claims
                .iter()
                .filter(|c| !c.closed)
                .filter_map(|c| c.released_at)
                .map(|at| at + CLOSE_DELAY_SECONDS)
                .filter(|at| *at >= now)
                .min(),
        }
    }

    /// The claim's route number and destination; a claim that was never made gets the first route.
    fn claim_route(&self, x: usize, claim: usize) -> (u8, Pubkey) {
        let allowance = &self.model.allowances[x];
        let route = allowance.claims.get(claim).map_or(0, |c| c.route);
        (
            u8::try_from(route).unwrap(),
            allowance.routes[route].destination,
        )
    }

    /// The instruction for `intent` on allowance `x`, signed by `signer`.
    fn instruction(&self, x: usize, intent: Intent, signer: Pubkey) -> Option<Instruction> {
        let p = &self.parties[x];
        let mint = self.world.mint;
        let allowance = &self.model.allowances[x];
        let number = |claim: usize| claim as u64;
        let route_of = |claim: usize| {
            let (route, _) = self.claim_route(x, claim);
            route_address(p.f.allowance, route)
        };
        let ix = match intent {
            Intent::Advance(_) | Intent::DirectTransfer(_) => return None,
            Intent::Fund(amount) => fund_ix(fund_accounts(&p.f, signer, ata(signer, mint)), amount),
            Intent::AddRoute(route) => {
                let next = u8::try_from(allowance.routes.len()).unwrap();
                let mut accounts = add_route_accounts(&p.f, next, route.destination);
                accounts.sender = signer;
                add_route_ix(accounts, route_args(route))
            }
            Intent::FundRent(lamports) => {
                system_instruction::transfer(&signer, &p.f.reserve, lamports)
            }
            Intent::Request {
                route,
                amount,
                number,
                biller,
            } => {
                let destination = allowance
                    .routes
                    .get(route)
                    .map_or(p.f.vault, |r| r.destination);
                let route = u8::try_from(route).unwrap();
                let accounts = request_accounts_to(p, signer, route, destination, number);
                request_ix(accounts, number, amount, biller)
            }
            Intent::Approve { claim, wrong } => self.approve_instruction(x, claim, wrong, signer),
            Intent::Reject(claim) => {
                let mut accounts = reject_accounts(p, number(claim));
                accounts.guardian = signer;
                reject_ix(accounts)
            }
            Intent::Cancel(claim) => cancel_ix(cancel_accounts(p, signer, number(claim))),
            Intent::Expire(claim) => expire_ix(expire_accounts(p, number(claim))),
            Intent::Capture { claim, amount } => {
                let (route, destination) = self.claim_route(x, claim);
                let mut accounts = capture_accounts_on(p, number(claim), route, destination);
                accounts.attester = signer;
                capture_ix(accounts, amount)
            }
            Intent::Confirm(claim) => {
                let mut accounts = confirm_accounts_on(p, number(claim), route_of(claim));
                accounts.attester = signer;
                confirm_ix(accounts, receipt_of(claim))
            }
            Intent::Fail(claim) => {
                let mut accounts = fail_accounts_on(p, number(claim), route_of(claim));
                accounts.attester = signer;
                fail_ix(accounts, 3)
            }
            Intent::Refund(claim) => {
                let mut accounts = refund_accounts_on(p, number(claim), route_of(claim));
                accounts.attester = signer;
                accounts.source = ata(signer, mint);
                refund_ix(accounts)
            }
            Intent::Close(claim) => close_ix(close_accounts_on(p, number(claim), route_of(claim))),
            Intent::Withdraw(amount) => {
                let mut accounts = withdraw_accounts(&p.f);
                accounts.sender = signer;
                accounts.withdrawal_wallet = allowance.withdrawal_wallet;
                accounts.destination = ata(allowance.withdrawal_wallet, mint);
                withdraw_ix(accounts, amount)
            }
            Intent::WithdrawRent(amount) => {
                let mut accounts = withdraw_rent_accounts(&p.f);
                accounts.sender = signer;
                withdraw_rent_ix(accounts, amount)
            }
            Intent::Tighten(args) => {
                let mut accounts = tighten_accounts(p);
                accounts.sender = signer;
                tighten_ix(accounts, args)
            }
            Intent::DisableRoute(route) => {
                let mut accounts = disable_accounts(p, u8::try_from(route).unwrap());
                accounts.sender = signer;
                disable_ix(accounts)
            }
            Intent::QueueLimits(change) => queue_limits_ix(self.queue_by(x, signer), change),
            Intent::QueueGuardian(guardian) => {
                queue_guardian_ix(self.queue_by(x, signer), guardian)
            }
            Intent::QueueWallet(wallet) => queue_wallet_ix(self.queue_by(x, signer), wallet),
            Intent::QueueRoute(route) => {
                let mut accounts = queue_route_accounts(p, route.destination);
                accounts.sender = signer;
                queue_route_ix(accounts, route_args(route))
            }
            Intent::Apply(kind) => self.apply_instruction(x, kind),
            Intent::CancelChange => cancel_change_ix(cancel_change_accounts(p, signer)),
            Intent::Undo => undo_ix(undo_accounts(p, signer)),
            Intent::Resign => resign_ix(resign_accounts(p, signer)),
            Intent::CancelResignation => cancel_resignation_ix(resign_accounts(p, signer)),
            Intent::FinishResignation => finish_resignation_ix(p),
            Intent::SetPause(seconds) => set_pause_ix(pause_accounts(signer), seconds),
            Intent::LiftPause => lift_pause_ix(pause_accounts(signer)),
        };
        Some(ix)
    }

    /// The accounts of the claim with the terms as the guardian would sign them, one of them off.
    fn approve_instruction(
        &self,
        x: usize,
        claim: usize,
        wrong: Option<Term>,
        signer: Pubkey,
    ) -> Instruction {
        let p = &self.parties[x];
        let (route, destination) = self.claim_route(x, claim);
        let mut accounts = approve_accounts_on(p, claim as u64, route, destination);
        accounts.guardian = signer;
        let found = self.model.allowances[x].claims.get(claim);
        let mut amount = found.map_or(1, |c| c.amount);
        let mut biller = found.map_or([0; 32], |c| c.biller);
        let mut signed_route = route;
        match wrong {
            Some(Term::Amount) => amount += 1,
            // Another route of the same allowance.
            Some(Term::Route) => signed_route = u8::from(route == 0),
            Some(Term::Biller) => biller[31] ^= 1,
            None => {}
        }
        let signed_route = route_address(p.f.allowance, signed_route);
        approve_ix(accounts, amount, signed_route, biller)
    }

    fn queue_by(&self, x: usize, signer: Pubkey) -> allowance_vault::accounts::QueueChange {
        let mut accounts = queue_accounts(&self.parties[x]);
        accounts.sender = signer;
        accounts
    }

    /// The apply instruction of `kind`, whatever is queued.
    fn apply_instruction(&self, x: usize, kind: ChangeKind) -> Instruction {
        let p = &self.parties[x];
        let allowance = &self.model.allowances[x];
        match kind {
            ChangeKind::Limits => apply_limits_ix(apply_accounts(p)),
            ChangeKind::Guardian => apply_guardian_ix(apply_accounts(p)),
            ChangeKind::WithdrawalWallet => apply_wallet_ix(apply_accounts(p)),
            ChangeKind::Route => {
                let destination = match allowance.queued.map(|q| q.change) {
                    Some(Change::Route { destination, .. }) => destination,
                    _ => self.world.destination_of(p, WALLET),
                };
                let next = u8::try_from(allowance.routes.len()).unwrap();
                apply_route_ix(allowance_vault::accounts::ApplyRoute {
                    allowance: p.f.allowance,
                    sender: p.f.sender.pubkey(),
                    pending_change: change_address(p.f.allowance),
                    destination,
                    route: route_address(p.f.allowance, next),
                    system_program: anchor_lang::solana_program::system_program::ID,
                    event_authority: event_authority(),
                    program: program_id(),
                })
            }
        }
    }
}

fn route_args(route: NewRoute) -> allowance_vault::AddRouteArgs {
    allowance_vault::AddRouteArgs {
        kind: route.kind,
        attester: route.attester,
    }
}

fn small(n: u16) -> u64 {
    u64::from(n % 200 + 1) * USDC + u64::from(n % 7)
}

fn limit(current: u64, pick: Limit) -> u64 {
    let step = |n: u16| u64::from(n % 300 + 1) * USDC;
    match pick {
        Limit::Lower(n) => current.saturating_sub(step(n)),
        Limit::Same => current,
        Limit::Higher(n) => current + step(n),
        Limit::Zero => 0,
    }
}

fn route_index(allowance: &ModelAllowance, pick: RoutePick) -> usize {
    let routes = allowance.routes.len();
    match pick {
        RoutePick::Any(i) => usize::from(i) % routes,
        RoutePick::Newest => routes - 1,
    }
}

fn claim_index(allowance: &ModelAllowance, pick: ClaimPick) -> usize {
    let made = allowance.claims.len();
    match pick {
        ClaimPick::Current => allowance.pending.unwrap_or(made.saturating_sub(1)),
        ClaimPick::Any(i) => usize::from(i) % made.max(1),
    }
}

fn signing_keys<'a>(parties: &'a [Party; 2], cast: &'a Cast) -> Vec<&'a Keypair> {
    let mut keys = Vec::new();
    for p in parties {
        keys.extend([
            &p.f.sender,
            &p.spender,
            &p.guardian,
            &p.attester,
            &p.other_attester,
        ]);
    }
    keys.extend([&cast.spare, &cast.stranger, &cast.pause_authority]);
    keys
}

fn ensure_ata(world: &mut World, owner: Pubkey) -> Pubkey {
    let address = ata(owner, world.mint);
    if world.svm.get_account(&address).is_none() {
        world.create_ata(owner, world.mint);
    }
    address
}

fn initial_model(
    world: &World,
    parties: &[Party; 2],
    cast: &Cast,
    token_accounts: &[Pubkey],
) -> Model {
    let rents = Rents {
        claim: claim_rent(world),
        route: route_rent(world),
        change: change_rent(world),
        empty: world.svm.minimum_balance_for_rent_exemption(0),
    };
    let lamports = signing_keys(parties, cast)
        .iter()
        .map(|key| (key.pubkey(), world.lamports(key.pubkey())))
        .collect();
    let balances: HashMap<Pubkey, u64> = token_accounts
        .iter()
        .map(|&account| (account, world.token_balance(account)))
        .collect();
    Model {
        now: NOW,
        paused_until: 0,
        cooldown_end: 0,
        pause_authority: cast.pause_authority.pubkey(),
        mint: world.mint,
        rents,
        allowances: [
            initial_allowance(world, &parties[0]),
            initial_allowance(world, &parties[1]),
        ],
        balances,
        lamports,
    }
}

/// What `World::party` sets up, written from its arguments.
fn initial_allowance(world: &World, p: &Party) -> ModelAllowance {
    let args = &p.f.args;
    let route = |kind, destination, attester: Option<Pubkey>| ModelRoute {
        kind,
        destination,
        attester,
        active: true,
    };
    let (attester, other) = (p.attester.pubkey(), p.other_attester.pubkey());
    ModelAllowance {
        sender: p.f.sender.pubkey(),
        spender: args.spender,
        guardian: args.guardian,
        leave_at: None,
        withdrawal_wallet: p.f.wallet,
        cap: args.cap,
        threshold: args.threshold,
        paused: false,
        version: 1,
        anchor: args.period_anchor,
        length: args.period_length,
        period: 0,
        used: HashMap::new(),
        tracked: FUNDED,
        ever_funded: true,
        reserve: args.rent_lamports,
        routes: vec![
            route(
                RouteKind::AdBankWire,
                ata(attester, p.f.mint),
                Some(attester),
            ),
            route(RouteKind::Wallet, world.destination_of(p, WALLET), None),
            route(RouteKind::Rda, ata(other, p.f.mint), Some(other)),
        ],
        claims: Vec::new(),
        pending: None,
        queued: None,
        undo: None,
        vault: p.f.vault,
        own: [
            p.f.allowance,
            p.f.vault,
            p.f.reserve,
            change_address(p.f.allowance),
        ],
        own_payees: [
            p.f.vault,
            ata(p.f.allowance, p.f.mint),
            ata(p.f.reserve, p.f.mint),
            ata(change_address(p.f.allowance), p.f.mint),
        ],
    }
}
