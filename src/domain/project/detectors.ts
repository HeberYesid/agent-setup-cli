import { packageManagers, packageManagerLocks } from "./package-managers.js";
import type { StackDetectorRegistry } from "../shared/ports.js";
import type { SafeProjectPath } from "../shared/types.js";
import type { DetectionClaim, FilePattern, ParsedEvidence, StackCategory, StackDetector, StackEvidence } from "./models.js";

const packageFiles: readonly FilePattern[] = [
  { pattern: "package.json", format: "json" },
  ...Array.from(packageManagerLocks, (pattern): FilePattern => ({
    pattern,
    format: pattern.endsWith(".json") ? "json" : pattern.endsWith(".yaml") ? "yaml" : "lockfile",
  })),
];
const pythonFiles: readonly FilePattern[] = [
  { pattern: "pyproject.toml", format: "toml" },
  { pattern: "requirements.txt", format: "lockfile" },
  { pattern: "poetry.lock", format: "lockfile" },
  { pattern: "uv.lock", format: "lockfile" },
];
const rubyFiles: readonly FilePattern[] = [
  { pattern: "Gemfile", format: "lockfile" },
  { pattern: "Gemfile.lock", format: "lockfile" },
];
const phpFiles: readonly FilePattern[] = [
  { pattern: "composer.json", format: "json" },
  { pattern: "composer.lock", format: "lockfile" },
];

const claim = (
  category: StackCategory,
  id: string,
  displayName: string,
  confidence: "explicit" | "derived",
  file: ParsedEvidence,
  value: string,
  detectorId: string,
  location = "1:1",
): DetectionClaim => ({
  category,
  id,
  displayName,
  confidence,
  evidence: { path: file.path, format: file.format, location, recognizedValue: value, detectorId },
});

const text = (file: ParsedEvidence): string => new TextDecoder().decode(file.source);
const json = (file: ParsedEvidence): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text(file));
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const objectField = (value: unknown): Record<string, unknown> | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
};
const hasDependency = (manifest: Record<string, unknown>, names: readonly string[]): string | undefined => {
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const dependencies = objectField(manifest[field]);
    if (dependencies === undefined) continue;
    const found = names.find((name) => dependencies[name] !== undefined);
    if (found !== undefined) return found;
  }
  return undefined;
};
const hasTextDependency = (source: string, names: readonly string[]): string | undefined =>
  names.find((name) => new RegExp(`(?:^|[\\s"'])${escapeRegExp(name)}(?:$|[\\s"'=:/])`, "imu").test(source));
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const valid = (file: ParsedEvidence): boolean => file.validSyntax && file.validSchema;
const packageManagerDetector = (
  id: string,
  files: readonly FilePattern[],
  manager: string,
  names: readonly string[] = [],
): StackDetector => ({
  id: `package-manager.${id}`,
  acceptedFiles: files,
  detect: (file) => {
    if (!valid(file)) return [];
    const name = file.path.split("/").pop()?.toLowerCase() ?? "";
    const lockfile = names.includes(name);
    const declared = name === "package.json" ? json(file)?.packageManager : undefined;
    const matchesManager =
      typeof declared === "string" && (declared === id || (declared.startsWith(id + "@") && declared.length > id.length + 1));
    if (!lockfile && !matchesManager) return [];
    return [claim("package-manager", id, manager, "explicit", file, lockfile ? name : "packageManager=" + id, "package-manager." + id)];
  },
});

const languageDetector = (
  id: string,
  displayName: string,
  extensions: readonly string[],
  files: readonly FilePattern[],
): StackDetector => ({
  id: `language.${id}`,
  acceptedFiles: files,
  detect: (file) => {
    if (!valid(file)) return [];
    const path = file.path.toLowerCase();
    if (id === "typescript" && path.split("/").pop() === "package.json" && !hasDependency(json(file) ?? {}, ["typescript"])) return [];
    const extension = path.includes(".") ? `.${path.split(".").pop() ?? ""}` : "";
    if (!extensions.includes(extension) && !files.some((entry) => entry.pattern.toLowerCase() === path.split("/").pop())) return [];
    return [
      claim("language", id, displayName, file.format === "source-extension" ? "derived" : "explicit", file, file.path, `language.${id}`),
    ];
  },
});

const packageDependencyDetector = (
  id: string,
  displayName: string,
  names: readonly string[],
  category: StackCategory,
  files: readonly FilePattern[] = packageFiles,
): StackDetector => ({
  id,
  acceptedFiles: files,
  detect: (file) => {
    if (!valid(file)) return [];
    const manifest = file.format === "json" ? json(file) : undefined;
    const found = manifest === undefined ? hasTextDependency(text(file), names) : hasDependency(manifest, names);
    if (found === undefined) return [];
    return [claim(category, id, displayName, "explicit", file, `${found}=present`, id)];
  },
});

const textDetector = (
  id: string,
  displayName: string,
  names: readonly string[],
  category: StackCategory,
  files: readonly FilePattern[],
): StackDetector => ({
  id,
  acceptedFiles: files,
  detect: (file) => {
    if (!valid(file)) return [];
    const filename = file.path.split("/").pop()?.toLowerCase();
    const source = text(file);
    let found: string | undefined;
    if (filename === "requirements.txt") {
      found = names.find((name) => new RegExp("^[ \\t]*" + escapeRegExp(name) + "(?=$|[ \\t\\[=<>!~;@])", "imu").test(source));
    } else if (filename === "gemfile") {
      found = names.find((name) =>
        new RegExp("^[ \\t]*gem(?:[ \\t]+|[ \\t]*\\([ \\t]*)([\"'])" + escapeRegExp(name) + "\\1", "mu").test(source),
      );
    } else {
      found = hasTextDependency(source, names);
    }
    return found === undefined ? [] : [claim(category, id, displayName, "explicit", file, `${found}=present`, id)];
  },
});

const sourcePatterns = (extensions: readonly string[]): readonly FilePattern[] =>
  extensions.map((extension) => ({ pattern: `*${extension}`, format: "source-extension" as const }));

const detectors: readonly StackDetector[] = [
  languageDetector(
    "javascript",
    "JavaScript",
    [".js", ".jsx", ".mjs", ".cjs"],
    [...sourcePatterns([".js", ".jsx", ".mjs", ".cjs"]), ...packageFiles, { pattern: "tsconfig.json", format: "json" }],
  ),
  languageDetector(
    "typescript",
    "TypeScript",
    [".ts", ".tsx", ".mts", ".cts"],
    [
      ...sourcePatterns([".ts", ".tsx", ".mts", ".cts"]),
      { pattern: "package.json", format: "json" },
      { pattern: "tsconfig.json", format: "json" },
    ],
  ),
  languageDetector("python", "Python", [".py"], [...sourcePatterns([".py"]), ...pythonFiles]),
  languageDetector("ruby", "Ruby", [".rb"], [...sourcePatterns([".rb"]), ...rubyFiles]),
  languageDetector("php", "PHP", [".php"], [...sourcePatterns([".php"]), ...phpFiles]),
  ...packageManagers.map((manager) => packageManagerDetector(manager.id, packageFiles, manager.label, manager.locks)),
  packageManagerDetector("pip", pythonFiles, "pip", ["requirements.txt"]),
  packageManagerDetector("poetry", pythonFiles, "Poetry", ["poetry.lock"]),
  packageManagerDetector("uv", pythonFiles, "uv", ["uv.lock"]),
  packageManagerDetector("bundler", rubyFiles, "Bundler", ["gemfile", "gemfile.lock"]),
  packageManagerDetector("composer", phpFiles, "Composer", ["composer.json", "composer.lock"]),
  packageDependencyDetector("framework.react", "React", ["react"], "framework"),
  packageDependencyDetector("framework.next", "Next.js", ["next"], "framework"),
  packageDependencyDetector("framework.vue", "Vue", ["vue"], "framework"),
  packageDependencyDetector("framework.svelte", "Svelte", ["svelte"], "framework"),
  packageDependencyDetector("framework.express", "Express", ["express"], "framework"),
  packageDependencyDetector("framework.nestjs", "NestJS", ["@nestjs/core"], "framework"),
  textDetector("framework.django", "Django", ["django"], "framework", pythonFiles),
  textDetector("framework.fastapi", "FastAPI", ["fastapi"], "framework", pythonFiles),
  textDetector("framework.rails", "Rails", ["rails"], "framework", rubyFiles),
  textDetector("framework.laravel", "Laravel", ["laravel/framework"], "framework", phpFiles),
  packageDependencyDetector("tool.vitest", "Vitest", ["vitest"], "tool"),
  packageDependencyDetector("tool.jest", "Jest", ["jest"], "tool"),
  packageDependencyDetector("tool.playwright", "Playwright", ["@playwright/test", "playwright"], "tool"),
  packageDependencyDetector(
    "tool.sentry",
    "Sentry",
    ["@sentry/node", "@sentry/react", "@sentry/nextjs", "@sentry/vue", "@sentry/browser"],
    "tool",
  ),
  packageDependencyDetector("tool.cloudflare", "Cloudflare", ["wrangler", "cloudflare", "@cloudflare/workers-types"], "tool"),
  packageDependencyDetector("tool.eslint", "ESLint", ["eslint"], "tool"),
  packageDependencyDetector("tool.prettier", "Prettier", ["prettier"], "tool"),
  packageDependencyDetector("tool.tailwind", "Tailwind", ["tailwindcss"], "tool"),
  packageDependencyDetector("tool.prisma", "Prisma", ["prisma", "@prisma/client"], "tool"),
  packageDependencyDetector("tool.supabase", "Supabase", ["@supabase/supabase-js", "supabase"], "tool"),
  packageDependencyDetector("tool.vercel", "Vercel", ["vercel"], "tool"),
  packageDependencyDetector("tool.mongodb", "MongoDB", ["mongodb", "mongoose"], "tool"),
  packageDependencyDetector("tool.stripe", "Stripe", ["stripe", "@stripe/stripe-js"], "tool"),
  packageDependencyDetector("tool.aws", "AWS", ["aws-cdk-lib", "aws-cdk", "@aws-sdk/client-s3", "serverless"], "tool"),
  textDetector("tool.aws.python", "AWS", ["boto3", "aws-cdk-lib"], "tool", pythonFiles),
];

const contentDetector = (
  id: string,
  displayName: string,
  acceptedFiles: readonly FilePattern[],
  recognizedValue: string,
  recognize: (file: ParsedEvidence) => number | undefined,
): StackDetector => ({
  id,
  acceptedFiles,
  detect: (file) => {
    if (!valid(file) || !acceptedFiles.some((pattern) => file.format === pattern.format && matches(file.path, pattern))) return [];
    const line = recognize(file);
    return line === undefined ? [] : [claim("tool", id, displayName, "explicit", file, recognizedValue, id, `${line}:1`)];
  },
});

const matchingLine = (source: string, pattern: RegExp): number | undefined => {
  const index = source.split(/\r?\n/u).findIndex((line) => pattern.test(line));
  return index === -1 ? undefined : index + 1;
};

const withoutBlockComments = (source: string): string =>
  source.replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\r\n]/gu, " "));

const capabilityDetectors: readonly StackDetector[] = [
  contentDetector(
    "tool.github-actions",
    "GitHub Actions",
    [
      { pattern: "**/.github/workflows/*.yml", format: "yaml" },
      { pattern: "**/.github/workflows/*.yaml", format: "yaml" },
    ],
    "on+jobs",
    (file) => {
      const source = text(file);
      return matchingLine(source, /^(?:on|"on"|'on')\s*:/u) === undefined
        ? undefined
        : matchingLine(source, /^(?:jobs|"jobs"|'jobs')\s*:/u);
    },
  ),
  contentDetector(
    "tool.docker",
    "Docker",
    [
      { pattern: "dockerfile", format: "text" },
      { pattern: "dockerfile.*", format: "text" },
      { pattern: "*.dockerfile", format: "text" },
    ],
    "FROM",
    (file) => matchingLine(text(file), /^\s*FROM\s+(?:--platform=\S+\s+)?[^#\s]+/iu),
  ),
  contentDetector(
    "tool.docker-compose",
    "Docker Compose",
    ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"].map((pattern) => ({ pattern, format: "yaml" })),
    "services",
    (file) => matchingLine(text(file), /^(?:services|"services"|'services')\s*:/u),
  ),
  contentDetector(
    "tool.terraform",
    "Terraform",
    [
      { pattern: "*.tf", format: "text" },
      { pattern: "*.tf.json", format: "json" },
    ],
    "terraform-block",
    (file) => {
      if (file.format === "json") {
        const document = json(file);
        return document !== undefined &&
          Object.keys(document).some(
            (key) =>
              ["terraform", "provider", "resource", "data", "module", "variable", "output", "locals"].includes(key) &&
              objectField(document[key]) !== undefined,
          )
          ? 1
          : undefined;
      }
      return matchingLine(
        withoutBlockComments(text(file)),
        /^\s*(?:(?:terraform|locals)\s*|(?:provider|module|variable|output)\s+"[^"]+"\s*|(?:resource|data)\s+"[^"]+"\s+"[^"]+"\s*)\{/u,
      );
    },
  ),
  contentDetector(
    "tool.openapi",
    "OpenAPI",
    [
      ...["openapi.yml", "openapi.yaml", "swagger.yml", "swagger.yaml"].map((pattern): FilePattern => ({ pattern, format: "yaml" })),
      { pattern: "openapi.json", format: "json" },
      { pattern: "swagger.json", format: "json" },
    ],
    "api-contract",
    (file) => {
      if (file.format === "json") {
        const document = json(file);
        const version = document?.openapi;
        return objectField(document?.info) !== undefined &&
          ((typeof version === "string" && /^3\.\d+\.\d+$/u.test(version)) || document?.swagger === "2.0")
          ? 1
          : undefined;
      }
      const source = text(file);
      return matchingLine(source, /^(?:info|"info"|'info')\s*:/u) === undefined
        ? undefined
        : matchingLine(
            source,
            /^(?:(?:openapi|"openapi"|'openapi')\s*:\s*["']?3\.\d+\.\d+["']?|(?:swagger|"swagger"|'swagger')\s*:\s*["']?2\.0["']?)\s*(?:#.*)?$/u,
          );
    },
  ),
  contentDetector(
    "tool.sql-migrations",
    "Migraciones SQL",
    [{ pattern: "**/migrations/**/*.sql", format: "text" }],
    "migration-statement",
    (file) =>
      matchingLine(
        withoutBlockComments(text(file)),
        /^\s*(?:CREATE|ALTER|DROP|RENAME|TRUNCATE|INSERT|UPDATE|DELETE|MERGE|GRANT|REVOKE|COMMENT|DO)\b/iu,
      ),
  ),
];

const matches = (path: string, pattern: FilePattern): boolean => {
  const normalizedPath = path.replaceAll("\\", "/").toLowerCase();
  const normalizedPattern = pattern.pattern.toLowerCase();
  const basename = normalizedPath.split("/").pop() ?? "";
  if (!normalizedPattern.includes("*")) return basename === normalizedPattern;
  if (normalizedPattern.startsWith("*.") && !normalizedPattern.includes("/")) return basename.endsWith(normalizedPattern.slice(1));
  const expression = normalizedPattern
    .split("/")
    .map((part, index, parts) => {
      if (part === "**") return "(?:[^/]+/)*";
      const segment = part.split("*").map(escapeRegExp).join("[^/]*");
      return index === parts.length - 1 ? segment : segment + "/";
    })
    .join("");
  return new RegExp("^" + expression + "$", "u").test(normalizedPattern.includes("/") ? normalizedPath : basename);
};

export const detectionEvidence = (claimValue: DetectionClaim): StackEvidence => claimValue.evidence;

const configDetector = (id: string, displayName: string, names: readonly string[], category: StackCategory): StackDetector => ({
  id,
  acceptedFiles: names.map((name) => ({
    pattern: name,
    format: name.endsWith(".json") ? "json" : name.endsWith(".toml") ? "toml" : "source-extension",
  })),
  detect: (file) => {
    if (!valid(file)) return [];
    const name = file.path.split("/").pop()?.toLowerCase() ?? "";
    if (id === "tool.supabase.config" && !/(?:^|\/)supabase\/config\.toml$/iu.test(file.path)) return [];
    return names.includes(name) ? [claim(category, id, displayName, "explicit", file, name, id)] : [];
  },
});

const configDetectors: readonly StackDetector[] = [
  configDetector("tool.playwright.config", "Playwright", ["playwright.config.js", "playwright.config.ts", "playwright.config.mjs"], "tool"),
  configDetector("tool.sentry.config", "Sentry", [".sentryclirc", "sentry.properties"], "tool"),
  configDetector("tool.cloudflare.config", "Cloudflare", ["wrangler.toml", "wrangler.json", "wrangler.jsonc"], "tool"),
  configDetector("tool.eslint.config", "ESLint", [".eslintrc.json", "eslint.config.js", "eslint.config.mjs", "eslint.config.ts"], "tool"),
  configDetector(
    "tool.prettier.config",
    "Prettier",
    [".prettierrc", ".prettierrc.json", "prettier.config.js", "prettier.config.cjs"],
    "tool",
  ),
  configDetector("tool.tailwind.config", "Tailwind", ["tailwind.config.js", "tailwind.config.ts", "tailwind.config.cjs"], "tool"),
  configDetector("tool.prisma.config", "Prisma", ["schema.prisma"], "tool"),
  configDetector("tool.supabase.config", "Supabase", ["config.toml"], "tool"),
  configDetector("tool.vercel.config", "Vercel", ["vercel.json"], "tool"),
];

const allDetectors: readonly StackDetector[] = [...detectors, ...configDetectors, ...capabilityDetectors];

export class DefaultStackDetectorRegistry implements StackDetectorRegistry {
  readonly detectors = allDetectors;
  find(path: SafeProjectPath): readonly StackDetector[] {
    return this.detectors.filter((detector) => detector.acceptedFiles.some((pattern) => matches(path, pattern)));
  }
}

export const createDefaultDetectorRegistry = (): StackDetectorRegistry => new DefaultStackDetectorRegistry();
export const supportedStackDetectors: readonly StackDetector[] = allDetectors;
