//! Keeps the sizes in `docs/04-accounts.md` true.

use allowance_vault::{Allowance, Claim, Config, PendingChange, Route};
use anchor_lang::{Discriminator, Space};

#[test]
fn account_sizes_match_the_docs() {
    assert_eq!(Allowance::DISCRIMINATOR.len() + Allowance::INIT_SPACE, 310);
    assert_eq!(Route::DISCRIMINATOR.len() + Route::INIT_SPACE, 109);
    assert_eq!(
        PendingChange::DISCRIMINATOR.len() + PendingChange::INIT_SPACE,
        124
    );
}

#[test]
fn claim_and_config_sizes_match_the_docs() {
    assert_eq!(Claim::DISCRIMINATOR.len() + Claim::INIT_SPACE, 228);
    assert_eq!(Config::DISCRIMINATOR.len() + Config::INIT_SPACE, 57);
}
