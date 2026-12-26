import type { ComponentDefinition, ComponentId } from "../../../domain/index.js";
import type { KiroMcpComponentDefinition, McpServerDefinition } from "../kiro-mcp-adapter.js";
import { always, stack, anyOf, builtinSource } from "./compatibility.js";

const mcpComponent = (
  id: string,
  name: string,
  description: string,
  compatibility: ComponentDefinition["compatibility"],
  priority: number,
  mcp: McpServerDefinition,
): KiroMcpComponentDefinition => ({
  id: id as ComponentId,
  type: "mcp-server",
  name,
  description,
  compatibility,
  source: builtinSource,
  priority,
  mcp,
});

export const mcpComponents: readonly KiroMcpComponentDefinition[] = [
  mcpComponent("mcp.workspace-filesystem", "Workspace Filesystem MCP", "Access files in this workspace.", always, 50, {
    id: "workspace-filesystem",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-filesystem", "."],
  }),
  mcpComponent("mcp.context7", "Context7 MCP", "Look up versioned library documentation and examples.", always, 40, {
    id: "context7",
    transport: "http",
    url: "https://mcp.context7.com/mcp",
  }),
  mcpComponent(
    "mcp.github",
    "GitHub MCP",
    "Browse repositories, issues, pull requests and workflows.",
    stack("tool", "tool.github-actions"),
    35,
    {
      id: "github",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
    },
  ),
  mcpComponent("mcp.sentry", "Sentry MCP", "Inspect errors and performance with OAuth.", stack("tool", "tool.sentry"), 34, {
    id: "sentry",
    transport: "http",
    url: "https://mcp.sentry.dev/mcp",
  }),
  mcpComponent(
    "mcp.cloudflare",
    "Cloudflare MCP",
    "Inspect Workers, Pages and Cloudflare resources.",
    stack("tool", "tool.cloudflare"),
    33,
    {
      id: "cloudflare",
      transport: "http",
      url: "https://mcp.cloudflare.com/mcp",
    },
  ),
  mcpComponent("mcp.playwright", "Playwright MCP", "Automate browser tests.", stack("tool", "tool.playwright"), 32, {
    id: "playwright",
    command: "npx",
    args: ["--yes", "@playwright/mcp@0.0.78"],
  }),
  mcpComponent(
    "mcp.chrome-devtools",
    "Chrome DevTools MCP",
    "Debug network activity and browser performance.",
    anyOf(stack("tool", "tool.playwright"), stack("framework", "framework.react", "framework.next", "framework.vue", "framework.svelte")),
    31,
    {
      id: "chrome-devtools",
      command: "npx",
      args: ["--yes", "chrome-devtools-mcp@1.6.0"],
    },
  ),
  mcpComponent("mcp.supabase", "Supabase MCP", "Manage Supabase resources with approval for changes.", stack("tool", "tool.supabase"), 30, {
    id: "supabase",
    transport: "http",
    url: "https://mcp.supabase.com/mcp",
  }),
  mcpComponent(
    "mcp.prisma",
    "Prisma MCP",
    "Inspect schemas, migrations and database queries.",
    stack("tool", "tool.prisma", "tool.prisma.config"),
    29,
    {
      id: "prisma",
      command: "npx",
      args: ["--yes", "prisma", "mcp"],
    },
  ),
  mcpComponent(
    "mcp.mongodb",
    "MongoDB MCP",
    "Explore collections and indexes using an environment variable.",
    stack("tool", "tool.mongodb"),
    28,
    {
      id: "mongodb",
      command: "npx",
      args: ["--yes", "mongodb-mcp-server@latest", "--readOnly"],
      env: ["MDB_MCP_CONNECTION_STRING"],
    },
  ),
  mcpComponent(
    "mcp.stripe",
    "Stripe MCP",
    "Inspect products, customers and payments using an environment variable.",
    stack("tool", "tool.stripe"),
    27,
    {
      id: "stripe",
      command: "npx",
      args: ["--yes", "@stripe/mcp", "--tools=all"],
      env: ["STRIPE_SECRET_KEY"],
    },
  ),
  mcpComponent(
    "mcp.aws-documentation",
    "AWS Documentation MCP",
    "Search AWS documentation.",
    anyOf(stack("tool", "tool.aws", "tool.aws.python")),
    26,
    {
      id: "aws-documentation",
      command: "uvx",
      args: ["awslabs.aws-documentation-mcp-server@latest"],
    },
  ),
];
