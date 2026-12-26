# auto-ai-setup

CLI local para preparar la configuración de Kiro, Claude Code, OpenAI Codex y OpenCode. Detecta las tecnologías del proyecto, recomienda herramientas y presenta un plan de cambios para que lo revises antes de escribir archivos.

Esta integración es **privada**. Consulta [procedencia y permisos](PROCEDENCIA.md), la guía del código `GUIA-PROYECTO.md` del repositorio y el [video de presentación](https://youtu.be/6mrmI47YVTs).

## Inicio rápido

Desde la raíz del repositorio, con Node.js 22 o superior y pnpm 11.15.1, instala las dependencias y compila la CLI. Repite la compilación después de modificar el código.

```bash
pnpm install --frozen-lockfile
pnpm run build
node dist/cli/bin.js --help
node dist/cli/bin.js --path . --mode auto --json
```

El último comando analiza el directorio actual sin aplicar el plan. Sustituye `.` por la ruta de tu proyecto. La validación crea y elimina un archivo temporal para comprobar los permisos de escritura. El análisis omite dependencias, compilaciones y copias generadas en `.artifacts/`, `.benchmark/` y `.pnpm-store/`.

El resumen JSON incluye el estado, el código de salida, avisos, errores y rutas que requieren revisión. Si hay cambios propuestos, la previsualización puede devolver `status: "cancelled"` con `exitCode: 0` porque no concede aprobación automática. Para revisar el plan detallado, abre una sesión en una terminal interactiva.

```bash
node dist/cli/bin.js --path . --mode auto
node dist/cli/bin.js --path . --mode manual --agents codex,claude-code --verbose
```

## Sesión de configuración

En modo `auto` la CLI propone la selección. En `manual` eliges los componentes uno a uno. Ambos modos requieren tu aprobación para aplicar el plan. La huella del plan incluye la identidad y el momento de la ejecución. Solo sirve para aprobar esa sesión.

- Si omites `--path` o `--mode` en una terminal interactiva, la CLI te los solicita.
- Con `--non-interactive`, `--json` o cualquiera de los dos flujos redirigidos, indica `--path` y `--mode auto` para previsualizar. El modo manual requiere una terminal interactiva.
- Usa `--verbose` para ver evidencias y decisiones de compatibilidad. Consulta `--help` para las demás opciones.
- Las recomendaciones de herramientas no instalan paquetes. La gestión opcional de Skills abre [autoskills](https://github.com/midudev/autoskills) con `npx autoskills`. Requiere autorización independiente, puede usar la red y queda fuera de la reversión local.

### Recuperación

Si una escritura falla, el motor intenta revertir los cambios. Si quedó una transacción incompleta, usa `node dist/cli/bin.js --path . --recover` para restaurar el estado anterior. **Esta operación puede escribir archivos incluso con `--json` o `--non-interactive`** y no requiere elegir modo.

| Código de sesión | Significado                                                    |
| ---------------- | -------------------------------------------------------------- |
| 0                | Ejecución correcta o cancelada                                 |
| 1                | Fallo con restauración del estado anterior                     |
| 2                | Entrada inválida                                               |
| 3                | Operación incompleta. Revisa los errores y las rutas indicadas |

## Agentes y destinos

La CLI detecta los agentes por archivos y directorios existentes. Por ejemplo, `AGENTS.md` es un indicio tanto para Codex como para OpenCode. Sin indicios no se selecciona ningún agente automáticamente. Usa `--agents` con una lista separada por comas para elegir destinos explícitos.

| Componente       | Kiro                              | Claude Code                | OpenAI Codex         | OpenCode                     |
| ---------------- | --------------------------------- | -------------------------- | -------------------- | ---------------------------- |
| Servidores MCP   | `.kiro/settings/mcp.json`         | `.mcp.json`                | `.codex/config.toml` | `opencode.json`              |
| Reglas de agente | `.kiro/steering/auto-ai-setup.md` | `CLAUDE.md`                | `AGENTS.md`          | `AGENTS.md`                  |
| Comandos slash   | `.kiro/prompts/<id>.md`           | `.claude/commands/<id>.md` | Sin soporte          | `.opencode/commands/<id>.md` |
| Hooks            | `.kiro/hooks/<id>.json`           | `.claude/settings.json`    | `.codex/hooks.json`  | Sin soporte                  |

La CLI escribe la configuración aprobada sin iniciar los servidores MCP ni ejecutar los hooks. En Codex gestiona bloques delimitados dentro de `.codex/config.toml`.

## Subcomandos

Los ejemplos con `auto-ai-setup` suponen que tienes el ejecutable local disponible. Desde el repositorio puedes sustituirlo por `node dist/cli/bin.js`. Para `methodology` y `mcp`, la vista previa devuelve una huella que puedes pasar a `--apply` en otra ejecución con las mismas opciones. Si cambia el plan, revisa la nueva propuesta. Con `--check`, el código 0 indica que todo está al día, 1 que quedan cambios y 2 que hubo un error.

### Metodología opcional

```bash
auto-ai-setup methodology --path . --agents codex,opencode
auto-ai-setup methodology --path . --agents codex,opencode --apply HUELLA
auto-ai-setup methodology --path . --agents codex,opencode --check
```

Sustituye `HUELLA` por el valor de `fingerprint` de la vista previa. Si omites `--agents`, se añaden la metodología, `feature_list.json` y `progress/history.md` sin editar las reglas de los agentes. Codex y OpenCode comparten un bloque de instrucciones en `AGENTS.md`. Para combinar la metodología con la importación de Chrome, usa `mcp --methodology`.

Lee `.ai/metodologia/README.md` y ejecuta `node .ai/metodologia/verificar.mjs`. Se respetan el catálogo, las guías personalizadas y el historial existentes. El verificador comprueba la estructura y las tareas pendientes. La aprobación humana y la revisión independiente se registran por separado.

### Importar Chrome de piloto-ai

Esta fase trabaja sobre una **copia de prueba** con la dependencia local `chrome-devtools-mcp` 1.17.0 y el lanzador revisado `scripts/chrome-mcp.mjs`. No instala paquetes. El importador reconoce los nombres `chrome_devtools` y `chrome-devtools`. Si ambos existen, si el lanzador cambió o si hay una definición incompatible, detiene la operación.

Desde el motor compilado, revisa la vista previa antes de aplicar. En PowerShell puedes guardar la huella junto con el resto del plan.

```powershell
$destino = 'C:\proyectos\copia-piloto'
$opciones = @('mcp', '--path', $destino, '--agents', 'codex,claude-code')
$plan = node dist/cli/bin.js @opciones | ConvertFrom-Json
$plan.files
```

Si apruebas los destinos, aplica esa misma huella y comprueba la sincronización.

```powershell
node dist/cli/bin.js @opciones --apply $plan.fingerprint
node dist/cli/bin.js mcp --path $destino --check
node dist/cli/bin.js mcp --path $destino --t3
```

- La primera importación toma únicamente el Chrome local de `.mcp.json`. El manifiesto `.ai/project.json` guarda la selección portable. Se pueden añadir destinos, sin retirar otros automáticamente. Kiro y OpenCode usan los identificadores `kiro` y `opencode`.
- Codex conserva el tiempo de arranque de 60 segundos y resuelve la ruta absoluta en cada copia. Mantén esa configuración local fuera del control de versiones. Tras mover el proyecto, genera otra vista previa y aprueba el cambio de ruta.
- `--t3` solo imprime la definición local. No registra ni inicia servidores.
- Si existe el sincronizador del piloto, la misma transacción sustituye las versiones reconocidas de los scripts, pruebas y setup-project. Instala primero la versión privada local del motor. El acceso ai:mcp:sync muestra la vista previa y requiere --apply con su huella para escribir. Conserva una copia externa para deshacer una operación completada. Una recuperación incompleta conserva el diario si hay ediciones posteriores.

### Herramientas del piloto

En una copia, instala el archivo privado `auto-ai-setup-0.1.0.tgz` como dependencia de desarrollo local con el gestor del proyecto y scripts de instalación deshabilitados. Revisa el lockfile por separado. Desde la raíz del consumidor usa el ejecutable instalado con `tools check --path .`, incluso sin agentes. El diagnóstico compara las versiones declaradas en aiTools y devDependencies con los manifiestos instalados y comprueba gh del sistema. No valida sesiones, acceso de red ni el funcionamiento de cada binario.

Después de migrar el piloto, ejecuta los accesos con `npm run`, `pnpm run` o `bun run`. Los accesos ai:setup y ai:check añaden la comprobación de los destinos seleccionados. ai:update muestra versiones. Con argumentos exactos como `npm run ai:update -- ctx7@0.13.8` propone el comando del gestor y señala cambios mayores sin ejecutarlos. Chrome queda fijado a la versión revisada.

ai:skills:update compara la skill incluida en agent-browser y una candidata de find-docs depositada manualmente en `.local/revision/find-docs/SKILL.md` con las activas. Verifica origen y revisión antes de integrar diferencias. No descarga, sustituye ni activa skills. El ctx7 local se reserva para uso manual. Sigue la política de rutas externas de find-docs.

Los subcomandos `tools check` y `tools setup` devuelven 1 si hay requisitos pendientes. Solo `tools update` admite argumentos adicionales de la forma `nombre@versión`.

## Licencia

El motor conserva la [licencia MIT](LICENSE). Consulta los [límites de distribución de la integración privada](PROCEDENCIA.md).

## Catálogo de recomendaciones

El modo automático evalúa localmente las definiciones de [componentes](src/infrastructure/agent/components.json) y [CLI documentales](src/domain/catalog/cli-rules.json). El catálogo incluye reglas para contenedores, GitHub Actions, Terraform, contratos OpenAPI y migraciones SQL. Docker y Terraform se añaden a las sugerencias documentales. Las reglas de gestores se generan desde los adaptadores existentes.

El [manifiesto de confianza](src/domain/catalog/trust.json) fija el SHA-256 de cada definición serializada con JSON.stringify en UTF-8. Un ID desconocido queda pendiente. Una huella distinta o un ID en `revoked` lo excluye también del modo manual. Los MCP y hooks admitidos requieren selección manual y revisión del plan. Se retiraron las configuraciones sin versión exacta de filesystem, Prisma, MongoDB, Stripe y documentación AWS. La huella cubre la configuración distribuida. Por sí sola no autentica servicios externos, paquetes descargados después ni cambios simultáneos al manifiesto y al código.

El umbral automático es 80. Las dos reglas generales de seguridad y AGENTS.md reciben 80. Las demás requieren compatibilidad y evidencia. Una señal derivada aporta 65 y una explícita 80. Varias referencias con evidencia explícita añaden 10 y un agente seleccionado compatible añade 5. Un destino explícito sin soporte excluye la recomendación automática. La puntuación ordena los resultados y los empates conservan el orden de tipo, prioridad e ID. Usa `--verbose` para consultar motivos. Estas cifras describen relevancia y no certifican seguridad.

### Mantenimiento

1. Ejecuta `pnpm run catalog:discover` para consultar fuentes públicas y generar el [informe de cuarentena](docs/catalog-discovery.md). El flujo semanal hace lo mismo en CI. La IA local es opcional y solo propone etiquetas.
2. Revisa identidad, licencia, versiones, integridad, dependencias transitivas, permisos y comportamiento antes de proponer una definición. La cuarentena nunca alimenta directamente el motor. Conserva la gestión de Skills en autoskills, que es independiente.
3. Revisa el cambio de definición y su huella en Git. Usa el prefijo `cli.` para las huellas de herramientas documentales. Para retirar una entrada añade su ID a `revoked` y distribuye la actualización. El motor sin conexión aplica las revocaciones de la versión instalada.
4. Añade ejemplos positivos y negativos al [benchmark](docs/recommendation-metrics.md). Ejecuta `pnpm run build` y `pnpm run catalog:check`. El registro de feedback es local, voluntario y no cambia el catálogo.
