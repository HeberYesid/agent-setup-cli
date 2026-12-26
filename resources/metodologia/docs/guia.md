# Cómo se trabaja

| Riesgo | Ruta |
| --- | --- |
| Bajo y reversible | Revisar el cambio y comprobar el resultado puntual. |
| Medio | Acordar criterios, plan breve, pruebas y revisión. |
| Alto, como cambios de permisos o datos | Exigir especificación, aprobación humana, plan de recuperación y revisión independiente. |
| Incertidumbre que impide decidir | Investigar con un límite de tiempo y elegir ruta al obtener evidencia. |

## Cambio con especificación

| Etapa | El agente | La persona |
| --- | --- | --- |
| Alcance | Identifica riesgos, dependencias y fallos previos. | Define resultado, límites y permisos. |
| Propuesta | Documenta requisitos, diseño, tareas y pruebas. | Aprueba esa versión o pide ajustes. Si cambia el alcance, vuelve a decidir. |
| Implementación | Reproduce el fallo, corrige y prueba cada requisito. | Puede consultar el avance y reproducir el resultado. |
| Revisión | Un revisor distinto comprueba la versión, los casos límite y las regresiones. | Recibe hallazgos y riesgos. Si falta otro agente, puede asumir la revisión independiente. |
| Cierre | Registra evidencia y decisión o deja la siguiente acción segura. | Ve qué se entregó o qué decisión falta. |

**Ejemplo de criterio verificable.** R1 exige ocultar artículos comprados sin borrarlos. Marca pan, activa el filtro y comprueba que solo aparece arroz. Desactiva el filtro y recarga. Deben aparecer ambos y pan debe seguir marcado.
