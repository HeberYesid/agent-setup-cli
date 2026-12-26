# Guía del código

Para instalar y ejecutar la CLI, sigue el [inicio rápido](README.md#inicio-rápido). Esta guía explica dónde cambiar cada comportamiento y cómo comprobarlo.

- [Operación de la CLI](docs/operacion.md) reúne comandos, códigos de salida, destinos y recuperación.
- [Implementación](docs/implementacion.md) recorre las capas, la detección, el plan, la persistencia, la TUI y el piloto.
- [Diagnóstico y mejoras](docs/diagnostico-arquitectura.md) explica los hallazgos de Archify, las prioridades y cómo verificar cada cambio.

## Recorrido de una ejecución

La entrada [bin.ts](src/cli/bin.ts) llama a [runNodeCli](src/infrastructure/process/node-cli-runtime.ts). Ahí se elige entre la sesión de configuración y los subcomandos. Es el primer lugar que conviene revisar si un comando llega al flujo equivocado.

### Sesión de configuración

1. [main.ts](src/cli/main.ts) valida argumentos. [invocation.ts](src/cli/invocation.ts) resuelve si la sesión puede pedir respuestas en la terminal.
2. [orchestrator.ts](src/application/session/orchestrator.ts) valida la raíz, comprueba si hay una transacción pendiente y coordina la detección, selección y aprobación.
3. [component-inspection.ts](src/application/session/component-inspection.ts) reúne las propuestas de los adaptadores. El [planificador](src/domain/planning/planner.ts) ordena los cambios y calcula la huella de la sesión.
4. El [motor transaccional](src/infrastructure/transaction/engine.ts) aplica el plan aprobado. Usa el diario y las copias de respaldo para restaurar archivos si la operación se interrumpe.

La gestión externa de Skills pasa por [autoskills-gateway.ts](src/infrastructure/catalog/autoskills-gateway.ts). El motor local solo puede revertir los archivos de su propia transacción.

### Subcomandos

La [sintaxis compartida](src/cli/subcommand-usage.ts) alimenta la ayuda y los errores de uso. Los subcomandos tienen opciones y códigos de salida propios.

- [pilot-mcp.ts](src/infrastructure/process/pilot-mcp.ts) prepara las propuestas de `mcp` y `methodology`. Recalcula la huella al recibir `--apply` y usa el mismo motor transaccional que la sesión principal.
- [profiles.ts](src/infrastructure/process/profiles.ts) valida las preferencias al guardarlas y al volver a leerlas. Convierte la selección en argumentos para la sesión o la metodología. Las exclusiones se aplican al catálogo antes de evaluar la compatibilidad. Las [pruebas de perfiles](tests/profiles.test.ts) usan una carpeta temporal.
- [methodology.ts](src/infrastructure/process/methodology.ts) selecciona los [recursos de metodología](resources/metodologia/) y los destinos de las instrucciones. Si añades una plantilla, revisa también la lista de recursos.
- [pilot-tools.ts](src/infrastructure/process/pilot-tools.ts) compara versiones y Skills locales. [pilot-migration.ts](src/infrastructure/process/pilot-migration.ts) contiene las sustituciones reconocidas para los scripts del piloto.

## Explorar la arquitectura con Archify

Usa `pnpm run architecture` para generar el mapa de la CLI y el diagnóstico de dependencias. La [guía de Archify](docs/archify/README.md) explica la instalación local, el alcance del análisis y los recorridos por el código.

## Dónde hacer cambios

| Cambio                              | Punto de partida                                                                                                                                               |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detectar una tecnología             | [Detectores](src/domain/project/detectors.ts) y [agregación del stack](src/domain/project/stack.ts)                                                            |
| Añadir un agente o una capacidad    | [Registro de agentes](src/domain/agent/models.ts), [adaptadores](src/infrastructure/agent/) y registro en `runNodeCli` mediante `createDefaultCliDependencies` |
| Cambiar lo que se ofrece al usuario | [Componentes integrados](src/infrastructure/agent/builtin-components.ts)                                                                                       |
| Admitir otro gestor de paquetes     | [Registro de gestores](src/domain/project/package-managers.ts)                                                                                                 |
| Cambiar el resumen procesable       | [Salida JSON](src/cli/json-output.ts) y [pruebas de sesión](tests/cli-session.test.ts)                                                                         |

## Validación

| Comando                                                    | Qué comprueba                                                                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `pnpm test`                                                | Pruebas de metodología y toda la suite de Vitest                                                                    |
| `pnpm run test:unit`, `test:integration` o `test:property` | Un subconjunto de Vitest                                                                                            |
| `pnpm run smoke`                                           | Compila, empaqueta e instala la CLI en directorios temporales                                                       |
| `pnpm run pack`                                            | Genera el paquete privado en `.artifacts/` para probarlo en otro proyecto                                           |
| `pnpm run traceability`                                    | Compila y verifica las referencias entre [requisitos, tareas y cobertura](.kiro/specs/auto-ai-setup/) y las pruebas |
| `pnpm run ci`                                              | Ejecuta las mismas comprobaciones que [GitHub Actions](.github/workflows/ci.yml) en el entorno local                |

La CI ejecuta Vitest una vez con cobertura. La prueba de instalación compila y empaqueta el proyecto. Después, `traceability:built` reutiliza esa compilación. Para comprobar la trazabilidad por separado, usa `pnpm run traceability` y así evitarás leer una compilación anterior.
