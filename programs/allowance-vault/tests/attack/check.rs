//! What is checked after every step: the chain against the model, and the invariants from the chain
//! alone.

use std::collections::HashMap;

use allowance_vault::{Allowance, Claim, ClaimState, Config, PendingChange, Route, MAX_ROUTES};
use anchor_lang::{prelude::Pubkey, AccountDeserialize};

use super::{
    action::Intent,
    harness::{Harness, Resolved},
};
use crate::support::*;

type Raw = Option<(u64, Pubkey, Vec<u8>)>;

/// The chain as it is, read without the model.
pub struct Observed {
    pub allowances: [Allowance; 2],
    /// By claim address, while the account is open.
    pub claims: HashMap<Pubkey, Claim>,
    pub balances: HashMap<Pubkey, u64>,
    /// Every account a step could touch, byte for byte.
    raw: Vec<(Pubkey, Raw)>,
}

impl Observed {
    pub fn of(h: &Harness) -> Self {
        let world = &h.world;
        let allowances = [
            world.allowance(&h.parties[0].f),
            world.allowance(&h.parties[1].f),
        ];
        let mut addresses = vec![config_address()];
        addresses.extend(&h.token_accounts);
        addresses.extend(&h.other_mint_accounts);
        addresses.extend(h.keys().iter().map(|k| solana_signer::Signer::pubkey(*k)));
        let mut claims = HashMap::new();
        for (p, allowance) in h.parties.iter().zip(&allowances) {
            let of = p.f.allowance;
            addresses.extend([of, p.f.reserve, change_address(of)]);
            addresses.extend((0..MAX_ROUTES).map(|n| route_address(of, n)));
            // One past the next number, where a wrong request would write.
            for n in 0..=allowance.next_claim + 1 {
                let address = claim_address(of, n);
                addresses.push(address);
                if let Some(claim) = open::<Claim>(world, address) {
                    claims.insert(address, claim);
                }
            }
        }
        let raw = addresses
            .into_iter()
            .map(|address| {
                let account = world.svm.get_account(&address);
                (address, account.map(|a| (a.lamports, a.owner, a.data)))
            })
            .collect();
        let balances = h
            .token_accounts
            .iter()
            .map(|&a| (a, world.token_balance(a)))
            .collect();
        Self {
            allowances,
            claims,
            balances,
            raw,
        }
    }

    fn balance(&self, account: Pubkey) -> u64 {
        self.balances.get(&account).copied().unwrap_or(0)
    }
}

fn open<T: AccountDeserialize>(world: &World, address: Pubkey) -> Option<T> {
    let account = world.svm.get_account(&address)?;
    (account.owner == program_id()).then(|| T::try_deserialize(&mut &account.data[..]).unwrap())
}

/// What the invariants remember about one claim.
#[derive(Clone, Copy)]
pub struct Record {
    pub allowance: usize,
    pub amount: u64,
    pub period: i64,
    pub state: ClaimState,
    pub needs_guardian: bool,
    pub approved: bool,
    pub requester: Pubkey,
    pub destination: Pubkey,
    pub paid: bool,
}

/// What the invariants need from the steps before.
pub struct History {
    pub claims: HashMap<Pubkey, Record>,
    /// USDC sent straight to each vault and not withdrawn again.
    direct: [u64; 2],
    supply: u64,
}

impl History {
    pub fn new(before: &Observed) -> Self {
        Self {
            claims: HashMap::new(),
            direct: [0; 2],
            supply: before.balances.values().sum(),
        }
    }

    /// Invariants 1 to 8. Panics on the first one broken.
    pub fn check(
        &mut self,
        h: &Harness,
        step: &Resolved,
        accepted: bool,
        before: &Observed,
        after: &Observed,
    ) {
        if !accepted {
            assert_unchanged(before, after);
        }
        self.money_is_accounted_for(h, step, accepted, before, after);
        if accepted {
            self.note_request(h, step, before, after);
            self.note_approval(h, step, before);
            self.note_states(after);
            self.cap_holds(h, step, before);
            self.money_left_by_the_rules(h, step, before, after);
        }
        counters_only_go_up(before, after);
        queued_means_a_change(h, after);
    }

    fn money_is_accounted_for(
        &mut self,
        h: &Harness,
        step: &Resolved,
        accepted: bool,
        before: &Observed,
        after: &Observed,
    ) {
        let x = step.target;
        if let Intent::DirectTransfer(amount) = step.intent {
            self.direct[x] += amount;
            self.supply += amount;
        }
        for (i, p) in h.parties.iter().enumerate() {
            let vault = after.balance(p.f.vault);
            let tracked = after.allowances[i].tracked_funds;
            // Direct transfers leave first; a larger withdrawal cuts tracked funds to the balance.
            let cut = matches!(step.intent, Intent::Withdraw(_)) && accepted && i == x;
            if cut {
                assert_eq!(
                    tracked,
                    before.allowances[i].tracked_funds.min(vault),
                    "invariant 1: tracked funds after a withdrawal"
                );
                self.direct[i] = vault - tracked;
            }
            assert_eq!(
                vault,
                tracked + self.direct[i],
                "invariant 1: vault balance is tracked funds plus direct transfers"
            );
        }
        let total: u64 = after.balances.values().sum();
        assert_eq!(total, self.supply, "invariant 1: all USDC is accounted for");
    }

    fn note_request(&mut self, h: &Harness, step: &Resolved, before: &Observed, after: &Observed) {
        let Intent::Request { number, .. } = step.intent else {
            return;
        };
        let x = step.target;
        let address = claim_address(h.parties[x].f.allowance, number);
        let claim = &after.claims[&address];
        let rules = &before.allowances[x];
        let route = h.world.route(claim.route);
        self.claims.insert(
            address,
            Record {
                allowance: x,
                amount: claim.amount,
                period: (claim.requested_at - rules.period_anchor) / rules.period_length,
                state: claim.state,
                needs_guardian: claim.amount > rules.threshold,
                approved: false,
                requester: claim.requester,
                destination: route.destination,
                paid: false,
            },
        );
    }

    fn note_approval(&mut self, h: &Harness, step: &Resolved, before: &Observed) {
        let Intent::Approve { claim, .. } = step.intent else {
            return;
        };
        let x = step.target;
        let rules = &before.allowances[x];
        let resigned = rules
            .guardian_leave_at
            .is_some_and(|at| h.world.now() >= at);
        assert!(
            !resigned && rules.guardian == Some(step.signer),
            "invariant 4: approved by a key that was not the guardian"
        );
        let address = claim_address(h.parties[x].f.allowance, claim as u64);
        self.claims.get_mut(&address).unwrap().approved = true;
    }

    fn note_states(&mut self, after: &Observed) {
        for (address, claim) in &after.claims {
            if let Some(record) = self.claims.get_mut(address) {
                record.state = claim.state;
            }
        }
    }

    /// Invariant 2: what one period's live claims use fits the cap in force at the newest.
    fn cap_holds(&self, h: &Harness, step: &Resolved, before: &Observed) {
        let Intent::Request { number, .. } = step.intent else {
            return;
        };
        let x = step.target;
        let new = self.claims[&claim_address(h.parties[x].f.allowance, number)];
        let used: u64 = self
            .claims
            .values()
            .filter(|c| c.allowance == x && c.period == new.period && counts(c.state))
            .map(|c| c.amount)
            .sum();
        let cap = before.allowances[x].cap;
        assert!(
            used <= cap,
            "invariant 2: {used} used in period {}, cap {cap}",
            new.period
        );
    }

    /// Invariants 3, 4 and 5: USDC leaves a vault only as one claim's exact amount to its route,
    /// or as a withdrawal to the registered wallet.
    fn money_left_by_the_rules(
        &mut self,
        h: &Harness,
        step: &Resolved,
        before: &Observed,
        after: &Observed,
    ) {
        for (i, p) in h.parties.iter().enumerate() {
            let left = before
                .balance(p.f.vault)
                .saturating_sub(after.balance(p.f.vault));
            if left == 0 {
                continue;
            }
            assert_eq!(i, step.target, "money left the other allowance's vault");
            let rules = &before.allowances[i];
            let destination = match step.intent {
                Intent::Withdraw(amount) => {
                    assert_eq!(left, amount, "invariant 5: another amount withdrawn");
                    assert_eq!(step.signer, rules.sender, "invariant 5: not the sender");
                    ata(rules.withdrawal_wallet, h.world.mint)
                }
                _ => self.pay_once(left),
            };
            assert_eq!(
                after.balance(destination),
                before.balance(destination) + left,
                "invariants 3 and 5: the money went elsewhere"
            );
        }
    }

    /// Books the one claim that was released by this step and returns where it has to pay.
    fn pay_once(&mut self, left: u64) -> Pubkey {
        let mut released = self
            .claims
            .values_mut()
            .filter(|c| c.state == ClaimState::Released && !c.paid);
        let claim = released.next().expect("invariant 3: paid without a claim");
        assert!(
            released.next().is_none(),
            "invariant 3: two claims released at once"
        );
        assert_eq!(claim.amount, left, "invariant 3: not the claim's amount");
        assert!(
            !claim.needs_guardian || claim.approved,
            "invariant 4: paid above the threshold without the guardian"
        );
        claim.paid = true;
        claim.destination
    }
}

/// States in which a claim's amount still counts against its period.
fn counts(state: ClaimState) -> bool {
    use ClaimState::*;
    !matches!(state, Rejected | Cancelled | Expired | Refunded)
}

/// Invariant 8.
fn assert_unchanged(before: &Observed, after: &Observed) {
    assert_eq!(before.raw.len(), after.raw.len());
    for ((address, old), (_, new)) in before.raw.iter().zip(&after.raw) {
        assert!(old == new, "invariant 8: a refused step changed {address}");
    }
}

/// Invariant 6.
fn counters_only_go_up(before: &Observed, after: &Observed) {
    for (old, new) in before.allowances.iter().zip(&after.allowances) {
        assert!(
            new.rules_version >= old.rules_version,
            "invariant 6: the rules version went down"
        );
        assert!(
            new.next_claim >= old.next_claim,
            "invariant 6: the claim counter went down"
        );
    }
}

/// Invariant 7.
fn queued_means_a_change(h: &Harness, after: &Observed) {
    for (p, allowance) in h.parties.iter().zip(&after.allowances) {
        let change = open::<PendingChange>(&h.world, change_address(p.f.allowance));
        assert_eq!(
            allowance.queued,
            change.map(|c| c.change.kind()),
            "invariant 7: `queued` and the change account disagree"
        );
    }
}

/// The whole state the model predicts, compared with the chain.
pub fn assert_matches_model(h: &Harness, seen: &Observed) {
    let model = &h.model;
    assert_eq!(h.world.now(), model.now);
    assert_config(h);
    for (account, balance) in &seen.balances {
        assert_eq!(*balance, model.balance(*account), "balance of {account}");
    }
    for (key, lamports) in &model.lamports {
        assert_eq!(h.world.lamports(*key), *lamports, "SOL of {key}");
    }
    let mut claims_open = 0;
    for (x, p) in h.parties.iter().enumerate() {
        assert_allowance(h, x, &seen.allowances[x]);
        let expected = &model.allowances[x];
        assert_eq!(h.world.lamports(p.f.reserve), expected.reserve, "reserve");
        for (n, claim) in expected.claims.iter().enumerate() {
            let address = claim_address(p.f.allowance, n as u64);
            if claim.closed {
                assert_eq!(h.world.lamports(address), 0, "claim {n} should be closed");
                continue;
            }
            claims_open += 1;
            assert_claim(h, x, n, &seen.claims[&address]);
        }
        for n in 0..expected.routes.len() {
            assert_route(h, x, u8::try_from(n).unwrap());
        }
    }
    assert_eq!(
        seen.claims.len(),
        claims_open,
        "claims the model never made"
    );
}

fn assert_config(h: &Harness) {
    let model = &h.model;
    let found: Config = h.world.read(config_address());
    assert_eq!(
        (
            found.pause_authority,
            found.paused_until,
            found.cooldown_end,
            found.bump
        ),
        (
            model.pause_authority,
            model.paused_until,
            model.cooldown_end,
            bump(&[b"config"])
        ),
        "program pause"
    );
}

fn assert_claim(h: &Harness, x: usize, n: usize, found: &Claim) {
    let allowance = h.parties[x].f.allowance;
    let expected = &h.model.allowances[x].claims[n];
    let number = n as u64;
    let route = route_address(allowance, u8::try_from(expected.route).unwrap());
    let seeds: [&[u8]; 3] = [b"claim", allowance.as_ref(), &number.to_le_bytes()];
    assert_eq!(
        (
            found.allowance,
            found.number,
            found.route,
            found.requester,
            found.amount,
            found.biller_hash,
            found.period_index,
            found.rules_version,
            found.bump,
        ),
        (
            allowance,
            number,
            route,
            expected.requester,
            expected.amount,
            expected.biller,
            expected.period,
            expected.version,
            bump(&seeds),
        ),
        "claim {n}: terms"
    );
    assert_eq!(
        (
            found.state,
            found.requested_at,
            found.expires_at,
            found.released_at,
            found.receipt_hash,
        ),
        (
            expected.state,
            expected.requested_at,
            expected.expires_at,
            expected.released_at,
            expected.receipt,
        ),
        "claim {n}: progress"
    );
    let address = claim_address(allowance, number);
    assert_eq!(
        h.world.lamports(address),
        expected.lamports,
        "claim {n} rent"
    );
}

fn assert_route(h: &Harness, x: usize, n: u8) {
    let allowance = h.parties[x].f.allowance;
    let expected = &h.model.allowances[x].routes[usize::from(n)];
    let address = route_address(allowance, n);
    let found: Route = h.world.route(address);
    assert_eq!(
        (
            found.allowance,
            found.number,
            found.kind,
            found.destination,
            found.attester,
            found.active,
            found.bump,
        ),
        (
            allowance,
            n,
            expected.kind,
            expected.destination,
            expected.attester,
            expected.active,
            bump(&[b"route", allowance.as_ref(), &[n]]),
        ),
        "route {n}"
    );
    assert_eq!(h.world.lamports(address), h.model.rents.route, "route {n}");
}

/// What `create_allowance` records and nothing may change.
fn assert_identity(h: &Harness, x: usize, found: &Allowance) {
    let f = &h.parties[x].f;
    let expected = &h.model.allowances[x];
    assert_eq!(
        (
            found.sender,
            found.id,
            found.mint,
            found.period_anchor,
            found.period_length
        ),
        (
            expected.sender,
            f.args.id,
            h.model.mint,
            expected.anchor,
            expected.length
        ),
        "identity"
    );
    let id = f.args.id.to_le_bytes();
    let of = f.allowance;
    assert_eq!(
        (
            found.bumps.allowance,
            found.bumps.vault,
            found.bumps.rent_reserve
        ),
        (
            bump(&[b"allowance", expected.sender.as_ref(), &id]),
            bump(&[b"vault", of.as_ref()]),
            bump(&[b"rent", of.as_ref()])
        ),
        "bumps"
    );
}

/// The change account: its contents and its SOL, or nothing at all.
fn assert_change(h: &Harness, x: usize) {
    let allowance = h.parties[x].f.allowance;
    let address = change_address(allowance);
    let queued = h.model.allowances[x].queued;
    let lamports = queued.map_or(0, |q| q.lamports);
    assert_eq!(h.world.lamports(address), lamports, "change account SOL");
    let Some(queued) = queued else {
        return;
    };
    let found: PendingChange = h.world.read(address);
    assert_eq!(
        (
            found.allowance,
            found.change,
            found.queued_at,
            found.applies_at,
            found.bump
        ),
        (
            allowance,
            queued.change,
            queued.queued_at,
            queued.applies_at,
            bump(&[b"change", allowance.as_ref()])
        ),
        "queued change"
    );
}

fn assert_allowance(h: &Harness, x: usize, found: &Allowance) {
    let expected = &h.model.allowances[x];
    assert_identity(h, x, found);
    assert_eq!(
        (
            found.spender,
            found.guardian,
            found.guardian_leave_at,
            found.withdrawal_wallet
        ),
        (
            expected.spender,
            expected.guardian,
            expected.leave_at,
            expected.withdrawal_wallet
        ),
        "roles"
    );
    assert_eq!(
        (
            found.cap,
            found.threshold,
            found.paused,
            found.rules_version
        ),
        (
            expected.cap,
            expected.threshold,
            expected.paused,
            expected.version
        ),
        "rules"
    );
    assert_eq!(
        (found.tracked_funds, found.ever_funded),
        (expected.tracked, expected.ever_funded),
        "funds"
    );
    assert_eq!(
        (found.period_index, found.period_used),
        (expected.period, expected.used_in(expected.period)),
        "period"
    );
    assert_eq!(
        (usize::from(found.next_route), found.next_claim),
        (expected.routes.len(), expected.claims.len() as u64),
        "counters"
    );
    let pending = expected
        .pending
        .map(|n| (n as u64, expected.claims[n].amount));
    assert_eq!(
        found.pending_claim.map(|c| (c.number, c.amount)),
        pending,
        "pending claim"
    );
    assert_eq!(
        (found.queued, found.undo),
        (expected.queued.map(|q| q.change.kind()), expected.undo),
        "queued and undo"
    );
    assert_change(h, x);
}
