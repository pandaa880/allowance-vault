# 0021 — How the app is built

- **Status:** accepted
- **Date:** 2026-12-26

## Problem

The app holds keys, sends transactions that can fail halfway, and waits for other people. If that logic lives in components as loose flags, impossible states appear, such as a button that sends twice. It would also be hard to test without a browser.

## Decision

Four layers. Imports point one way, and the linter enforces it. One exception: `start.ts`, the server's entry, sets the response headers itself.

```mermaid
flowchart LR
  routes --> ui --> application --> domain
  routes --> composition --> infrastructure --> application
```

| Layer            | Holds                                       | Knows about             |
| ---------------- | ------------------------------------------- | ----------------------- |
| `domain`         | people, addresses, plain rules              | nothing                 |
| `application`    | state machines and the ports they need      | `domain`                |
| `infrastructure` | browser keys and database, response headers | the ports it implements |
| `ui`             | components and views                        | `application`, `domain` |
| `composition`    | the choice of adapter for each port         | `infrastructure`        |

- **A process is an XState machine.** Anything with steps, waiting or failure is one: opening the keys, later a transaction or a request. The adapter comes in as `input`, so tests run the real machine with a fake adapter.
- **Everything else stays simpler.** Which view is open is the URL. A text field is component state. Rows from the chain will live in TanStack DB (ADR 0020). A machine never copies them.
- **Two failures are two states** when what the person can do next differs.
- **Styles** are CSS modules on one set of design tokens. The content security policy forbids inline styles.
- **Language level:** ES2025, the newest that Node 24 fully supports. ES2026 waits for the move to Node 26 (ADR 0013).

## Consequences

- A person's keys never enter a machine or a component. They see addresses, and the adapter signs.
- The machine library adds to the first download. It replaces the hand-written flags that every flow would need.

## Not chosen

- **React state and effects only:** short at first, but failures and retries end up spread over effects.
- **One global store:** the flows are independent, and the chain is the source of truth.
