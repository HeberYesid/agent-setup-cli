import { readFile } from "node:fs/promises";
import { asSafeProjectPath, type AgentId } from "../../domain/index.js";
import { adaptAgentsDocument, AGENTS_RULES_PATH, CLAUDE_RULES_PATH, KIRO_STEERING_PATH } from "../agent/agents-rules-adapter.js";
const resources = [
  "README.md",
  "docs/adopcion.md",
  "docs/guia.md",
  "docs/proyecto.md",
  "plantillas/cambio/design.md",
  "plantillas/cambio/proposal.md",
  "plantillas/cambio/tasks.md",
  "plantillas/nota.md",
  "plantillas/revision.md",
  "scripts/catalog.mjs",
  "scripts/catalog.test.mjs",
  "scripts/review-version.mjs",
  "scripts/review-version.test.mjs",
  "verificar.mjs",
];
const destinations: Record<AgentId, string> = {
  codex: AGENTS_RULES_PATH,
  opencode: AGENTS_RULES_PATH,
  "claude-code": CLAUDE_RULES_PATH,
  kiro: KIRO_STEERING_PATH,
};
export async function methodology(
  agents: AgentId[],
  read: (path: string) => Promise<string | undefined>,
  propose: (path: string, before: string | undefined, after: string) => void,
) {
  for (const file of resources) {
    const path = ".ai/metodologia/" + file;
    const original = await read(path);
    const content = await readFile(new URL("../../../resources/metodologia/" + file, import.meta.url), "utf8");
    if (original === undefined) propose(path, original, content);
    else if (file.endsWith(".mjs") && original.replaceAll("\r\n", "\n") !== content.replaceAll("\r\n", "\n"))
      throw Error("Control personalizado, revisar " + path);
  }
  for (const [path, content] of Object.entries({ "feature_list.json": '{ "features": [] }\n', "progress/history.md": "# Historial\n" })) {
    if ((await read(path)) === undefined) propose(path, undefined, content);
  }
  for (const path of new Set(agents.map((a) => destinations[a]))) {
    const safe = asSafeProjectPath(path);
    if (!safe.ok) throw Error("Ruta inválida");
    const before = await read(path);
    const prefix = path === KIRO_STEERING_PATH ? "../../" : "";
    const result = adaptAgentsDocument(
      { path: safe.value, text: before ?? "", format: "json" },
      {
        id: "metodologia",
        content:
          "Consulta el [procedimiento del proyecto](" +
          prefix +
          ".ai/metodologia/README.md#procedimiento) antes de elegir la ruta según el riesgo.",
      },
    );
    if (!result.ok || result.value.conflict !== "none") throw Error("Bloque de instrucciones en conflicto: " + path);
    propose(path, before, result.value.text);
  }
}
