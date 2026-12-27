# Plan para evaluar la calidad del motor

Consulta la [guía de ejecución](README.md) para ver la implementación y sus límites. El objetivo es poder responder en cada cambio qué proyectos mejoraron, cuáles empeoraron y qué decisión del motor cambió. El alcance va desde la lectura del proyecto hasta la aplicación y recuperación locales. Quedan fuera la red, la instalación de herramientas y el proyecto externo de Skills.

## Punto de partida

El [benchmark actual](README.md) sirve para seguir el coste del recorrido y la detección. Conviene conservar sus informes v1 y sus límites. Hay tres razones para añadir otra medición.

- El [harness](../src/infrastructure/benchmark/harness.ts) usa BoundedAsyncScanner, omite errores de lectura o parseo y descarta la vista del stack. El control de rendimiento podría aprobar una ejecución incompleta.
- La [sesión](../src/application/session/orchestrator.ts) usa NodeProjectGateway y ProjectEvidenceStackAnalyzer. Tiene reglas propias para errores y para excluir la configuración de Codex. La CLI también reutiliza el inventario de validación. Hay que medir el recorrido que recibe el usuario.
- El [generador](../src/infrastructure/benchmark/fixture.ts) produce archivos TypeScript de relleno y, cuando cabe, un package.json. Los bytes inventariados no equivalen a bytes leídos por detectores. Además, loadFixture recorre el árbol antes del cronómetro y la etiqueta cold se reutiliza en las diez repeticiones. Esa etiqueta por sí sola no acredita caché fría.

## Entregas en orden

### 1. Demostrar que el benchmark detecta errores

Crear casos versionados en `benchmarks/quality/cases/<id>/` con un árbol mínimo y un archivo de expectativas fuera de la raíz escaneada. Definir a mano el resultado según el comportamiento deseado. Aprovechar las [pruebas de recomendaciones](../tests/recommendations.test.ts) y de [escaneo](../tests/project-scan.test.ts) como fuentes de escenarios. Evitar generar expectativas desde la salida actual.

Ejecutar cada caso en un directorio temporal con la composición real de la CLI, incluida la validación, la política de escaneo y el inventario reutilizable. Capturar el análisis antes de presentarlo. Comprobar además un subconjunto de extremo a extremo mediante la vista previa JSON de la CLI compilada. Fijar agentes, catálogo, modo y entorno para independizar el resultado de programas instalados y preferencias locales.

| Primer caso                                               | Resultado que debe comprobarse                           |
| --------------------------------------------------------- | -------------------------------------------------------- |
| Solo configuración de Codex en `.codex/config.toml`       | Sin detección ni recomendación de Supabase               |
| Añadir una configuración válida en `supabase/config.toml` | Supabase una sola vez, con evidencia en la ruta correcta |
| React sin otras señales de herramientas                   | React detectado y ninguna CLI recomendada                |
| GitHub y GitHub Actions                                   | Una recomendación de gh que conserve ambas evidencias    |
| Manifiesto reconocido con JSON inválido                   | Error de análisis previsto y ningún plan aplicable       |
| Señal válida solo dentro de node_modules                  | Sin detección atribuible a la dependencia excluida       |

**Criterio de cierre.** Una prueba del evaluador que quite una detección correcta, agregue una recomendación indebida o silencie el error debe fallar en cada variante e identificar caso, etapa, esperado y obtenido. Un fallo inesperado del proceso o un caso ausente invalida la ejecución. Publicar una primera medición con los fallos reales visibles.

### 2. Ampliar a 30 proyectos y comparar cambios

Propuesta inicial de distribución por escenario principal, ajustable al revisar la cobertura.

| Casos | Familia                | Variaciones                                                                              |
| ----: | ---------------------- | ---------------------------------------------------------------------------------------- |
|    10 | Stacks habituales      | Dos por lenguaje soportado, variando framework y gestor                                  |
|     6 | Proyectos mixtos       | Monorepos, manifiestos anidados, gestores en conflicto y evidencia duplicada             |
|     6 | Controles negativos    | Proyecto vacío, archivos de agentes, dependencias, builds, cobertura y nombres similares |
|     4 | Entradas problemáticas | Formato inválido, límite de tamaño, lectura fallida simulada y evidencia contradictoria  |
|     4 | Configuración previa   | Destino nuevo, ya sincronizado, edición manual y componente incompatible                 |

Cada caso declara resultado esperado, identificadores obligatorios, opcionales y prohibidos, evidencias aceptables, conflictos, recomendaciones y operaciones por agente. Usar listas exhaustivas en las dimensiones puntuadas. Marcar explícitamente las no evaluadas. Mantener separadas las limitaciones conocidas y las expectativas correctas. Revisar los cambios de etiquetas junto con su justificación.

| Dimensión       | Medición                                                                                                            | Decisión                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Detección       | Precisión = aciertos / predicciones, exhaustividad = aciertos / esperados. F1 por familia y promedio entre familias | Mostrar también falsos positivos y omisiones por tecnología                        |
| Evidencia       | Aciertos con ruta y detector admisibles / aciertos                                                                  | Señalar atribuciones incorrectas aunque el identificador coincida                  |
| Recomendaciones | Precisión y exhaustividad de CLIs por proyecto, duplicados y proyectos negativos con sugerencias indebidas          | Separar errores de detección de errores de reglas repitiendo con el stack esperado |
| Plan            | Coincidencia de agente, ruta relativa, acción y conflicto. Verificar contenido relevante                            | Mostrar cambios extra, faltantes y destinos incompatibles                          |
| Robustez        | Casos con estado y código esperados / casos ejecutados                                                              | Distinguir rechazo correcto, caída y éxito incompleto                              |

Excluir opcionales del cálculo de aciertos y errores. Agregar conteos por familia antes de calcular sus métricas. Mostrar denominadores y marcar razones sin denominador como no aplicables. Evaluar los casos vacíos explícitamente. Conservar resultados por caso para impedir que dos cambios opuestos se oculten en un promedio.

Crear un informe de calidad independiente con versión de esquema, versión y huella del corpus, catálogo, commit, cambios locales, entorno, semilla y diferencias por caso. Guardar solo rutas relativas y datos sintéticos. Comparar base y candidato sobre las mismas entradas y expectativas. Si cambia el corpus, volver a ejecutar la base y distinguir casos nuevos de regresiones. No actualizar la referencia automáticamente al fallar.

**Criterio de cierre.** En cada PR, un resumen muestra casos corregidos, nuevos fallos, fallos conocidos y diferencias por etapa. Bloquear pérdidas de casos obligatorios previamente correctos, resultados prohibidos y ejecuciones incompletas. Mantener F1 como diagnóstico hasta contar con suficientes ejemplos por familia.

### 3. Comprobar que el plan se puede aplicar y revertir

En copias desechables de los cuatro casos con configuración previa, ejecutar las variantes compatibles de Kiro, Claude Code, Codex y OpenCode. Reutilizar los escenarios del [motor transaccional](../tests/transaction-engine.test.ts). Verificar los siguientes invariantes desde la sesión completa.

- Dos vistas previas sobre el mismo estado producen el mismo plan y huella, sin cambios persistentes en el proyecto.
- Una edición relevante entre aprobación y aplicación invalida la huella anterior. Los conflictos conservan las ediciones manuales.
- Tras aplicar un plan válido, la siguiente vista previa no propone escrituras redundantes.
- Un fallo inducido después de la primera escritura permite recuperar los archivos gestionados originales sin tocar archivos ajenos. Comparar contenido y existencia, distinguiendo el historial interno previsto.

**Criterio de cierre.** Cualquier escritura sin aprobación, pérdida de contenido, fallo de recuperación o falta de idempotencia bloquea el cambio. Estos resultados se muestran por separado de las métricas de detección.

### 4. Hacer comparables los tiempos

1. Mantener la serie histórica del escáner. Añadir series independientes para validación hasta stack y para inicio de CLI hasta vista previa. Registrar tiempos por etapa, archivos inventariados, evidencias abiertas, bytes leídos y RSS máximo muestreado por proceso.
2. Invalidar mediciones si faltan archivos, bytes inventariados o resultados esperados. Añadir una carga con muchos manifiestos pequeños y otra con directorios excluidos voluminosos. Comparar cada perfil consigo mismo.
3. Para caché caliente, calentar antes de medir. Para fría, preparar el entorno después de validar el fixture y antes de cada muestra en una máquina dedicada. Si no se puede verificar, declarar estado desconocido. Separar arranque de proceso y caché de disco.
4. En PR, ejecutar un perfil reducido contra la base en la misma máquina alternando el orden y avisar de diferencias. Calibrar la variación con ejecuciones del mismo commit antes de fijar umbrales relativos. En ejecución periódica o de release controlada, conservar el límite del escáner de 10 000 archivos y 500 MB, 9 de 10 corridas en hasta 10 s y RSS máximo de 512 MiB. Definir presupuestos propios de la CLI tras medirla.

**Criterio de cierre.** Un informe identifica qué etapa cambió y rechaza comparaciones entre perfiles, entornos o estados de caché incompatibles. La [CI actual](../.github/workflows/ci.yml) mantiene sus pruebas multiplataforma. El trabajo completo de rendimiento queda separado.

## Cómo seguir mejorando

- Añadir un caso mínimo por cada incidencia real antes de corregirla. Mantener una colección independiente de proyectos representativos, autorizados y anonimizados para evaluar versiones sin ajustar las reglas a los mismos ejemplos.
- Probar transformaciones que deberían conservar el resultado, como reordenar claves del manifiesto o añadir un árbol excluido. Al retirar la única evidencia, verificar que desaparezca la recomendación dependiente.
- Revisar periódicamente una muestra de planes con personas que conozcan el proyecto. Registrar qué propuestas conservarían, quitarían o añadirían y por qué. Usar el desacuerdo para revisar las reglas y las etiquetas, sin recopilar telemetría por defecto.
