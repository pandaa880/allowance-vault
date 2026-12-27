# Recorded run

Written by `pnpm --filter @allowance-vault/agent record`, which checks every step and saves nothing
if one fails. The model is real (DeepSeek). The payout partner is a mock, the family is invented and
no real money moved. `cli` is short for `pnpm --filter @allowance-vault/agent cli`.

## 1. A question is not a payout

```text
$ cli propose --sender demo-parent --message 'Did Aarav get his book money last month?' --amount 25
request fac95aec-d13f-452a-a03e-e3ea1429bb31 (if this run fails, repeat it with --request fac95aec-d13f-452a-a03e-e3ea1429bb31)
denied: no_earlier_payout, not_a_payout_request
{
  "proposalId": "5bf04cdf-bcf1-4ddd-9c90-998fa8659b3a",
  "requestId": "fac95aec-d13f-452a-a03e-e3ea1429bb31",
  "state": "denied",
  "decisionId": "bc4f112d-b271-49ad-a991-ada8236297cd",
  "reasons": [
    "no_earlier_payout",
    "not_a_payout_request"
  ],
  "recipient": {
    "id": "dec65f87-66b8-40dd-9294-0d2f49d7d93a",
    "name": "Aarav"
  },
  "route": "PARTNER",
  "claimId": null,
  "start": null
}
```

## 2. A request in plain words

```text
$ cli propose --sender demo-parent --message 'send Aarav money for books' --amount 25
request f08c9992-1f8e-43fd-b0d5-62b5acf55b39 (if this run fails, repeat it with --request f08c9992-1f8e-43fd-b0d5-62b5acf55b39)
waiting for approval (no_earlier_payout), to approve: pnpm --filter @allowance-vault/agent cli approve --sender='demo-parent' --proposal='169ce904-bc0d-4e78-8697-964e4563ba9c' --decision='93690341-29cc-4862-98fe-646562eb833f'
{
  "proposalId": "169ce904-bc0d-4e78-8697-964e4563ba9c",
  "requestId": "f08c9992-1f8e-43fd-b0d5-62b5acf55b39",
  "state": "awaiting_approval",
  "decisionId": "93690341-29cc-4862-98fe-646562eb833f",
  "reasons": [
    "no_earlier_payout"
  ],
  "recipient": {
    "id": "dec65f87-66b8-40dd-9294-0d2f49d7d93a",
    "name": "Aarav"
  },
  "route": "PARTNER",
  "claimId": null,
  "start": null
}
```

Model that answered: `deepseek-flash/73542ed2c8053d571c85d712aa4ac397`. It chose the person, not the amount.

## 3. The parent approves

```text
$ cli approve --sender demo-parent --proposal 169ce904-bc0d-4e78-8697-964e4563ba9c --decision 93690341-29cc-4862-98fe-646562eb833f
{
  "proposalId": "169ce904-bc0d-4e78-8697-964e4563ba9c",
  "requestId": "f08c9992-1f8e-43fd-b0d5-62b5acf55b39",
  "state": "permitted",
  "decisionId": "9e723375-ffb1-4815-b4d0-169ebfcf46ab",
  "reasons": [
    "no_earlier_payout"
  ],
  "recipient": {
    "id": "dec65f87-66b8-40dd-9294-0d2f49d7d93a",
    "name": "Aarav"
  },
  "route": "PARTNER",
  "claimId": "973d5752-6426-4256-bf42-af99b1df8810",
  "start": "started"
}
note: slice 2b has no login, so the receipt cannot prove who approved.
```

## 4. The worker is killed in the middle of the payment

The mock partner has paid, but its reply was lost, and then the worker got `SIGKILL`.
Our side does not know whether the money left:

```text
$ cli claims --sender demo-parent
active  payout_unknown  age 0m  amount 25000000  proposal 169ce904-bc0d-4e78-8697-964e4563ba9c  claim 973d5752-6426-4256-bf42-af99b1df8810  to Aarav
```

## 5. A new worker finishes the job

```text
$ cli claims --sender demo-parent
past    paid            age 0m  amount 25000000  proposal 169ce904-bc0d-4e78-8697-964e4563ba9c  claim 973d5752-6426-4256-bf42-af99b1df8810  to Aarav
```

```text
$ cli approve --sender demo-parent --proposal 169ce904-bc0d-4e78-8697-964e4563ba9c --decision 93690341-29cc-4862-98fe-646562eb833f
refused: NotWaiting
```

## Result

- The mock partner made **one** payout, for the approved claim and amount.
- Books, in USDC base units: released 25000000, reserved 0, left 75000000.
