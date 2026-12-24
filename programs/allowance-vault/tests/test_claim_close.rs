mod support;

use allowance_vault::{ClaimState, VaultError, CLOSE_DELAY_SECONDS};
use solana_signer::Signer;
use support::*;

#[test]
fn closing_returns_the_exact_rent_to_the_reserve_whoever_calls() {
    let mut world = World::with_config();
    let p = world.party();
    let reserve = world.lamports(p.f.reserve);
    let n = world.claim_in(&p, PARTNER, ClaimState::Cancelled);
    let stranger = world.funded_keypair();
    let before = world.lamports(stranger.pubkey());
    let ix = close_ix(close_accounts(&world, &p, n));
    let sent = world.send(&[ix], &[&stranger]).unwrap();
    assert_eq!(world.lamports(p.f.reserve), reserve);
    assert_eq!(world.lamports(stranger.pubkey()), before - sent.meta.fee);
    assert_eq!(world.lamports(claim_address(p.f.allowance, n)), 0);
    assert_eq!(world.allowance(&p.f).next_claim, 1);
}

#[test]
fn an_empty_reserve_still_takes_the_rent_back() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.claim_in(&p, PARTNER, ClaimState::Cancelled);
    world.withdraw_rent(&p.f, None).unwrap();
    assert_eq!(world.lamports(p.f.reserve), 0);
    world.close(&p, n).unwrap();
    assert_eq!(world.lamports(p.f.reserve), claim_rent(&world));
}

#[test]
fn a_released_or_failed_partner_claim_stays_open() {
    for state in [ClaimState::Released, ClaimState::PayoutFailed] {
        let mut world = World::with_config();
        let p = world.party();
        let n = world.claim_in(&p, PARTNER, state);
        world.advance(CLOSE_DELAY_SECONDS * 3);
        assert_vault_error(world.close(&p, n), VaultError::WrongClaimState);
    }
}

#[test]
fn a_confirmed_claim_closes_from_thirty_days_after_release() {
    let mut world = World::with_config();
    let p = world.party();
    let n = world.requested(&p, PARTNER, 70 * USDC);
    world.advance(30);
    world.capture(&p, n).unwrap();
    world.advance(45);
    world.confirm(&p, n).unwrap();
    let released = world.claim(&p, n).released_at.unwrap();
    world.set_time(released + CLOSE_DELAY_SECONDS - 1);
    assert_vault_error(world.close(&p, n), VaultError::ClaimTooRecentToClose);
    world.set_time(released + CLOSE_DELAY_SECONDS);
    world.close(&p, n).unwrap();
}

#[test]
fn the_waiting_times_depend_only_on_the_build() {
    let (life, delay) = if cfg!(feature = "demo") {
        (10 * 60, 10 * 60)
    } else {
        (DAY, 30 * DAY)
    };
    assert_eq!(allowance_vault::CLAIM_LIFETIME_SECONDS, life);
    assert_eq!(CLOSE_DELAY_SECONDS, delay);
}
