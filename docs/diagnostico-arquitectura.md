# Diagnóstico y oportunidades de mejora

El [informe de Archify](archify/README.md) se genera desde el árbol de trabajo. Agrupa los imports por módulo, identifica ciclos entre módulos y archivos, evalúa dos reglas de dependencia y cuenta caminos del código. La severidad de Archify ordena hallazgos para inspección. Los resultados de ejecución y pruebas se verifican por separado.

La captura de esta revisión analizó 127 archivos JS y TS y registró 50 hallazgos, con un error de acoplamiento, 12 advertencias y 37 observaciones informativas. El análisis dejó fuera del grafo las pruebas y los archivos generados por su rol.

## Cómo leer los hallazgos

| Hallazgo                                        | Qué significa aquí                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Un ciclo entre `src/cli` y `src/infrastructure` | El ejecutable de la CLI importa el runtime de Node. El runtime vuelve a depender de la CLI para componer la terminal, analizar opciones y despachar comandos. Al agrupar ambos conjuntos de archivos, aparecen las dos direcciones. El informe registró cero ciclos entre archivos individuales. [bin.ts](../src/cli/bin.ts), [runtime Node](../src/infrastructure/process/node-cli-runtime.ts).                                                                                                                                                                           |
| Cero infracciones de capas configuradas         | Las reglas verificadas prohíben que el dominio dependa de la aplicación, la CLI o infraestructura, y que la aplicación dependa de la CLI o infraestructura. El enlace recíproco del arranque queda fuera de esas dos reglas. [Reglas de Archify](archify/analysis.config.json).                                                                                                                                                                                                                                                                                            |
| Decisiones concentradas en varios flujos        | `pilotMcp` obtuvo 72 de complejidad ciclomática en la captura revisada. Combina argumentos, validación del piloto, elección de destinos, migración, metodología y aplicación. `pilotTools` reúne cuatro acciones bajo la misma entrada. En la sesión principal ya se han extraído pasos de recuperación, modo y catálogo, y quedan decisiones sobre selección, proyección y aprobación. [Importador](../src/infrastructure/process/pilot-mcp.ts), [herramientas](../src/infrastructure/process/pilot-tools.ts), [orquestador](../src/application/session/orchestrator.ts). |
| Imports internos y concentración en dominio     | El dominio sirve de punto común para modelos y reglas. Parte de los imports profundos enlazan contratos concretos. Revisa los que atraviesan áreas funcionales antes de proyectar una reorganización de exportaciones. [Contratos compartidos](../src/domain/shared/ports.ts), [exportaciones](../src/domain/index.ts).                                                                                                                                                                                                                                                    |
| Complejidad en piezas auxiliares                | Archify también señaló la proyección de componentes, la política de aprobación, el layout de TUI, su reductor y el validador de catálogo. La prioridad depende de si se usan en el recorrido publicado, de los cambios esperados y de la cobertura de sus decisiones. [Proyección](../src/application/session/component-inspection.ts), [reductor](../src/domain/tui/reducer.ts), [catálogo](../resources/metodologia/scripts/catalog.mjs).                                                                                                                                |

## Qué mejoraría primero

### 1. Separar el cálculo de la propuesta y la aplicación del piloto

Este cambio concentra la revisión en el código que prepara las escrituras. `pilotMcp` puede seguir siendo el punto de entrada y delegar el análisis de argumentos, la preparación de la propuesta y la entrega al motor tras verificar la huella. Conviene conservar el contrato JSON y la verificación de cambios desde la vista previa. Después, separar en `pilotTools` las acciones de diagnóstico, propuesta y revisión local permitiría probar cada acción con sus propias entradas.

**Cómo comprobarlo.** Ejecutar los casos existentes de aplicación repetida, huella obsoleta, alias ambiguo, gestor contradictorio, destinos compartidos y exportación T3. [Pruebas del piloto](../tests/pilot-mcp.test.ts), [pruebas de herramientas](../tests/pilot-tools.test.ts).

### 2. Colocar la composición del ejecutable en un único punto de entrada

El runtime actual conoce la terminal y los casos de uso, y el binario depende del runtime. Separar la composición del proceso de los adaptadores de infraestructura permitiría mantener la dirección de imports visible. Por ejemplo, una única entrada de composición puede conectar la CLI con el filesystem, los adaptadores y los subcomandos por medio de sus interfaces. Vale la pena hacer este cambio al tocar el arranque o incorporar otro comando.

**Cómo comprobarlo.** Regenerar el diagnóstico, verificar que desaparezca el ciclo agrupado y comparar el comportamiento de ayuda, versión, errores de uso, sesión, subcomandos y paquete instalado. [Pruebas del runtime](../tests/node-cli-runtime.test.ts), [smoke del paquete](../scripts/smoke.mjs).

### 3. Hacer más preciso el recorrido de previsualización para scripts

En una copia de prueba, la sesión con `--json` y cambios pendientes devolvió `cancelled` con código 0, mientras `methodology --check` devolvió `pending` con código 1. Esto es coherente con los dos contratos. La oportunidad es añadir una vista previa estructurada inequívoca para la sesión principal, con una lista redactada de acciones, avisos de omisión con su causa y un estado explícito de propuesta. Antes de modificar ese contrato, conserva el resumen actual para los scripts que ya lo consumen.

**Cómo comprobarlo.** Cubrir los casos de propuesta pendiente y sin cambios, conflicto de stack, ausencia de agentes y diario pendiente. Verificar que la vista previa por sí sola se limita al sondeo temporal de permisos en el proyecto y que la salida JSON mantiene los datos sensibles redactados. [Interacción automatizada](../src/cli/automation.ts), [salida JSON](../src/cli/json-output.ts), [pruebas de sesión](../tests/cli-session.test.ts).

### 4. Medir el escaneo que usa la CLI antes de optimizarlo

El gateway valida el directorio y enumera las entradas. El inventario vuelve a enumerar y aplica los presupuestos de archivos y bytes después de obtener las entradas. El benchmark se ejecuta con `BoundedAsyncScanner` y mide ese recorrido. Si los repositorios grandes son una prioridad, conviene medir también validación, inventario y detección por el punto de entrada real. A partir de esos datos se puede decidir si compartir inventario o limitar antes el recorrido.

**Cómo comprobarlo.** Ejecutar el mismo fixture con la CLI y el harness. Registrar archivos vistos y omitidos, tiempo de cada fase, RSS y equivalencia de las evidencias detectadas. Mantener los casos de exclusiones y de límites en el escaneo. [Gateway](../src/infrastructure/fs/project-gateway.ts), [harness](../src/infrastructure/benchmark/harness.ts), [benchmark](../benchmarks/README.md), [pruebas de escaneo](../tests/project-scan.test.ts).

### 5. Definir cuándo se integrará el bucle de TUI

La interacción activa del binario usa las preguntas de terminal. Las piezas del bucle moderno tienen pruebas propias y pueden evolucionar separadamente. Si se decide conectar ese bucle a la CLI, el primer paso es fijar el criterio de paridad entre ambas interfaces para selección, aprobación, salida y recuperación. La mejora se puede evaluar con terminales reales antes de cambiar el comportamiento predeterminado.

**Cómo comprobarlo.** Probar terminal estrecha, entrada y salida redirigidas, cancelación, interrupción y aprobación vinculada a la huella de la vista mostrada. [Fábrica de interacción](../src/cli/main.ts), [bucle de TUI](../src/cli/tui/interactive-loop.ts), [pruebas del reductor](../tests/tui-reducer.test.ts).

## Comportamientos que vale la pena conservar

- La aprobación está ligada al plan y a decisiones concretas. Un refactor de la proyección puede conservar el mismo conjunto de cambios autorizados. [Política de aprobación](../src/domain/planning/approval-policy.ts).
- La recuperación diferencia un archivo intacto, uno modificado por la transacción y uno con cambios posteriores. Eso protege las ediciones que el usuario hizo después. [Motor transaccional](../src/infrastructure/transaction/engine.ts).
- Los destinos salen del registro de agentes y los documentos compartidos se proyectan de forma conjunta. Codex y OpenCode comparten `AGENTS.md` cuando corresponde. [Registro de agentes](../src/domain/agent/models.ts), [pruebas de adaptadores](../tests/multi-agent-adapters.test.ts).
- La entrega a autoskills tiene autorización y responsabilidad independientes. Los cambios propios del motor se verifican desde sus pruebas y su diario. [Alcance del traspaso](../.kiro/specs/auto-ai-setup/scope-autoskills-tui.md).
