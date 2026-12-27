# Design system of the app

What every page shares. Status: **proposed 2026-12-27, not built.** The merged app follows an earlier version; "New" marks what it does not have yet.

- What the pages may say: [ADR 0020](../adr/0020-app-and-hosted-demo.md). Layers and state machines: [ADR 0021](../adr/0021-app-structure-and-ui-state.md).
- Values live in [`tokens.css`](../../app/src/ui/styles/tokens.css). This page says when to use them.
- What was wrong before, and open questions: [REVIEW.md](REVIEW.md).

| Flow                                     | File                                 |
| ---------------------------------------- | ------------------------------------ |
| Welcome, test money, own wallet          | [start.md](start.md)                 |
| Set up, send, add, take back             | [sender.md](sender.md)               |
| Limits, stopping, undo, the loud warning | [rules.md](rules.md)                 |
| Ask, wait, receive                       | [family.md](family.md)               |
| Approve, decline, leave                  | [guardian.md](guardian.md)           |
| History and sums                         | [audit.md](audit.md)                 |
| Links and QR codes                       | [links.md](links.md)                 |
| Rupees, failures, three records          | [local-demo.md](local-demo.md)       |
| Sending, unknown, offline, errors        | [shared-states.md](shared-states.md) |

## Character

For a family, not for traders. Calm and flat: warm grey surfaces on white, neutral text, one deep green. No shadows, no gradients, no borders around small things. Space separates; a hairline (`--line`) only divides rows of facts.

The signature is the square: avatars, the brand mark, the month as 40 squares, the steps, and the guide's four squares.

## One path

The demo has one obvious next step on every page.

1. **One main action per page,** in solid green. On the green panel it is the white button.
2. **The guide** (New) leads a person who plays everybody through four steps: set the rules, ask as Meera, decide as Kavita, see the receipt. One sentence and at most one button. It ends after the receipt and never comes back by itself. It is not shown in a link session.
3. The four views appear once an allowance exists. Before that, set-up is a straight line.
4. The allowance that is open is named at the top of every page (New): "Meera, 4F2A".

## Colour

| Token                                        | Value                           | Use                                               |
| -------------------------------------------- | ------------------------------- | ------------------------------------------------- |
| `--page`, `--surface`                        | `#ffffff`, `#f5f4f1`            | the page; cards, quiet buttons, navigation        |
| `--surface-strong`, `--surface-current`      | `#ebe9e4`, `#e2dfd8`            | hover; the open view                              |
| `--line`                                     | `#e8e6e1`                       | hairlines between facts, decoration only          |
| `--field-line` (New)                         | `#85827a`                       | the edge of inputs and choices, and empty steps   |
| `--text`, `--text-soft`                      | `#121211`, `#4b4a46`            | headings and values; sentences and labels         |
| `--text-faint`                               | `#6c6a64`                       | icons and hints, on `--page` and `--surface` only |
| `--accent`, `--accent-strong`, `--on-accent` | `#0f4a34`, `#0b3a29`, `#ffffff` | the main action, its hover, the money panel       |
| `--on-accent-soft` (New)                     | `#c5d8cd`                       | labels on the green panel                         |
| `--received`, `--waiting`                    | `#cfe9d6`, `#f2b63d`            | squares and marks on the green panel; steps       |
| `--notice`, `--on-notice`                    | `#fdf0d0`, `#6d4700`            | the demo strip, careful notes, waiting tags       |
| `--good`, `--on-good` (New)                  | `#e2f2e6`, `#14572f`            | received, matching, the guide                     |
| `--danger`, `--danger-soft` (New)            | `#b3261e`, `#fbe9e7`            | the loud warning, errors, stopping                |

Measured contrast, at least 4.5:1 for text and 3:1 for edges:

| Pair                                     | Ratio       |
| ---------------------------------------- | ----------- |
| `--text-soft` on every surface           | 6.7 or more |
| `--text-faint` on `--page` / `--surface` | 5.4 / 4.9   |
| `--field-line` on `--page` / `--surface` | 3.8 / 3.5   |
| `--on-notice` on `--notice`              | 7.3         |
| `--on-good` on `--good`                  | 7.4         |
| `--danger` on white / on `--danger-soft` | 6.5 / 5.6   |
| `--on-accent-soft` on `--accent`         | 6.9         |
| `--waiting` / `--received` on `--accent` | 5.6 / 7.9   |

**Colour never carries a meaning alone.** Received and waiting squares differ by only 1.4:1, so a waiting square has a hole (New). The figures always stand in text next to the squares. Red is for danger, stopping and errors, never for a normal ending such as "Declined".

## Type

Hanken Grotesk, served by us, with the extended Latin file for the rupee sign.

| Token                 | Use                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `--text-display`      | the welcome headline                                                                           |
| `--text-title`        | `h1`, one on each page                                                                         |
| `--text-amount` (New) | the amount a page is about, and its input: `min(14vw, clamp(2.125rem, 1.2rem + 6vw, 3.25rem))` |
| `1rem`                | `h2`, inputs                                                                                   |
| `--text-l`            | the welcome introduction, the title of a loud warning                                          |
| `--text-m`            | everything else                                                                                |
| `--text-s`            | times, labels under a name, tags, the phone bar                                                |

`--text-display` gets the same guard: `min(13vw, …)`. Without it the headline runs off a small phone with large text. Weights: 400, 500 for names, labels and buttons, 600 for headings and amounts, 700 for the open view only. Inputs are never below 16px, or iPhones zoom in. Figures that change or line up use `tabular-nums`. No monospaced text; an address is ordinary text that may break anywhere.

## Space and layout

- Use the `--space-*` steps. Radius: `s` for rows, `m` for buttons and inputs, `l` for cards, `xl` for the green panel and dialogs.
- **Phone first.** `48rem`: the bar becomes a column on the left. `64rem`: a home page may have a second column.
- **One task on the page:** `Narrow`, 32.5rem. Overviews use the full width.
- **Below `15rem`** (320px with 200% text, New): the bar moves into the page, two by two; choices and payment steps go one below the other; the strip drops its icon.
- The bar covers the bottom `--view-bar`. `main` leaves room for it and focused controls scroll clear of it.
- Anything to tap is at least `--target` (44px) high and wide.

## Components

States every control has: normal, hover (only with `hover: hover`), focus, pressed, disabled.

| Component                                                      | Use and states                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button`, `ButtonLink`                                         | `primary` once per page; `quiet`; `stop` (New) for ending or stopping. A link if it navigates. A button that costs money says how much: "Approve $200". Disabled only when the action does not exist right now, with the reason next to it. Never disabled because a form is incomplete. |
| `TextLink` (New)                                               | a second way, below the buttons                                                                                                                                                                                                                                                          |
| `Field` (New)                                                  | label, input, error, hint, in this order. States: empty, filled, focus, error (2px red edge, icon and text, `aria-invalid`), disabled. Keeps what was typed after an error.                                                                                                              |
| `AmountField` (New)                                            | the same with `--text-amount`. Accepts `40` and `40.50`, commas allowed. The hint names the most possible and what happens above the approval line.                                                                                                                                      |
| `Choices` (New)                                                | radio buttons as tiles, two in a row. Selected: green with a check mark. "What is it for?" starts with nothing selected.                                                                                                                                                                 |
| `Card`                                                         | one group of things that belong together. No card in a card, except a white note.                                                                                                                                                                                                        |
| `Facts`                                                        | term and value, `dl`, hairlines between                                                                                                                                                                                                                                                  |
| `Row`                                                          | icon or avatar, name and time, amount and tag. The whole row is the link.                                                                                                                                                                                                                |
| `Tag` (New)                                                    | `ok`, `wait`, `bad`, plain. Always words. The fixed set: Received, Confirming, Waiting for Kavita, Declined, Closed, Final, Confirmed, Requests stopped, Simulated, Not on the public site.                                                                                              |
| `Note`                                                         | one thing to know, before the action it is about. `careful` (New) on the notice colour. May hold one button. At most one per page, apart from a queued change.                                                                                                                           |
| `LoudWarning` (New)                                            | the red panel for the three events in [rules.md](rules.md), nothing else                                                                                                                                                                                                                 |
| `Guide` (New)                                                  | see "One path"                                                                                                                                                                                                                                                                           |
| `TransactionStatus` (New)                                      | Sent, Confirmed, Final as three bars: gold while open, green when final. In place, not a toast.                                                                                                                                                                                          |
| `Steps` (New)                                                  | a longer process: done (green), now (gold, bold), next (empty edge). Screen readers get "done" and "in progress".                                                                                                                                                                        |
| `MonthGrid`                                                    | 40 squares on green, the figures below                                                                                                                                                                                                                                                   |
| `EmptyState`                                                   | nothing here, or it cannot be shown: icon, title, one or two sentences, at most one button and one text link                                                                                                                                                                             |
| `Skeleton`                                                     | while a page opens; after 150ms                                                                                                                                                                                                                                                          |
| `Dialog` (New)                                                 | only to confirm something that is final or that others notice. Title is the question. "Go back" first and focused, then the action by its name. Escape goes back. Never for forms, receipts or lists.                                                                                    |
| `EngineerFold` (New)                                           | `details` with address, transaction, versions. The only place for these words.                                                                                                                                                                                                           |
| `Avatar`, `ViewHeader`, `Narrow`, `HouseholdGate`, `DemoEntry` | as built                                                                                                                                                                                                                                                                                 |

Icons are Phosphor regular, imported one by one from `dist/csr`.

## Words

- Short sentences in plain English. "Test dollars", "the network", "the allowance". Not token, transaction, vault, claim, route or chain, except in the engineer fold and on About.
- **Say what happened, whether money moved, and what to do next.** Do not guess a cause, and do not promise what was not checked.
- Buttons name the action: "Open Rohan’s view", not "OK". The one exception is a closed request, where there is nothing left to do.
- One word for one thing: **ask** (Meera), **send** (Rohan), **approve** and **decline** (Kavita), **stop** (a change, requests), **take money back**, **end** (a link).
- Say "demo month", with its length wherever a limit is set. A visitor would otherwise wait 30 days in their mind.
- Purposes are "chosen by" somebody. They are not proof.
- Use names, not "he" or "she". Whoever holds a link may be anybody.
- Times are "Today, 9:41". Countdowns are minutes and seconds, on the chain's clock.
- On a phone the bar shows roles. On a wide screen it shows names with roles.

## Motion

Only to confirm a press or to soften an arrival.

| What                   | How                                                      |
| ---------------------- | -------------------------------------------------------- |
| Button                 | 120ms `ease-out`, colour and `scale(0.98)`               |
| Skeleton               | fades in, 200ms after a 150ms wait                       |
| Dialog                 | fades in and rises 8px, 180ms `ease-out`; closes at once |
| Payment steps, squares | change without animation. They are facts.                |
| Change of view         | none                                                     |

Everything sits inside `prefers-reduced-motion: no-preference`. Nothing blinks, pulses or loops, also not while waiting.

## Accessibility

WCAG 2.2 AA.

- **Focus:** a 2px green ring, white on green and red. After navigation it goes to `main`. After a failed submit it goes to the first wrong field. If an action removes its own button, call `focusMainContent()`. A dialog gives it back.
- **Forms:** submit is always enabled. Errors stand next to their field, in words, and are tied to it with `aria-describedby`.
- **Changes without navigation** are read out through one live region that is always on the page, once per change. A countdown is not in it.
- **Names:** two labels that only layout keeps apart need a space in the markup. The badge on the bar says "1 request waiting".
- Nothing lives only in `title`, a hover or a colour. High-contrast mode keeps squares and steps visible with an edge.
- Works at 320px wide, and with text at 200% on the same phone.
- No time limit without a way on: a request that ran out can be asked again.
- No inline styles: the content security policy blocks them.

`app/test/browser/walk.py` checks names, focus, announcements, target sizes, 320px and 200% text. Add each new view and each of its states there.
