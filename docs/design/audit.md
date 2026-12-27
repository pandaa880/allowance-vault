# Audit: everything that happened

For the engineer with two minutes, and for the family member who wants to know. Not private: on this network anyone can read it.

## Screen

1. **The sum:** put in, paid to Meera, taken back, in the allowance. "Sent in by others" appears only when it is not zero.
2. **One line that says whether it adds up.** Every event that moves money carries the count (`tracked_funds`) after it. The line compares the newest event's count with the allowance's own, and that count with the vault's balance. Money sent straight to the vault is shown as its own line and is not a mismatch. It is never a fixed text.
3. **Filter and list,** newest first. A row has what happened, who, when, the amount and how final it is.
4. **An entry** on its own page, with "Show on Solana Explorer", the request number, the rules version and the program build in a fold for engineers.

## States

Every state has a name. In the table, amounts, names and times are samples, **bold** is the one main action, and "off" means disabled.

| State           | When                                     | Words, in order                                                                                                                                                                                      | Actions                 |
| --------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `audit`         | at least one entry                       | Everything that happened<br>The records add up to what the network holds.<br>Show                                                                                                                    | none                    |
| `audit-unfinal` | the newest entry is confirmed, not final | Everything that happened<br>One entry is not final yet and is not counted above.<br>Show                                                                                                             | none                    |
| `audit-gift`    | tokens came in without `fund`            | Everything that happened<br>Somebody sent $25 straight to the allowance. Meera’s requests cannot use it. Rohan can take it back.<br>Show                                                             | none                    |
| `audit-off`     | events and vault balance differ          | Everything that happened<br>The records are $40 apart<br>We may be missing an entry, or the network’s answer is late. Go by the amount in the allowance: it comes straight from the network.<br>Show | Read it again           |
| `audit-empty`   | no allowance yet                         | Everything that happened<br>Nothing here yet<br>Every payment, request and change of rules will be listed here.                                                                                      | **Set the rules**       |
| `audit-filter`  | the filter matches nothing               | Everything that happened<br>Show<br>No changes to the rules<br>The rules are the ones from the start.                                                                                                | Show everything         |
| `audit-entry`   | one entry                                | Entry<br>School paid to Meera<br>Amount: $200<br>When: Today, 9:43:07<br>Asked by: Meera<br>Approved by: Kavita<br>In the allowance after this: $800<br>Network: Final<br>Details for engineers      | Show on Solana Explorer |

## Rules

- Entries that are not final are listed, and are not in the sum.
- The network's balance wins. If the events do not add up, the page says by how much, and does not hide the list.
- An open request that ran out of time has no entry until somebody closes it on chain. Until then show it in the views, not here.
- The filter is a radio group. The number of entries is announced, not printed.
- The three-way check of bank payouts is in [local-demo.md](local-demo.md). It never appears on the hosted demo.

## Acceptance checks

- [ ] Send test tokens straight to the vault: `audit-gift`, with the right sum.
- [ ] Hide one event: `audit-off` with the difference.
- [ ] The filter works with the arrow keys and announces its result.
