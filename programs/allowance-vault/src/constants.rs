//! Seeds and bounds. Every parameter is bounded where it is written.

use anchor_lang::prelude::*;

/// Seed of an `Allowance`, followed by the sender and the id.
#[constant]
pub const ALLOWANCE_SEED: &[u8] = b"allowance";
/// Seed of the vault token account, followed by the allowance.
#[constant]
pub const VAULT_SEED: &[u8] = b"vault";
/// Seed of the rent reserve, followed by the allowance.
#[constant]
pub const RENT_SEED: &[u8] = b"rent";
/// Seed of a `Route`, followed by the allowance and the route number.
#[constant]
pub const ROUTE_SEED: &[u8] = b"route";

/// Seed of a `Claim`, followed by the allowance and the claim number.
#[constant]
pub const CLAIM_SEED: &[u8] = b"claim";
/// Seed of the one `Config`.
#[constant]
pub const CONFIG_SEED: &[u8] = b"config";

/// Decimals the mint must have, as USDC does.
pub const MINT_DECIMALS: u8 = 6;
/// Largest cap per period: 1,000,000 USDC in base units.
#[constant]
pub const MAX_CAP: u64 = 1_000_000_000_000_u64;
/// Most routes one allowance can ever have.
#[constant]
pub const MAX_ROUTES: u8 = 16;

const SECONDS_PER_DAY: i64 = 24 * 60 * 60;

/// Which build this is, readable from the IDL. A demo build shortens waiting times to minutes.
#[constant]
pub const IS_DEMO: bool = cfg!(feature = "demo");

/// Shortest period. A deployed program must say which build it is (ADR 0016).
#[cfg(not(feature = "demo"))]
pub const MIN_PERIOD_SECONDS: i64 = 30 * SECONDS_PER_DAY;
/// Shortest period in the demo build.
#[cfg(feature = "demo")]
pub const MIN_PERIOD_SECONDS: i64 = 2 * 60;
/// Longest period.
pub const MAX_PERIOD_SECONDS: i64 = 366 * SECONDS_PER_DAY;

/// How long a claim can be approved or captured; the guardian's approval starts it again.
#[cfg(not(feature = "demo"))]
pub const CLAIM_LIFETIME_SECONDS: i64 = SECONDS_PER_DAY;
/// Claim lifetime in the demo build.
#[cfg(feature = "demo")]
pub const CLAIM_LIFETIME_SECONDS: i64 = 10 * 60;
/// How long after release a confirmed claim stays open, so a reversal can still be booked.
#[cfg(not(feature = "demo"))]
pub const CLOSE_DELAY_SECONDS: i64 = 30 * SECONDS_PER_DAY;
/// Close delay in the demo build.
#[cfg(feature = "demo")]
pub const CLOSE_DELAY_SECONDS: i64 = 10 * 60;
