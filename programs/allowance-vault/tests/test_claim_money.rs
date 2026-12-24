mod support;

use allowance_vault::ClaimState;
use solana_signer::Signer;
use support::*;

/// USDC in the vault and on the routes, plus what was withdrawn.
fn accounted(world: &World, p: &Party) -> u64 {
    let routes: u64 = [PARTNER, WALLET, OTHER_PARTNER]
        .iter()
        .map(|&route| world.balance_of_route(p, route))
        .sum();
    let withdrawal = ata(p.f.wallet, p.f.mint);
    let withdrawn = match world.svm.get_account(&withdrawal) {
        Some(_) => world.token_balance(withdrawal),
        None => 0,
    };
    world.token_balance(p.f.vault) + routes + withdrawn
}

#[test]
fn no_flow_creates_or_loses_usdc() {
    let mut world = World::with_config();
    let p = world.party();
    world.send_directly(&p.f, 17 * USDC);
    let total = FUNDED + 17 * USDC;
    let flows = [
        (PARTNER, ClaimState::Rejected),
        (PARTNER, ClaimState::Cancelled),
        (PARTNER, ClaimState::Expired),
        (PARTNER, ClaimState::Released),
        (PARTNER, ClaimState::PartnerConfirmed),
        (PARTNER, ClaimState::PayoutFailed),
        (PARTNER, ClaimState::Refunded),
        (WALLET, ClaimState::Released),
    ];
    for (route, state) in flows {
        world.claim_in(&p, route, state);
        assert_eq!(accounted(&world, &p), total, "{route} {state:?}");
        // The program's own count follows the vault, less what never went through `fund`.
        let tracked = world.allowance(&p.f).tracked_funds;
        let vault = world.token_balance(p.f.vault);
        assert_eq!(tracked, vault - 17 * USDC, "{route} {state:?}");
    }
    world.withdraw(&p.f, 301 * USDC).unwrap();
    assert_eq!(accounted(&world, &p), total);
}

#[test]
fn a_first_period_claim_refunded_late_leaves_exact_usage_and_funds() {
    let mut world = World::with_config();
    let p = world.party();
    let first = world.requested(&p, PARTNER, 110 * USDC);
    world.capture(&p, first).unwrap();
    world.advance(30 * DAY);
    let second = world.requested(&p, PARTNER, 45 * USDC);
    world.capture(&p, second).unwrap();
    world.refund(&p, first).unwrap();
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.period_index, 1);
    assert_eq!(allowance.period_used, 45 * USDC);
    assert_eq!(allowance.tracked_funds, FUNDED - 45 * USDC);
    world.refund(&p, second).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, 0);
    assert_eq!(world.allowance(&p.f).tracked_funds, FUNDED);
    assert_eq!(world.token_balance(ata(p.attester.pubkey(), p.f.mint)), 0);
}

#[test]
fn a_claim_captured_in_the_next_period_still_counts_in_its_own() {
    let mut world = World::with_config();
    let p = world.party();
    let boundary = p.f.args.period_anchor + 30 * DAY;
    world.set_time(boundary - 10);
    let old = world.requested(&p, PARTNER, 110 * USDC);
    world.set_time(boundary + 10);
    world.capture(&p, old).unwrap();
    assert_eq!(world.claim(&p, old).period_index, 0);
    assert_eq!(world.allowance(&p.f).period_index, 0);

    let new = world.requested(&p, PARTNER, 45 * USDC);
    assert_eq!(world.claim(&p, new).period_index, 1);
    world.refund(&p, old).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, 45 * USDC);
}

#[test]
fn a_clock_that_steps_back_over_a_boundary_does_not_reopen_the_cap() {
    let mut world = World::with_config();
    let p = world.party();
    let boundary = p.f.args.period_anchor + 30 * DAY;
    world.set_time(boundary);
    let first = world.requested(&p, PARTNER, CAP);
    world.approve(&p, first).unwrap();
    world.capture(&p, first).unwrap();

    world.set_time(boundary - 5);
    assert_vault_error(
        world.request(&p, PARTNER, 1),
        allowance_vault::VaultError::CapExceeded,
    );
    world.set_time(boundary);
    assert_vault_error(
        world.request(&p, PARTNER, 1),
        allowance_vault::VaultError::CapExceeded,
    );
    world.set_time(boundary - 5);
    world.refund(&p, first).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, 0);
}
