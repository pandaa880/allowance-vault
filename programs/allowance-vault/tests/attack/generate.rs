//! Random steps. The weights lean towards what keeps a sequence going, so that it gets deep: most
//! steps are signed by the right key, take a valid value and swap no account.

use proptest::{prelude::*, strategy::Union};

use super::action::*;

fn weighted<T: std::fmt::Debug>(choices: Vec<(u32, BoxedStrategy<T>)>) -> Union<BoxedStrategy<T>> {
    Union::new_weighted(choices)
}

fn pick<T: Clone + std::fmt::Debug + 'static>(choices: Vec<(u32, T)>) -> BoxedStrategy<T> {
    weighted(
        choices
            .into_iter()
            .map(|(weight, value)| (weight, Just(value).boxed()))
            .collect(),
    )
    .boxed()
}

pub fn amount() -> impl Strategy<Value = Amount> {
    weighted(vec![
        (10, any::<u16>().prop_map(Amount::Small).boxed()),
        (1, Just(Amount::Zero).boxed()),
        (2, Just(Amount::Threshold).boxed()),
        (4, Just(Amount::AboveThreshold).boxed()),
        (1, Just(Amount::LeftOfCap).boxed()),
        (1, Just(Amount::OverCap).boxed()),
        (1, Just(Amount::Tracked).boxed()),
        (1, Just(Amount::OverTracked).boxed()),
        (1, Just(Amount::Vault).boxed()),
        (1, Just(Amount::OverVault).boxed()),
    ])
}

pub fn limit() -> impl Strategy<Value = Limit> {
    weighted(vec![
        (4, any::<u16>().prop_map(Limit::Lower).boxed()),
        (1, Just(Limit::Same).boxed()),
        (4, any::<u16>().prop_map(Limit::Higher).boxed()),
        (1, Just(Limit::Zero).boxed()),
    ])
}

fn candidate() -> impl Strategy<Value = Candidate> {
    pick(vec![
        (4, Candidate::Spender),
        (4, Candidate::Guardian),
        (1, Candidate::Sender),
        (4, Candidate::Spare),
        (1, Candidate::Stranger),
    ])
}

fn payee() -> impl Strategy<Value = Payee> {
    pick(vec![
        (4, Payee::Partner),
        (4, Payee::Wallet),
        (2, Payee::OtherPartner),
        (2, Payee::Stranger),
        (1, Payee::OwnVault),
    ])
}

pub fn claim() -> impl Strategy<Value = ClaimPick> {
    weighted(vec![
        (6, Just(ClaimPick::Current).boxed()),
        (2, any::<u8>().prop_map(ClaimPick::Any).boxed()),
    ])
}

fn boundary() -> impl Strategy<Value = Boundary> {
    pick(vec![
        (2, Boundary::PeriodEnd),
        (3, Boundary::ClaimExpiry),
        (4, Boundary::ChangeDue),
        (2, Boundary::ResignationDue),
        (1, Boundary::UndoEnd),
        (2, Boundary::PauseEnd),
        (1, Boundary::CooldownEnd),
        (1, Boundary::CloseDue),
    ])
}

pub fn clock() -> impl Strategy<Value = Clock> {
    weighted(vec![
        (3, any::<u16>().prop_map(Clock::Seconds).boxed()),
        (3, any::<u8>().prop_map(Clock::Hours).boxed()),
        (2, any::<u8>().prop_map(Clock::Days).boxed()),
        (
            8,
            (boundary(), -1..=1i8)
                .prop_map(|(b, off)| Clock::Near(b, off))
                .boxed(),
        ),
    ])
}

fn money() -> impl Strategy<Value = Act> {
    weighted(vec![
        (3, amount().prop_map(Act::Fund).boxed()),
        (2, any::<u16>().prop_map(Act::DirectTransfer).boxed()),
        (3, amount().prop_map(Act::Withdraw).boxed()),
        (
            2,
            proptest::option::weighted(0.8, any::<u16>())
                .prop_map(Act::WithdrawRent)
                .boxed(),
        ),
    ])
}

fn claims() -> impl Strategy<Value = Act> {
    let request = (
        0..3u8,
        amount(),
        proptest::bool::weighted(0.3),
        pick(vec![(15, 0u8), (1, 1)]),
    )
        .prop_map(|(route, amount, as_sender, number_off)| Act::Request {
            route,
            amount,
            as_sender,
            number_off,
        });
    let approve = (claim(), pick(vec![(8, 0u8), (1, 1)]))
        .prop_map(|(claim, wrong_term)| Act::Approve { claim, wrong_term });
    let capture = (claim(), pick(vec![(8, 0u8), (1, 1), (1, 2)]))
        .prop_map(|(claim, off)| Act::Capture { claim, off });
    weighted(vec![
        (24, request.boxed()),
        (8, approve.boxed()),
        (3, claim().prop_map(Act::Reject).boxed()),
        (3, claim().prop_map(Act::Cancel).boxed()),
        (3, claim().prop_map(Act::Expire).boxed()),
        (14, capture.boxed()),
        (5, claim().prop_map(Act::Confirm).boxed()),
        (3, claim().prop_map(Act::Fail).boxed()),
        (4, claim().prop_map(Act::Refund).boxed()),
        (6, claim().prop_map(Act::Close).boxed()),
    ])
}

/// Kind, payee and whether the attester is given or left out as the kind needs.
fn new_route() -> impl Strategy<Value = (u8, Payee, bool)> {
    (0..4u8, payee(), proptest::bool::weighted(0.9))
}

fn rules() -> impl Strategy<Value = Act> {
    let tighten = (
        proptest::option::weighted(0.4, limit()),
        proptest::option::weighted(0.4, limit()),
        proptest::bool::weighted(0.1),
        proptest::bool::weighted(0.05),
    )
        .prop_map(|(cap, threshold, pause, revoke)| Act::Tighten {
            cap,
            threshold,
            pause,
            revoke,
        });
    let limits = (
        proptest::option::weighted(0.5, limit()),
        proptest::option::weighted(0.3, limit()),
        proptest::bool::weighted(0.3),
        proptest::option::weighted(0.3, candidate()),
    )
        .prop_map(|(cap, threshold, resume, spender)| Act::QueueLimits {
            cap,
            threshold,
            resume,
            spender,
        });
    let queue_route = new_route().prop_map(|(kind, payee, attester)| Act::QueueRoute {
        kind,
        payee,
        attester,
    });
    let add_route = new_route().prop_map(|(kind, payee, attester)| Act::AddRoute {
        kind,
        payee,
        attester,
    });
    let wallet = pick(vec![
        (3, WalletPick::Original),
        (3, WalletPick::Spare),
        (2, WalletPick::Stranger),
        (1, WalletPick::OwnReserve),
    ]);
    let cancel = any::<bool>().prop_map(|by_guardian| Act::CancelChange { by_guardian });
    weighted(vec![
        (1, add_route.boxed()),
        (6, tighten.boxed()),
        (1, (0..4u8).prop_map(Act::DisableRoute).boxed()),
        (5, limits.boxed()),
        (3, queue_route.boxed()),
        (
            4,
            proptest::option::weighted(0.75, candidate())
                .prop_map(Act::QueueGuardian)
                .boxed(),
        ),
        (3, wallet.prop_map(Act::QueueWallet).boxed()),
        (
            12,
            proptest::option::weighted(0.08, 0..4u8)
                .prop_map(Act::Apply)
                .boxed(),
        ),
        (3, cancel.boxed()),
        (5, Just(Act::Undo).boxed()),
        (3, Just(Act::Resign).boxed()),
        (2, Just(Act::CancelResignation).boxed()),
        (3, Just(Act::FinishResignation).boxed()),
        (2, any::<u32>().prop_map(Act::SetPause).boxed()),
        (2, Just(Act::LiftPause).boxed()),
    ])
}

pub fn act() -> impl Strategy<Value = Act> {
    weighted(vec![
        (11, money().boxed()),
        (48, claims().boxed()),
        (32, rules().boxed()),
        (16, clock().prop_map(Act::Advance).boxed()),
    ])
}

/// Any action by any key.
pub fn step() -> impl Strategy<Value = Step> {
    let who = weighted(vec![
        (12, Just(Who::Right).boxed()),
        (1, any::<u8>().prop_map(Who::Key).boxed()),
    ]);
    (
        act(),
        0..2usize,
        who,
        proptest::option::weighted(0.06, any::<u8>()),
    )
        .prop_map(|(act, target, who, foreign)| Step {
            act,
            target,
            who,
            foreign,
        })
}

/// An attack on a step at the one moment when only the attack can make it fail.
#[derive(Clone, Copy, Debug)]
enum Probe {
    SwappedAccount(u8),
    OtherKey(u8),
}

fn probe() -> impl Strategy<Value = Probe> {
    prop_oneof![
        any::<u8>().prop_map(Probe::SwappedAccount),
        any::<u8>().prop_map(Probe::OtherKey),
    ]
}

/// The acts by the right keys on one target. Where `probes` says so, a step is first tried with an
/// account swapped or by another key.
fn honest(target: usize, acts: Vec<Act>, probes: &[Option<Probe>]) -> Vec<Step> {
    let mut steps = Vec::new();
    for (i, act) in acts.into_iter().enumerate() {
        let step = Step::rightful(target, act);
        let probe = probes.get(i).copied().flatten();
        if let Some(probe) = probe.filter(|_| !matches!(step.act, Act::Advance(_))) {
            let mut attack = step.clone();
            match probe {
                Probe::SwappedAccount(pick) => attack.foreign = Some(pick),
                Probe::OtherKey(key) => attack.who = Who::Key(key),
            }
            steps.push(attack);
        }
        steps.push(step);
    }
    steps
}

/// Something that happens between a claim and its payment, and may kill the claim.
fn interruption() -> impl Strategy<Value = Act> {
    weighted(vec![
        (3, rules().boxed()),
        (
            1,
            (-1..=1i8)
                .prop_map(|off| Act::Advance(Clock::Near(Boundary::ClaimExpiry, off)))
                .boxed(),
        ),
    ])
}

/// A request and everything that can follow it, sometimes with something in between.
pub fn payment() -> impl Strategy<Value = Vec<Act>> {
    let answer = weighted(vec![
        (4, claim().prop_map(Act::Confirm).boxed()),
        (2, claim().prop_map(Act::Fail).boxed()),
        (3, claim().prop_map(Act::Refund).boxed()),
    ]);
    // Before the approval or before the capture.
    let meanwhile = proptest::option::weighted(0.3, (interruption(), 2..4usize));
    (0..3u8, amount(), any::<bool>(), answer, clock(), meanwhile).prop_map(
        |(route, amount, as_sender, answer, wait, meanwhile)| {
            let mut acts = vec![
                Act::Cancel(ClaimPick::Current),
                Act::Request {
                    route,
                    amount,
                    as_sender,
                    number_off: 0,
                },
                Act::Approve {
                    claim: ClaimPick::Current,
                    wrong_term: 0,
                },
                Act::Capture {
                    claim: ClaimPick::Current,
                    off: 0,
                },
                answer,
                Act::Advance(wait),
                Act::Close(ClaimPick::Current),
            ];
            if let Some((act, at)) = meanwhile {
                acts.insert(at, act);
            }
            acts
        },
    )
}

/// A queued change that is waited for.
pub fn change() -> impl Strategy<Value = Vec<Act>> {
    let queue = rules().prop_filter("a queuing action", |act| {
        matches!(
            act,
            Act::QueueLimits { .. }
                | Act::QueueRoute { .. }
                | Act::QueueGuardian(_)
                | Act::QueueWallet(_)
        )
    });
    (queue, -1..=1i8).prop_map(|(queue, off)| {
        vec![
            queue,
            Act::Advance(Clock::Near(Boundary::ChangeDue, off)),
            Act::Apply(None),
        ]
    })
}

pub fn resignation() -> impl Strategy<Value = Vec<Act>> {
    (-1..=1i8).prop_map(|off| {
        vec![
            Act::Resign,
            Act::Advance(Clock::Near(Boundary::ResignationDue, off)),
            Act::FinishResignation,
        ]
    })
}

/// A claim that is turned down, or left until it runs out.
fn refusal() -> impl Strategy<Value = Vec<Act>> {
    let end = weighted(vec![
        (1, Just(vec![Act::Reject(ClaimPick::Current)]).boxed()),
        (
            1,
            (-1..=1i8)
                .prop_map(|off| {
                    vec![
                        Act::Advance(Clock::Near(Boundary::ClaimExpiry, off)),
                        Act::Expire(ClaimPick::Current),
                    ]
                })
                .boxed(),
        ),
    ]);
    (0..3u8, end).prop_map(|(route, end)| {
        let mut acts = vec![
            Act::Cancel(ClaimPick::Current),
            Act::Request {
                route,
                amount: Amount::AboveThreshold,
                as_sender: false,
                number_off: 0,
            },
        ];
        acts.extend(end);
        acts
    })
}

/// Something and the step that takes it back.
fn reversal() -> impl Strategy<Value = Vec<Act>> {
    pick(vec![
        (
            2,
            vec![
                Act::Tighten {
                    cap: Some(Limit::Lower(10)),
                    threshold: None,
                    pause: true,
                    revoke: false,
                },
                Act::Undo,
            ],
        ),
        (1, vec![Act::Resign, Act::CancelResignation]),
        (
            1,
            vec![
                Act::QueueWallet(WalletPick::Spare),
                Act::CancelChange { by_guardian: true },
            ],
        ),
        (1, vec![Act::SetPause(60), Act::LiftPause]),
    ])
}

/// Mostly single random steps, with whole flows among them so that late states are reached.
fn chunk() -> impl Strategy<Value = Vec<Step>> {
    fn flow(acts: impl Strategy<Value = Vec<Act>>) -> impl Strategy<Value = Vec<Step>> {
        let probes = proptest::collection::vec(proptest::option::weighted(0.3, probe()), 8);
        (0..2usize, acts, probes).prop_map(|(target, acts, probes)| honest(target, acts, &probes))
    }
    weighted(vec![
        (40, step().prop_map(|step| vec![step]).boxed()),
        (5, flow(payment()).boxed()),
        (2, flow(change()).boxed()),
        (1, flow(resignation()).boxed()),
        (1, flow(refusal()).boxed()),
        (1, flow(reversal()).boxed()),
    ])
}

pub fn sequence() -> impl Strategy<Value = Vec<Step>> {
    proptest::collection::vec(chunk(), 30..100).prop_map(|chunks| chunks.concat())
}
