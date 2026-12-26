export const subcommandUsage = {
  catalog: "catalog [--agents <lista>]",
  mcp: "mcp --path <ruta> [--agents <lista>] [--methodology] [--check | --apply <huella> | --t3]",
  methodology: "methodology --path <ruta> [--agents <lista>] [--check | --apply <huella>]",
  tools: "tools check|setup|skills --path <ruta>",
  update: "tools update --path <ruta> [nombre@versión ...]",
} as const;
