# Implementación de auto-ai-setup

La aplicación tiene un ejecutable de Node, un servicio de sesión, contratos de dominio y adaptadores locales. Los subcomandos del piloto comparten el planificador y el motor transaccional de la sesión principal. [Mapa interactivo y diagnóstico](archify/README.md).

## Capas y puntos de entrada

| Área            | Responsabilidad                                                                                                                                                                               | Referencias                                                                                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI             | Sintaxis, modo de invocación, preguntas, ayuda y salidas humana y JSON.                                                                                                                       | [Entrada](../src/cli/bin.ts), [ejecución de sesión](../src/cli/main.ts), [terminal](../src/cli/terminal.ts)                                                             |
| Aplicación      | Coordina el caso de uso, agrupa los resultados de adaptadores y prepara el contexto para aplicar el plan.                                                                                     | [Orquestador](../src/application/session/orchestrator.ts), [proyección de componentes](../src/application/session/component-inspection.ts)                              |
| Dominio         | Tipos, evidencias, registro de agentes, recomendaciones, compatibilidad, formato del plan, propiedad y aprobación.                                                                            | [Contratos de puertos](../src/domain/shared/ports.ts), [modelos del plan](../src/domain/planning/models.ts), [contratos exportados](../src/domain/index.ts)             |
| Infraestructura | Conecta procesos, filesystem y terminal con el dominio. Implementa formatos de agente, diarios, restauración y herramientas del piloto.                                                       | [Composición Node](../src/infrastructure/process/node-cli-runtime.ts), [adaptadores](../src/infrastructure/agent/), [transacciones](../src/infrastructure/transaction/) |
| Paquete         | Expone la biblioteca desde la raíz, los contratos desde `./contracts` y el binario `auto-ai-setup`. Empaqueta el código compilado y los recursos de metodología autorizados para uso privado. | [Manifiesto](../package.json), [entrada de la biblioteca](../src/index.ts), [procedencia](../PROCEDENCIA.md)                                                            |

## Flujo de la sesión

1. **Recibir la invocación.** `runNodeCli` despacha `mcp`, `methodology` y `tools`. Para la sesión configura dependencias reales y entrega la interacción de terminal o la de automatización a `runCli`. [Composición](../src/infrastructure/process/node-cli-runtime.ts), [modo de invocación](../src/cli/invocation.ts).
2. **Validar y comprobar recuperación.** El gateway verifica la raíz canónica y su accesibilidad. El orquestador comprueba el diario antes de detectar tecnologías. Si hay una interrupción, `--recover` o la confirmación interactiva pueden entrar al flujo de restauración. [Gateway](../src/infrastructure/fs/project-gateway.ts), [orquestador](../src/application/session/orchestrator.ts).
3. **Recolectar evidencia.** `formatForPath` identifica archivos relevantes, el parser valida su formato y el registro ejecuta los detectores que corresponden. Cada hallazgo conserva su archivo y la base de su detección. Agregar evidencias y confirmar el stack son pasos separados. Un conflicto de stack requiere una decisión interactiva. [Formatos](../src/domain/project/evidence.ts), [detectores](../src/domain/project/detectors.ts), [agregación](../src/domain/project/stack.ts).
4. **Elegir agentes y componentes.** La sesión obtiene los destinos, presenta compatibilidad y recomendaciones, y puede ofrecer el traspaso independiente a autoskills. Un fallo del externo llega como aviso y la sesión puede continuar. [Selección de agentes](../src/infrastructure/agent/agent-targets.ts), [recomendaciones](../src/domain/catalog/recommendations.ts), [gateway de autoskills](../src/infrastructure/catalog/autoskills-gateway.ts).
5. **Inspeccionar y aprobar.** Los adaptadores inspeccionan las configuraciones existentes y devuelven propuestas. La proyección agrupa operaciones sobre destinos compartidos y conserva los bytes aplicables en un mapa separado de la vista previa. El planificador normaliza, ordena y calcula la huella. La política aprueba los identificadores seleccionados y mantiene íntegro el cuerpo que se mostró al usuario. [Proyección](../src/application/session/component-inspection.ts), [planificador](../src/domain/planning/planner.ts), [aprobación](../src/domain/planning/approval-policy.ts).
6. **Aplicar y presentar.** El motor revalida operaciones y rutas, registra el diario, ejecuta y verifica. La sesión redacta los datos que entrega a la terminal y la salida JSON prepara y valida el documento completo antes de escribirlo. [Motor](../src/infrastructure/transaction/engine.ts), [redacción](../src/domain/security/redaction.ts), [salida JSON](../src/cli/json-output.ts).

### Qué se detecta y cómo extenderlo

- JavaScript, TypeScript, Python, Ruby y PHP se detectan mediante extensiones, manifiestos o configuraciones según el detector.
- El análisis reconoce npm, pnpm y Bun, además de señales de pip, Poetry, uv, Bundler y Composer. Los subcomandos del piloto resuelven npm, pnpm y Bun.
- Los frameworks reconocidos incluyen React, Next.js, Vue, Svelte, Express, NestJS, Django, FastAPI, Rails y Laravel.
- Las señales de pruebas, formato, lint, servicios y CI sirven para recomendar herramientas o evaluar compatibilidad.

Para añadir una detección, revisa primero si el formato ya se lee. Añade el patrón y la evidencia al registro, cubre una entrada válida y una señal ambigua o inválida y revisa qué componentes dependen del identificador. [Registro](../src/domain/project/detectors.ts), [pruebas de escaneo](../tests/project-scan.test.ts), [pruebas de conflictos](../tests/stack-conflicts.property.test.ts).

### Cómo se conserva la configuración de los agentes

La CLI resuelve un mismo conjunto de destinos para los adaptadores de cada proyección. En Markdown mantiene bloques delimitados de reglas. En TOML de Codex delimita servidores MCP con marcadores y conserva el contenido ajeno al bloque. Los adaptadores JSON leen la configuración del agente y preservan entradas ajenas cuando pueden interpretar el documento. Los hooks de Claude Code y Codex identifican los grupos gestionados con `statusMessage`. El registro de capacidades decide qué superficie puede usar cada componente. [Reglas](../src/infrastructure/agent/agents-rules-adapter.ts), [Codex MCP](../src/infrastructure/agent/codex-mcp-adapter.ts), [hooks JSON](../src/infrastructure/agent/hooks-json-adapter.ts), [pruebas de adaptadores](../tests/multi-agent-adapters.test.ts).

## Ciclo de la transacción

```mermaid
flowchart LR
    A[Plan aprobado] --> B[Validar destinos y obtener bloqueo]
    B --> C[Registrar diario y preparar respaldos]
    C --> D[Aplicar y verificar cada operación]
    D --> E[Guardar estado gestionado y cerrar]
    C -->|Fallo| F[Intentar revertir]
    D -->|Fallo| F
    G[Diario pendiente] --> H[Recuperación autorizada]
    F --> I[Comparar estado actual con diario]
    H --> I
    I -->|Estado recuperable| J[Restaurar y verificar]
    I -->|Edición posterior o error| K[Conservar y reportar revisión]
```

En la preparación se usa la huella previa para validar el estado de cada destino y la esperada para verificar la escritura. Un cambio equivalente puede omitirse. El diario registra el estado por operación y las copias previas permiten revertir en orden inverso. Los estados visibles al usuario se derivan del resultado de la transacción. [Motor](../src/infrastructure/transaction/engine.ts), [modelos y fases](../src/domain/planning/models.ts), [escrituras locales](../src/infrastructure/fs/transaction-filesystem.ts), [pruebas de fallos y recuperación](../tests/transaction-engine.test.ts).

## Terminal y TUI

La entrada publicada crea `InteractiveUserInteraction` para una terminal real y `AutomationUserInteraction` para ejecuciones no interactivas. El repositorio también contiene un bucle de TUI con normalización de entradas, reductor, proyección, planificación del layout, medición y un coordinador de efectos. Esas piezas tienen sus propias pruebas. Para saber qué pantalla verá una persona desde el binario, sigue la composición real y la fábrica `createInteractiveUserInteraction`. [Composición](../src/infrastructure/process/node-cli-runtime.ts), [fábrica](../src/cli/main.ts), [bucle TUI](../src/cli/tui/interactive-loop.ts), [coordinador](../src/application/session/interactive-session.ts), [spec de TUI](../.kiro/specs/modern-tui-interface/design.md).

## Inventario de la sesión

La CLI activa `reuseValidationInventory` en [NodeProjectGateway](../src/infrastructure/fs/project-gateway.ts). La primera llamada a `inventory` para la misma raíz consume los metadatos obtenidos durante la validación. Una nueva validación descarta los datos pendientes. Las consultas posteriores vuelven a enumerar el directorio. El contenido de las evidencias se lee de nuevo al analizarlo y la escritura conserva sus comprobaciones independientes.

Los recorridos de detección omiten `.auto-ai-setup/history` y `.auto-ai-setup/transactions` para evitar que las copias de configuraciones anteriores influyan en las recomendaciones. Los dos recorridos comparten esa regla en [scanner.ts](../src/infrastructure/fs/scanner.ts).

## Perfil de un consumidor y metodología

- **Importar Chrome.** Valida el lanzador y la versión fijada. Una vez importado, `.ai/project.json` conserva el alias y los agentes. Con los destinos y las entradas validados, el subcomando calcula propuestas por dialecto, combina la metodología si se pide y entrega el plan al motor común. [Perfil](../src/infrastructure/agent/pilot-profile.ts), [coordinación](../src/infrastructure/process/pilot-mcp.ts).
- **Migrar accesos existentes.** El importador reconoce coincidencias de los scripts y pruebas del piloto. Si hay variantes, pide revisión a través de un error. La migración cambia accesos conocidos para usar el motor local. [Sustituciones](../src/infrastructure/process/pilot-migration.ts), [pruebas](../tests/pilot-mcp.test.ts).
- **Instalar la metodología.** Copia guías, plantillas y controles a `.ai/metodologia/`. Crea el catálogo de trabajo y el historial si faltan. Los destinos de reglas se derivan del registro y se deduplican. El verificador de metodología valida el catálogo y la evidencia documental. [Proyección de recursos](../src/infrastructure/process/methodology.ts), [procedimiento](../resources/metodologia/README.md).

## Validación y rendimiento

| Si cambia                                | Evidencia que conviene revisar                                                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Detección, preferencias o argumentos     | Pruebas de [escaneo](../tests/project-scan.test.ts), [sesión](../tests/cli-session.test.ts) y [runtime](../tests/node-cli-runtime.test.ts).                                                            |
| Configuración y consentimiento           | Pruebas de [idempotencia](../tests/idempotency-config.property.test.ts), [seguridad del plan](../tests/planning-security.test.ts) y [rutas](../tests/path-policy.test.ts).                             |
| Transacción o migración                  | Pruebas del [motor](../tests/transaction-engine.test.ts), [piloto](../tests/pilot-mcp.test.ts) y [smoke del paquete](../scripts/smoke.mjs).                                                            |
| Presentación                             | Pruebas de [reductor](../tests/tui-reducer.test.ts), [layout](../tests/tui-layout.test.ts), [aprobación](../tests/tui-approval.test.ts) y [seguridad de terminal](../tests/terminal-security.test.ts). |
| Benchmarks o documentación de requisitos | [Benchmark de escaneo](../benchmarks/README.md), [trazabilidad](../.kiro/specs/auto-ai-setup/traceability.md) y [flujo de CI](../.github/workflows/ci.yml).                                            |

El benchmark mide el pipeline configurado en el harness con un fixture reproducible y registra percentiles, memoria y entorno. La sesión publicada tiene su propio gateway y analizador, descritos arriba. Una medición del harness identifica el alcance de lo medido cuando se usa para decidir cambios en la CLI. [Harness](../src/infrastructure/benchmark/harness.ts), [controles del repositorio](../GUIA-PROYECTO.md#validación).
