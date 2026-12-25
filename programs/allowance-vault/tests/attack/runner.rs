//! Running random cases, and playing one sequence with every check after every step.

use std::{cell::RefCell, collections::BTreeMap, sync::Mutex};

use proptest::{
    prelude::*,
    test_runner::{Config, FileFailurePersistence, TestRunner},
};

use super::{
    action::{Intent, Step, NAMES},
    check::{assert_matches_model, History, Observed},
    harness::{Harness, Resolved},
};
use crate::support::*;

/// Failing seeds are kept here and replayed first. The file only appears after a failure; commit it
/// with the fix.
const REGRESSIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/attack/regressions.txt");

/// How often each action worked and was refused.
#[derive(Default)]
pub struct Counts(BTreeMap<&'static str, [u64; 2]>);

impl Counts {
    fn add(&mut self, name: &'static str, accepted: bool) {
        self.0.entry(name).or_default()[usize::from(!accepted)] += 1;
    }

    fn merge(&mut self, other: Self) {
        for (name, [worked, refused]) in other.0 {
            let total = self.0.entry(name).or_default();
            total[0] += worked;
            total[1] += refused;
        }
    }

    pub fn accepted(&self, name: &str) -> u64 {
        self.0.get(name).map_or(0, |c| c[0])
    }

    pub fn print(&self, title: &str) {
        println!("{title}: action, worked, refused");
        for name in NAMES {
            let [worked, refused] = self.0.get(name).copied().unwrap_or_default();
            println!("  {name:22} {worked:7} {refused:7}");
        }
    }
}

/// Runs `test` on random values: `cases` of them, or `PROPTEST_CASES` if set, spread over the
/// cores. Returns whether the run was at least as long as the default, so that counts over it mean
/// something.
pub fn run_cases<S: Strategy>(
    name: &'static str,
    cases: u32,
    strategy: impl Fn() -> S + Sync,
    test: impl Fn(S::Value, &mut Counts) + Sync,
) -> (Counts, bool) {
    let mut config = Config::default();
    if std::env::var_os("PROPTEST_CASES").is_none() {
        config.cases = cases;
    }
    config.test_name = Some(name);
    config.failure_persistence = Some(Box::new(FileFailurePersistence::Direct(REGRESSIONS)));
    // Each shrink step replays a whole sequence, so bound the time spent after a failure.
    if std::env::var_os("PROPTEST_MAX_SHRINK_ITERS").is_none() {
        config.max_shrink_iters = 4_096;
    }
    let long_enough = config.cases >= cases;
    let workers = std::thread::available_parallelism()
        .map_or(1, |n| u32::try_from(n.get()).unwrap())
        .min(config.cases.max(1));
    let share = config.cases.div_ceil(workers);
    let total = Mutex::new(Counts::default());
    std::thread::scope(|scope| {
        for _ in 0..workers {
            let config = Config {
                cases: share,
                ..config.clone()
            };
            scope.spawn(|| {
                // Run first, lock after: the guard would otherwise be held for the whole run.
                let counts = run_share(config, &strategy, &test);
                total.lock().unwrap().merge(counts);
            });
        }
    });
    (total.into_inner().unwrap(), long_enough)
}

fn run_share<S: Strategy>(
    config: Config,
    strategy: &impl Fn() -> S,
    test: &impl Fn(S::Value, &mut Counts),
) -> Counts {
    let counts = RefCell::new(Counts::default());
    let result = TestRunner::new(config).run(&strategy(), |value| {
        test(value, &mut counts.borrow_mut());
        Ok(())
    });
    if let Err(error) = result {
        panic!("{error}");
    }
    counts.into_inner()
}

/// One sequence being played.
pub struct Play {
    pub h: Harness,
    pub history: History,
    pub seen: Observed,
}

impl Play {
    pub fn new() -> Self {
        let h = Harness::new();
        let seen = Observed::of(&h);
        let history = History::new(&seen);
        assert_matches_model(&h, &seen);
        Self { h, history, seen }
    }

    /// Sends one step, then checks the model's verdict, its state and the invariants.
    pub fn step(&mut self, step: &Step, counts: &mut Counts) -> (Resolved, bool) {
        let resolved = self.h.resolve(step);
        let accepted = self.apply(&resolved);
        counts.add(step.act.name(), accepted);
        (resolved, accepted)
    }

    fn apply(&mut self, step: &Resolved) -> bool {
        let source = ata(step.signer, self.h.world.mint);
        // Judged before sending, on the state the program sees. A swapped account is never right.
        let mut expected = self.h.model.clone();
        let allowed = !step.tampered
            && expected
                .apply(step.target, step.intent, step.signer, source)
                .is_ok();
        let accepted = self.h.execute(step);
        assert_eq!(
            accepted,
            allowed,
            "the program {} what ADR 0016 {}: {:?}, tampered {}",
            if accepted { "accepted" } else { "refused" },
            if allowed { "allows" } else { "forbids" },
            step.intent,
            step.tampered,
        );
        if accepted {
            self.h.model = expected;
        }
        let after = Observed::of(&self.h);
        self.history
            .check(&self.h, step, accepted, &self.seen, &after);
        assert_matches_model(&self.h, &after);
        self.seen = after;
        accepted
    }

    /// The end of every sequence: each sender takes out everything not paid out, whatever state
    /// the allowance is in, and then the rent reserve.
    pub fn senders_get_everything_back(&mut self) {
        for x in 0..2 {
            let vault = self.h.model.allowances[x].vault;
            let held = self.h.model.balance(vault);
            if held > 0 {
                self.by_sender(x, Intent::Withdraw(held));
            }
            assert_eq!(self.seen.allowances[x].tracked_funds, 0);
            assert_eq!(self.h.model.balance(vault), 0);
            if self.h.model.allowances[x].reserve > 0 {
                self.by_sender(x, Intent::WithdrawRent(None));
            }
        }
    }

    fn by_sender(&mut self, x: usize, intent: Intent) {
        let resolved = self.h.rightful_step(x, intent);
        assert!(self.apply(&resolved), "{intent:?} failed at the end");
    }
}
