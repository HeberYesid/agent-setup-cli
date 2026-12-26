# Trabajo con agentes

Para incorporar la metodología, sigue la [guía de adopción](docs/adopcion.md).

## Procedimiento

1. **Preparar.** Lee el [contexto del proyecto](docs/proyecto.md), elige la [ruta según el riesgo](docs/guia.md) y revisa el estado de Git. Valida el catálogo con `node .ai/metodologia/verificar.mjs`. Antes de editar código, registra el resultado de las pruebas de referencia.
2. **Delimitar.** Trabaja en una tarea por sesión. Usa ramas y carpetas distintas para tareas paralelas. Conserva los cambios ajenos y protege los secretos. Pide permiso antes de publicar, gastar, borrar datos o modificar accesos.
3. **Registrar.** Consulta la tarea en el [catálogo](../../feature_list.json). Si es nueva, añade una entrada a `features` con un identificador y un nombre únicos.

   ```json
   {"id":1,"name":"filtrar-compras","sdd":true,"status":"pending"}
   ```

4. **Acordar.** Con `sdd: true`, completa la [propuesta, el diseño y las tareas](plantillas/cambio) en `openspec/changes/<name>/`. Marca `spec_ready` y espera la aprobación humana. Regístrala en `progress/impl_<name>.md` con el [modelo de nota](plantillas/nota.md) antes de pasar a `in_progress`.
5. **Implementar.** Marca las tareas completadas y vincula cada requisito con su prueba. Si hay un bloqueo, registra `blocked` y completa «Para retomar». Si se cancela la tarea, registra `cancelled` y el motivo.
6. **Cerrar.** Ejecuta los controles del producto y solicita la [revisión independiente](plantillas/revision.md). Marca `done` solo con evidencia suficiente y las aprobaciones requeridas. Vuelve a validar el catálogo y enlaza la evidencia en el [historial](../../progress/history.md).

## Controles incluidos

Desde la raíz ejecuta `node --test .ai/metodologia/scripts/catalog.test.mjs .ai/metodologia/scripts/review-version.test.mjs`. La huella de revisión requiere Git y un primer commit.

El validador comprueba estructura, estados, documentos y tareas de cierre. La aprobación humana, la cobertura de requisitos y las pruebas del producto se verifican por separado.
