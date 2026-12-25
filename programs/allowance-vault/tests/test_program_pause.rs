//! The level-2 pause: short, expiring, and only about claims.

mod support;

use allowance_vault::{
    Config, VaultError, MAX_PROGRAM_PAUSE_SECONDS as LONGEST, PROGRAM_PAUSE_GAP_SECONDS as GAP,
    SHORT_DELAY_SECONDS,
};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

const LARGE: u64 = THRESHOLD + USDC;

#[test]
fn a_pause_lasts_at_most_the_maximum() {
    let (mut world, authority) = World::with_pause_authority();
    for seconds in [LONGEST + 1, 0, -1, i64::MAX] {
        assert_vault_error(
            world.set_program_pause(&authority, seconds),
            VaultError::PauseLengthOutOfBounds,
        );
    }
    world.set_program_pause(&authority, LONGEST).unwrap();
    let config: Config = world.read(config_address());
    assert_eq!(config.paused_until, NOW + LONGEST);
    assert_eq!(config.cooldown_end, NOW + LONGEST + GAP);
}

#[test]
fn claims_stop_and_work_again_at_the_end_second() {
    let (mut world, authority) = World::with_pause_authority();
    let p = world.party();
    let waiting = world.requested(&p, PARTNER, LARGE);
    world.set_program_pause(&authority, 100).unwrap();
    assert_vault_error(world.approve(&p, waiting), VaultError::ProgramPaused);
    world.advance(99);
    assert_vault_error(world.approve(&p, waiting), VaultError::ProgramPaused);
    world.advance(1);
    world.approve(&p, waiting).unwrap();

    world.advance(GAP);
    world.set_program_pause(&authority, 100).unwrap();
    assert_vault_error(world.capture(&p, waiting), VaultError::ProgramPaused);
    world.cancel(&p, waiting).unwrap();
    assert_vault_error(world.request(&p, PARTNER, USDC), VaultError::ProgramPaused);
    world.advance(100);
    world.request(&p, PARTNER, USDC).unwrap();
}

#[test]
fn the_next_pause_waits_after_a_full_one() {
    let (mut world, authority) = World::with_pause_authority();
    world.set_program_pause(&authority, LONGEST).unwrap();
    for wait in [1, LONGEST - 1, GAP - 1] {
        world.advance(wait);
        assert_vault_error(
            world.set_program_pause(&authority, 1),
            VaultError::PauseTooSoon,
        );
    }
    world.advance(1);
    world.set_program_pause(&authority, 1).unwrap();
}

#[test]
fn the_next_pause_waits_after_a_lifted_one() {
    let (mut world, authority) = World::with_pause_authority();
    assert_vault_error(
        world.lift_program_pause(&authority),
        VaultError::ProgramNotPaused,
    );
    world.set_program_pause(&authority, LONGEST).unwrap();
    world.advance(10);
    world.lift_program_pause(&authority).unwrap();
    let config: Config = world.read(config_address());
    assert_eq!(config.paused_until, NOW + 10);
    assert_eq!(config.cooldown_end, NOW + 10 + GAP);
    assert_vault_error(
        world.lift_program_pause(&authority),
        VaultError::ProgramNotPaused,
    );
    world.advance(GAP - 1);
    assert_vault_error(
        world.set_program_pause(&authority, 1),
        VaultError::PauseTooSoon,
    );
    world.advance(1);
    world.set_program_pause(&authority, 1).unwrap();
}

#[test]
fn only_the_pause_authority_sets_or_lifts() {
    let (mut world, authority) = World::with_pause_authority();
    let p = world.party();
    let stranger = Keypair::new();
    let people = [&stranger, &p.f.sender, &p.guardian, &p.spender];
    for who in people {
        let ix = set_pause_ix(pause_accounts(who.pubkey()), 100);
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotPauseAuthority);
    }
    world.set_program_pause(&authority, 100).unwrap();
    for who in people {
        let ix = lift_pause_ix(pause_accounts(who.pubkey()));
        assert_vault_error(world.send_as(&p, ix, who), VaultError::NotPauseAuthority);
    }
}

#[test]
fn every_rule_change_works_under_the_level_2_pause() {
    let (mut world, authority) = World::with_pause_authority();
    let p = world.party();
    // Kept running through the delays by moving the config's end instead of the clock.
    world.set_program_pause(&authority, LONGEST).unwrap();
    world.edit_config(|c| c.paused_until = i64::MAX);
    for kind in KINDS {
        world.queue(&p, kind);
        world.cancel_change(&p, &p.f.sender).unwrap();
        world.queue(&p, kind);
        world.advance(delay_of(kind));
        if kind == allowance_vault::ChangeKind::Guardian {
            world.cancel_change(&p, &p.f.sender).unwrap();
        } else {
            world.apply(&p).unwrap();
        }
    }
    world.tighten(&p, pause()).unwrap();
    world.undo(&p).unwrap();
    world.disable(&p, PARTNER).unwrap();
    world.resign(&p).unwrap();
    world.cancel_resignation(&p).unwrap();
    world.queue_guardian(&p, None).unwrap();
    world.advance(delay_of(allowance_vault::ChangeKind::Guardian));
    world.apply(&p).unwrap();
    world.queue_guardian(&p, Some(p.guardian.pubkey())).unwrap();
    world.advance(SHORT_DELAY_SECONDS);
    world.apply(&p).unwrap();
    world.resign(&p).unwrap();
    world.advance(delay_of(allowance_vault::ChangeKind::Guardian));
    world.finish_resignation(&p).unwrap();
    // The loop applied a wallet change, so the money goes there now.
    let wallet = world.allowance(&p.f).withdrawal_wallet;
    let mut accounts = withdraw_accounts(&p.f);
    accounts.withdrawal_wallet = wallet;
    accounts.destination = ata(wallet, p.f.mint);
    let ix = withdraw_ix(accounts, USDC);
    world.send_as(&p, ix, &p.f.sender).unwrap();
    assert_eq!(world.token_balance(ata(wallet, p.f.mint)), USDC);
}
