const generalComponents = ["rule.agents-md-base", "rule.project-safety"];

const manifest = (dependencies, packageManager) => JSON.stringify({ dependencies, packageManager });

// Labels express the desired recommendations for the supplied evidence. Keep them independent of the implementation.
export const recommendationCases = [
  {
    id: "next-pnpm-vitest",
    files: {
      "package.json": manifest({ next: "15.0.0", vitest: "4.0.0", eslint: "9.0.0" }, "pnpm@10.0.0"),
      "app/page.tsx": "export default function Page() { return null; }",
    },
    expectedClis: [],
    expectedComponents: [
      ...generalComponents,
      "rule.package-manager.pnpm",
      "rule.testing.vitest",
      "rule.framework.next",
      "command.write-tests",
      "command.fix-checks",
    ],
  },
  {
    id: "github-vercel-playwright-supabase",
    files: {
      "package.json": manifest({ vercel: "39.0.0", "@playwright/test": "1.58.0", "@supabase/supabase-js": "2.0.0" }, "npm@10.0.0"),
      ".github/workflows/test.yml": "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n",
    },
    expectedClis: ["gh", "supabase", "vercel", "playwright"],
    expectedComponents: [...generalComponents, "rule.ci.github-actions", "rule.package-manager.npm", "command.write-tests"],
  },
  {
    id: "docker-terraform-openapi-migrations",
    files: {
      Dockerfile: "FROM node:22\n",
      "compose.yaml": "services:\n  web:\n    image: node:22\n",
      "main.tf": "terraform {}\n",
      "openapi.yaml": "openapi: 3.1.0\ninfo:\n  title: API\n  version: 1.0.0\npaths: {}\n",
      "db/migrations/001_init.sql": "CREATE TABLE example (id integer);\n",
    },
    expectedClis: ["docker", "terraform"],
    expectedComponents: [
      ...generalComponents,
      "rule.infrastructure.docker",
      "rule.infrastructure.terraform",
      "rule.api.openapi",
      "rule.database.migrations",
    ],
  },
  {
    id: "python-aws",
    files: { "app.py": "import boto3\n", "pyproject.toml": '[project]\ndependencies = ["boto3"]\n' },
    expectedClis: [],
    expectedComponents: generalComponents,
  },
  {
    id: "lookalike-dependencies",
    files: {
      "config.toml": 'title = "unrelated"\n',
      "package.json": manifest({ "playwright-helper": "1.0.0", "supabase-utils": "1.0.0", "vercel-adapter": "1.0.0" }),
    },
    expectedClis: [],
    expectedComponents: generalComponents,
  },
  {
    id: "infrastructure-names-without-content",
    files: {
      Dockerfile: "# No image has been defined yet.\n",
      "compose.yaml": "name: example\n",
      "main.tf": "# No infrastructure has been configured.\n",
      "openapi.yaml": "info:\n  title: Example\n",
      "db/migrations/001_init.sql": "-- Placeholder only\n",
      ".github/workflows/draft.yml": "name: Draft\n",
      "app.py": "pass\n",
    },
    expectedClis: [],
    expectedComponents: generalComponents,
  },
  {
    id: "derived-typescript-only",
    files: { "app.ts": "export const answer = 42;" },
    expectedClis: [],
    expectedComponents: generalComponents,
  },
  {
    id: "readme-only",
    files: { "README.md": "Mentions GitHub Actions, Supabase, Vercel, Playwright, Docker and Terraform." },
    expectedClis: [],
    expectedComponents: generalComponents,
  },
];
