import type { ComponentDefinition, ComponentId } from "../../../domain/index.js";
import type { KiroCommandComponentDefinition, KiroCommandDefinition } from "../kiro-command-adapter.js";
import { always, stack, anyOf, builtinSource } from "./compatibility.js";

const commandComponent = (
  id: string,
  name: string,
  description: string,
  compatibility: ComponentDefinition["compatibility"],
  priority: number,
  command: KiroCommandDefinition,
): KiroCommandComponentDefinition => ({
  id: id as ComponentId,
  type: "agent-command",
  name,
  description,
  compatibility,
  source: builtinSource,
  priority,
  command,
});

export const commandComponents: readonly KiroCommandComponentDefinition[] = [
  commandComponent("command.review-project", "Review project", "Review project structure and changes.", always, 18, {
    id: "review-project",
    name: "Review Project",
    description: "Review the project structure and current changes.",
    prompt: "Review this project, summarize its structure, and identify uncommitted changes without modifying files.",
  }),
  commandComponent("command.explain-architecture", "Explain architecture", "Map layers, modules and dependencies.", always, 17, {
    id: "explain-architecture",
    name: "Explain Architecture",
    description: "Map the modules, layers, and dependency direction of this project.",
    prompt: [
      "Map the architecture of this project without modifying any file.",
      "",
      "1. List the top-level modules and what each one is responsible for.",
      "2. Describe the dependency direction between them and point out any cycle or layering violation.",
      "3. Name the entry points (bin, server, CLI, exported API).",
      "4. Finish with the three areas where a change is most likely to break something else, and why.",
    ].join("\n"),
  }),
  commandComponent("command.review-diff", "Review diff", "Review uncommitted changes without editing.", always, 16, {
    id: "review-diff",
    name: "Review Diff",
    description: "Review the uncommitted changes without modifying files.",
    prompt: [
      "Review the uncommitted changes in this repository. Do not modify any file and do not create a commit.",
      "",
      "1. Read the diff of staged and unstaged changes.",
      "2. Group the findings by concern, not by file.",
      "3. Flag correctness bugs, missing error handling, security issues, and missing tests.",
      "4. Separate blocking problems from optional suggestions.",
    ].join("\n"),
  }),
  commandComponent(
    "command.write-tests",
    "Write tests",
    "Use the existing test runner.",
    anyOf(stack("tool", "tool.vitest", "tool.jest", "tool.playwright")),
    15,
    {
      id: "write-tests",
      name: "Write Tests",
      description: "Add tests for the requested code using the project's existing test runner.",
      prompt: [
        "Add tests for the code I point you at, using the test runner and conventions this project already uses.",
        "",
        "1. Find the existing test setup and copy its structure, naming, and helpers.",
        "2. Cover the happy path, the boundary cases, and the error paths.",
        "3. Keep tests deterministic: no real network, no real clock, no shared state.",
        "4. Run the suite once and fix what fails before reporting back.",
      ].join("\n"),
    },
  ),
  commandComponent(
    "command.fix-checks",
    "Fix checks",
    "Fix type, lint and build errors.",
    anyOf(stack("language", "typescript"), stack("tool", "tool.eslint", "tool.eslint.config")),
    14,
    {
      id: "fix-checks",
      name: "Fix Checks",
      description: "Fix type, lint, and build errors using the project's own scripts.",
      prompt: [
        "Fix the failing checks in this project.",
        "",
        "1. Read the scripts declared in the project manifest and run the type, lint, and build checks that exist.",
        "2. Fix the reported errors at their root cause; do not silence them with suppression comments or `any`.",
        "3. Re-run the checks until they pass.",
        "4. Report what you changed and anything you could not fix.",
      ].join("\n"),
    },
  ),
  commandComponent("command.update-agents-md", "Update AGENTS.md", "Refresh instructions when project conventions change.", always, 13, {
    id: "update-agents-md",
    name: "Update AGENTS.md",
    description: "Refresh AGENTS.md so it matches the current stack and scripts.",
    prompt: [
      "Update AGENTS.md so it matches the current state of this project.",
      "",
      "1. Read the project manifest, lockfile, and config files to get the real build, test, and lint commands.",
      "2. Correct any command, path, or convention in AGENTS.md that is out of date.",
      "3. Do not remove or rewrite content inside `auto-ai-setup:rule:*` managed markers.",
      "4. Keep it short: only what an agent cannot infer from the code itself.",
    ].join("\n"),
  }),
];
