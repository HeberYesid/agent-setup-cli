# Operar auto-ai-setup

La CLI prepara la configuración de agentes en una raíz de proyecto elegida por el usuario. Detecta el stack, recomienda herramientas, calcula cambios y pide permiso antes de aplicar la configuración. El [inicio rápido](../README.md#inicio-rápido) explica cómo compilarla.

## Elegir el comando

| Quiero                                              | Comando desde el checkout                                                          | Resultado                                                                                                     |
| --------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Ver la ayuda o la versión                           | `node dist/cli/bin.js --help` o `node dist/cli/bin.js --version`                   | Imprime ayuda o versión.                                                                                      |
| Preparar configuración con selección sugerida       | `node dist/cli/bin.js --path . --mode auto`                                        | En una terminal interactiva, propone componentes compatibles y presenta la revisión antes de aplicar.         |
| Elegir componentes y agentes                        | `node dist/cli/bin.js --path . --mode manual --agents codex,claude-code --verbose` | Solicita los componentes y muestra más información sobre la detección y las decisiones.                       |
| Consultar el estado desde un script                 | `node dist/cli/bin.js --path . --mode auto --json`                                 | Emite el resumen procesable. La aprobación de la configuración se rechaza por defecto.                        |
| Restaurar una transacción interrumpida              | `node dist/cli/bin.js --path . --recover`                                          | Intenta restaurar las operaciones cubiertas por el diario. Puede escribir archivos incluso con `--json`.      |
| Evaluar la metodología en el destino                | `node dist/cli/bin.js methodology --path . --agents codex,opencode --check`        | Enumera cambios pendientes. Las dos selecciones comparten el destino `AGENTS.md`.                             |
| Importar la configuración de Chrome desde un piloto | `node dist/cli/bin.js mcp --path RUTA --agents codex,claude-code`                  | Prepara la migración para revisión. Requiere una copia del piloto con el lanzador y la dependencia esperados. |
| Diagnosticar las herramientas en un piloto          | `node dist/cli/bin.js tools check --path RUTA`                                     | Informa del gestor, versiones locales y disponibilidad de `gh`.                                               |

Si falta `--path` o `--mode` en una sesión interactiva, la CLI pregunta. Con alguno de los flujos estándar redirigido, `--non-interactive` o `--json`, proporciona ambos argumentos y usa `auto`. `--recover` necesita la ruta y prescinde del modo. La validación de la sesión crea, lee y elimina un archivo temporal en la raíz para comprobar permisos, incluso al previsualizar. [Resolución de la invocación](../src/cli/invocation.ts), [validación](../src/infrastructure/fs/project-gateway.ts).

## Selección y cambios por agente

La selección explícita de `--agents` tiene prioridad. Si se omite, la CLI usa las huellas del proyecto como selección inicial y permite confirmarlas en la terminal. Si no hay huellas, la preselección queda vacía. `AGENTS.md` cuenta como huella de Codex y OpenCode. Revisa la [matriz de soporte](../.kiro/specs/auto-ai-setup/agents.md) para conocer destinos, dialectos y capacidades diferidas.

| Familia  | Componentes disponibles según el stack y el agente                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP      | Filesystem del proyecto, Context7, GitHub, Sentry, Cloudflare, Playwright, Chrome DevTools, Supabase, Prisma, MongoDB, Stripe y documentación de AWS. |
| Reglas   | Instrucciones base, convenciones de commits, reglas de seguridad del proyecto y reglas según gestor, stack y pruebas.                                 |
| Comandos | Revisar proyecto o diff, explicar arquitectura, escribir pruebas, corregir comprobaciones y actualizar `AGENTS.md`.                                   |
| Hooks    | Protección de archivos de secretos y lockfiles, formato, chequeo de tipos y pruebas, según las capacidades del agente.                                |

La disponibilidad de una definición en el catálogo no garantiza que todos los agentes tengan el destino correspondiente. La CLI escribe la configuración de servidores MCP y hooks tras la aprobación. El agente de destino se encarga de cargarla y de sus propios controles de confianza. La sesión recomienda `gh`, `supabase`, `vercel` o `playwright` cuando encuentra evidencia pertinente. La gestión de Skills se deriva a **autoskills**, un proyecto externo que recibe autorización aparte y conserva el control de sus propias descargas, escrituras y salida de terminal. [Catálogo](../src/infrastructure/agent/builtin-components.ts), [recomendaciones](../src/domain/catalog/recommendations.ts), [alcance de autoskills](../.kiro/specs/auto-ai-setup/scope-autoskills-tui.md).

## Interpretar el resultado de la sesión

| Código | `status`           | Interpretación                                                                                                                                                               |
| ------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | `success`          | Se completó la sesión. Consulta `applied`, `skipped` y `warnings` para saber si había trabajo.                                                                               |
| 0      | `cancelled`        | La sesión terminó sin continuar con la aplicación. Puede ser una vista previa automatizada, una decisión del usuario o un diario pendiente cuya recuperación no se autorizó. |
| 1      | `failed-recovered` | La transacción fallida fue revertida o se restauró un diario mediante recuperación.                                                                                          |
| 2      | `invalid-input`    | La invocación, el proyecto o la evidencia impidieron continuar. `--recover` también devuelve este estado cuando no hay diario recuperable.                                   |
| 3      | `incomplete`       | Queda una situación por resolver. Revisa `errors` y `manualReviewPaths`.                                                                                                     |

`--json` prepara un objeto redactado con `status`, `exitCode`, `runId`, `applied`, `skipped`, `warnings`, `errors` y `manualReviewPaths`. Si hubo recuperación, añade `recovery`. El contrato expone el resumen y la revisión detallada de la propuesta se hace en la terminal interactiva. Los errores de uso previos a la sesión pueden salir por stderr antes del resumen. [Serialización](../src/cli/json-output.ts), [despacho](../src/cli/main.ts), [normalización del resultado](../src/application/session/orchestrator.ts).

## Subcomandos del piloto

### Vista previa, verificación y aplicación

`mcp` y `methodology` devuelven `agents`, `files`, `fingerprint` y `status`. `files` enumera ruta y acción, y `mcp` añade `server` y `launcher`. Una vista previa devuelve `pending` o `current` con código 0. Con `--check`, `pending` devuelve 1 y `current` devuelve 0. Con `--apply HUELLA`, una aplicación correcta devuelve `applied` y una propuesta equivalente devuelve `current`. Un error se informa por stderr con código 2. Vuelve a obtener y revisar la propuesta si cambian el destino, las opciones o los archivos de entrada.

La huella de estos subcomandos se puede presentar en otra invocación. La aprobación de la sesión principal pertenece a su propia ejecución. `mcp --t3` devuelve `mcpServers` para inspección. El registro y la activación en el cliente son operaciones independientes. [Flujo de subcomandos](../src/infrastructure/process/pilot-mcp.ts), [validación del perfil](../src/infrastructure/agent/pilot-profile.ts).

### Herramientas

| Acción                       | Qué comprueba o devuelve                                                                                                                                                                                        |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools check`, `tools setup` | Compara `aiTools` y `devDependencies` con los manifiestos locales. Son diagnósticos equivalentes en el motor: comprueban `gh --version` y devuelven 1 si falta un requisito.                                    |
| `tools update`               | Devuelve las versiones declaradas. Con `nombre@versión` calcula el comando del gestor y marca los cambios de versión mayor. La propuesta se revisa y se ejecuta por separado.                                   |
| `tools skills`               | Compara las dos Skills locales del piloto mediante sus nombres y huellas. Los resultados incluyen `igual`, `pendiente`, `sin candidata` y `conflicto`. La procedencia de la candidata se verifica por separado. |

El gestor del consumidor se resuelve en la raíz indicada mediante `packageManager` y lockfiles de npm, pnpm o Bun. Las señales deben coincidir. El diagnóstico de `gh` deja la autenticación como `sin comprobar`. [Diagnóstico de herramientas](../src/infrastructure/process/pilot-tools.ts), [registro de gestores](../src/domain/project/package-managers.ts).

## Archivos que conviene conservar durante una recuperación

- `.auto-ai-setup/transactions/active` identifica la transacción activa.
- `.auto-ai-setup/transactions/<runId>/journal.json` registra fase, destinos y estado de las operaciones.
- `.auto-ai-setup/transactions/<runId>/backups/` puede contener las copias previas necesarias para restaurar.
- `.auto-ai-setup/state.json` registra componentes gestionados. El registro de propiedad y el diario tienen funciones distintas.

Si el contenido actual coincide con lo aplicado, el motor puede restaurar la copia anterior o retirar un archivo creado por esa operación. Si ya coincide con el estado anterior, da la restauración por satisfecha. Si detecta una edición posterior o una copia inválida, conserva el destino y reporta revisión manual. Las copias pueden contener configuraciones previas del proyecto. Una migración completada se revierte con una copia externa o con el control de versiones del destino. [Motor de recuperación](../src/infrastructure/transaction/engine.ts), [estado gestionado](../src/infrastructure/catalog/skill-ownership.ts).
