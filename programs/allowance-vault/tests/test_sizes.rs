//! Keeps the sizes in `docs/04-accounts.md` true.

use allowance_vault::{Allowance, Route};
use anchor_lang::{Discriminator, Space};

#[test]
fn account_sizes_match_the_docs() {
    assert_eq!(Allowance::DISCRIMINATOR.len() + Allowance::INIT_SPACE, 282);
    assert_eq!(Route::DISCRIMINATOR.len() + Route::INIT_SPACE, 109);
}
