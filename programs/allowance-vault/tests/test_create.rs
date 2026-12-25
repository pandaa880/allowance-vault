mod support;

use allowance_vault::{Allowance, VaultError, MAX_CAP, MIN_PERIOD_SECONDS};
use anchor_lang::{error::ErrorCode, prelude::Pubkey, AnchorSerialize, Space};
use solana_signer::Signer;
use support::*;

/// Creating with `change` applied to an otherwise valid plan.
fn create_with(change: impl FnOnce(&mut Fixture)) -> Sending {
    let mut world = World::new();
    let mut f = world.plan();
    change(&mut f);
    world.create(&f)
}

fn refused(error: VaultError, change: impl FnOnce(&mut Fixture)) {
    assert_vault_error(create_with(change), error);
}

#[test]
fn create_stores_every_field() {
    let mut world = World::new();
    let mut f = world.plan();
    f.args.period_anchor = NOW - 65 * DAY;
    world.create(&f).unwrap();

    let state = world.allowance(&f);
    assert_eq!(state.sender, f.sender.pubkey());
    assert_eq!(state.id, 41);
    assert_eq!(state.spender, f.args.spender);
    assert_eq!(state.guardian, f.args.guardian);
    assert_eq!(state.mint, world.mint);
    assert_eq!(state.withdrawal_wallet, f.wallet);
    assert_eq!(state.cap, CAP);
    assert_eq!(state.threshold, THRESHOLD);
    assert!(!state.paused);
    assert_eq!(state.rules_version, 1);
    assert_eq!(state.period_anchor, NOW - 65 * DAY);
    assert_eq!(state.period_length, 30 * DAY);
    assert_eq!(state.period_index, 2);
    assert_eq!(state.period_used, 0);
    assert_eq!(state.tracked_funds, 0);
    assert!(!state.ever_funded);
    assert_eq!(state.next_route, 0);
    assert_eq!(state.next_claim, 0);
    assert_eq!(state.pending_claim, None);
    assert_eq!(state.guardian_leave_at, None);
    let bump = |seeds: &[&[u8]]| Pubkey::find_program_address(seeds, &program_id()).1;
    let id = 41u64.to_le_bytes();
    assert_eq!(
        state.bumps.allowance,
        bump(&[b"allowance", state.sender.as_ref(), &id])
    );
    assert_eq!(state.bumps.vault, bump(&[b"vault", f.allowance.as_ref()]));
    assert_eq!(
        state.bumps.rent_reserve,
        bump(&[b"rent", f.allowance.as_ref()])
    );

    assert_eq!(world.lamports(f.reserve), RESERVE);
    assert_eq!(world.token_balance(f.vault), 0);
    let vault = world.svm.get_account(&f.vault).unwrap();
    assert_eq!(vault.owner, TOKEN);
    assert_eq!(&vault.data[..32], world.mint.as_ref());
    assert_eq!(&vault.data[32..64], f.allowance.as_ref());
}

#[test]
fn the_account_has_room_for_every_optional_field() {
    let mut world = World::new();
    let f = world.created();
    let mut state = world.allowance(&f);
    state.pending_claim = Some(allowance_vault::PendingClaim {
        number: 1,
        amount: 2,
    });
    state.guardian_leave_at = Some(3);
    let mut bytes = Vec::new();
    state.serialize(&mut bytes).unwrap();
    assert!(bytes.len() <= Allowance::INIT_SPACE);
}

#[test]
fn a_spender_may_be_the_sender_and_roles_may_be_empty() {
    create_with(|f| f.args.spender = Some(f.sender.pubkey())).unwrap();
    create_with(|f| {
        f.args.spender = None;
        f.args.guardian = None;
    })
    .unwrap();
}

#[test]
fn the_guardian_cannot_be_the_sender() {
    refused(VaultError::GuardianNotIndependent, |f| {
        f.args.guardian = Some(f.sender.pubkey())
    });
}

#[test]
fn the_guardian_cannot_be_the_spender() {
    refused(VaultError::GuardianNotIndependent, |f| {
        f.args.guardian = f.args.spender
    });
}

#[test]
fn the_anchor_may_be_now_but_not_later() {
    create_with(|f| f.args.period_anchor = NOW).unwrap();
    refused(VaultError::AnchorInFuture, |f| {
        f.args.period_anchor = NOW + 1
    });
}

#[test]
fn an_anchor_too_far_back_to_subtract_is_refused() {
    refused(VaultError::MathOverflow, |f| {
        f.args.period_anchor = i64::MIN
    });
}

const SHORTEST: i64 = if cfg!(feature = "demo") {
    2 * 60
} else {
    30 * 24 * 60 * 60
};

#[test]
fn the_period_length_has_bounds() {
    assert_eq!(MIN_PERIOD_SECONDS, SHORTEST);
    create_with(|f| f.args.period_length = SHORTEST).unwrap();
    create_with(|f| f.args.period_length = 366 * DAY).unwrap();
    for length in [SHORTEST - 1, 366 * DAY + 1, 0, -30 * DAY] {
        refused(VaultError::PeriodLengthOutOfBounds, |f| {
            f.args.period_length = length
        });
    }
}

#[test]
fn a_zero_cap_is_refused() {
    refused(VaultError::CapOutOfBounds, |f| {
        f.args.cap = 0;
        f.args.threshold = 0;
    });
}

#[test]
fn the_cap_stops_at_one_million_usdc() {
    assert_eq!(MAX_CAP, 1_000_000_000_000);
    create_with(|f| f.args.cap = 1_000_000_000_000).unwrap();
    refused(VaultError::CapOutOfBounds, |f| {
        f.args.cap = 1_000_000_000_001
    });
}

#[test]
fn the_threshold_cannot_pass_the_cap() {
    create_with(|f| f.args.threshold = CAP).unwrap();
    refused(VaultError::ThresholdAboveCap, |f| {
        f.args.threshold = CAP + 1
    });
}

#[test]
fn a_token_2022_mint_is_refused() {
    let mut world = World::new();
    let mut f = world.plan();
    f.mint = world.create_mint(TOKEN_2022, 6);
    assert_anchor_error(world.create(&f), ErrorCode::AccountOwnedByWrongProgram);
}

#[test]
fn a_mint_without_six_decimals_is_refused() {
    let mut world = World::new();
    let mut f = world.plan();
    f.mint = world.create_mint(TOKEN, 9);
    assert_vault_error(world.create(&f), VaultError::MintDecimals);
}

#[test]
fn a_fake_token_program_is_refused() {
    let mut world = World::new();
    let f = world.plan();
    let mut accounts = create_accounts(&f);
    accounts.token_program = TOKEN_2022;
    let ix = create_ix(accounts, f.args.clone());
    assert_anchor_error(world.send(&[ix], &[&f.sender]), ErrorCode::InvalidProgramId);
}

#[test]
fn the_default_address_cannot_be_the_spender() {
    refused(VaultError::DefaultAddress, |f| {
        f.args.spender = Some(Pubkey::default())
    });
}

#[test]
fn the_default_address_cannot_be_the_guardian() {
    refused(VaultError::DefaultAddress, |f| {
        f.args.guardian = Some(Pubkey::default())
    });
}

#[test]
fn the_default_address_cannot_be_the_withdrawal_wallet() {
    refused(VaultError::DefaultAddress, |f| {
        f.args.withdrawal_wallet = Pubkey::default()
    });
}

#[test]
fn the_vault_cannot_be_the_withdrawal_wallet() {
    refused(VaultError::WithdrawalWalletIsOwnAccount, |f| {
        f.args.withdrawal_wallet = f.vault
    });
}

#[test]
fn the_allowance_cannot_be_the_withdrawal_wallet() {
    refused(VaultError::WithdrawalWalletIsOwnAccount, |f| {
        f.args.withdrawal_wallet = f.allowance
    });
}

#[test]
fn the_rent_reserve_cannot_be_the_withdrawal_wallet() {
    refused(VaultError::WithdrawalWalletIsOwnAccount, |f| {
        f.args.withdrawal_wallet = f.reserve
    });
}

#[test]
fn a_reserve_below_rent_exemption_is_refused() {
    refused(VaultError::ReserveNotRentExempt, |f| {
        f.args.rent_lamports = 1
    });
}

#[test]
fn the_reserve_may_start_empty() {
    let mut world = World::new();
    let mut f = world.plan();
    f.args.rent_lamports = 0;
    world.create(&f).unwrap();
    assert_eq!(world.lamports(f.reserve), 0);
}

#[test]
fn the_same_id_cannot_be_created_twice() {
    let mut world = World::new();
    let f = world.created();
    // The system program's "account already in use".
    assert_code(world.create(&f), 0);
}

#[test]
fn another_id_is_another_allowance() {
    let mut world = World::new();
    let mut f = world.created();
    f.args.id = 42;
    f.allowance = pda(&[
        b"allowance",
        f.sender.pubkey().as_ref(),
        &42u64.to_le_bytes(),
    ]);
    f.vault = pda(&[b"vault", f.allowance.as_ref()]);
    f.reserve = pda(&[b"rent", f.allowance.as_ref()]);
    world.create(&f).unwrap();
}

#[test]
fn nobody_can_create_an_allowance_in_another_senders_name() {
    let mut world = World::new();
    let f = world.plan();
    let stranger = world.funded_keypair();
    let mut accounts = create_accounts(&f);
    accounts.sender = stranger.pubkey();
    let ix = create_ix(accounts, f.args.clone());
    assert_anchor_error(world.send(&[ix], &[&stranger]), ErrorCode::ConstraintSeeds);
}

/// Dust, and more than rent, on an address the program is about to create.
fn creation_survives_lamports_on(address: impl Fn(&Fixture) -> Pubkey) {
    for lamports in [1, 50_000_000] {
        let mut world = World::new();
        let f = world.plan();
        world.set_lamports(address(&f), lamports);
        world.create(&f).unwrap();
        assert_eq!(world.allowance(&f).cap, CAP);
        assert!(world.lamports(address(&f)) >= lamports);
    }
}

#[test]
fn lamports_already_on_the_allowance_address_do_not_block_creation() {
    creation_survives_lamports_on(|f| f.allowance);
}

#[test]
fn lamports_already_on_the_vault_address_do_not_block_creation() {
    creation_survives_lamports_on(|f| f.vault);
}

#[test]
fn lamports_already_on_the_reserve_address_do_not_block_creation() {
    creation_survives_lamports_on(|f| f.reserve);
}

#[test]
fn a_dusted_reserve_does_not_block_creation_without_rent() {
    let mut world = World::new();
    let mut f = world.plan();
    f.args.rent_lamports = 0;
    world.set_lamports(f.reserve, 1);
    world.create(&f).unwrap();
}
