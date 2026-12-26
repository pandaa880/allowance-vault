# States every page shares

## A payment or a change, from press to final

The same block everywhere, in the place where the person pressed. It is not a toast: it does not cover anything and does not go away by itself.

```mermaid
stateDiagram-v2
  [*] --> Sent
  Sent --> Confirmed
  Confirmed --> Final
  Sent --> Unknown: no clear answer
  Confirmed --> Unknown
  Unknown --> Confirmed: found again
  Unknown --> Final
  Unknown --> Expired: expiry is proven
  Sent --> Refused
  Expired --> Sent: the person presses Try again
```

| Outcome (ADR 0017)   | Page                                    | May a new one be signed?              |
| -------------------- | --------------------------------------- | ------------------------------------- |
| `landed`             | Final                                   | done                                  |
| `failed`, `rejected` | Refused, with the reason in plain words | yes                                   |
| `expired`            | "This did not go through"               | yes                                   |
| `unknown`            | "We do not know yet if this worked"     | **no, and there is no button for it** |

## States

The samples use "Add money". Every state has a name. In the table, amounts, names and times are samples, **bold** is the one main action, and "off" means disabled.

| State             | When                                                                | Words, in order                                                                                                                                                                                                                                                                                                  | Actions                                |
| ----------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `tx-sent`         | the bytes are out                                                   | Add money<br>Adding $200<br>Sent<br>Confirmed<br>Final<br>The network has it. Nothing is certain yet.                                                                                                                                                                                                            | Back to the allowance                  |
| `tx-confirmed`    | seen as confirmed                                                   | Add money<br>Adding $200<br>Sent<br>Confirmed<br>Final<br>It is in, but not final yet. Final means the network can no longer undo it.                                                                                                                                                                            | Back to the allowance                  |
| `tx-final`        | `landed`                                                            | Add money<br>$200 added<br>Sent<br>Confirmed<br>Final<br>Final means the network can no longer undo it.                                                                                                                                                                                                          | **Back to the allowance**              |
| `tx-unknown`      | `unknown`                                                           | Add money<br>We do not know yet if this worked<br>The network has not given a clear answer. The $200 may have moved or not.<br>We keep checking the same request, so it cannot happen twice. Until we know, you cannot start another payment here.<br>You can close this page. We pick it up when you come back. | **Check now**                          |
| `tx-expired`      | `expired`                                                           | Add money<br>This did not go through<br>The network did not take it in time, and now it never can. The $200 did not move.                                                                                                                                                                                        | **Try again**<br>Back to the allowance |
| `tx-failed`       | `failed` or `rejected`; the sentence comes from the program's error | Add money<br>The network refused this<br>Another request was opened a moment before. No money moved.                                                                                                                                                                                                             | **See the open request**               |
| `tx-paused-other` | another `fund` or `withdraw` of this person is `unknown`            | Add money<br>One payment is still being checked<br>We do not know yet if your last $200 went in. You can add more once we do.                                                                                                                                                                                    | See it<br>**Add money (off)**          |
| `loading`         | rows are not there yet, after 150 ms                                | Meera’s allowance                                                                                                                                                                                                                                                                                                | none                                   |
| `offline`         | the browser is offline and older rows are there                     | Meera’s allowance<br>You are offline<br>This is how it looked at 9:52. Payments and changes wait until you are back.                                                                                                                                                                                             | none                                   |
| `node-down`       | no answer and older rows are there                                  | Meera’s allowance<br>The network does not answer<br>This is how it looked at 9:52. The money is safe there. We keep trying.                                                                                                                                                                                      | Try now                                |
| `node-down-empty` | no answer and nothing to show                                       | Meera’s allowance<br>The network does not answer<br>We cannot show the allowance right now. The money is safe there.                                                                                                                                                                                             | **Try again**                          |
| `wrong-network`   | the server's cluster check failed                                   | Meera’s allowance<br>This page is connected to the wrong network<br>We stopped before anything was sent. This is our mistake, and you cannot fix it here.                                                                                                                                                        | **Watch the 2-minute video**           |
| `sponsor-empty`   | the sponsor cannot pay, in the middle of a demo                     | Meera’s allowance<br>The demo is out of fuel<br>We pay the network fees, and that money is used up. New steps wait until it is refilled by hand. Taking money back still works: Rohan pays that small fee.                                                                                                       | none                                   |
| `rate-limited`    | the rate limit answered                                             | Hello, Meera<br>Too many steps from your network<br>Wait about a minute, then press the button again. Nothing was sent.<br>How much do you need?<br>Up to $360 this month. Above $150, Kavita has to approve.<br>What is it for?                                                                                 | **Ask for money**                      |
| `not-found`       | unknown address                                                     | Page not found<br>Nothing lives at this address<br>The link may be old or mistyped.                                                                                                                                                                                                                              | **Go to the start**                    |
| `error`           | anything not foreseen                                               | Something went wrong<br>This page could not be shown<br>If a payment was under way, it is not lost and will not happen twice. Your keys are still in this browser.                                                                                                                                               | **Try again**                          |

## Rules

- **"No money moved" is a claim.** Write it only for `failed`, `rejected` and `expired`.
- While a `fund` or `withdraw` is `unknown`, that person cannot start another one. The button is off and a note next to it says why.
- **Old data is better than none.** Offline or without an answer, the last known view stays, with the time it is from. Buttons that would send are off.
- Out of fuel is not out of money. Reading works, and taking money back stays possible (question 4 in [REVIEW.md](REVIEW.md)).
- The rate limit counts signing, the gift and messages together, so its text never says "typed requests". What was typed stays in the form.
- The wrong network is our mistake. No button pretends that the visitor can fix it.
- `error` never shows the error: it could hold a link with a key.

## Acceptance checks

- [ ] Drop the answer after sending: `tx-unknown`, no second signature, then the true outcome.
- [ ] Reload in each state: the same state comes back.
- [ ] Each change is read out once by a screen reader. Focus does not jump unless the pressed button is gone.
- [ ] Offline and back: the note leaves by itself, and the buttons work again.
