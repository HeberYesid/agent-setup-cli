# Descubrimiento y cuarentena del catálogo

El flujo Catalog discovery se ejecuta cada martes a las 08:37 UTC y permite ejecuciones manuales. La configuración de [fuentes autorizadas](../scripts/catalog-discovery-sources.mjs) fija identidades individuales para npm y MCP, y autoriza la búsqueda de nuevos paquetes `@modelcontextprotocol/server-*` del repositorio `modelcontextprotocol/servers`. La búsqueda examina una página de 20 resultados y evalúa hasta tres coincidencias únicas, en el orden del registro. Cada coincidencia pasa por las mismas verificaciones que las identidades configuradas. El informe conserva las versiones exactas aprobadas por esas comprobaciones.

| Fuente                                                                                                                            | Evidencia consultada                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Registro de npm](https://docs.npmjs.com/cli/using-npm/registry)                                                                  | Nombre, publicación, versión, repositorio declarado y distribución exacta             |
| [Registro oficial de MCP](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/official-registry-api.md) | Identidad y publicación activa, paquete npm y parámetros de transporte                |
| [API de repositorios de GitHub](https://docs.github.com/en/rest/repos/repos#get-a-repository)                                     | Identidad, visibilidad, estado y última actividad del repositorio                     |
| [OSV](https://google.github.io/osv.dev/post-v1-query/)                                                                            | Avisos del paquete exacto y sus dependencias directas de ejecución con versión exacta |

El flujo solo usa solicitudes públicas a esos servicios y prohíbe redirecciones. El script limita tiempos y tamaños de respuesta, compara SHA-512 con los bytes servidos por npm e inspecciona el manifiesto en memoria. Las concordancias de metadatos entre servicios ayudan a comprobar la identidad. La procedencia verificable de la compilación, la autoría del código y los permisos efectivos de ejecución requieren revisión humana.

## Uso

```sh
node --test tests/catalog-discovery.test.mjs
node scripts/catalog-discovery.mjs .artifacts/catalog-quarantine.json
```

El JSON con `schemaVersion: 1` contiene `generatedAt`, `sourceErrors` y `candidates`. Cada candidato incluye un `id` estable, `kind`, `name`, `status`, `findings` y `evidence`. GitHub Actions conserva el artefacto `catalog-quarantine` durante 14 días, incluso si la comprobación bloquea un candidato.

- `quarantined` indica que se completaron las comprobaciones automáticas y que la evaluación humana sigue pendiente.
- `blocked` indica que falló una comprobación obligatoria, surgió un hallazgo bloqueante o faltan datos recibidos de una fuente. La CLI escribe el informe y termina con código 1 si hay algún bloqueo o un error de búsqueda en `sourceErrors`.
- Salida 2 indica argumentos inválidos.

Los hallazgos registran nombres de scripts y distinguen versiones exactas, rangos y selectores no admitidos sin conservar comandos de scripts, valores de entorno ni URLs de dependencias. Los scripts de ciclo de vida, distribuciones remotas de MCP y dependencias empaquetadas se bloquean. Las fechas de publicación y actividad deben caer dentro de los últimos 365 días. La revisión humana cubre el árbol transitivo resuelto, los selectores de rango, los permisos efectivos y la procedencia de la compilación. Una respuesta de OSV sin avisos solo informa sobre las versiones consultadas. El script solo produce el informe JSON y no ejecuta, instala ni publica candidatos.

## Clasificación opcional con revisión humana

Para clasificar una entrada en cuarentena, prepara un modelo local en Ollama y asigna su nombre a `CATALOG_DISCOVERY_MODEL` al ejecutar la CLI. Usa un modelo que opere localmente frente a datos públicos. El proceso llama a `http://127.0.0.1:11434/api/chat` y envía cuatro campos: tipo, nombre, repositorio autorizado y versión exacta. Los datos recibidos de los registros como descripciones, código, comandos o valores de variables quedan fuera del mensaje.

La etiqueta debe ser `developer-tool`, `mcp-server` u `other` y siempre lleva `status: "pending-review"`. Una persona decide si la etiqueta describe bien el paquete. La etiqueta no cambia el resultado ni incorpora candidatos al catálogo. El flujo programado deja la clasificación desactivada.

```powershell
$env:CATALOG_DISCOVERY_MODEL = "nombre-del-modelo-local"
node scripts/catalog-discovery.mjs .artifacts/catalog-quarantine.json
Remove-Item Env:CATALOG_DISCOVERY_MODEL
```
