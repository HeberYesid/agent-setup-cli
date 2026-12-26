# Arquitectura de auto-ai-setup

Desde la raíz, ejecuta `pnpm run architecture` y abre los HTML generados.

| Vista          | Archivo local                                                | Qué puedes seguir                                                                                                               |
| -------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| Mapa de la CLI | `.artifacts/archify/arquitectura.html`                       | Sesión principal, subcomandos, permisos y escritura. Selecciona cada componente para leer su responsabilidad y sus referencias. |
| Diagnóstico    | `.artifacts/archify/diagnostico/analysis/repo.analysis.html` | En **Atlas**, explora módulos, dependencias y archivos. Abre un hallazgo para ver la evidencia que lo originó.                  |

El mapa está escrito en español y sus referencias corresponden a la revisión Git indicada en [la fuente del diagrama](arquitectura.json). El diagnóstico vuelve a leer el árbol de trabajo en cada ejecución y su interfaz está en inglés. Comprueba que el dominio se mantenga independiente de las capas externas y que la aplicación trabaje con contratos sin importar la CLI ni la infraestructura.

El análisis usa JS y TS de `src/`, los scripts de desarrollo, los benchmarks, los scripts de metodología y la configuración JS/TS de la raíz. Archify excluye las pruebas y el código generado del grafo y las reglas por su rol. La tabla de recorridos enlaza las pruebas y otros materiales que quedan fuera del análisis estático. Interpreta los ciclos de módulos según los imports que los originan. Los avisos de complejidad reflejan rutas de código para revisar.

## Recorridos por el código

| Pregunta                                                         | Dónde seguirla                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ¿Por dónde empieza cada comando?                                 | [bin.ts](../../src/cli/bin.ts) entra a [node-cli-runtime.ts](../../src/infrastructure/process/node-cli-runtime.ts), que despacha los subcomandos y compone las dependencias de la sesión principal. La [resolución de invocación](../../src/cli/invocation.ts) decide cuándo pedir interacción.                                                                                                |
| ¿Cómo se detecta el stack?                                       | El [gateway](../../src/infrastructure/fs/project-gateway.ts) valida y recorre el destino. Los [detectores](../../src/domain/project/detectors.ts) producen evidencias y [stack.ts](../../src/domain/project/stack.ts) las agrega y resuelve los conflictos.                                                                                                                                    |
| ¿Cómo se eligen agentes y cambios?                               | El [orquestador](../../src/application/session/orchestrator.ts) reúne las decisiones. La [proyección](../../src/application/session/component-inspection.ts) consulta los [adaptadores](../../src/infrastructure/agent/) según las capacidades declaradas en el [registro de agentes](../../src/domain/agent/models.ts).                                                                       |
| ¿Qué autoriza una escritura?                                     | El [planificador](../../src/domain/planning/planner.ts) prepara los cambios y la huella. La [política de aprobación](../../src/domain/planning/approval-policy.ts) valida las decisiones de la terminal. La [interacción automatizada](../../src/cli/automation.ts) rechaza por defecto la aplicación del plan y el permiso para ejecutar procesos externos.                                   |
| ¿Qué ocurre si se interrumpe una escritura?                      | El [motor](../../src/infrastructure/transaction/engine.ts) valida el plan y los destinos, obtiene un bloqueo y guarda el diario. Prepara las operaciones, las aplica y las verifica. Ante un fallo intenta revertir. La recuperación usa el diario y reporta archivos para revisión manual si detecta cambios posteriores incompatibles.                                                       |
| ¿Dónde termina la responsabilidad de auto-ai-setup sobre Skills? | El [gateway](../../src/infrastructure/catalog/autoskills-gateway.ts) abre la TUI independiente de autoskills tras la confirmación de la sesión. La transacción local cubre los cambios que ejecuta su propio motor.                                                                                                                                                                            |
| ¿Cómo se migra un piloto?                                        | [pilot-mcp.ts](../../src/infrastructure/process/pilot-mcp.ts) valida el lanzador y propone cambios con una huella. Usa el motor común al aplicar e incorpora [metodología](../../src/infrastructure/process/methodology.ts) cuando corresponde. [pilot-tools.ts](../../src/infrastructure/process/pilot-tools.ts) diagnostica herramientas y compara Skills locales.                           |
| ¿Dónde se comprueba el comportamiento?                           | Las pruebas de [sesión](../../tests/cli-session.test.ts), [transacción](../../tests/transaction-engine.test.ts) y [perfil del piloto](../../tests/pilot-mcp.test.ts) cubren aprobación, errores y recuperación. La [CI](../../.github/workflows/ci.yml) ejecuta los controles del proyecto y la [trazabilidad](../../.kiro/specs/auto-ai-setup/traceability.md) enlaza requisitos con pruebas. |

Para el ciclo entre `src/cli` y `src/infrastructure`, sigue el import de `runNodeCli` en el ejecutable y las importaciones del runtime hacia la CLI al componer la aplicación. El grafo agrupado tiene dependencia en ambas direcciones. El diagnóstico inicial registró cero ciclos entre archivos individuales y cero infracciones de las dos reglas de capas. Las advertencias de complejidad señalan, entre otros, `SessionOrchestrator.run` y `pilotMcp`, donde se concentran las decisiones de sus recorridos.

El [diagnóstico explicado](../diagnostico-arquitectura.md) conecta los hallazgos con mejoras concretas. La [guía de implementación](../implementacion.md) amplía los recorridos y enlaza las pruebas relevantes.

## Instalación local

La integración usa [Archify v3.4.0](https://github.com/tt-a1i/archify/releases/tag/v3.4.0), Node.js 22 o superior y un navegador Chromium compatible para validar el mapa. El commit de las referencias del mapa debe estar disponible en el checkout.

En PowerShell, descarga el ZIP oficial, verifica su SHA-256 y extrae la carpeta `archify` en el destino indicado.

```powershell
$archifyDir = '.artifacts/archify/v3.4.0'
New-Item -ItemType Directory -Force -Path $archifyDir | Out-Null
$archive = Join-Path $archifyDir 'archify.zip'
curl.exe -fLsS https://github.com/tt-a1i/archify/releases/download/v3.4.0/archify.zip -o $archive
if ($LASTEXITCODE -ne 0) { throw 'Falló la descarga de Archify' }
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $archive).Hash -ne '559015d0ad1e863ad381d6fe42c0b7362a966a5d3ac41b161681603213dfa799') {
  throw 'La huella del ZIP de Archify no coincide'
}
Expand-Archive -LiteralPath $archive -DestinationPath $archifyDir
pnpm run architecture
```

El comando genera ambos HTML sin abrir un servidor y desactiva la comprobación de actualizaciones de Archify. Los informes quedan en `.artifacts/`, ignorado por Git. El diagnóstico contiene fragmentos del repositorio privado. Consérvalo en el entorno de trabajo.

Cada generación conserva sus comprobaciones del navegador en una carpeta `revision-*`. Ejecuta Archify con el árbol de trabajo estable, una vez terminadas las pruebas o compilaciones que crean y retiran archivos durante el escaneo.

Para revisar el alcance, edita [la configuración del análisis](analysis.config.json). Cuando cambie el flujo representado, actualiza [el diagrama](arquitectura.json) y su revisión Git junto con las referencias que correspondan.
