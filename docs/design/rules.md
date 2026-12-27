# Rules, stopping, undo, and the loud warning

Which change starts when is decided by the program ([ADR 0016](../adr/0016-on-chain-vault-and-claims.md)). The page says it before the change is made.

| Change                                                   | Starts, in the demo   | Who can stop or undo it                |
| -------------------------------------------------------- | --------------------- | -------------------------------------- |
| Lower limit, lower approval line, stop requests          | at once               | Kavita can undo it once, for 5 minutes |
| Higher limit, higher approval line, allow requests again | after 2 minutes       | Rohan or Kavita                        |
| One lower and one higher together                        | after 2 minutes, both | Rohan or Kavita                        |
| Another guardian                                         | after 5 minutes       | only Rohan                             |
| Another wallet for money taken back                      | after 5 minutes       | Rohan or Kavita                        |
| Kavita leaves                                            | after 5 minutes       | only Kavita                            |

```mermaid
flowchart LR
  E[Edit the limits] --> Q{{Anything higher?}}
  Q -->|no| N[Starts at once] --> U[Kavita may undo, 5 minutes]
  Q -->|yes| W[Waits 2 minutes] --> D[Can start: anyone starts it]
  W -->|Rohan or Kavita| X[Stopped]
  D -->|Rohan or Kavita| X
```

## States

Every state has a name. In the table, amounts, names and times are samples, **bold** is the one main action, and "off" means disabled.

| State                  | When                                       | Words, in order                                                                                                                                                                                                                                                                                                                                                                                                                                        | Actions                                                     |
| ---------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `rules`                | "Change" on the rules card                 | Rules<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                                                                                                                     | **Save the limits**                                         |
| `rules-error`          | the approval line is above the limit       | Rules<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>This must be $400 or less, the monthly limit<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                                                                     | **Save the limits**                                         |
| `rules-queued`         | something looser is queued                 | Rules<br>Higher limit waiting: $600 a month<br>Can start in 1:36. Rohan or Kavita can stop it.<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                            | Stop this change<br>**Save the limits**                     |
| `rules-ready`          | its wait is over and nobody started it yet | Rules<br>Higher limit waiting: $600 a month<br>The wait is over. It can start now.<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                                        | **Start it now**<br>Stop this change<br>**Save the limits** |
| `rules-lowered`        | something stricter started                 | Rules<br>The new limit is $300<br>It started at once. Kavita can bring back $400 for the next 5 minutes, in case this was not you.<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes        | **Save the limits**                                         |
| `rules-undone`         | the guardian used the undo                 | Rules<br>Kavita brought back the $400 limit<br>Talk to Kavita. Lowering it again works at once, and Kavita can undo that too for a while.<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes | **Save the limits**                                         |
| `stop-confirm`         | "Stop requests"                            | Stop Meera’s requests?<br>Meera cannot ask for money until you allow it again. A request that is waiting closes. The money stays in the allowance.<br>Allowing it again takes 2 minutes. Kavita can undo a stop for 5 minutes.                                                                                                                                                                                                                         | Go back<br>Stop requests                                    |
| `sender-paused`        | the sender's pause is on                   | Meera’s allowance<br>Requests stopped<br>Meera cannot ask for money<br>Stopped by Rohan at 9:50. You can still add money or take it back.                                                                                                                                                                                                                                                                                                              | Open the rules                                              |
| `rules-paused`         | the rules page during the pause            | Rules<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                                                                                                                     | **Save the limits**                                         |
| `rules-resume`         | allowing again is queued                   | Rules<br>Requests are allowed again soon<br>Can start in 1:52. Rohan or Kavita can stop it.<br>Limits<br>Monthly limit<br>Kavita approves anything above<br>Lower limits start at once. Higher ones wait 2 minutes, and Rohan or Kavita can stop them.<br>Guardian<br>Requests<br>Fixed in this demo<br>Paid to: Meera’s wallet<br>Money taken back goes to: Rohan’s wallet<br>A month lasts: 10 minutes                                               | Keep them stopped<br>**Save the limits**                    |
| `guardian-replace`     | "Replace"                                  | Replace Kavita as guardian?<br>Dev takes over after 5 minutes. Until then everyone sees a warning, and only you can stop it.<br>Kavita’s link stops working then. You can send Dev a link after that.                                                                                                                                                                                                                                                  | Go back<br>**Replace Kavita**                               |
| `guardian-new`         | the change was applied                     | Meera’s allowance<br>Dev is the guardian now<br>Kavita’s link no longer works. Send Dev a link so that somebody can approve.                                                                                                                                                                                                                                                                                                                           | **Get Dev’s link**                                          |
| `sender-program-pause` | the level-2 pause is on                    | Meera’s allowance<br>Requests are paused for every allowance<br>The people who run this program paused it. It ends by itself in 7:40. You can still take money back.                                                                                                                                                                                                                                                                                   | none                                                        |

## The loud warning

On **every** view, above the title, for a queued change of guardian, a queued change of the wallet for money taken back, and a resignation (FR-46). It is not a toast and cannot be closed. It stays until the change has started or was stopped, also after its time is over. The parts are: what is about to happen, the time left on the chain's clock, what this person can do, and only the buttons this person really has.

| Warning                                                                                                         | Rohan                                                                                          | Meera                                                                | Kavita                                                         | Audit                           |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------- |
| **The guardian is about to change.** Kavita stops being the guardian in 4:12. Dev takes over.                   | If you did not ask for this, stop it now. **Stop this change**, Take money back                | Check with Rohan that this was really asked for.                     | Only Rohan can stop this. Call Rohan if it is a surprise.      | Only Rohan can stop this.       |
| **Money taken back is about to go somewhere else.** The wallet for money that Rohan takes back changes in 4:12. | If you did not ask for this, stop it now. **Stop this change**, Take money back                | Check with Rohan that this was really asked for.                     | Call Rohan. If it is a surprise, stop it. **Stop this change** | Rohan or Kavita can stop this.  |
| **Kavita is leaving as guardian.** In 4:12 nobody can approve requests above $150. They will be refused.        | Choose a new guardian. It takes 5 minutes to start. **Choose a new guardian**, Take money back | Until there is a new guardian, you can ask for up to $150 at a time. | You can change your mind until then. **Stay as guardian**      | Only Kavita can take this back. |

When the time is over and nobody started it: "Dev can become the guardian now. The 5 minutes are over. Until somebody starts it, Kavita still decides, and you can still stop it." with **Stop this change** and "Make Dev the guardian".

## Rules

- A waiting change is a note on the rules page and on Kavita's view. A second change cannot be saved while one waits: "Another change is already waiting. Stop it first."
- Something stricter drops a waiting 2-minute change. The page says so before saving, if there is one.
- A rule change makes an open request invalid at the moment it applies, not when it is saved. Nobody can approve that request any more, and it stays in the way until it is closed. The confirmation for "Stop requests" says it; saving stricter limits says it under the button when a request is open.
- After the undo, the page does not suggest to repeat the change as a cure: whoever holds Kavita's key can undo that too.
- After a new guardian starts, the page leads to the new person's link. The old link opens as `open-replaced`.
- "Fixed in this demo" lists what this app does not offer to change. The program allows a new wallet for money taken back, so its warning exists even though there is no form for it.

## Acceptance checks

- [ ] For each cell of the warning table: the text and exactly those buttons, on a normal and on a link session.
- [ ] Lower the limit and raise the approval line in one save: both wait.
- [ ] Countdowns follow the chain's clock with the browser's clock set one hour off.
- [ ] A countdown is not read out every second. Its start and its end are.

## Two details

- While a change waits, the resignation warning has no "Choose a new guardian" button. It says that this is possible once the waiting change has started or been undone.
- `rules-ready` has one primary button, "Start it now". "Save the limits" is secondary there.
