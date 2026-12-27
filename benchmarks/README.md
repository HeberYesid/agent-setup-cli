# Versioned stack-scan benchmark

The benchmark is deliberately separate from normal PR checks. Build first, then generate/load a fixture and run ten measurements:

```powershell
pnpm run build
node benchmarks/run-benchmark.mjs --fixture .benchmark/fixture --generate --files 10000 --bytes 500000000 --cache warm --output .benchmark/report.json
```

Warm runs discard a warmup. A cold request without an external prepareCold callback is reported as unknown and cannot pass a controlled gate. Use `--gate` only on a stable, dedicated performance runner; normal invocations leave the gate disabled so unstable pull requests are not blocked.

Each report has schema version `1` and records the fixture limits, CPU/memory/storage profile, Node/OS, commit, command, cache state, ten per-run monotonic scan-to-stack measurements, sampled peak RSS, p50/p90/max statistics, and the controlled gate result. Fixtures contain a `fixture.json` manifest outside the scanned `data/` root, so the manifest itself is not counted. Excluded dependency files are generated under `node_modules` and are not counted toward the 10,000-file/500 MB profile.

## Evaluación del motor

Consulta el [plan de calidad](plan-calidad.md). Ejecuta desde la raíz con las dependencias instaladas. Los comandos usan el código compilado. Vuelve a compilar después de editar el motor.

```powershell
pnpm run build
pnpm run bench:test
pnpm run bench:quality
pnpm run bench:perf
```

El informe local queda en `.benchmark/quality.json`. Los 26 casos de análisis de [cases.mjs](quality/cases.mjs) pasan por la validación, el inventario reutilizable y el analizador de sesión. Seis también comprueban el estado de la vista previa JSON. Las recomendaciones se calculan sobre los elementos detectados y se repiten con las etiquetas esperadas para aislar errores de reglas. Los cuatro escenarios restantes corresponden a comprobaciones de [sync](quality/plans.mjs) en proyectos temporales para cada agente. Las aserciones de integridad detienen la ejecución ante un fallo. La inyección de fallo en Codex se limita al proceso hijo de prueba.

La primera ejecución establece una referencia descriptiva. Un resultado exitoso del comando sin base admite discrepancias conocidas. Usa `BENCH_STRICT=1` para exigir coincidencia completa. El informe conserva identificadores, diferencias, recuentos, métricas por familia y globales. Un cociente indefinido se guarda como null. Los resultados de 30 escenarios sintéticos no estiman la frecuencia de errores en otros repositorios.

### Comparar dos compilaciones

Indica la carpeta dist ya compilada de la base. Ejecuta el evaluador actual contra ambas versiones. Se conserva la política original para bases antiguas que todavía no la exportan.

```powershell
$env:BENCH_DIST = "../base/dist"
$env:BENCH_COMMIT = git -C ../base rev-parse HEAD
node benchmarks/quality/run.mjs .benchmark/base.json
Remove-Item Env:BENCH_DIST, Env:BENCH_COMMIT
node benchmarks/quality/run.mjs .benchmark/current.json .benchmark/base.json
node benchmarks/quality/perf.mjs .benchmark/perf.json ../base/dist
node benchmarks/quality/history.mjs .benchmark/history.html .benchmark/base.json .benchmark/current.json
```

Las diferencias nuevas, resultados prohibidos, fallos de integridad e informes incompatibles hacen fallar la comparación. La marca dirty corresponde al checkout del evaluador. Si cambia el corpus, vuelve a evaluar ambas versiones. El historial HTML acepta informes compatibles en orden cronológico. El [flujo de CI](../.github/workflows/benchmarks.yml) conserva JSON por ejecución y publica el resumen de calidad. En PR alterna base y candidato sobre el mismo árbol y máquina. Los tiempos son informativos. Para calibrar el ruido, usa dist también como referencia y observa la variación entre repeticiones antes de fijar presupuestos.

El perfil rápido mide tres muestras después del calentamiento. Con `BENCH_FULL=1` usa diez muestras y 500 manifiestos adicionales o 500 archivos excluidos de 32 KiB. Cada muestra lanza procesos nuevos para el analizador y la CLI, con disco caliente. Los máximos RSS del proceso incluyen el arranque. Los tiempos de validación y análisis excluyen el arranque. La vista previa incluye el proceso completo. La serie histórica del escáner usa muestreo de RSS y mantiene su propio presupuesto. El control de 500 MB se activa manualmente desde main con un runner dedicado etiquetado benchmark. Para verificar caché fría, suministra una función prepareCold al harness que prepare y certifique el estado antes de cada muestra o lance un error. La CLI por sí sola registra unknown cuando se pide cold.

### Ampliar la evaluación

`BENCH_CASES=benchmarks/quality/holdout.json` añade una reducción anonimizada del manifiesto de este repositorio. Usa el [ejemplo](quality/holdout.json) como formato para otros proyectos autorizados. Mantén solo señales mínimas, rutas relativas y nombres no sensibles. Evita copiar credenciales, configuraciones privadas o repositorios completos. Cada caso debe tener un id único, etiquetas exhaustivas, evidencia por id, conflictos, estado y CLIs esperadas. Se admiten optional para detecciones neutrales y forbidden para resultados que siempre deben fallar. Añade un caso mínimo por incidencia y justifica por separado los cambios de etiquetas.

Para revisar utilidad, muestra el plan a quien mantenga el proyecto y registra localmente una fila por propuesta. Usa esta plantilla sin datos sensibles. Revisa el motivo antes de convertirlo en una expectativa. La revisión requiere juicio humano y no envía telemetría.

| Caso | Agente | Propuesta | Conservar, quitar o añadir | Motivo | Cambio de etiqueta acordado |
| ---- | ------ | --------- | -------------------------- | ------ | --------------------------- |
