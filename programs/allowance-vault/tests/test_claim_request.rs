mod support;

use allowance_vault::{ClaimState, PendingClaim, VaultError, CLAIM_LIFETIME_SECONDS};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

/// Start of period 1 of every fixture.
const PERIOD_1: i64 = NOW - 100 + 30 * DAY;

fn scene() -> (World, Party) {
    let mut world = World::with_config();
    let p = world.party();
    (world, p)
}

#[test]
fn a_request_stores_every_field() {
    let (mut world, p) = scene();
    let n = world.requested(&p, PARTNER, THRESHOLD + USDC);
    let claim = world.claim(&p, n);
    assert_eq!(n, 0);
    assert_eq!(claim.allowance, p.f.allowance);
    assert_eq!(claim.number, 0);
    assert_eq!(claim.route, route_address(p.f.allowance, PARTNER));
    assert_eq!(claim.requester, p.spender.pubkey());
    assert_eq!(claim.amount, THRESHOLD + USDC);
    assert_eq!(claim.biller_hash, BILLER);
    assert_eq!(claim.period_index, 0);
    assert_eq!(claim.rules_version, 1);
    assert_eq!(claim.state, ClaimState::Requested);
    assert_eq!(claim.requested_at, NOW);
    assert_eq!(claim.expires_at, NOW + CLAIM_LIFETIME_SECONDS);
    assert_eq!(claim.released_at, None);
    assert_eq!(claim.receipt_hash, None);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.next_claim, 1);
    assert_eq!(allowance.period_used, THRESHOLD + USDC);
    assert_eq!(allowance.tracked_funds, FUNDED);
    let pending = PendingClaim {
        number: 0,
        amount: THRESHOLD + USDC,
    };
    assert_eq!(allowance.pending_claim, Some(pending));
}

#[test]
fn the_sender_can_request_too() {
    let (mut world, p) = scene();
    let accounts = request_accounts(&world, &p, p.f.sender.pubkey(), WALLET, 0);
    let ix = request_ix(accounts, 0, 33 * USDC, BILLER);
    world.send_as(&p, ix, &p.f.sender).unwrap();
    assert_eq!(world.claim(&p, 0).requester, p.f.sender.pubkey());
}

#[test]
fn up_to_the_threshold_a_partner_claim_is_approved_without_the_guardian() {
    let (mut world, p) = scene();
    let n = world.requested(&p, PARTNER, THRESHOLD);
    assert_eq!(world.state(&p, n), ClaimState::Approved);
    assert_eq!(world.token_balance(p.f.vault), FUNDED);
    assert!(world.allowance(&p.f).pending_claim.is_some());
}

#[test]
fn up_to_the_threshold_a_wallet_claim_is_released_at_once() {
    let (mut world, p) = scene();
    let n = world.requested(&p, WALLET, THRESHOLD);
    assert_eq!(world.state(&p, n), ClaimState::Released);
    assert_eq!(world.claim(&p, n).released_at, Some(NOW));
    assert_eq!(world.balance_of_route(&p, WALLET), THRESHOLD);
    assert_eq!(world.token_balance(p.f.vault), FUNDED - THRESHOLD);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.tracked_funds, FUNDED - THRESHOLD);
    assert_eq!(allowance.pending_claim, None);
}

#[test]
fn above_the_threshold_a_claim_waits_for_the_guardian() {
    for route in [PARTNER, WALLET] {
        let (mut world, p) = scene();
        let n = world.requested(&p, route, THRESHOLD + 1);
        assert_eq!(world.state(&p, n), ClaimState::Requested);
        assert_eq!(world.token_balance(p.f.vault), FUNDED);
    }
}

#[test]
fn above_the_threshold_with_no_guardian_is_refused() {
    let (mut world, p) = scene();
    world.edit_allowance(&p.f, |a| a.guardian = None);
    assert_vault_error(
        world.request(&p, PARTNER, THRESHOLD + 1),
        VaultError::GuardianRequired,
    );
    world.request(&p, PARTNER, THRESHOLD).unwrap();
}

#[test]
fn neither_a_stranger_nor_another_allowances_spender_can_request() {
    let (mut world, p) = scene();
    let other = world.party();
    let stranger = Keypair::new();
    for who in [&stranger, &other.spender, &other.f.sender, &p.guardian] {
        let accounts = request_accounts(&world, &p, who.pubkey(), PARTNER, 0);
        let ix = request_ix(accounts, 0, USDC, BILLER);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotClaimant);
    }
}

#[test]
fn a_spender_with_no_sol_can_claim() {
    let (mut world, p) = scene();
    assert_eq!(world.lamports(p.spender.pubkey()), 0);
    world.request(&p, PARTNER, 40 * USDC).unwrap();
    assert_eq!(world.lamports(p.spender.pubkey()), 0);
}

#[test]
fn the_reserve_pays_the_claims_rent_and_the_fee_payer_only_the_fee() {
    let (mut world, p) = scene();
    let reserve = world.lamports(p.f.reserve);
    let relayer = world.lamports(p.relayer.pubkey());
    let sent = world.request(&p, PARTNER, 40 * USDC).unwrap();
    let rent = claim_rent(&world);
    assert_eq!(world.lamports(claim_address(p.f.allowance, 0)), rent);
    assert_eq!(world.lamports(p.f.reserve), reserve - rent);
    assert_eq!(world.lamports(p.relayer.pubkey()), relayer - sent.meta.fee);
}

#[test]
fn a_reserve_needs_the_rent_and_never_keeps_dust() {
    let (mut world, p) = scene();
    let rent = claim_rent(&world);
    world.set_lamports(p.f.reserve, rent - 1);
    assert_vault_error(
        world.request(&p, PARTNER, USDC),
        VaultError::InsufficientReserve,
    );
    let minimum = world.svm.minimum_balance_for_rent_exemption(0);
    for (extra, stays) in [(0, 0), (1, 0), (minimum - 1, 0), (minimum, minimum)] {
        let (mut world, p) = scene();
        world.set_lamports(p.f.reserve, rent + extra);
        world.request(&p, PARTNER, USDC).unwrap();
        assert_eq!(world.lamports(p.f.reserve), stays);
        let claim = claim_address(p.f.allowance, 0);
        assert_eq!(world.lamports(claim), rent + extra - stays);

        world.cancel(&p, 0).unwrap();
        world.close(&p, 0).unwrap();
        assert_eq!(world.lamports(p.f.reserve), rent + extra);
    }
}

#[test]
fn a_pre_funded_claim_address_is_still_created() {
    for lamports in [1, 90_000_000] {
        let (mut world, p) = scene();
        let address = claim_address(p.f.allowance, 0);
        world.set_lamports(address, lamports);
        let reserve = world.lamports(p.f.reserve);
        world.request(&p, PARTNER, USDC).unwrap();
        let rent = claim_rent(&world);
        assert_eq!(world.lamports(address), rent.max(lamports));
        let paid = rent.saturating_sub(lamports);
        assert_eq!(world.lamports(p.f.reserve), reserve - paid);
    }
}

#[test]
fn a_second_request_waits_for_the_first_to_finish() {
    let (mut world, p) = scene();
    world.request(&p, PARTNER, 40 * USDC).unwrap();
    assert_vault_error(world.request(&p, PARTNER, USDC), VaultError::ClaimPending);
    assert_vault_error(world.request(&p, WALLET, USDC), VaultError::ClaimPending);
}

#[test]
fn only_the_next_number_is_accepted() {
    let (mut world, p) = scene();
    assert_vault_error(
        world.request_numbered(&p, 1, PARTNER, USDC),
        VaultError::ClaimNumberMismatch,
    );
    let n = world.claim_in(&p, PARTNER, ClaimState::Cancelled);
    assert_vault_error(
        world.request_numbered(&p, n, PARTNER, USDC),
        VaultError::ClaimNumberMismatch,
    );
    world.close(&p, n).unwrap();
    assert_vault_error(
        world.request_numbered(&p, n, PARTNER, USDC),
        VaultError::ClaimNumberMismatch,
    );
    assert_vault_error(
        world.request_numbered(&p, n + 2, PARTNER, USDC),
        VaultError::ClaimNumberMismatch,
    );
    world.request_numbered(&p, n + 1, PARTNER, USDC).unwrap();
}

#[test]
fn a_disabled_route_and_a_zero_amount_are_refused() {
    let (mut world, p) = scene();
    assert_vault_error(world.request(&p, PARTNER, 0), VaultError::ZeroAmount);
    world.edit_route(&p, PARTNER, |r| r.active = false);
    assert_vault_error(world.request(&p, PARTNER, USDC), VaultError::RouteInactive);
}

#[test]
fn both_pauses_stop_a_request() {
    let (mut world, p) = scene();
    world.edit_allowance(&p.f, |a| a.paused = true);
    assert_vault_error(
        world.request(&p, PARTNER, USDC),
        VaultError::AllowancePaused,
    );
    world.edit_allowance(&p.f, |a| a.paused = false);
    world.edit_config(|c| c.paused_until = NOW + 1);
    assert_vault_error(world.request(&p, PARTNER, USDC), VaultError::ProgramPaused);
    world.set_time(NOW + 1);
    world.request(&p, PARTNER, USDC).unwrap();
}

#[test]
fn exactly_the_cap_passes_and_one_unit_more_does_not() {
    let (mut world, p) = scene();
    assert_vault_error(world.request(&p, PARTNER, CAP + 1), VaultError::CapExceeded);
    assert_vault_error(
        world.request(&p, PARTNER, u64::MAX),
        VaultError::CapExceeded,
    );
    world.request(&p, PARTNER, CAP).unwrap();
}

#[test]
fn the_cap_counts_the_sum_of_claims() {
    let (mut world, p) = scene();
    let n = world.requested(&p, WALLET, THRESHOLD);
    assert_eq!(world.state(&p, n), ClaimState::Released);
    let rest = CAP - THRESHOLD;
    assert_vault_error(
        world.request(&p, PARTNER, rest + 1),
        VaultError::CapExceeded,
    );
    world.request(&p, PARTNER, rest).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, CAP);
}

#[test]
fn a_new_period_starts_at_zero_and_carries_nothing_over() {
    let (mut world, p) = scene();
    world.request(&p, WALLET, 100 * USDC).unwrap();
    world.set_time(PERIOD_1 - 1);
    assert_vault_error(
        world.request(&p, PARTNER, CAP - 100 * USDC + 1),
        VaultError::CapExceeded,
    );
    world.request(&p, WALLET, 10 * USDC).unwrap();
    assert_eq!(world.allowance(&p.f).period_used, 110 * USDC);
    world.set_time(PERIOD_1);
    assert_vault_error(world.request(&p, PARTNER, CAP + 1), VaultError::CapExceeded);
    let n = world.requested(&p, PARTNER, CAP);
    assert_eq!(world.claim(&p, n).period_index, 1);
    let allowance = world.allowance(&p.f);
    assert_eq!(allowance.period_index, 1);
    assert_eq!(allowance.period_used, CAP);
}

#[test]
fn tracked_funds_limit_a_claim_under_the_cap() {
    let mut world = World::with_config();
    let p = world.party_funded(50 * USDC);
    assert_vault_error(
        world.request(&p, PARTNER, 50 * USDC + 1),
        VaultError::InsufficientTrackedFunds,
    );
    world.send_directly(&p.f, 500 * USDC);
    assert_vault_error(
        world.request(&p, WALLET, 50 * USDC + 1),
        VaultError::InsufficientTrackedFunds,
    );
    world.request(&p, WALLET, 50 * USDC).unwrap();
}

#[test]
fn create_takes_a_reserve_of_exactly_the_rent_minimum_and_nothing_less() {
    let mut world = World::new();
    let minimum = world.svm.minimum_balance_for_rent_exemption(0);
    let mut f = world.plan();
    f.args.rent_lamports = minimum - 1;
    assert_vault_error(world.create(&f), VaultError::ReserveNotRentExempt);
    f.args.rent_lamports = minimum;
    world.create(&f).unwrap();
    assert_eq!(world.lamports(f.reserve), minimum);
}

#[test]
fn the_first_route_stores_every_field() {
    let (world, p) = scene();
    let route = world.route(route_address(p.f.allowance, PARTNER));
    assert_eq!(route.allowance, p.f.allowance);
    assert_eq!(route.number, 0);
    assert_eq!(route.kind, allowance_vault::RouteKind::AdBankWire);
    assert_eq!(route.destination, ata(p.attester.pubkey(), p.f.mint));
    assert_eq!(route.attester, Some(p.attester.pubkey()));
    assert!(route.active);
}
