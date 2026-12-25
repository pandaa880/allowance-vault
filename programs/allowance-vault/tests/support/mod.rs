//! A LiteSVM world with one mint, and builders for every instruction. Builders return the account
//! list as a struct, so a test can swap one account before sending.
#![allow(dead_code, unused_imports)] // each test binary uses its own part

use std::{cell::RefCell, collections::HashMap};

use anchor_lang::{
    prelude::{Clock, Pubkey},
    solana_program::{
        instruction::Instruction, program_pack::Pack, system_instruction, system_program,
    },
    AccountDeserialize, AccountSerialize, AnchorDeserialize, Discriminator, InstructionData,
    ToAccountMetas,
};
use anchor_spl::{
    associated_token::{
        get_associated_token_address_with_program_id,
        spl_associated_token_account::instruction::create_associated_token_account,
    },
    token::spl_token,
    token_2022::spl_token_2022,
};
use litesvm::{types::TransactionMetadata, LiteSVM};
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;

use allowance_vault::{
    accounts, instruction, AddRouteArgs, Allowance, CreateAllowanceArgs, Route, RouteKind,
    VaultError,
};

pub const NOW: i64 = 1_750_000_000;
pub const DAY: i64 = 24 * 60 * 60;
pub const USDC: u64 = 1_000_000;
pub const CAP: u64 = 750 * USDC;
pub const THRESHOLD: u64 = 120 * USDC;
pub const RESERVE: u64 = 7_000_000;

pub const TOKEN: Pubkey = spl_token::ID;
pub const TOKEN_2022: Pubkey = spl_token_2022::ID;

/// A successful transaction with its account keys, needed to read inner instructions.
pub struct Sent {
    pub meta: TransactionMetadata,
    pub keys: Vec<Pubkey>,
}

/// The `Debug` text of a failed transaction's error.
pub type Sending = Result<Sent, String>;

pub struct World {
    pub svm: LiteSVM,
    pub mint_authority: Keypair,
    pub mint: Pubkey,
}

/// One allowance and everyone needed to sign for it.
pub struct Fixture {
    pub sender: Keypair,
    pub wallet: Pubkey,
    pub mint: Pubkey,
    pub args: CreateAllowanceArgs,
    pub allowance: Pubkey,
    pub vault: Pubkey,
    pub reserve: Pubkey,
}

pub fn program_id() -> Pubkey {
    allowance_vault::id()
}

pub fn pda(seeds: &[&[u8]]) -> Pubkey {
    derived(seeds).0
}

/// Addresses and their bumps, by their seeds.
type Derived = HashMap<Vec<Vec<u8>>, (Pubkey, u8)>;

/// The address's canonical bump.
pub fn bump(seeds: &[&[u8]]) -> u8 {
    derived(seeds).1
}

/// Kept per thread: the random runs check the same addresses after every step, and searching for a
/// bump is slow in an unoptimised build.
fn derived(seeds: &[&[u8]]) -> (Pubkey, u8) {
    thread_local! {
        static FOUND: RefCell<Derived> = RefCell::default();
    }
    let key: Vec<Vec<u8>> = seeds.iter().map(|seed| seed.to_vec()).collect();
    FOUND.with_borrow_mut(|found| {
        *found
            .entry(key)
            .or_insert_with(|| Pubkey::find_program_address(seeds, &program_id()))
    })
}

pub fn route_address(allowance: Pubkey, number: u8) -> Pubkey {
    pda(&[b"route", allowance.as_ref(), &[number]])
}

pub fn event_authority() -> Pubkey {
    pda(&[b"__event_authority"])
}

pub fn ata(wallet: Pubkey, mint: Pubkey) -> Pubkey {
    get_associated_token_address_with_program_id(&wallet, &mint, &TOKEN)
}

/// The error text of an instruction refused with `code`.
pub fn refusal(code: u32) -> Option<String> {
    Some(format!("InstructionError(0, Custom({code}))"))
}

pub fn vault(error: VaultError) -> u32 {
    u32::from(error)
}

pub fn anchor(error: anchor_lang::error::ErrorCode) -> u32 {
    u32::from(error)
}

pub fn assert_code(result: Sending, code: u32) {
    let error = result.err().expect("the transaction should fail");
    assert_eq!(Some(error), refusal(code));
}

pub fn assert_vault_error(result: Sending, error: VaultError) {
    assert_code(result, u32::from(error));
}

pub fn assert_anchor_error(result: Sending, error: anchor_lang::error::ErrorCode) {
    assert_code(result, u32::from(error));
}

impl World {
    pub fn new() -> Self {
        let mut svm = LiteSVM::new();
        let bytes = include_bytes!(concat!(
            env!("CARGO_TARGET_TMPDIR"),
            "/../deploy/allowance_vault.so"
        ));
        svm.add_program(program_id(), bytes).unwrap();
        let mut world = Self {
            svm,
            mint_authority: Keypair::new(),
            mint: Pubkey::default(),
        };
        world.set_time(NOW);
        let authority = world.mint_authority.pubkey();
        world.airdrop(authority);
        world.mint = world.create_mint(TOKEN, 6);
        world
    }

    pub fn set_time(&mut self, unix_timestamp: i64) {
        let mut clock = self.svm.get_sysvar::<Clock>();
        clock.unix_timestamp = unix_timestamp;
        self.svm.set_sysvar(&clock);
    }

    pub fn airdrop(&mut self, address: Pubkey) {
        self.svm.airdrop(&address, 10_000_000_000).unwrap();
    }

    pub fn funded_keypair(&mut self) -> Keypair {
        let keypair = Keypair::new();
        self.airdrop(keypair.pubkey());
        keypair
    }

    pub fn lamports(&self, address: Pubkey) -> u64 {
        self.svm.get_account(&address).map_or(0, |a| a.lamports)
    }

    /// Puts lamports on an address without a transaction, as a stranger's dust would.
    pub fn set_lamports(&mut self, address: Pubkey, lamports: u64) {
        let mut account = self.svm.get_account(&self.mint_authority.pubkey()).unwrap();
        account.lamports = lamports;
        self.svm.set_account(address, account).unwrap();
    }

    /// The first signer pays the fee.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> Sending {
        self.svm.expire_blockhash();
        let blockhash = self.svm.latest_blockhash();
        let message = Message::new_with_blockhash(ixs, Some(&signers[0].pubkey()), &blockhash);
        let keys = message.account_keys.clone();
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(message), signers).unwrap();
        match self.svm.send_transaction(tx) {
            Ok(meta) => Ok(Sent { meta, keys }),
            Err(failed) => Err(format!("{:?}", failed.err)),
        }
    }

    pub fn create_mint(&mut self, token_program: Pubkey, decimals: u8) -> Pubkey {
        let mint = Keypair::new();
        let authority = self.mint_authority.insecure_clone();
        let size = spl_token::state::Mint::LEN;
        let create = system_instruction::create_account(
            &authority.pubkey(),
            &mint.pubkey(),
            self.svm.minimum_balance_for_rent_exemption(size),
            size as u64,
            &token_program,
        );
        // Both token programs share this instruction's layout.
        let mut init = spl_token::instruction::initialize_mint2(
            &TOKEN,
            &mint.pubkey(),
            &authority.pubkey(),
            None,
            decimals,
        )
        .unwrap();
        init.program_id = token_program;
        self.send(&[create, init], &[&authority, &mint])
            .ok()
            .unwrap();
        mint.pubkey()
    }

    /// Creates `owner`'s associated token account and returns it.
    pub fn create_ata(&mut self, owner: Pubkey, mint: Pubkey) -> Pubkey {
        let authority = self.mint_authority.insecure_clone();
        let token_program = self.svm.get_account(&mint).unwrap().owner;
        let ix =
            create_associated_token_account(&authority.pubkey(), &owner, &mint, &token_program);
        self.send(&[ix], &[&authority]).ok().unwrap();
        get_associated_token_address_with_program_id(&owner, &mint, &token_program)
    }

    pub fn mint_to(&mut self, mint: Pubkey, account: Pubkey, amount: u64) {
        let authority = self.mint_authority.insecure_clone();
        let ix = spl_token::instruction::mint_to(
            &TOKEN,
            &mint,
            &account,
            &authority.pubkey(),
            &[],
            amount,
        )
        .unwrap();
        self.send(&[ix], &[&authority]).ok().unwrap();
    }

    pub fn token_balance(&self, account: Pubkey) -> u64 {
        let data = self.svm.get_account(&account).unwrap().data;
        spl_token::state::Account::unpack(&data).unwrap().amount
    }

    /// Changes a token account as its wallet's signature would (the wallets here have no key).
    pub fn edit_token_account(
        &mut self,
        address: Pubkey,
        edit: impl FnOnce(&mut spl_token::state::Account),
    ) {
        let mut account = self.svm.get_account(&address).unwrap();
        let mut state = spl_token::state::Account::unpack(&account.data).unwrap();
        edit(&mut state);
        spl_token::state::Account::pack(state, &mut account.data).unwrap();
        self.svm.set_account(address, account).unwrap();
    }

    /// Removes an account, as closing it would.
    pub fn close_token_account(&mut self, address: Pubkey) {
        let mut account = self.svm.get_account(&address).unwrap();
        account.lamports = 0;
        account.data.clear();
        account.owner = system_program::ID;
        self.svm.set_account(address, account).unwrap();
    }

    pub fn read<T: AccountDeserialize>(&self, address: Pubkey) -> T {
        let account = self.svm.get_account(&address).unwrap();
        assert_eq!(account.owner, program_id());
        T::try_deserialize(&mut account.data.as_slice()).unwrap()
    }

    pub fn allowance(&self, f: &Fixture) -> Allowance {
        self.read(f.allowance)
    }

    pub fn route(&self, address: Pubkey) -> Route {
        self.read(address)
    }

    /// Writes state that no instruction of this version can produce yet.
    pub fn edit_allowance(&mut self, f: &Fixture, edit: impl FnOnce(&mut Allowance)) {
        let mut state = self.allowance(f);
        edit(&mut state);
        let mut bytes = Vec::new();
        state.try_serialize(&mut bytes).unwrap();
        let mut account = self.svm.get_account(&f.allowance).unwrap();
        account.data[..bytes.len()].copy_from_slice(&bytes);
        self.svm.set_account(f.allowance, account).unwrap();
    }

    /// An allowance that has not been created yet, with a sender who can pay for it.
    pub fn plan(&mut self) -> Fixture {
        let sender = self.funded_keypair();
        let wallet = Keypair::new().pubkey();
        let args = CreateAllowanceArgs {
            id: 41,
            spender: Some(Keypair::new().pubkey()),
            guardian: Some(Keypair::new().pubkey()),
            withdrawal_wallet: wallet,
            cap: CAP,
            threshold: THRESHOLD,
            period_anchor: NOW - 100,
            period_length: 30 * DAY,
            rent_lamports: RESERVE,
        };
        let allowance = pda(&[
            b"allowance",
            sender.pubkey().as_ref(),
            &args.id.to_le_bytes(),
        ]);
        Fixture {
            sender,
            wallet,
            mint: self.mint,
            args,
            allowance,
            vault: pda(&[b"vault", allowance.as_ref()]),
            reserve: pda(&[b"rent", allowance.as_ref()]),
        }
    }

    pub fn create(&mut self, f: &Fixture) -> Sending {
        let ix = create_ix(create_accounts(f), f.args.clone());
        self.send(&[ix], &[&f.sender])
    }

    pub fn created(&mut self) -> Fixture {
        let f = self.plan();
        self.create(&f).unwrap();
        f
    }

    /// A funder holding `amount` of the fixture's mint, and their token account.
    pub fn funder(&mut self, f: &Fixture, amount: u64) -> (Keypair, Pubkey) {
        let funder = self.funded_keypair();
        let source = self.create_ata(funder.pubkey(), f.mint);
        self.mint_to(f.mint, source, amount);
        (funder, source)
    }

    /// Funds as the sender, who has to be the first to do it.
    pub fn fund(&mut self, f: &Fixture, amount: u64) -> Sending {
        let mut source = ata(f.sender.pubkey(), f.mint);
        if self.svm.get_account(&source).is_none() {
            source = self.create_ata(f.sender.pubkey(), f.mint);
        }
        self.mint_to(f.mint, source, amount);
        let ix = fund_ix(fund_accounts(f, f.sender.pubkey(), source), amount);
        self.send(&[ix], &[&f.sender])
    }

    /// USDC sent to the vault without `fund`.
    pub fn send_directly(&mut self, f: &Fixture, amount: u64) {
        self.mint_to(f.mint, f.vault, amount);
    }

    pub fn withdraw(&mut self, f: &Fixture, amount: u64) -> Sending {
        let ix = withdraw_ix(withdraw_accounts(f), amount);
        self.send(&[ix], &[&f.sender])
    }

    pub fn withdraw_rent(&mut self, f: &Fixture, amount: impl Into<Option<u64>>) -> Sending {
        let ix = withdraw_rent_ix(withdraw_rent_accounts(f), amount);
        self.send(&[ix], &[&f.sender])
    }

    /// A token account to use as a route's destination.
    pub fn destination(&mut self, mint: Pubkey) -> Pubkey {
        self.create_ata(Keypair::new().pubkey(), mint)
    }

    pub fn add_route(
        &mut self,
        f: &Fixture,
        number: u8,
        kind: RouteKind,
        destination: Pubkey,
        attester: Option<Pubkey>,
    ) -> Sending {
        let ix = add_route_ix(
            add_route_accounts(f, number, destination),
            AddRouteArgs { kind, attester },
        );
        self.send(&[ix], &[&f.sender])
    }
}

fn build(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction::new_with_bytes(program_id(), &data.data(), accounts.to_account_metas(None))
}

pub fn create_accounts(f: &Fixture) -> accounts::CreateAllowance {
    accounts::CreateAllowance {
        sender: f.sender.pubkey(),
        mint: f.mint,
        allowance: f.allowance,
        vault: f.vault,
        rent_reserve: f.reserve,
        token_program: TOKEN,
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn create_ix(accounts: accounts::CreateAllowance, args: CreateAllowanceArgs) -> Instruction {
    build(accounts, instruction::CreateAllowance { args })
}

pub fn add_route_accounts(
    f: &Fixture,
    number: u8,
    destination: Pubkey,
) -> accounts::AddInitialRoute {
    accounts::AddInitialRoute {
        sender: f.sender.pubkey(),
        allowance: f.allowance,
        vault: f.vault,
        rent_reserve: f.reserve,
        destination,
        route: route_address(f.allowance, number),
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn add_route_ix(accounts: accounts::AddInitialRoute, args: AddRouteArgs) -> Instruction {
    build(accounts, instruction::AddInitialRoute { args })
}

pub fn fund_accounts(f: &Fixture, funder: Pubkey, source: Pubkey) -> accounts::Fund {
    accounts::Fund {
        funder,
        allowance: f.allowance,
        mint: f.mint,
        source,
        vault: f.vault,
        token_program: TOKEN,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn fund_ix(accounts: accounts::Fund, amount: u64) -> Instruction {
    build(accounts, instruction::Fund { amount })
}

pub fn withdraw_accounts(f: &Fixture) -> accounts::Withdraw {
    accounts::Withdraw {
        sender: f.sender.pubkey(),
        allowance: f.allowance,
        mint: f.mint,
        vault: f.vault,
        withdrawal_wallet: f.wallet,
        destination: ata(f.wallet, f.mint),
        token_program: TOKEN,
        associated_token_program: anchor_spl::associated_token::ID,
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn withdraw_ix(accounts: accounts::Withdraw, amount: u64) -> Instruction {
    build(accounts, instruction::Withdraw { amount })
}

pub fn withdraw_rent_accounts(f: &Fixture) -> accounts::WithdrawRent {
    accounts::WithdrawRent {
        sender: f.sender.pubkey(),
        allowance: f.allowance,
        rent_reserve: f.reserve,
        system_program: system_program::ID,
        event_authority: event_authority(),
        program: program_id(),
    }
}

pub fn withdraw_rent_ix(
    accounts: accounts::WithdrawRent,
    amount: impl Into<Option<u64>>,
) -> Instruction {
    build(
        accounts,
        instruction::WithdrawRent {
            amount: amount.into(),
        },
    )
}

/// The one event of type `T`, taken from the self-call and never from the logs.
pub fn event<T: AnchorDeserialize + Discriminator>(sent: &Sent) -> T {
    let tag = anchor_lang::event::EVENT_IX_TAG_LE;
    let mut found = sent.meta.inner_instructions[0].iter().filter_map(|inner| {
        let ix = &inner.instruction;
        if sent.keys[usize::from(ix.program_id_index)] != program_id() {
            return None;
        }
        let body = ix.data.strip_prefix(tag)?;
        body.strip_prefix(T::DISCRIMINATOR)
    });
    let mut data = found
        .next()
        .expect("no such event in the inner instructions");
    assert!(found.next().is_none(), "the event was emitted twice");
    let event = T::deserialize(&mut data).unwrap();
    assert!(data.is_empty(), "the event has unread bytes");
    event
}

mod claims;
pub use claims::*;

mod rules;
pub use rules::*;
