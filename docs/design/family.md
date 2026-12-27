# Family: ask and receive

Meera's view. It has to stand alone: with a link, this is the whole app.

```mermaid
stateDiagram-v2
  [*] --> Form
  Form --> Sending: ask
  Sending --> OnItsWay: up to the approval line
  Sending --> Waiting: above it
  Waiting --> OnItsWay: approved
  Waiting --> Declined
  Waiting --> NoAnswer: 10 minutes
  Waiting --> RulesChanged
  Waiting --> Form: cancelled
  OnItsWay --> Received: final
  Declined --> Form
  NoAnswer --> Form
  RulesChanged --> Form
```

## Screens

- **Form:** the amount, what it is for, one button. Nothing is selected for "What is it for?", because a guardian reads it as Meera's choice.
- **Waiting:** the amount, the time left and "Cancel the request". It says that Kavita gets no message, because the app cannot send one.
- **Endings:** each names who or what ended it, whether money moved and what counts again for the month. All lead to "Ask again".
- **Receipt:** a page with an address of its own. The transaction sits in a fold for engineers.

## States

Every state has a name. In the table, amounts, names and times are samples, **bold** is the one main action, and "off" means disabled.

| State                  | When                                                   | Words, in order                                                                                                                                                                                                                                                                                                                                                                                                             | Actions                                            |
| ---------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `family`               | first visit in a demo where one person plays everybody | Hello, Meera<br>You are Meera now. Ask for $200 and choose what it is for.<br>How much do you need?<br>Up to $400 this month. Above $150, Kavita has to approve.<br>What is it for?                                                                                                                                                                                                                                         | **Ask for money**                                  |
| `family-form`          | every other visit                                      | Hello, Meera<br>How much do you need?<br>Up to $360 this month. Above $150, Kavita has to approve.<br>What is it for?                                                                                                                                                                                                                                                                                                       | **Ask for money**                                  |
| `family-errors`        | submitted with mistakes                                | Hello, Meera<br>How much do you need?<br>Only $360 is left this month<br>Up to $360 this month. Above $150, Kavita has to approve.<br>What is it for?<br>Choose what it is for                                                                                                                                                                                                                                              | **Ask for money**                                  |
| `family-sending`       | the request is on its way                              | Hello, Meera<br>Asking for $200<br>Sent<br>Confirmed<br>Final<br>The network has your request.                                                                                                                                                                                                                                                                                                                              | none                                               |
| `family-waiting`       | above the approval line, not decided                   | Hello, Meera<br>Now be Kavita and decide about this request.<br>Waiting for Kavita<br>$200<br>School<br>Closes by itself in: 9:48<br>Kavita gets no message. Tell Kavita that you asked.                                                                                                                                                                                                                                    | **Decide as Kavita**<br>Cancel the request         |
| `family-arriving`      | released, confirmed, not final                         | Hello, Meera<br>$200<br>On its way to your wallet<br>Sent<br>Confirmed<br>Final<br>The network confirmed it. It counts as received when it is final.                                                                                                                                                                                                                                                                        | none                                               |
| `family-received`      | final                                                  | Hello, Meera<br>Received<br>$200<br>School, from Rohan                                                                                                                                                                                                                                                                                                                                                                      | See the receipt<br>**Ask for something else**      |
| `request-declined`     | the guardian declined                                  | Hello, Meera<br>Declined by Kavita<br>$180<br>Home<br>No money moved. The $180 counts as unused again for this month. Kavita cannot leave a reason here, so ask why.                                                                                                                                                                                                                                                        | **Ask again**                                      |
| `request-expired`      | the time is over                                       | Hello, Meera<br>Closed, no answer<br>$220<br>Medicine<br>Kavita did not decide within 10 minutes. No money moved, and you can ask again.                                                                                                                                                                                                                                                                                    | **Ask again**                                      |
| `request-changed`      | a rule changed while it was waiting                    | Hello, Meera<br>Closed, the rules changed<br>$160<br>School<br>Rohan changed the rules while this was waiting. No money moved.                                                                                                                                                                                                                                                                                              | **Ask again**                                      |
| `family-spent`         | nothing left of the limit                              | Hello, Meera<br>This month’s limit is used up<br>You received all $400. A new demo month starts in 3:20.                                                                                                                                                                                                                                                                                                                    | none                                               |
| `family-nomoney`       | limit left, vault empty                                | Hello, Meera<br>The allowance is empty<br>You have $160 of your limit left, but Rohan has to add money first. A new month does not change that.                                                                                                                                                                                                                                                                             | none                                               |
| `family-less`          | the vault holds less than what is left of the limit    | Hello, Meera<br>How much do you need?<br>Up to $90. Your limit is higher, but that is all the allowance holds.<br>What is it for?                                                                                                                                                                                                                                                                                           | **Ask for money**                                  |
| `family-paused`        | the sender's pause is on                               | Hello, Meera<br>Requests are stopped<br>Rohan stopped new requests. The money is still in the allowance.                                                                                                                                                                                                                                                                                                                    | none                                               |
| `family-program-pause` | the level-2 pause is on                                | Hello, Meera<br>Requests are paused for everybody<br>The people who run this program paused it. It ends by itself in 7:40.                                                                                                                                                                                                                                                                                                  | none                                               |
| `family-noguardian`    | no guardian counts any more                            | Hello, Meera<br>There is no guardian now<br>Nobody can approve more than $150, so ask for up to $150 at a time.<br>How much do you need?<br>Up to $150 at a time. $360 is left this month.<br>What is it for?                                                                                                                                                                                                               | **Ask for money**                                  |
| `family-other`         | the open request was made by the sender                | Hello, Meera<br>Waiting for Kavita<br>$200<br>School, chosen by Rohan<br>Rohan is sending you this. You can ask again after it is decided.                                                                                                                                                                                                                                                                                  | Cancel it                                          |
| `family-none`          | no allowance yet, same browser                         | Hello, Meera<br>No allowance yet<br>Once Rohan sets one up, you can ask for money here.                                                                                                                                                                                                                                                                                                                                     | **Open Rohan’s view**                              |
| `receipt`              | after an approval                                      | Receipt<br>$200<br>Received<br>For: School, chosen by Meera<br>From: Rohan’s allowance<br>To: Meera’s wallet<br>Approved by: Kavita<br>Asked: Today, 9:41<br>Received: Today, 9:43<br>Final. The network can no longer undo it. It proves the payment, not what was bought.<br>Details for engineers<br>That is the whole flow. Every step is in the full record. For a real second person, send Kavita’s link to somebody. | Show on Solana Explorer<br>**See the full record** |
| `receipt-small`        | up to the approval line                                | Receipt<br>$40<br>Received<br>For: Groceries, chosen by Meera<br>From: Rohan’s allowance<br>To: Meera’s wallet<br>Approved by: Nobody needed, it was not above $150<br>Asked: Today, 9:31<br>Received: Today, 9:31<br>Final. The network can no longer undo it. It proves the payment, not what was bought.<br>Details for engineers                                                                                        | Show on Solana Explorer                            |

## Rules

- "Received" is said only when the transfer is final. Before that it is "On its way to your wallet".
- The largest amount is the smaller of what is left of the limit and what the vault holds, and the hint names which.
- Above the approval line without a guardian the program refuses. The form says so first.
- "Counts as unused again" is only true in the same month. For a request from an earlier month, leave that sentence out.
- **Sender in words, family in a form.** ADR 0020 gives the message box to the sender only.

## Needed from the other side

- On chain, an expired or outdated request stays "pending" until somebody sends `expire_claim` or `cancel_claim`, and blocks the next one. The view shows it as closed as soon as the chain's clock or rules version says so. "Ask again" must therefore close the old one and open the new one in one go, and the sponsor's list must allow both.

## Acceptance checks

- [ ] Ask for exactly the approval line: no approval. One cent more: approval.
- [ ] Submit an empty form: both errors show, focus is on the amount.
- [ ] After `request-expired`, asking again works on the first press.
- [ ] A receipt opened by its address, in a new tab, shows the same facts.

## In a link session

There is no role switcher, so `family-waiting` leaves out "Now be Kavita" and its button.
