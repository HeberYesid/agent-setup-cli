export const sources = [
  { kind: "npm", name: "prettier", repository: "prettier/prettier" },
  {
    kind: "mcp",
    name: "io.github.microsoft/playwright-mcp",
    packageName: "@playwright/mcp",
    repository: "microsoft/playwright-mcp",
  },
];

export const npmSearch = {
  prefix: "@modelcontextprotocol/server-",
  repository: "modelcontextprotocol/servers",
  pageSize: 20,
  maxCandidates: 3,
};
