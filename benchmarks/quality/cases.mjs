const pkg = (...names) => JSON.stringify({ dependencies: Object.fromEntries(names.map((n) => [n, "1"])) });
const cases = [];
function add(family, id, files, labels = "", cli = "", extra = {}) {
  const expected = labels ? labels.split(" ") : [];
  const evidence = Object.fromEntries(
    expected.map((key) => [
      key,
      [
        Object.keys(files)[0],
        key.includes(".")
          ? key
          : ["npm", "pnpm", "pip", "bundler", "composer"].includes(key)
            ? "package-manager." + key
            : "language." + key,
      ],
    ]),
  );
  cases.push({ family, id, files, expected, evidence, cli: cli ? cli.split(" ") : [], status: "ok", conflicts: [], ...extra });
}
const stack = (...args) => add("stack", ...args);
stack("react", { "package.json": pkg("react") }, "javascript framework.react");
stack("express", { "package.json": pkg("express") }, "javascript framework.express");
stack("ts", { "main.ts": "" }, "typescript");
stack("tsx", { "page.tsx": "" }, "typescript");
stack("django", { "requirements.txt": "django==4\n" }, "python pip framework.django");
stack("fastapi", { "requirements.txt": "fastapi\n" }, "python pip framework.fastapi");
stack("ruby", { "main.rb": "" }, "ruby");
stack("rails", { Gemfile: "gem 'rails'\n" }, "ruby bundler framework.rails");
stack("php", { "index.php": "" }, "php");
stack("laravel", { "composer.json": JSON.stringify({ require: { "laravel/framework": "1" } }) }, "php composer framework.laravel");
const mixed = (...args) => add("mixed", ...args);
mixed("nested", { "apps/ui/package.json": pkg("vue", "playwright") }, "javascript framework.vue tool.playwright", "playwright");
mixed("duplicate", { "package.json": pkg("vercel"), "vercel.json": "{}" }, "javascript tool.vercel tool.vercel.config", "vercel", {
  evidence: {
    "tool.vercel.config": ["vercel.json", "tool.vercel.config"],
    "tool.vercel": ["package.json", "tool.vercel"],
    javascript: ["package.json", "language.javascript"],
  },
});
mixed("github", { ".github/workflows/test.yml": "name: CI\non: push\njobs: {}\n" }, "tool.github-actions", "gh");
mixed("supabase", { "supabase/config.toml": 'project_id = "demo"', ".codex/config.toml": "# local" }, "tool.supabase.config", "supabase");
mixed("polyglot", { "lib/a.py": "", "web/a.ts": "" }, "python typescript", "", {
  evidence: { python: ["lib/a.py", "language.python"], typescript: ["web/a.ts", "language.typescript"] },
});
mixed(
  "services",
  { "package.json": pkg("@supabase/supabase-js", "vercel", "@playwright/test") },
  "javascript tool.supabase tool.vercel tool.playwright",
  "supabase vercel playwright",
);
for (const [id, path] of Object.entries({
  empty: "",
  codex: ".codex/config.toml",
  deps: "node_modules/x/package.json",
  build: "dist/package.json",
  coverage: "coverage/package.json",
  similar: "package.json.bak",
}))
  add("negative", id, path ? { [path]: id === "codex" ? "# local" : pkg("vercel") } : {});
add("edge", "broken", { "package.json": "{" }, "", "", { status: "INVALID_SYNTAX" });
add("edge", "limit", { "package.json": "{}" }, "", "", { oversize: true });
add("edge", "read", { "package.json": "{}" }, "", "", { status: "UNREADABLE_EVIDENCE", fault: true });
add("edge", "conflict", { "package-lock.json": "{}", "pnpm-lock.yaml": "lockfileVersion: 9\n" }, "javascript npm pnpm", "", {
  conflicts: ["package-manager"],
  evidence: {
    javascript: ["package-lock.json", "language.javascript"],
    npm: ["package-lock.json", "package-manager.npm"],
    pnpm: ["pnpm-lock.yaml", "package-manager.pnpm"],
  },
});
for (const id of ["new", "synced", "manual", "incompatible"]) add("plan", id, { "notes.txt": "preserve" });
for (const c of cases) if (c.family === "negative") c.forbidden = ["supabase", "vercel", "gh", "playwright"];
export default cases;
