# auto-ai-setup

CLI local para quien mantiene proyectos y quiere preparar configuración de agentes a partir de las tecnologías detectadas. Los destinos documentados son Kiro, Claude Code, OpenAI Codex y OpenCode. La herramienta propone cambios antes de aplicarlos; no requiere un backend remoto.

## Arquitectura y flujo

[`src/cli/bin.ts`](src/cli/bin.ts) es la entrada; [`src/cli/main.ts`](src/cli/main.ts) conecta argumentos, presentación y ejecución. [`orchestrator.ts`](src/application/session/orchestrator.ts) coordina la inspección y la sesión. El [dominio](src/domain/) decide cómo interpretar evidencias, recomendar componentes y construir el plan y sus requisitos de aprobación; la [infraestructura](src/infrastructure/) implementa acceso a archivos, procesos y adaptadores específicos por agente.

**De proyecto a configuración:** recibe una ruta, escanea evidencia local y agrega detecciones. El plan traduce los componentes elegidos en operaciones concretas. En una sesión de aplicación, la aprobación precede a los efectos y el [motor transaccional](src/infrastructure/transaction/engine.ts) aplica las operaciones locales. El modo JSON se documenta como previsualización. La integración opcional de skills con `npx autoskills` tiene un [adaptador propio](src/infrastructure/catalog/autoskills-gateway.ts) y queda fuera de esa transacción; no se debe prometer que el mismo rollback cubra el proceso externo.

## Arranque y lectura

[README](README.md) y [`package.json`](package.json): Node 22+, pnpm de la versión indicada, `pnpm install --frozen-lockfile`, `pnpm run build` y `node dist/cli/bin.js --help`. Para lectura previa, `node dist/cli/bin.js --path . --mode auto --json` se documenta como salida sin aplicar el plan. El quickstart de distribución del README no se presenta como publicación verificada.

Orden: `cli/bin.ts` → `cli/main.ts` → `application/session/orchestrator.ts` → `domain/planning/planner.ts` → `infrastructure/transaction/engine.ts`.
