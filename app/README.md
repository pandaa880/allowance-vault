# app

The web app of the vault: **TanStack Start**, React and XState. Four views: Sender, Family, Guardian and Audit. What it may do and say is in [ADR 0020](../docs/adr/0020-app-and-hosted-demo.md), how it is built in [ADR 0021](../docs/adr/0021-app-structure-and-ui-state.md), and how it looks in [DESIGN.md](../docs/design/DESIGN.md).

**So far:** the shell, the look, and demo keys made in the browser. It reads and sends nothing yet.

```bash
pnpm --filter @allowance-vault/app dev       # http://localhost:5173
pnpm --filter @allowance-vault/app test
pnpm --filter @allowance-vault/app build     # then, in Chrome:
python3 app/test/browser/walk.py
```

The security headers are on built pages only: the dev server needs its own inline scripts.
