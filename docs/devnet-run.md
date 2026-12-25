# The recorded run on chain

devnet · test tokens · the INR payout is simulated

1. An allowance was created on chain and funded with 600 USDC. The cap is 500 USDC
   a month, and claims above 200 USDC need the guardian.
2. The family asked for 240 USDC to a bank account. It waited for the guardian.
3. The guardian approved exactly that amount, route and payee.
4. The partner collected the USDC on chain, waited until that was final, paid the simulated
   INR and confirmed it on chain. The payout started by itself.
5. 35 USDC went straight to the family's wallet in one transaction.
6. The family member needed no SOL: their key still holds none.
7. The chain, the ledger and the partner agreed, and the claim was settled. The wallet
   payment has no partner, so it was only counted.

Program: `CQBUdQmDXbYWFPMv6PtuATqj9ACJvKpF3BiRy58fPtqp` on devnet.
