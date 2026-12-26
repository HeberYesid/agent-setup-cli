import { packageManagers } from "../../../domain/project/package-managers.js";
import type { ComponentDefinition, ComponentId } from "../../../domain/index.js";
import type { AgentRuleComponentDefinition, AgentRuleDefinition } from "../agents-rules-adapter.js";
import { always, stack, builtinSource } from "./compatibility.js";

const ruleComponent = (
  id: string,
  name: string,
  description: string,
  compatibility: ComponentDefinition["compatibility"],
  priority: number,
  rule: AgentRuleDefinition,
): AgentRuleComponentDefinition => ({
  id: id as ComponentId,
  type: "agent-rule",
  name,
  description,
  compatibility,
  source: builtinSource,
  priority,
  rule,
});

/**
 * A package-manager rule is one component per manager instead of a single generic rule: the
 * `package-manager` stack category is exclusive, so at most one variant is ever compatible and the
 * emitted text can name the real command without guessing.
 */
const packageManagerRule = (
  managerId: string,
  displayName: string,
  installCommand: string,
  runCommand: string,
  priority: number,
): AgentRuleComponentDefinition =>
  ruleComponent(
    `rule.package-manager.${managerId}`,
    `Package manager: ${displayName}`,
    `Use ${displayName} consistently.`,
    stack("package-manager", managerId),
    priority,
    {
      id: `package-manager-${managerId}`,
      content: [
        `## Gestor de paquetes`,
        "",
        `Este proyecto usa **${displayName}**. Detectado por su manifiesto o lockfile.`,
        "",
        `- Instala dependencias con \`${installCommand}\`.`,
        `- Ejecuta scripts con \`${runCommand} <script>\`.`,
        `- No uses otro gestor de paquetes ni generes lockfiles adicionales.`,
        `- No edites el lockfile a mano; deja que ${displayName} lo actualice.`,
      ].join("\n"),
    },
  );

/** A test-runner rule is gated per runner for the same reason: the command must be exact. */
const testRunnerRule = (
  runnerId: string,
  displayName: string,
  stackId: string,
  runCommand: string,
  priority: number,
): AgentRuleComponentDefinition =>
  ruleComponent(
    `rule.testing.${runnerId}`,
    `Test runner: ${displayName}`,
    `Document how to run tests with ${displayName}.`,
    stack("tool", stackId),
    priority,
    {
      id: `testing-${runnerId}`,
      content: [
        `## Tests`,
        "",
        `El runner de este proyecto es **${displayName}**.`,
        "",
        `- Ejecuta la suite completa una sola vez con \`${runCommand}\`; no dejes el modo watch activo.`,
        `- Añade tests junto al código o en el directorio de tests que ya exista; no crees una estructura nueva.`,
        `- No introduzcas otro framework de tests ni mezcles runners.`,
        `- Un test debe ser determinista: sin red real, sin relojes reales y sin estado compartido entre tests.`,
      ].join("\n"),
    },
  );

export const ruleComponents: readonly AgentRuleComponentDefinition[] = [
  ruleComponent("rule.agents-md-base", "AGENTS.md basics", "Set shared project instructions.", always, 28, {
    id: "agents-md-base",
    content: [
      "## Cómo trabajar en este proyecto",
      "",
      "- Lee el código existente antes de proponer cambios; sigue las convenciones y librerías que ya están en uso.",
      "- Ejecuta la build y los tests del proyecto antes de dar una tarea por terminada.",
      "- No añadas dependencias, abstracciones ni configuración que la tarea no necesite.",
      "- No toques `node_modules/`, artefactos de build ni ficheros generados.",
      "- Si un cambio afecta a autenticación, infraestructura o datos, explica el riesgo antes de aplicarlo.",
    ].join("\n"),
  }),
  ...packageManagers.map((m) => packageManagerRule(m.id, m.label, m.install.join(" "), m.run.join(" "), m.priority)),
  testRunnerRule("vitest", "Vitest", "tool.vitest", "vitest --run", 23),
  testRunnerRule("jest", "Jest", "tool.jest", "jest --ci", 22),
  ruleComponent("rule.commit-conventions", "Commit conventions", "Define commit conventions and Git restrictions.", always, 21, {
    id: "commit-conventions",
    content: [
      "## Git",
      "",
      "- Usa Conventional Commits: `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`.",
      "- Crea un commit solo cuando se te pida explícitamente, y añade ficheros por nombre en vez de `git add .`.",
      "- No uses `--amend`, `push --force`, `reset --hard`, `clean -fd` ni `branch -D` sin autorización explícita.",
      "- No hagas push directo a `main`; trabaja en una rama y abre un pull request.",
      "- No desactives los hooks de git con `--no-verify`.",
    ].join("\n"),
  }),
  ruleComponent("rule.project-safety", "Project safety", "Preserve existing work and require approval for external actions.", always, 20, {
    id: "project-safety",
    content:
      "Preserva el contenido existente del proyecto. No ejecutes servidores MCP ni CLIs recomendadas sin una aprobación explícita del usuario.",
  }),
  ruleComponent(
    "rule.framework.next",
    "Next.js conventions",
    "Document server and client boundaries.",
    stack("framework", "framework.next"),
    19,
    {
      id: "framework-next",
      content: [
        "## Next.js",
        "",
        '- Un componente es Server Component por defecto; añade `"use client"` solo cuando haga falta estado, efectos o APIs del navegador.',
        "- No importes código de servidor (secretos, acceso a base de datos) desde un componente cliente.",
        "- Mantén el patrón de routing que ya usa el proyecto (App Router o Pages Router); no mezcles ambos.",
        "- Los secretos van en variables de entorno de servidor; solo lo prefijado con `NEXT_PUBLIC_` llega al navegador.",
      ].join("\n"),
    },
  ),
];
