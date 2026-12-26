import { readFileSync } from "node:fs";
import { validateCatalog } from "./scripts/catalog.mjs";

const root = new URL("../../", import.meta.url);
import { fileURLToPath } from "node:url";
try {
  const data = JSON.parse(readFileSync(new URL("./feature_list.json", root), "utf8"));
  const errors = validateCatalog(fileURLToPath(root), data);
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Tablero válido. Tareas registradas", data.features.length);
} catch (error) {
  console.error("No se pudo validar el tablero", error.message);
  process.exitCode = 1;
}
