//! Random sequences of actions, signed by random keys over two allowances, against the model.
//! `PROPTEST_CASES=2000` runs longer.

mod attack;
mod support;

use attack::{
    action::NAMES,
    generate::sequence,
    repair::DECISIVE,
    runner::{run_cases, Actor, Play, ADDED_ROUTE_MARKS},
};

const CASES: u32 = 128;
/// A run in which an action hardly ever works proves nothing about it.
const LEAST_SUCCESSES: u64 = 5;

#[test]
fn random_sequences_match_the_model_and_keep_the_invariants() {
    let (counts, long_enough) = run_cases("random_sequences", CASES, sequence, |steps, counts| {
        let mut play = Play::new();
        for step in &steps {
            play.step(step, Actor::Family, counts);
        }
        play.senders_get_everything_back();
    });
    counts.print("random sequences");
    if long_enough {
        for name in NAMES {
            let worked = counts.accepted(Actor::Family, name);
            // Initial routes are refused once funded, which every allowance here is.
            if name == "add initial route" {
                assert_eq!(worked, 0);
            } else {
                assert!(
                    worked >= LEAST_SUCCESSES,
                    "{name} only worked {worked} times"
                );
            }
        }
        // These are rarer than the actions, so only "never" fails the run.
        for mark in ADDED_ROUTE_MARKS.into_iter().chain(DECISIVE) {
            assert!(counts.marked(mark) > 0, "{mark}: never came up");
        }
    }
}
