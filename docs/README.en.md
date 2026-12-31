# Agent Setup CLI

[Leer en español](../README.md)

A local TypeScript CLI that detects a project's stack and proposes settings for Kiro, Claude Code, OpenAI Codex, and OpenCode. It shows the paths, changes, and conflicts before asking for approval. This makes generated configuration reviewable in a project that already has its own rules.

[Walkthrough video](https://youtu.be/6mrmI47YVTs) · [Architecture and code tour](../docs/archify/README.md) · [Recommendation benchmark methodology](../docs/recommendation-metrics.md)

## Try a read-only preview

Use Node.js 22 or 24 and pnpm 11.15.1. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm run build
node dist/cli/bin.js --help
node dist/cli/bin.js --path . --mode auto --json
```

Look for `status: "preview"`. Inspect `counts`, `changes`, conflicts, and `requiresApproval`. Try a different target by replacing `.` with its path. The detailed [Spanish guide](../README.md) covers manual selection, diagnostics, syncing, and recovery.

## Architecture and decisions

```mermaid
flowchart LR
    A["CLI or interactive wizard"] --> B["Session orchestrator"]
    B --> C["Stack evidence and agent capabilities"]
    C --> D["Plan, conflicts and fingerprint"]
    D --> E["Preview and approval"]
    E -->|Approved writes| F["Transaction engine"]
    F --> G["Lock, journal and file writes"]
```

- [Stack detectors](../src/domain/project/detectors.ts) collect local evidence. Agent adapters then select compatible destinations for each component.
- The [planner](../src/domain/planning/planner.ts) produces a fingerprint for the proposed operations. If relevant inputs change, generate and review a new plan.
- The [transaction engine](../src/infrastructure/transaction/engine.ts) journals local writes and attempts to roll them back on failure. A recovery that detects incompatible edits can require manual review.

## Tests and CI

```bash
pnpm test
pnpm run smoke
pnpm run ci
```

[Session tests](../tests/cli-session.test.ts) exercise approval paths. [Transaction tests](../tests/transaction-engine.test.ts) cover file changes and recovery. [GitHub Actions](../.github/workflows/ci.yml) runs formatting, lint, types, coverage, smoke checks, catalog checks, and traceability on Linux, macOS, and Windows with Node.js 22 and 24. See the [run history](https://github.com/HeberYesid/agent-setup-cli/actions/workflows/ci.yml).

## Limits

Projects may lack enough evidence for automatic agent selection. A plan can also report conflicts that need manual review. Writing MCP and hook configuration leaves activation to the target agent. Optional Skills management starts the independent autoskills tool only after separate consent and sits outside the CLI's file rollback. Transaction backups can contain local configuration, so keep them out of version control.
