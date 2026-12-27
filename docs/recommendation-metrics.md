# Calidad de las recomendaciones

## Benchmark local

Compila el proyecto y ejecuta el benchmark con Node.js.

```sh
pnpm run build
node benchmarks/run-recommendation-benchmark.mjs --gate
node --test tests/recommendation-metrics.test.mjs
```

El benchmark pasa archivos sintéticos al analizador de stack y evalúa las salidas de los recomendadores de producción para CLIs documentales y componentes automáticos integrados. Las etiquetas de referencia viven en `benchmarks/recommendation-cases.mjs`. Incluyen evidencia explícita, evidencia derivada, dependencias con nombres parecidos y ausencia de stack. El alcance cubre las recomendaciones de los casos etiquetados, con el inventario integrado y sin adaptadores de ejecución ni consultas a catálogos externos.

El informe JSON muestra los resultados por caso y por tipo de recomendación. La precisión divide los aciertos entre las recomendaciones emitidas. La cobertura divide los aciertos entre las recomendaciones esperadas. Ambas se calculan sobre los recuentos acumulados y se muestran como `null` cuando el denominador es cero. `--gate` devuelve código 1 si algún caso contiene IDs inesperados, omitidos o duplicados. Al añadir una capacidad, incorpora un caso positivo y un caso negativo con resultados esperados revisados.

## Feedback explícito

El archivo JSONL se crea al registrar la primera observación. Elige la ruta local del archivo y crea su carpeta primero si hace falta. En el ejemplo, la carpeta `.benchmark` está excluida de Git.

```sh
mkdir .benchmark
node benchmarks/recommendation-feedback.mjs record --file .benchmark/feedback.jsonl --outcome accepted --target cli.gh
node benchmarks/recommendation-feedback.mjs record --file .benchmark/feedback.jsonl --outcome discarded --target rule.infrastructure.docker
node benchmarks/recommendation-feedback.mjs record --file .benchmark/feedback.jsonl --outcome false-positive --target cli.docker
node benchmarks/recommendation-feedback.mjs record --file .benchmark/feedback.jsonl --outcome unmet-need --target "Pruebas de monorepo"
node benchmarks/recommendation-feedback.mjs summary --file .benchmark/feedback.jsonl
```

Usa `accepted` para una recomendación útil, `discarded` para una recomendación omitida por preferencia o contexto, `false-positive` si la evidencia o la recomendación es incorrecta y `unmet-need` para una necesidad sin cubrir. `--target` identifica la recomendación o describe brevemente la necesidad. Puedes añadir una nota de contexto con `--note`. Usa descripciones sintéticas y omite secretos y datos identificativos.

El resumen agrupa observaciones y propone revisar relevancia, añadir un caso negativo para una detección errónea o añadir un caso positivo para una necesidad confirmada. Revisa esas propuestas y convierte las observaciones reproducibles en casos etiquetados antes de cambiar el recomendador. Registrar y resumir observaciones son operaciones locales, sin telemetría ni efectos sobre confianza, revocaciones o puntuaciones.
