# Revisión

- Tarea, revisor, fecha y enlace al acuerdo.
- Commit y huella antes y después de las pruebas.
- Enlace a la evidencia por requisito y resultados de regresión.
- Decisión, hallazgos, riesgos pendientes y correcciones necesarias.

Tras el primer commit, ejecuta `node .ai/metodologia/scripts/review-version.mjs`. Guarda la huella fuera del árbol revisado y compárala con `node .ai/metodologia/scripts/review-version.mjs HUELLA`. Si cambia, revisa las diferencias y renueva la evidencia afectada.

La huella incluye el commit y los archivos locales que Git controla o no ignora. No incluye variables de entorno ni archivos ignorados. Puede variar entre equipos.
