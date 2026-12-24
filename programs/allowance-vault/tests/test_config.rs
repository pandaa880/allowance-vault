mod support;

use allowance_vault::{Config, VaultError};
use anchor_lang::error::ErrorCode;
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn deployed() -> (World, Keypair) {
    let mut world = World::new();
    let authority = world.funded_keypair();
    world.set_upgrade_authority(authority.pubkey());
    (world, authority)
}

#[test]
fn the_upgrade_authority_creates_the_config() {
    let (mut world, authority) = deployed();
    let pause_authority = Keypair::new().pubkey();
    let sent = world.create_config(&authority, pause_authority).unwrap();
    let config: Config = world.read(config_address());
    assert_eq!(config.pause_authority, pause_authority);
    assert_eq!(config.paused_until, 0);
    assert_eq!(config.cooldown_end, 0);
    let e: allowance_vault::events::ConfigCreated = event(&sent);
    assert_eq!(e.config, config_address());
    assert_eq!(e.pause_authority, pause_authority);
    assert_eq!(e.time, NOW);
}

#[test]
fn a_stranger_cannot_create_the_config() {
    let (mut world, _authority) = deployed();
    let stranger = world.funded_keypair();
    assert_vault_error(
        world.create_config(&stranger, stranger.pubkey()),
        VaultError::NotUpgradeAuthority,
    );
}

#[test]
fn a_program_without_an_upgrade_authority_gets_no_config() {
    let mut world = World::new();
    let stranger = world.funded_keypair();
    assert_vault_error(
        world.create_config(&stranger, stranger.pubkey()),
        VaultError::NotUpgradeAuthority,
    );
}

#[test]
fn another_account_in_place_of_the_program_data_is_refused() {
    let (mut world, authority) = deployed();
    let mut accounts = create_config_accounts(authority.pubkey());
    accounts.program_data = program_id();
    let ix = create_config_ix(accounts, authority.pubkey());
    assert_anchor_error(
        world.send(&[ix], &[&authority]),
        ErrorCode::AccountNotProgramData,
    );
}

#[test]
fn a_second_config_is_refused() {
    let (mut world, authority) = deployed();
    world.create_config(&authority, authority.pubkey()).unwrap();
    // The System program's "account already in use".
    assert_code(world.create_config(&authority, authority.pubkey()), 0);
}

#[test]
fn the_default_address_cannot_be_the_pause_authority() {
    let (mut world, authority) = deployed();
    assert_vault_error(
        world.create_config(&authority, Default::default()),
        VaultError::DefaultAddress,
    );
}

#[test]
fn a_pre_funded_config_address_is_still_created() {
    for lamports in [1, 50_000_000] {
        let (mut world, authority) = deployed();
        world.set_lamports(config_address(), lamports);
        world.create_config(&authority, authority.pubkey()).unwrap();
    }
}

#[test]
fn request_approve_and_capture_need_the_config() {
    let mut world = World::with_config();
    let p = world.party();
    let waiting = world.claim_in(&p, PARTNER, allowance_vault::ClaimState::Requested);
    world.close_token_account(config_address());
    let missing = ErrorCode::AccountNotInitialized;
    assert_anchor_error(world.approve(&p, waiting), missing);
    assert_anchor_error(world.capture(&p, waiting), missing);
    world.cancel(&p, waiting).unwrap();
    assert_anchor_error(world.request(&p, PARTNER, USDC), missing);
}
