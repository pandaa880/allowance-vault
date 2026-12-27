# Guardian: approve, decline, undo, leave

Kavita's view. Most people see it on a phone, from a link, without knowing the rest of the app.

```mermaid
flowchart LR
  E[Nothing to approve] --> R[A request]
  R -->|Approve $200| S[Sending] --> D[Received by Meera]
  R -->|Decline| C[Are you sure?] --> X[Declined]
  R -->|time over, cancelled, rules changed| G[Closed] --> E
```

## Screens

- **A request:** who asks, how much, what for and "chosen by" whom, where it goes, what Meera received this month, and the time left. Both buttons are in view on a 390 x 844 phone. The full wallet address is in a fold right below.
- **Approve** has no second question, because the button holds the amount. **Decline** asks once, because it is final.
- **Nothing to approve:** what comes to Kavita, decided requests, the role in two facts, what Kavita cannot do, and the way out of the role.

## States

Every state has a name. In the table, amounts, names and times are samples, **bold** is the one main action, and "off" means disabled.

| State                | When                                           | Words, in order                                                                                                                                                                                                                                                                                                                                    | Actions                                         |
| -------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `guardian`           | a request is open                              | Meera needs your answer<br>You are Kavita now. Check the amount and who gets it.<br>Meera asks for<br>$200<br>School, chosen by Meera<br>Goes to: Meera’s wallet<br>Received this month: $0 of $400<br>Closes by itself in: 9:12<br>Show the wallet’s address                                                                                      | Decline<br>**Approve $200**                     |
| `guardian-soon`      | less than a minute left                        | Meera needs your answer<br>Less than a minute left<br>After that it closes, and Meera can ask again.<br>Meera asks for<br>$200<br>School, chosen by Meera<br>Goes to: Meera’s wallet<br>Received this month: $40 of $400<br>Closes by itself in: 0:48<br>Show the wallet’s address                                                                 | Decline<br>**Approve $200**                     |
| `guardian-decline`   | "Decline"                                      | Decline $200 for school?<br>This cannot be taken back, but Meera can ask again. Meera sees that you declined. You cannot add a reason here.                                                                                                                                                                                                        | Go back<br>Decline                              |
| `guardian-approving` | under way                                      | Meera needs your answer<br>$200<br>Sending your approval<br>Sent<br>Confirmed<br>Final<br>The network has it. The money moves in the same step.                                                                                                                                                                                                    | none                                            |
| `guardian-approved`  | final                                          | Approved<br>The money is there. See what Meera sees.<br>$200<br>Meera received it<br>Sent<br>Confirmed<br>Final<br>Final means the network can no longer undo it.                                                                                                                                                                                  | **See Meera’s receipt**                         |
| `g-declined`         | a past decision                                | Declined<br>$180<br>You declined this request for home. No money moved.                                                                                                                                                                                                                                                                            | **Back**                                        |
| `guardian-empty`     | nothing open                                   | Hello, Kavita<br>Nothing to approve<br>Requests above $150 come to you. You get no message, so look in here now and then.<br>You approve above: $150<br>Monthly limit: $400<br>You cannot take money or change where it goes.                                                                                                                      | Stop being the guardian                         |
| `guardian-expired`   | it expired while on screen                     | Hello, Kavita<br>This request has closed<br>The 10 minutes were over. No money moved. If Meera still needs it, Meera has to ask again.                                                                                                                                                                                                             | **OK**                                          |
| `guardian-changed`   | the rules version moved on while on screen     | Hello, Kavita<br>This request can no longer be approved<br>Rohan changed the rules after Meera asked. No money moved. Meera can ask again.                                                                                                                                                                                                         | **OK**                                          |
| `guardian-cancelled` | it was cancelled while on screen               | Hello, Kavita<br>Meera cancelled this request<br>There is nothing to decide.                                                                                                                                                                                                                                                                       | **OK**                                          |
| `guardian-undo`      | the sender lowered a limit; the undo is open   | Hello, Kavita<br>Rohan lowered the limit to $300<br>If you think it was not Rohan, you can bring back $400 once, in the next 4:20.<br>Nothing to approve<br>Requests above $150 come to you. You get no message, so look in here now and then.<br>You approve above: $150<br>Monthly limit: $400<br>You cannot take money or change where it goes. | Bring back $400<br>Stop being the guardian      |
| `guardian-undo-stop` | the sender stopped requests; the undo is open  | Hello, Kavita<br>Rohan stopped all requests<br>If you think it was not Rohan, you can allow them again once, in the next 4:20.<br>Nothing to approve<br>Requests above $150 come to you. You get no message, so look in here now and then.<br>You approve above: $150<br>Monthly limit: $400<br>You cannot take money or change where it goes.     | Allow requests again<br>Stop being the guardian |
| `guardian-queued`    | a looser limit is queued                       | Hello, Kavita<br>Rohan wants a higher limit: $600 a month<br>It can start in 1:36. Stop it if this looks wrong.<br>Nothing to approve<br>Requests above $150 come to you. You get no message, so look in here now and then.<br>You approve above: $150<br>Monthly limit: $400<br>You cannot take money or change where it goes.                    | Stop this change<br>Stop being the guardian     |
| `guardian-resign`    | "Stop being the guardian"                      | Stop being the guardian?<br>You leave after 5 minutes and can change your mind until then. Rohan and Meera see a warning.<br>After that nobody can approve requests above $150 until Rohan chooses someone else.                                                                                                                                   | Go back<br>Leave as guardian                    |
| `guardian-left`      | the resignation or the replacement took effect | Hello, Kavita<br>You are no longer the guardian<br>There is nothing more for you to do here. The record stays public.                                                                                                                                                                                                                              | See the full record                             |

## Rules

- What Kavita signs is what the card shows: amount, route and hash. If the claim on chain changes or closes while the card is open, the card is replaced and its buttons are gone.
- **Undo** shows only while the program would accept it, names the exact limit it brings back, and says "once".
- No reason can be given for a decline: there is nowhere to store one. Both sides are told.
- When one person plays everybody, the last step of the guide says that a real second person needs the link.

## Acceptance checks

- [ ] Rohan changes a rule while the card is open: `guardian-changed` within a few seconds, and no way to press Approve.
- [ ] Approve and Decline are at least 44px high and do not touch, at 320px and with 200% text.
- [ ] With a screen reader: amount, purpose and destination are read before the buttons.

## Sample amounts

In `guardian-undo` the monthly limit reads $300, the lowered one.
