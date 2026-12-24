mod support;

use allowance_vault::{PendingClaim, VaultError};
use anchor_lang::{error::ErrorCode, prelude::Pubkey};
use solana_keypair::Keypair;
use solana_signer::Signer;
use support::*;

fn funded(amount: u64) -> (World, Fixture) {
    let mut world = World::new();
    let f = world.created();
    world.fund(&f, amount).unwrap();
    (world, f)
}

#[test]
fn funding_moves_usdc_and_raises_tracked_funds() {
    let mut world = World::new();
    let f = world.created();
    world.fund(&f, 3 * USDC).unwrap();
    let (funder, source) = world.funder(&f, 500 * USDC);
    let ix = fund_ix(fund_accounts(&f, funder.pubkey(), source), 320 * USDC);
    world.send(&[ix], &[&funder]).unwrap();

    assert_eq!(world.token_balance(source), 180 * USDC);
    assert_eq!(world.token_balance(f.vault), 323 * USDC);
    let state = world.allowance(&f);
    assert_eq!(state.tracked_funds, 323 * USDC);
    assert!(state.ever_funded);

    world.fund(&f, 7 * USDC).unwrap();
    assert_eq!(world.allowance(&f).tracked_funds, 330 * USDC);
}

#[test]
fn a_stranger_cannot_make_the_first_funding() {
    let mut world = World::new();
    let f = world.created();
    let (stranger, source) = world.funder(&f, USDC);
    let ix = fund_ix(fund_accounts(&f, stranger.pubkey(), source), 1);
    assert_vault_error(
        world.send(&[ix], &[&stranger]),
        VaultError::FirstFundingNotSender,
    );
    assert!(!world.allowance(&f).ever_funded);
}

#[test]
fn funding_zero_is_refused() {
    let mut world = World::new();
    let f = world.created();
    assert_vault_error(world.fund(&f, 0), VaultError::ZeroAmount);
}

#[test]
fn a_direct_transfer_adds_nothing_to_tracked_funds() {
    let (mut world, f) = funded(1_000 * USDC);
    world.withdraw(&f, 600 * USDC).unwrap();
    world.send_directly(&f, 600 * USDC);
    assert_eq!(world.allowance(&f).tracked_funds, 400 * USDC);
}

#[test]
fn funding_after_a_direct_transfer_counts_only_what_was_funded() {
    let (mut world, f) = funded(100 * USDC);
    world.send_directly(&f, 37 * USDC);
    world.fund(&f, 11 * USDC).unwrap();
    assert_eq!(world.allowance(&f).tracked_funds, 111 * USDC);
    assert_eq!(world.token_balance(f.vault), 148 * USDC);
}

#[test]
fn a_withdrawal_can_take_direct_and_tracked_funds_together() {
    let (mut world, f) = funded(1_000 * USDC);
    world.send_directly(&f, 600 * USDC);
    world.withdraw(&f, 900 * USDC).unwrap();
    assert_eq!(world.allowance(&f).tracked_funds, 700 * USDC);
}

#[test]
fn a_withdrawal_takes_direct_transfers_first() {
    let (mut world, f) = funded(1_000 * USDC);
    world.send_directly(&f, 600 * USDC);
    world.withdraw(&f, 600 * USDC).unwrap();
    assert_eq!(world.allowance(&f).tracked_funds, 1_000 * USDC);
    assert_eq!(world.token_balance(f.vault), 1_000 * USDC);
}

#[test]
fn the_whole_balance_can_leave_including_direct_transfers() {
    let (mut world, f) = funded(250 * USDC);
    world.send_directly(&f, 13 * USDC);
    assert_vault_error(
        world.withdraw(&f, 263 * USDC + 1),
        VaultError::InsufficientVaultBalance,
    );
    world.withdraw(&f, 263 * USDC).unwrap();
    assert_eq!(world.token_balance(ata(f.wallet, f.mint)), 263 * USDC);
    assert_eq!(world.token_balance(f.vault), 0);
    assert_eq!(world.allowance(&f).tracked_funds, 0);
}

#[test]
fn withdrawing_zero_is_refused() {
    let (mut world, f) = funded(10 * USDC);
    assert_vault_error(world.withdraw(&f, 0), VaultError::ZeroAmount);
}

#[test]
fn a_pause_does_not_block_withdrawal() {
    let (mut world, f) = funded(10 * USDC);
    world.edit_allowance(&f, |a| a.paused = true);
    world.withdraw(&f, 4 * USDC).unwrap();
    assert_eq!(world.token_balance(ata(f.wallet, f.mint)), 4 * USDC);
}

#[test]
fn a_withdrawal_to_any_other_token_account_is_refused() {
    let (mut world, f) = funded(10 * USDC);
    // The sender's own account and a second account of the right wallet are refused alike.
    let other = ata(f.sender.pubkey(), f.mint);
    for owner in [f.sender.pubkey(), f.wallet] {
        world.edit_token_account(other, |a| a.owner = owner);
        let mut accounts = withdraw_accounts(&f);
        accounts.destination = other;
        let ix = withdraw_ix(accounts, USDC);
        assert_vault_error(
            world.send(&[ix], &[&f.sender]),
            VaultError::WrongWithdrawalAccount,
        );
    }
}

#[test]
fn a_withdrawal_to_another_wallet_is_refused() {
    let (mut world, f) = funded(10 * USDC);
    let thief = Keypair::new().pubkey();
    let mut accounts = withdraw_accounts(&f);
    accounts.withdrawal_wallet = thief;
    accounts.destination = ata(thief, f.mint);
    let ix = withdraw_ix(accounts, USDC);
    assert_vault_error(
        world.send(&[ix], &[&f.sender]),
        VaultError::WrongWithdrawalWallet,
    );
}

fn pending(amount: u64) -> impl FnOnce(&mut allowance_vault::Allowance) {
    move |a| a.pending_claim = Some(PendingClaim { number: 0, amount })
}

#[test]
fn leaving_exactly_the_pending_amount_keeps_the_rules_version() {
    let (mut world, f) = funded(500 * USDC);
    world.edit_allowance(&f, pending(180 * USDC));
    world.withdraw(&f, 320 * USDC).unwrap();
    assert_eq!(world.allowance(&f).rules_version, 1);
}

#[test]
fn leaving_one_unit_less_than_the_pending_amount_raises_the_rules_version() {
    let (mut world, f) = funded(500 * USDC);
    world.edit_allowance(&f, pending(180 * USDC));
    world.withdraw(&f, 320 * USDC + 1).unwrap();
    let state = world.allowance(&f);
    assert_eq!(state.rules_version, 2);
    // Only approve and capture use the claim; withdrawal leaves it for anyone to cancel.
    assert!(state.pending_claim.is_some());
}

#[test]
fn a_closed_withdrawal_account_is_created_again_at_the_senders_cost() {
    let (mut world, f) = funded(50 * USDC);
    world.withdraw(&f, 20 * USDC).unwrap();
    let account = ata(f.wallet, f.mint);
    world.close_token_account(account);
    assert_eq!(world.lamports(account), 0);

    let before = world.lamports(f.sender.pubkey());
    world.withdraw(&f, 30 * USDC).unwrap();
    assert_eq!(world.token_balance(account), 30 * USDC);
    assert!(before - world.lamports(f.sender.pubkey()) >= world.lamports(account));
}

#[test]
fn lamports_on_the_missing_withdrawal_account_do_not_block_creation() {
    let (mut world, f) = funded(50 * USDC);
    world.set_lamports(ata(f.wallet, f.mint), 1);
    world.withdraw(&f, 30 * USDC).unwrap();
    assert_eq!(world.token_balance(ata(f.wallet, f.mint)), 30 * USDC);
}

#[test]
fn a_reassigned_withdrawal_account_is_refused() {
    let (mut world, f) = funded(50 * USDC);
    world.withdraw(&f, 20 * USDC).unwrap();
    let account = ata(f.wallet, f.mint);
    let thief = Keypair::new().pubkey();
    world.edit_token_account(account, |a| a.owner = thief);
    assert_vault_error(
        world.withdraw(&f, 30 * USDC),
        VaultError::WithdrawalAccountReassigned,
    );
    assert_eq!(world.token_balance(f.vault), 30 * USDC);
}

#[test]
fn a_stranger_cannot_withdraw() {
    let (mut world, f) = funded(10 * USDC);
    let stranger = world.funded_keypair();
    let mut accounts = withdraw_accounts(&f);
    accounts.sender = stranger.pubkey();
    let ix = withdraw_ix(accounts, USDC);
    assert_vault_error(world.send(&[ix], &[&stranger]), VaultError::NotSender);
}

#[test]
fn a_stranger_cannot_drain_this_vault_through_their_own_allowance() {
    let (mut world, f) = funded(10 * USDC);
    let theirs = world.created();
    let mut accounts = withdraw_accounts(&theirs);
    accounts.vault = f.vault;
    let ix = withdraw_ix(accounts, USDC);
    assert_anchor_error(
        world.send(&[ix], &[&theirs.sender]),
        ErrorCode::ConstraintSeeds,
    );
}

#[test]
fn withdrawal_refuses_the_wrong_mint_and_token_program() {
    let (mut world, f) = funded(10 * USDC);
    let other_mint = world.create_mint(TOKEN, 6);
    let token_2022_mint = world.create_mint(TOKEN_2022, 6);

    let mut accounts = withdraw_accounts(&f);
    accounts.mint = other_mint;
    accounts.destination = ata(f.wallet, other_mint);
    let ix = withdraw_ix(accounts, USDC);
    assert_vault_error(world.send(&[ix], &[&f.sender]), VaultError::WrongMint);

    let mut accounts = withdraw_accounts(&f);
    accounts.mint = token_2022_mint;
    let ix = withdraw_ix(accounts, USDC);
    assert_anchor_error(
        world.send(&[ix], &[&f.sender]),
        ErrorCode::AccountOwnedByWrongProgram,
    );

    for fake in [TOKEN_2022, Pubkey::new_unique()] {
        let mut accounts = withdraw_accounts(&f);
        accounts.token_program = fake;
        let ix = withdraw_ix(accounts, USDC);
        assert_anchor_error(world.send(&[ix], &[&f.sender]), ErrorCode::InvalidProgramId);
    }
}

#[test]
fn funding_refuses_the_wrong_mint() {
    let mut world = World::new();
    let f = world.created();
    let mut other = world.plan();
    other.mint = world.create_mint(TOKEN, 6);
    let (funder, source) = world.funder(&other, 10 * USDC);

    // Another mint named as the mint.
    let mut accounts = fund_accounts(&f, funder.pubkey(), source);
    accounts.mint = other.mint;
    let ix = fund_ix(accounts, USDC);
    assert_vault_error(world.send(&[ix], &[&funder]), VaultError::WrongMint);

    // The right mint, but a source of another mint.
    let ix = fund_ix(fund_accounts(&f, funder.pubkey(), source), USDC);
    assert_vault_error(world.send(&[ix], &[&funder]), VaultError::WrongMint);
}

#[test]
fn funding_refuses_token_2022_and_a_fake_token_program() {
    let mut world = World::new();
    let f = world.created();
    let mut other = world.plan();
    other.mint = world.create_mint(TOKEN_2022, 6);
    let funder = world.funded_keypair();
    let source_2022 = world.create_ata(funder.pubkey(), other.mint);

    let mut accounts = fund_accounts(&f, funder.pubkey(), source_2022);
    accounts.mint = other.mint;
    let ix = fund_ix(accounts, USDC);
    assert_anchor_error(
        world.send(&[ix], &[&funder]),
        ErrorCode::AccountOwnedByWrongProgram,
    );

    let (funder, source) = world.funder(&f, 10 * USDC);
    for fake in [TOKEN_2022, Pubkey::new_unique()] {
        let mut accounts = fund_accounts(&f, funder.pubkey(), source);
        accounts.token_program = fake;
        let ix = fund_ix(accounts, USDC);
        assert_anchor_error(world.send(&[ix], &[&funder]), ErrorCode::InvalidProgramId);
    }
}

#[test]
fn funding_cannot_credit_one_allowance_with_another_ones_vault() {
    let mut world = World::new();
    let f = world.created();
    let theirs = world.created();
    let (funder, source) = world.funder(&f, 10 * USDC);
    let mut accounts = fund_accounts(&f, funder.pubkey(), source);
    accounts.vault = theirs.vault;
    let ix = fund_ix(accounts, USDC);
    assert_anchor_error(world.send(&[ix], &[&funder]), ErrorCode::ConstraintSeeds);
}

#[test]
fn the_reserve_pays_back_exactly_what_the_sender_asks() {
    let mut world = World::new();
    let f = world.created();
    let before = world.lamports(f.sender.pubkey());
    let fee = 5_000;
    world.withdraw_rent(&f, 3_000_000).unwrap();
    assert_eq!(world.lamports(f.reserve), RESERVE - 3_000_000);
    assert_eq!(world.lamports(f.sender.pubkey()), before + 3_000_000 - fee);
    world.withdraw_rent(&f, RESERVE - 3_000_000).unwrap();
    assert_eq!(world.lamports(f.reserve), 0);
}

#[test]
fn taking_everything_works_although_a_stranger_added_a_lamport() {
    let mut world = World::new();
    let f = world.created();
    world.set_lamports(f.reserve, RESERVE + 1);
    world.withdraw_rent(&f, None).unwrap();
    assert_eq!(world.lamports(f.reserve), 0);
    assert_vault_error(world.withdraw_rent(&f, None), VaultError::ZeroAmount);
}

#[test]
fn the_reserve_cannot_be_left_with_dust() {
    let mut world = World::new();
    let f = world.created();
    let rent = world.svm.minimum_balance_for_rent_exemption(0);
    assert_vault_error(
        world.withdraw_rent(&f, RESERVE - rent + 1),
        VaultError::ReserveNotRentExempt,
    );
    world.withdraw_rent(&f, RESERVE - rent).unwrap();
    assert_eq!(world.lamports(f.reserve), rent);
}

#[test]
fn the_reserve_refuses_zero_and_more_than_it_holds() {
    let mut world = World::new();
    let f = world.created();
    assert_vault_error(world.withdraw_rent(&f, 0), VaultError::ZeroAmount);
    assert_vault_error(
        world.withdraw_rent(&f, RESERVE + 1),
        VaultError::InsufficientReserve,
    );
}

#[test]
fn a_stranger_cannot_withdraw_rent() {
    let mut world = World::new();
    let f = world.created();
    let stranger = world.funded_keypair();
    let mut accounts = withdraw_rent_accounts(&f);
    accounts.sender = stranger.pubkey();
    let ix = withdraw_rent_ix(accounts, RESERVE);
    assert_vault_error(world.send(&[ix], &[&stranger]), VaultError::NotSender);
}

#[test]
fn a_stranger_cannot_take_this_reserve_through_their_own_allowance() {
    let mut world = World::new();
    let f = world.created();
    let theirs = world.created();
    let mut accounts = withdraw_rent_accounts(&theirs);
    accounts.rent_reserve = f.reserve;
    let ix = withdraw_rent_ix(accounts, RESERVE);
    assert_anchor_error(
        world.send(&[ix], &[&theirs.sender]),
        ErrorCode::ConstraintSeeds,
    );
}
