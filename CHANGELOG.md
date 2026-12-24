# Changelog

## [0.3.0](https://github.com/pandaa880/allowance-vault/compare/v0.2.0...v0.3.0) (2026-12-24)


### Features

* add storage for agent proposals ([#39](https://github.com/pandaa880/allowance-vault/issues/39)) ([9b3de2d](https://github.com/pandaa880/allowance-vault/commit/9b3de2d281f7fc3a98204909d08d42dea7e5d1cd))
* add the agent policy gate ([#38](https://github.com/pandaa880/allowance-vault/issues/38)) ([30cdc24](https://github.com/pandaa880/allowance-vault/commit/30cdc24d88ccf5865cd35c1e8d8014c43a641a04))
* add the agent proposal service ([#40](https://github.com/pandaa880/allowance-vault/issues/40)) ([e0920c2](https://github.com/pandaa880/allowance-vault/commit/e0920c2c30cbfbc2675847ec2ff919976c3de5da))
* add the claim list, worker and operator CLI ([#41](https://github.com/pandaa880/allowance-vault/issues/41)) ([052f3d5](https://github.com/pandaa880/allowance-vault/commit/052f3d57a5af2f7fa3686663d04be767ecb79f8f))
* add the DeepSeek and replay model adapters ([#43](https://github.com/pandaa880/allowance-vault/issues/43)) ([d712608](https://github.com/pandaa880/allowance-vault/commit/d712608cac0b89a7814b04d977a8515ad77eb2b8))
* add the model evals ([#45](https://github.com/pandaa880/allowance-vault/issues/45)) ([d9419a4](https://github.com/pandaa880/allowance-vault/commit/d9419a448b1ade9db109f0333f603d6893e02e17))
* add the propose and migrate commands ([#46](https://github.com/pandaa880/allowance-vault/issues/46)) ([c4b90f1](https://github.com/pandaa880/allowance-vault/commit/c4b90f1f0acd804cdf1f9d7777d5e5b07ba026fb))


### Bug Fixes

* make the payout drive stricter ([#44](https://github.com/pandaa880/allowance-vault/issues/44)) ([a0c1027](https://github.com/pandaa880/allowance-vault/commit/a0c1027d01596212a0c13d9fb6bb52a845f31ce1))

## [0.2.0](https://github.com/pandaa880/allowance-vault/compare/v0.1.0...v0.2.0) (2026-12-22)


### Features

* **ledger:** reversals, cap restore and fx adjustments ([#24](https://github.com/pandaa880/allowance-vault/issues/24)) ([98b87fe](https://github.com/pandaa880/allowance-vault/commit/98b87feb5de8d7c873b1d2f455e537ff6ee26378))
* **ledger:** store confirmed rates, quote policy and bound quotes ([#29](https://github.com/pandaa880/allowance-vault/issues/29)) ([16c8bf8](https://github.com/pandaa880/allowance-vault/commit/16c8bf8935c41d69f56fa8cc5d2258a146dda035))
* **mock-partner:** FX quotes, payout reversals and statements ([#23](https://github.com/pandaa880/allowance-vault/issues/23)) ([c542c0b](https://github.com/pandaa880/allowance-vault/commit/c542c0be0168d8482b76bec84e6d49291968a84a))
* **payout-workflow:** quote, hold and re-confirm before paying ([#30](https://github.com/pandaa880/allowance-vault/issues/30)) ([382b52b](https://github.com/pandaa880/allowance-vault/commit/382b52bd2a3ccf13ef689f1d32f7e07f76201ec2))
* **payout-workflow:** webhook receiver and reversal workflow ([#26](https://github.com/pandaa880/allowance-vault/issues/26)) ([07269f4](https://github.com/pandaa880/allowance-vault/commit/07269f4598073fc99e7cbf0116079ca8da5bc491))
* **reconciliation:** apply mode for verified matches and missed reversals ([#28](https://github.com/pandaa880/allowance-vault/issues/28)) ([6db757d](https://github.com/pandaa880/allowance-vault/commit/6db757db835826b1f52e6bbd24e3de0a476c2605))
* **reconciliation:** mismatch report between ledger and partner statement ([#27](https://github.com/pandaa880/allowance-vault/issues/27)) ([ade42f3](https://github.com/pandaa880/allowance-vault/commit/ade42f3572c8ab27f1677ee9a29d8edf676462d5))

## 0.1.0 (2026-12-03)


### Features

* **ledger:** claim records, status history and the L1 claim guard ([#11](https://github.com/pandaa880/allowance-vault/issues/11)) ([624a279](https://github.com/pandaa880/allowance-vault/commit/624a27971948c1791ab76775f5ef37b8d9bb3a7b))
* **ledger:** double-entry journal with idempotent posting ([#1](https://github.com/pandaa880/allowance-vault/issues/1)) ([7800754](https://github.com/pandaa880/allowance-vault/commit/78007541ffd520ca108c77bd09652248c5b5051f))
* **ledger:** return expected refusals as Result values ([#4](https://github.com/pandaa880/allowance-vault/issues/4)) ([2a67af8](https://github.com/pandaa880/allowance-vault/commit/2a67af829d2af4bcf203b9f173a883f63136371d))
* **mock-partner:** payout partner API with debit-then-timeout faults ([#5](https://github.com/pandaa880/allowance-vault/issues/5)) ([056e0f2](https://github.com/pandaa880/allowance-vault/commit/056e0f255acb68e3ad2ba34cae52ff3dc9740d9b))
* **mock-partner:** signed payout webhooks (Standard Webhooks) ([#6](https://github.com/pandaa880/allowance-vault/issues/6)) ([0cf0191](https://github.com/pandaa880/allowance-vault/commit/0cf0191c772294a8d2eb4bdb7d3ac3ced9c07868))
* **payout-workflow:** claim lifecycle transition table ([#8](https://github.com/pandaa880/allowance-vault/issues/8)) ([2da249d](https://github.com/pandaa880/allowance-vault/commit/2da249d70180809796e3c81cd71aef28edd65f79))
* **payout-workflow:** pay each claim exactly once with a Temporal workflow ([#12](https://github.com/pandaa880/allowance-vault/issues/12)) ([b986fb8](https://github.com/pandaa880/allowance-vault/commit/b986fb852836ed5bd5be74a33bf2db9e60a17d19))


### Bug Fixes

* **program:** load SBPF v3 builds in LiteSVM tests ([#3](https://github.com/pandaa880/allowance-vault/issues/3)) ([7dd65c4](https://github.com/pandaa880/allowance-vault/commit/7dd65c4936de03a3192ebe90cb941f430c924e1e))
