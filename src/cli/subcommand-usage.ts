export const subcommandUsage = {
  catalog: "catalog [--agents <list>]",
  doctor: "doctor [--path <path>] [--json]",
  sync: "sync --path <path> [--agents <list>] [--components <ID,ID>] [--methodology | --no-methodology] [--check | --apply <fingerprint>]",
  diff: "diff --path <path> [--agents <list>] [--components <ID,ID>] [--methodology | --no-methodology]",
  mcp: "mcp --path <path> [--agents <list>] [--methodology] [--check | --apply <fingerprint> | --t3]",
  methodology: "methodology --path <path> [--agents <list>] [--check | --apply <fingerprint>]",
  tools: "tools check|setup|skills --path <path>",
  update: "tools update --path <path> [name@version ...]",
} as const;
