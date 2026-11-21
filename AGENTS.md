# Guía para agentes

## Antes de cambiar

1. Lee `README.md` y `.kiro/specs/auto-ai-setup/`.
2. Trata `requirements.md`, `design.md`, `tasks.md` y sus enmiendas como la fuente de requisitos y decisiones.
3. Revisa `git status --short` y conserva cambios ajenos.
4. No ejecutes comandos arbitrarios, no introduzcas credenciales y no incluyas valores de secretos en logs, tests o documentación.

## Estructura

- `src/domain/`: reglas puras, contratos y planificación.
- `src/application/`: sesiones y casos de uso.
- `src/infrastructure/`: filesystem, procesos, adaptadores de agentes y transacciones.
- `src/cli/`: argumentos, interacción y códigos de salida.
- `tests/`: unitarias, integración y propiedades.
- `.kiro/specs/`: requisitos, diseño, tareas y trazabilidad.

## Comandos

```powershell
pnpm install --frozen-lockfile
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run build
pnpm run traceability
```

Para el gate completo usa `pnpm run ci`. La compilación modifica `dist/`; no borres artefactos o cambios no relacionados.

## Reglas de diseño

- La aprobación explícita precede cualquier mutación.
- Las rutas deben permanecer confinadas al proyecto objetivo.
- Las operaciones externas deben estar registradas y allowlisted.
- `npx autoskills` es un proceso externo independiente: no lo incluyas en el plan, journal, rollback o garantías de idempotencia locales.
- Mantén actualizados los requisitos y decisiones antes de cambiar el comportamiento.
