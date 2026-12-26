# Design of the app

What every view shares. What the screens may say is in [ADR 0020](../adr/0020-app-and-hosted-demo.md), the layers and state machines are in [ADR 0021](../adr/0021-app-structure-and-ui-state.md). Values live in [`tokens.css`](../../app/src/ui/styles/tokens.css); this page says when to use them.

## Character

For a family, not for traders. Calm and flat: warm grey surfaces on white, neutral text, one deep green. No shadows, no gradients, no borders around small things. Space separates; a hairline (`--line`) only divides rows of facts.

The signature is the square: the avatars, the brand mark, and a month's limit as 40 squares (received, waiting, left).

## Colour

| Token                                   | Use                                                 |
| --------------------------------------- | --------------------------------------------------- |
| `--page`, `--surface`                   | the page; cards, quiet buttons, navigation          |
| `--surface-strong`, `--surface-current` | hover; the open view                                |
| `--text`                                | headings, values, names                             |
| `--text-soft`                           | sentences and small labels, on any surface          |
| `--text-faint`                          | icons and hints, on `--page` and `--surface` only   |
| `--accent`, `--on-accent`               | the one main action; the panel that shows the money |
| `--received`, `--waiting`               | squares and marks on the green panel                |
| `--notice`, `--on-notice`               | the demo notice                                     |

Measured contrast: `--text-soft` has 6.7:1 or more on every surface. `--text-faint` has 5.4:1 on the page and 4.9:1 on `--surface`, but less than the needed 4.5:1 on the two darker greys, so it is not used there. Measure any new pair.

Colour never carries a meaning alone. The open view is also bold, and squares have their figures in text next to them.

## Type

Hanken Grotesk, served by us.

| Token            | Use                                            |
| ---------------- | ---------------------------------------------- |
| `--text-display` | the welcome headline                           |
| `--text-title`   | `h1`, one on each page                         |
| `1rem`           | `h2`                                           |
| `--text-l`       | the welcome introduction                       |
| `--text-m`       | everything else                                |
| `--text-s`       | labels under a name, the phone bar, the notice |

Sizes are in `rem`, so they follow the browser's text size. Weights: 400, 500 for names and buttons, 600 for headings, 700 for the open view only. Figures that change or line up use `font-variant-numeric: tabular-nums`.

## Space and layout

- Use the `--space-*` steps. Radius: `s` for rows, `m` for buttons, `l` for cards, `xl` for the green panel.
- **Phone first.** The views are a bar at the bottom. From `48rem` they are a column on the left; from `64rem` a view may have a second column.
- **One thing on the page** (family, guardian, about, errors): wrap it in `Narrow`. Lists and overviews use the full width.
- The bar covers the bottom `--view-bar`. `main` leaves room for it, and focused controls scroll clear of it. Anything else fixed to the bottom of a phone sits above it. On very low screens the bar moves into the page.
- Anything to tap is at least `--target` (44px) high.

## Components

| Component              | Use                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------ |
| `Button`, `ButtonLink` | `primary` once per screen, `quiet` for the rest. A link if it navigates.                         |
| `Avatar`               | always next to the name; hidden from screen readers                                              |
| `EmptyState`           | nothing here yet, or it cannot be shown: icon, title, one sentence, at most one action           |
| `Note`                 | one thing to know, placed before the action it is about                                          |
| `Skeleton`             | while something opens; appears after 150ms                                                       |
| `MonthGrid`            | the 40 squares, on `--accent` only, with `MonthGridKey` below; the figures go in text next to it |
| `Narrow`, `ViewHeader` | the reading column; the `h1` with the person it is about                                         |
| `HouseholdGate`        | around anything that needs the demo's keys                                                       |
| `DemoEntry`            | the way into the demo, with the reason if it is blocked                                          |

Icons are Phosphor regular, imported one by one from `dist/csr`.

## Words

- Short sentences in plain English. "Test dollars" and "arrived", not tokens and transactions. Addresses stay folded away.
- Say what happened, whether anything changed, and what to do next. Do not guess a cause, and do not promise what we have not checked.
- Buttons name the action: "Open Rohan’s view", not "OK".
- On a phone the bar shows roles. On a wide screen it shows names with roles.

## Motion

Only to confirm a press or soften an arrival. 120ms for buttons, 200ms for a skeleton, `ease-out`, `transform`, `opacity` and colour only, and all of it inside `prefers-reduced-motion: no-preference`. Changing the view has no animation. Hover styles go inside `@media (hover: hover)`.

## Accessibility

WCAG 2.2 AA.

- **Focus:** a 2px green ring. After navigation it goes to `main`. If an action removes its own button, call `focusMainContent()`.
- **Changes** that happen without navigation are read out through a live region that is already on the page, as in `HouseholdAnnouncement`. Do not insert one together with its text.
- **Names:** two labels that only layout keeps apart need a space between them in the markup. A label hidden on phones is clipped, not `display: none`.
- Nothing lives only in `title`, a hover or a colour.
- Works at 320px wide and with text at 200%.
- No inline styles: the content security policy blocks them.

`app/test/browser/walk.py` checks names, focus, announcements, target sizes, 320px and 200% text. Add each new view and each of its failure states there.
