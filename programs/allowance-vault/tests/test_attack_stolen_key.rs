//! One stolen key at a time, against the other roles staying honest. Each test states what ADR 0016
//! says the key may cost at most; `attack/thief.rs` checks it after every step.
//! `PROPTEST_CASES=500` runs longer.

mod attack;
mod support;

use std::sync::atomic::{AtomicU64, Ordering};

use attack::{
    runner::{run_cases, Actor, ADDED_ROUTE_MARKS},
    thief::{play, sequence, Stolen},
};

const CASES: u32 = 48;
/// Of the thief's own successes alone, so that a rare use does not fail a run by chance.
const LEAST_THIEF_SUCCESSES: u64 = 3;

/// Runs the sequences and makes sure the thief got to use each of `uses`, so that the bound was
/// tested and not just never approached. The honest holders' successes are counted apart. Returns
/// how many runs ended with the thief richer.
fn attack_with(name: &'static str, stolen: Stolen, uses: &[&str]) -> (u64, bool) {
    let richer = AtomicU64::new(0);
    let (counts, long_enough) = run_cases(name, CASES, sequence(stolen), |turns, counts| {
        if play(stolen, &turns, counts) > 0 {
            richer.fetch_add(1, Ordering::Relaxed);
        }
    });
    counts.print(name);
    let richer = richer.into_inner();
    println!("{name}: the thief ended richer in {richer} runs");
    if long_enough {
        for action in uses {
            let worked = counts.accepted(Actor::Thief, action);
            assert!(
                worked >= LEAST_THIEF_SUCCESSES,
                "{action} only worked {worked} times"
            );
        }
        let [request, _, _] = ADDED_ROUTE_MARKS;
        assert!(counts.marked(request) > 0, "no claim on a later route");
    }
    (richer, long_enough)
}

/// At most: freeze the allowance, spend up to the cap through the registered routes, withdraw to
/// the registered wallet, and take the rent reserve's SOL. Anything looser is cancelled by the
/// guardian; only a guardian change is out of reach, so nothing reaches the thief for 8 days.
#[test]
fn a_stolen_sender_key() {
    let (richer, long_enough) = attack_with(
        "stolen_sender",
        Stolen::Sender,
        &[
            "request",
            "withdraw",
            "tighten",
            "queue guardian",
            "queue limits",
            "cancel change",
            "apply",
        ],
    );
    // The bound is about delay, so the patient attack has to get through sometimes.
    assert!(!long_enough || richer > 0, "no takeover ever finished");
}

/// At most: spend up to the cap through the registered routes, up to the threshold per claim.
#[test]
fn a_stolen_spender_key() {
    attack_with("stolen_spender", Stolen::Spender, &["request", "cancel"]);
}

/// At most: approve or refuse the family's claims, cancel queued loosenings, undo a tightening
/// once, and resign. No USDC of its own, and it cannot keep itself in place.
#[test]
fn a_stolen_guardian_key() {
    attack_with(
        "stolen_guardian",
        Stolen::Guardian,
        &["approve", "reject", "undo", "resign"],
    );
}

/// At most: capture claims that are already approved, for their exact amount, into the partner's
/// own registered account.
#[test]
fn a_stolen_attester_key() {
    attack_with(
        "stolen_attester",
        Stolen::Attester,
        &["capture", "confirm", "fail", "refund"],
    );
}
