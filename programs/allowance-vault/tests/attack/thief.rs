//! One role of the first allowance holds a stolen key and plays anything with it, while the other
//! roles stay honest. After every step, what the thief got is held against what ADR 0016 says that
//! key may cost at most. The model and the invariants run as well.

use allowance_vault::{
    Allowance, ChangeKind, ClaimState, RouteKind, LONG_DELAY_SECONDS, SHORT_DELAY_SECONDS,
};
use anchor_lang::prelude::Pubkey;
use proptest::{prelude::*, strategy::Union};
use solana_signer::Signer;

use super::{
    action::*,
    generate,
    harness::INITIAL_ROUTES,
    runner::{Actor, Counts, Play},
};
use crate::support::*;

/// The routes the family added before the key was stolen, so that every run can pay on later ones.
const ADDED_PARTNER: u8 = INITIAL_ROUTES as u8;
const ADDED_WALLET: u8 = ADDED_PARTNER + 1;
const ROUTES: u8 = ADDED_WALLET + 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stolen {
    Sender,
    Spender,
    Guardian,
    Attester,
}

/// What the honest holders of the other keys do.
#[derive(Clone, Debug)]
pub enum Honest {
    Request {
        route: u8,
        amount: Amount,
        as_sender: bool,
    },
    /// The guardian approves a family claim and rejects one the thief made.
    Guard,
    Capture,
    Confirm,
    Refund,
    Fund(Amount),
    Tighten {
        cap: Limit,
        pause: bool,
    },
    Cancel,
    Expire,
    Close,
    Apply,
    FinishResignation,
}

#[derive(Clone, Debug)]
pub enum Turn {
    /// Actions signed with the stolen key: the allowance, the action and a swapped account.
    Thief(Vec<(usize, Act, Option<u8>)>),
    Honest(Honest),
    Wait(Clock),
}

fn honest() -> impl Strategy<Value = Honest> {
    let request =
        (0..ROUTES, generate::amount(), any::<bool>()).prop_map(|(route, amount, as_sender)| {
            Honest::Request {
                route,
                amount,
                as_sender,
            }
        });
    let tighten = (generate::limit(), proptest::bool::weighted(0.1))
        .prop_map(|(cap, pause)| Honest::Tighten { cap, pause });
    Union::new_weighted(vec![
        (10, request.boxed()),
        (7, Just(Honest::Guard).boxed()),
        (6, Just(Honest::Capture).boxed()),
        (2, Just(Honest::Confirm).boxed()),
        (2, Just(Honest::Refund).boxed()),
        (2, generate::amount().prop_map(Honest::Fund).boxed()),
        (1, tighten.boxed()),
        (1, Just(Honest::Cancel).boxed()),
        (2, Just(Honest::Expire).boxed()),
        (2, Just(Honest::Close).boxed()),
        (1, Just(Honest::Apply).boxed()),
        (1, Just(Honest::FinishResignation).boxed()),
    ])
}

/// Actions a key can sign, or send as anyone can.
fn signed() -> impl Strategy<Value = Act> {
    generate::act().prop_filter("needs a transaction", |act| {
        !matches!(act, Act::Advance(_) | Act::DirectTransfer(_))
    })
}

/// The patient attack of a stolen sender key: replace the guardian, move the withdrawal wallet,
/// wait out both delays and withdraw.
fn takeover() -> impl Strategy<Value = Vec<Turn>> {
    (-1..=1i8).prop_map(|off| {
        let mine = |act| Turn::Thief(vec![(0, act, None)]);
        let wait = || Turn::Wait(Clock::Near(Boundary::ChangeDue, off.max(0)));
        vec![
            mine(Act::CancelChange { by_guardian: false }),
            mine(Act::QueueGuardian(Some(Candidate::Stranger))),
            wait(),
            mine(Act::Apply(None)),
            mine(Act::QueueWallet(WalletPick::Stranger)),
            wait(),
            mine(Act::Apply(None)),
            mine(Act::Withdraw(Amount::Vault)),
        ]
    })
}

/// The situation in which this key is worth the most: the family asks, then the thief acts.
/// Random turns alone rarely line these up.
fn moment(stolen: Stolen) -> BoxedStrategy<Vec<Turn>> {
    let wallet = prop_oneof![Just(WALLET), Just(ADDED_WALLET)];
    let partner = prop_oneof![Just(PARTNER), Just(ADDED_PARTNER)];
    (wallet, partner)
        .prop_flat_map(move |(wallet, partner)| moment_on(stolen, wallet, partner))
        .boxed()
}

fn moment_on(stolen: Stolen, wallet: u8, partner: u8) -> BoxedStrategy<Vec<Turn>> {
    let current = ClaimPick::Current;
    let mine = |act| Turn::Thief(vec![(0, act, None)]);
    let asks = |route, amount| {
        Turn::Honest(Honest::Request {
            route,
            amount,
            as_sender: stolen == Stolen::Spender,
        })
    };
    let first = |turns: Vec<Turn>| {
        let mut all = vec![Turn::Honest(Honest::Cancel)];
        all.extend(turns);
        Just(all).boxed()
    };
    let choices = match stolen {
        // Freezing is open to the key at once; the takeover needs both long delays.
        Stolen::Sender => vec![
            takeover().boxed(),
            Just(vec![mine(Act::Tighten {
                cap: Some(Limit::Lower(5)),
                threshold: None,
                pause: false,
                revoke: false,
            })])
            .boxed(),
        ],
        Stolen::Spender => vec![first(vec![
            mine(Act::Request {
                route: RoutePick::Any(wallet),
                amount: Amount::Threshold,
                as_sender: false,
                number_off: 0,
                biller: wallet,
            }),
            Turn::Honest(Honest::Guard),
        ])],
        Stolen::Guardian => vec![
            first(vec![
                asks(wallet, Amount::AboveThreshold),
                mine(Act::Approve {
                    claim: current,
                    wrong: None,
                }),
            ]),
            first(vec![
                asks(partner, Amount::AboveThreshold),
                mine(Act::Reject(current)),
            ]),
            Just(vec![
                Turn::Honest(Honest::Tighten {
                    cap: Limit::Lower(10),
                    pause: true,
                }),
                mine(Act::Undo),
                mine(Act::Undo),
            ])
            .boxed(),
        ],
        Stolen::Attester => [
            Act::Confirm(current),
            Act::Fail(current),
            Act::Refund(current),
        ]
        .into_iter()
        .map(|answer| {
            first(vec![
                asks(partner, Amount::Threshold),
                mine(Act::Capture {
                    claim: current,
                    off: 0,
                }),
                mine(answer),
            ])
        })
        .collect(),
    };
    Union::new(choices).boxed()
}

fn turns(stolen: Stolen) -> impl Strategy<Value = Vec<Turn>> {
    let target = prop_oneof![9 => Just(0usize), 1 => Just(1usize)];
    let single = (
        target,
        signed(),
        proptest::option::weighted(0.06, any::<u8>()),
    )
        .prop_map(|one| vec![Turn::Thief(vec![one])]);
    let flow = prop_oneof![
        generate::payment(),
        generate::change(),
        generate::resignation()
    ]
    .prop_map(|acts| {
        let mine = acts
            .into_iter()
            .filter(|act| !matches!(act, Act::Advance(_)))
            .map(|act| (0, act, None))
            .collect();
        vec![Turn::Thief(mine)]
    });
    let choices = vec![
        (4, moment(stolen)),
        (30, single.boxed()),
        (30, honest().prop_map(|h| vec![Turn::Honest(h)]).boxed()),
        (
            12,
            generate::clock().prop_map(|c| vec![Turn::Wait(c)]).boxed(),
        ),
        (6, flow.boxed()),
    ];
    proptest::collection::vec(Union::new_weighted(choices), 30..90)
        .prop_map(|chunks| chunks.concat())
}

/// The whole strategy for one stolen role.
pub fn sequence(stolen: Stolen) -> impl Fn() -> BoxedStrategy<Vec<Turn>> {
    move || turns(stolen).boxed()
}

/// One sequence with a stolen key.
struct Theft {
    play: Play,
    stolen: Stolen,
    /// The thief's signing key.
    key: Pubkey,
    /// The token accounts the thief can spend from, and what they held at the start.
    loot: [Pubkey; 2],
    start: u64,
    /// A guardian change has applied: the honest guardian stopped watching at least once.
    guardian_removed: bool,
    /// When the key was stolen.
    stolen_at: i64,
}

impl Theft {
    fn new(stolen: Stolen) -> Self {
        let mut play = Play::new();
        add_routes(&mut play);
        let p = &play.h.parties[0];
        let key = match stolen {
            Stolen::Sender => p.f.sender.pubkey(),
            Stolen::Spender => p.spender.pubkey(),
            Stolen::Guardian => p.guardian.pubkey(),
            Stolen::Attester => p.attester.pubkey(),
        };
        let mint = play.h.world.mint;
        let loot = [ata(key, mint), ata(play.h.cast.stranger.pubkey(), mint)];
        let start = loot.iter().map(|&a| play.h.model.balance(a)).sum();
        let stolen_at = play.h.model.now;
        Self {
            play,
            stolen,
            key,
            loot,
            start,
            guardian_removed: false,
            stolen_at,
        }
    }

    fn holdings(&self) -> u64 {
        self.loot
            .iter()
            .map(|&a| self.play.h.model.balance(a))
            .sum()
    }

    fn key_index(&self) -> u8 {
        let keys = self.play.h.keys();
        let index = keys.iter().position(|k| k.pubkey() == self.key);
        u8::try_from(index.unwrap()).unwrap()
    }

    fn thief(&mut self, target: usize, act: Act, foreign: Option<u8>, counts: &mut Counts) {
        let step = Step {
            act,
            target,
            who: Who::Key(self.key_index()),
            swap: foreign.map(AccountSwap::Foreign),
        };
        let before = rules_of(&self.play.seen.allowances[0]);
        let (resolved, accepted) = self.play.step(&step, Actor::Thief, counts);
        if accepted && self.stolen != Stolen::Sender {
            self.rules_were_not_loosened(&before, resolved.intent);
        }
        if self.stolen == Stolen::Sender {
            self.guardian_cancels(counts);
        }
    }

    /// The honest guardian of a stolen sender watches, and drops whatever they are allowed to.
    fn guardian_cancels(&mut self, counts: &mut Counts) {
        let allowance = &self.play.h.model.allowances[0];
        let queued = allowance.queued.map(|q| q.change.kind());
        let honest = self.play.h.parties[0].guardian.pubkey();
        let watching = allowance.current_guardian(self.play.h.model.now) == Some(honest);
        if watching && queued.is_some_and(|kind| kind != ChangeKind::Guardian) {
            let step = Step::rightful(0, Act::CancelChange { by_guardian: true });
            let (_, accepted) = self.play.step(&step, Actor::Family, counts);
            assert!(accepted, "the guardian could not cancel a queued loosening");
        }
    }

    /// The act an honest role performs, unless that role's key is the stolen one.
    fn honest_act(&self, honest: &Honest) -> Option<Act> {
        use Stolen::*;
        let current = ClaimPick::Current;
        let unless = |role: Stolen, act: Act| (self.stolen != role).then_some(act);
        match *honest {
            Honest::Request {
                route,
                amount,
                as_sender,
            } => unless(
                if as_sender { Sender } else { Spender },
                Act::Request {
                    route: RoutePick::Any(route),
                    amount,
                    as_sender,
                    number_off: 0,
                    biller: route,
                },
            ),
            Honest::Guard => unless(Guardian, self.guard()),
            // The stolen attester key is the first partner's; the second stays honest.
            Honest::Capture => self.honest_partner(Act::Capture {
                claim: current,
                off: 0,
            }),
            Honest::Confirm => self.honest_partner(Act::Confirm(current)),
            Honest::Refund => self.honest_partner(Act::Refund(current)),
            Honest::Fund(amount) => unless(Sender, Act::Fund(amount)),
            Honest::Tighten { cap, pause } => unless(
                Sender,
                Act::Tighten {
                    cap: Some(cap),
                    threshold: None,
                    pause,
                    revoke: false,
                },
            ),
            Honest::Cancel => unless(Sender, Act::Cancel(current)),
            Honest::Expire => Some(Act::Expire(current)),
            Honest::Close => Some(Act::Close(current)),
            Honest::Apply => Some(Act::Apply(None)),
            Honest::FinishResignation => Some(Act::FinishResignation),
        }
    }

    /// The claim the honest partner and guardian would look at.
    fn latest_claim(&self) -> Option<(usize, Pubkey)> {
        // The route's number, and the claim's address.
        let allowance = &self.play.h.model.allowances[0];
        let number = allowance
            .pending
            .or(allowance.claims.len().checked_sub(1))?;
        let address = claim_address(self.play.h.parties[0].f.allowance, number as u64);
        Some((allowance.claims[number].route, address))
    }

    /// An honest partner signs only with its own key. On a wallet route the step would be signed
    /// with the first partner's key.
    fn honest_partner(&self, act: Act) -> Option<Act> {
        let (route, _) = self.latest_claim()?;
        let attester = self.play.h.model.allowances[0].routes[route].attester;
        let stolen = attester.is_none_or(|attester| attester == self.key);
        (self.stolen != Stolen::Attester || !stolen).then_some(act)
    }

    fn guard(&self) -> Act {
        let claim = ClaimPick::Current;
        let theirs = self
            .latest_claim()
            .and_then(|(_, address)| self.play.history.claims.get(&address))
            .is_some_and(|record| record.requester == self.key);
        if theirs {
            Act::Reject(claim)
        } else {
            Act::Approve { claim, wrong: None }
        }
    }

    fn honest(&mut self, honest: &Honest, counts: &mut Counts) {
        if let Some(act) = self.honest_act(honest) {
            self.play
                .step(&Step::rightful(0, act), Actor::Family, counts);
        }
    }

    fn wait(&mut self, clock: Clock, counts: &mut Counts) {
        let step = Step::rightful(0, Act::Advance(clock));
        self.play.step(&step, Actor::Family, counts);
    }

    /// An accepted step of a stolen spender, guardian or attester key never loosens a rule.
    fn rules_were_not_loosened(&self, before: &Rules, intent: Intent) {
        let after = rules_of(&self.play.seen.allowances[0]);
        assert_eq!(
            (before.spender, before.withdrawal_wallet, before.routes),
            (after.spender, after.withdrawal_wallet, after.routes),
            "{intent:?} changed who may claim or where money can go"
        );
        // A resignation is the one way to change the guardian with this key.
        assert!(
            after.guardian == before.guardian || after.guardian.is_none(),
            "{intent:?} put in another guardian"
        );
        if self.stolen != Stolen::Guardian {
            assert_eq!(before, &after, "{intent:?} changed the rules");
        }
    }

    /// What the stolen key has cost so far.
    fn check_bound(&mut self) {
        let h = &self.play.h;
        let gained = self.holdings().saturating_sub(self.start);
        let rules = rules_of(&self.play.seen.allowances[0]);
        let p = &h.parties[0];
        let honest = Some(p.guardian.pubkey());
        self.guardian_removed |= self.stolen == Stolen::Sender && rules.guardian != honest;
        // Undo and resume only ever go back to what the sender had set.
        if self.stolen != Stolen::Sender {
            assert!(rules.cap <= CAP && rules.threshold <= THRESHOLD);
            assert_eq!(rules.withdrawal_wallet, p.f.wallet);
            assert_eq!(rules.routes, ROUTES);
        }
        match self.stolen {
            Stolen::Sender => self.check_sender_bound(gained, &rules),
            Stolen::Spender => {
                assert_eq!(gained, 0, "a stolen spender key got USDC");
                self.thief_claims_fit_the_rules();
            }
            Stolen::Guardian => assert_eq!(gained, 0, "a stolen guardian key got USDC"),
            Stolen::Attester => {
                // What it captured and did not give back.
                let kept: u64 = self
                    .play
                    .history
                    .claims
                    .values()
                    .filter(|c| c.paid && c.destination == self.loot[0])
                    .filter(|c| c.state != ClaimState::Refunded)
                    .map(|c| c.amount)
                    .sum();
                assert!(
                    gained <= kept,
                    "a stolen attester key got {gained}, its approved claims left it {kept}"
                );
            }
        }
    }

    /// Up to the cap through the registered routes, and nothing above the threshold, since the
    /// honest guardian approves none of the thief's claims.
    fn thief_claims_fit_the_rules(&self) {
        let claims = &self.play.history.claims;
        let theirs = || {
            claims
                .values()
                .filter(|c| c.allowance == 0 && c.requester == self.key)
        };
        for claim in theirs().filter(|c| c.paid) {
            assert!(claim.amount <= THRESHOLD, "paid above the threshold");
        }
        for claim in theirs() {
            let paid: u64 = theirs()
                .filter(|c| c.period == claim.period && c.paid && c.state != ClaimState::Refunded)
                .map(|c| c.amount)
                .sum();
            assert!(paid <= CAP, "more than the cap in one period");
        }
    }

    /// Nothing looser than before until the honest guardian has been removed, which can only
    /// happen after the long delay. The thief's own wallet needs a second long delay, and
    /// their own route a short one.
    fn check_sender_bound(&self, gained: u64, rules: &Rules) {
        let p = &self.play.h.parties[0];
        let since = self.play.h.model.now - self.stolen_at;
        if !self.guardian_removed {
            assert!(rules.cap <= CAP && rules.threshold <= THRESHOLD);
            assert_eq!(rules.withdrawal_wallet, p.f.wallet);
            assert_eq!(rules.routes, ROUTES);
        } else {
            assert!(since >= LONG_DELAY_SECONDS, "the guardian went early");
        }
        if rules.withdrawal_wallet != p.f.wallet {
            assert!(since >= 2 * LONG_DELAY_SECONDS, "the wallet moved early");
        }
        if gained > 0 {
            assert!(
                since >= LONG_DELAY_SECONDS + SHORT_DELAY_SECONDS,
                "a stolen sender key got USDC after {since} seconds"
            );
        }
    }

    /// The second allowance never pays out: none of its keys is stolen or in use.
    fn other_allowance_is_whole(&self) {
        let other = &self.play.h.model.allowances[1];
        assert!(self.play.h.model.balance(other.vault) >= FUNDED);
    }

    /// A stolen guardian key cannot keep itself in place: the sender's replacement applies.
    fn sender_can_still_replace_the_guardian(&mut self, counts: &mut Counts) {
        let spare = self.play.h.cast.spare.pubkey();
        if self.play.h.model.allowances[0].guardian == Some(spare) {
            return;
        }
        let right = |act| Step::rightful(0, act);
        if self.play.h.model.allowances[0].queued.is_some() {
            let cancel = right(Act::CancelChange { by_guardian: false });
            assert!(self.play.step(&cancel, Actor::Family, counts).1);
        }
        // The thief may have made the spare key the spender's or left no guardian at all.
        let queue = right(Act::QueueGuardian(Some(Candidate::Spare)));
        let (_, queued) = self.play.step(&queue, Actor::Family, counts);
        assert!(queued, "queue the replacement");
        self.thief(0, Act::CancelChange { by_guardian: true }, None, counts);
        assert!(
            self.play.h.model.allowances[0].queued.is_some(),
            "the guardian cancelled their own replacement"
        );
        self.wait(Clock::Near(Boundary::ChangeDue, 0), counts);
        let apply = right(Act::Apply(None));
        assert!(self.play.step(&apply, Actor::Family, counts).1);
        assert_eq!(self.play.h.model.allowances[0].guardian, Some(spare));
    }
}

/// The sender queues each route, waits and applies it, as any family would.
fn add_routes(play: &mut Play) {
    let p = &play.h.parties[0];
    let mint = play.h.world.mint;
    let attester = p.attester.pubkey();
    let routes = [
        NewRoute {
            kind: RouteKind::Mtss,
            destination: ata(attester, mint),
            attester: Some(attester),
        },
        NewRoute {
            kind: RouteKind::Wallet,
            destination: play.h.world.destination_of(p, WALLET),
            attester: None,
        },
    ];
    for route in routes {
        play.by_sender(0, Intent::QueueRoute(route));
        play.by_sender(0, Intent::Advance(SHORT_DELAY_SECONDS));
        play.by_sender(0, Intent::Apply(ChangeKind::Route));
    }
}

/// The fields of an allowance that say who can move money and how much.
#[derive(Debug, PartialEq, Eq)]
struct Rules {
    spender: Option<Pubkey>,
    guardian: Option<Pubkey>,
    withdrawal_wallet: Pubkey,
    cap: u64,
    threshold: u64,
    routes: u8,
}

fn rules_of(allowance: &Allowance) -> Rules {
    Rules {
        spender: allowance.spender,
        guardian: allowance.guardian,
        withdrawal_wallet: allowance.withdrawal_wallet,
        cap: allowance.cap,
        threshold: allowance.threshold,
        routes: allowance.next_route,
    }
}

/// Plays one sequence and checks the bound after every turn. Returns what the thief got.
pub fn play(stolen: Stolen, turns: &[Turn], counts: &mut Counts) -> u64 {
    let mut theft = Theft::new(stolen);
    for turn in turns {
        match turn {
            Turn::Thief(acts) => {
                for (target, act, foreign) in acts {
                    theft.thief(*target, act.clone(), *foreign, counts);
                    theft.check_bound();
                }
            }
            Turn::Honest(honest) => theft.honest(honest, counts),
            Turn::Wait(clock) => theft.wait(*clock, counts),
        }
        theft.check_bound();
        theft.other_allowance_is_whole();
    }
    let gained = theft.holdings().saturating_sub(theft.start);
    if stolen == Stolen::Guardian {
        theft.sender_can_still_replace_the_guardian(counts);
    }
    theft.play.senders_get_everything_back();
    gained
}
