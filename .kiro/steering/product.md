# Product

`auto-ai-setup` is a local, interactive CLI for preparing new or existing projects for AI-agent workflows. It analyzes local project evidence, detects the technology stack, recommends related CLIs, and lets users configure MCP servers, agent rules, agent commands, and agent hooks for Kiro, Claude Code, OpenAI Codex, and OpenCode. It may also offer the official `npx autoskills` interactive TUI as a separate Skill-management handoff.

Each agent is configured through its own documented surface, and the normative support matrix — including capabilities and agents deferred to later phases — lives in `.kiro/specs/auto-ai-setup/agents.md`.

Run this private integration with `node dist/cli/bin.js` after `pnpm run build`. The main session supports automatic or manual selection. It must show a deterministic change plan and obtain explicit approval before applying it. Local changes are recoverable. The `autoskills` TUI requires separate authorization and stays outside the local transaction and rollback.

The private pilot adds `mcp`, `methodology` and `tools`. The first two accept a preview fingerprint for approval. The tools diagnostics can check the system version of `gh` and compare local Skill files. See `README.md` for usage and `PROCEDENCIA.md` for distribution limits.

Main session boundaries
- Do not automatically install or execute recommended CLIs (`gh`, `supabase`, `vercel`, `playwright`).
- Launch only the fixed official midudev `npx autoskills` interactive flow after showing its network/file effects and independent transactional boundary.
- Do not parse, recommend, verify, own, roll back, or directly download Skills; Skill selection and installation belong to the external TUI.
- A TUI cancellation or failure must not prevent unrelated MCP, rule, and command configuration.
- Do not execute MCP servers, arbitrary shell commands, package lifecycle scripts, telemetry, AWS Bedrock, serverless backends, or security hooks in the MVP.
- Preserve user-owned configuration and unknown fields; never expose secrets in plans, previews, or local events.
