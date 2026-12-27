# Review of the published flows

2026-12-27. Reviewed: the clickable mockup of slice 4 (every path, at 320, 390 and 1280px and with 200% text) and the merged app shell, as a first-time visitor without crypto knowledge and as a recruiter with two minutes. Measured against ADR 0016, 0017, 0020 and the program's code.

The fixes are drawn in new wireframes and written down in [DESIGN.md](DESIGN.md) and the flow files. **Nothing is built.**

The approved look stays: deep green, warm grey, 40 squares. Two small changes to it: inputs get a visible edge (12) and waiting squares get a hole (13).

## Critical: the page would say something untrue

| #   | Where                           | Flaw                                                                                            | Why it matters                                                                         | Changed to                                                                                             |
| --- | ------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | Sending anything                | A payment without an answer said "It did not go through. No money moved." with "Try again"      | ADR 0017: the outcome is unknown. A new signature could move the money twice           | Four outcomes. No way to sign again while it is unknown ([shared-states.md](shared-states.md))         |
| 2   | Getting test money              | No slow, failed or refused gift. The page always claimed $2,000                                 | A refused second gift does not mean that money arrived                                 | The page reads the balance; three outcomes with a way on ([start.md](start.md))                        |
| 3   | Loud warning                    | Existed only for a change of guardian                                                           | FR-46 also needs the new wallet for money taken back, and a resignation, on every view | A table of three warnings for four views, with only the buttons each person has ([rules.md](rules.md)) |
| 4   | Asking, with an empty allowance | "Nothing left this month, a new month starts in 4:12"                                           | The limit was not used up; the vault was empty. Waiting would not help                 | Two separate states ([family.md](family.md))                                                           |
| 5   | Sending in words                | Any message without a known word became "Groceries". Forms also started with Groceries selected | ADR 0020: `none` selects nothing. Kavita reads the purpose as Meera's choice           | Nothing is preselected; an unsure answer fills in nothing ([sender.md](sender.md))                     |

## High: people get stuck or take a risk without knowing

| #   | Where                                                      | Flaw                                                                                            | Why it matters                                                                                  | Changed to                                                                              |
| --- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 6   | After set-up                                               | Seven actions and links of similar weight and no next step                                      | The point of the demo, asking and approving, was easy to miss in two minutes                    | A guide of four steps with one button each                                              |
| 7   | Opening a link                                             | Only the good case                                                                              | Cut-off, outdated, replaced, ended and forged links, and no network, are likely on a real phone | Seven answers, each saying what to do and that nothing was saved ([links.md](links.md)) |
| 8   | Sending a link                                             | One sentence of warning and the full link in print. No way to end it                            | Whoever has it can act. It would end up in screenshots                                          | Warning first, link not printed, "End this link" in four steps that survive a reload    |
| 9   | Guardian's view                                            | No undo, no way to leave, nothing for a request that closes while it is open. No wallet address | Kavita could not use rights that the program gives, or check where money goes                   | All added ([guardian.md](guardian.md))                                                  |
| 10  | Set up and rules                                           | An approval line above the limit was accepted, and $0 refused                                   | The program does the opposite                                                                   | The form checks what the program checks                                                 |
| 11  | Offline, no answer, out of fuel, rate limit, wrong network | Most had no page; "out of fuel" existed only before the start                                   | A public demo on a free quota will hit these                                                    | One page or note for each, with old data kept visible                                   |

## Medium: harder to use, or less clear than it should be

| #   | Where               | Flaw                                                                                         | Why it matters                                                                          | Changed to                                                                                      |
| --- | ------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 12  | All inputs          | Pale grey on white, 1.1:1, no edge                                                           | WCAG 1.4.11 asks for 3:1                                                                | An edge with 3.8:1. The amount field shows its focus                                            |
| 13  | The 40 squares      | Received and waiting differ by colour only, 1.4:1                                            | Not visible for some people                                                             | A hole in waiting squares, and the figures in text                                              |
| 14  | All forms           | The main button was off until everything was right                                           | It gives no reason, and a screen reader may skip it                                     | Always on; errors in words, focus on the first one                                              |
| 15  | Status of a payment | A panel over the bottom of the page that went away by itself; focus was lost                 | Missed by anyone who reads slowly, and it covered the form                              | In place, stays, announced once                                                                 |
| 16  | "Monthly limit"     | A month lasts minutes; it was only visible later as a countdown                              | The money "disappears" from the squares without a reason                                | "Demo month" and its length at set-up                                                           |
| 17  | Message box         | First and largest on Rohan's page, with a second green button. No word about private details | The least important way in, before the money itself                                     | A fold on "Send money", below a form that always works                                          |
| 18  | Own wallet          | Asked to "set it to devnet first" and had no failures                                        | A page cannot see which network a wallet shows                                          | Five states, and a warning not to use a wallet with real money                                  |
| 19  | "Stop requests"     | Happened at once and closed an open request without a word                                   | Allowing again takes 2 minutes                                                          | A question that says both                                                                       |
| 20  | Every page          | Did not name the open allowance; "Start again" gave no warning                               | ADR 0020 asks for the name and a way to the others                                      | A switcher at the top; starting again deletes nothing                                           |
| 21  | Audit               | "They agree" was fixed text; no difference, no late record, no money from others             | A check that cannot fail proves nothing                                                 | Real results, also for the three records ([audit.md](audit.md), [local-demo.md](local-demo.md)) |
| 22  | Local pages         | "Break it" stood among the people as a fifth person. "Simulated" was easy to miss            | It could be taken for a part of the public site, and five tabs do not fit a small phone | A group of its own, a tag on every title and on every amount in rupees                          |

## Low

| #   | Where                        | Flaw                                                                           | Changed to                                                           |
| --- | ---------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| 23  | Merged app, About and People | "Keys: only in this browser" stops being true with the first link              | "In this browser, and in any link you send"                          |
| 24  | Merged app, welcome          | Says nothing about how long it takes, and has no link to the code or the video | "Takes about two minutes. You play all three people." Links on About |
| 25  | Merged app, navigation       | Four empty views are offered before there is an allowance                      | They appear with the allowance                                       |
| 26  | Receipt                      | "Copy link" could be taken for a person link                                   | Removed. The receipt has an address                                  |
| 27  | Purposes on a phone          | "Home" stood alone on a second line                                            | Two by two                                                           |

## Questions for the owner

The owner accepted all recommendations on 2026-12-27 ([ADR 0020](../adr/0020-app-and-hosted-demo.md), addendum).

1. **How long is a demo month?** The mockup used 5 minutes, but a request stays open for 10, so it can outlive its month and the squares then look wrong. The app may choose any length from 2 minutes. _Recommended: 10 minutes. The wireframes use it._
2. **May Meera also ask in her own words?** ADR 0020 gives the message box to the sender only, and its name check needs a name in the message. The wireframes show Meera's version, marked as a proposal. _Recommended: no. The family form has two fields, and a yes needs a change to the ADR and new evals._
3. **Keep the form for another "take money back" wallet out of the app?** Few visitors need it and a typing mistake is costly. The warning stays, because the program allows the change. _Recommended: leave it out._
4. **Out of fuel: may Rohan's own key pay the fee for taking money back?** FR-17 says that this must work without the fee payer. ADR 0020 does not describe it for demo keys, and the gift must leave a little SOL for it. _Recommended: yes, and add a sentence to the ADR._

## Needs from the program side

- An expired or outdated request blocks the next one until somebody closes it on chain. The app should close it together with the next request, and the sponsor's list has to allow both ([family.md](family.md)).
- Kavita gets no message when Meera asks. The pages say so. It is the largest gap between this demo and a real product.
