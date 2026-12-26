import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { npmSearch, sources } from "./catalog-discovery-sources.mjs";

const npm = "https://registry.npmjs.org";
const mcp = "https://registry.modelcontextprotocol.io/v0.1";
const github = "https://api.github.com";
const osv = "https://api.osv.dev/v1/query";
const registryMeta = "io.modelcontextprotocol.registry/official";
const namePattern = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const fullVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const labels = ["developer-tool", "mcp-server", "other"];
const installScripts = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare"];
const dependencyFields = ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"];

class CheckFailure extends Error {}

function requireCheck(condition, code) {
  if (!condition) throw new CheckFailure(code);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function responseBytes(fetcher, url, options = {}, maxBytes = 4 * 1024 * 1024) {
  const response = await fetcher(url, {
    ...options,
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(25_000),
  });
  requireCheck(response.ok && response.body, "source-unavailable");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      requireCheck(size <= maxBytes, "source-response-too-large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks, size);
}

async function getJson(fetcher, url, options) {
  const data = JSON.parse((await responseBytes(fetcher, url, options)).toString("utf8"));
  requireCheck(isRecord(data), "invalid-source-response");
  return data;
}

function matchesRepository(url, repository) {
  return [`https://github.com/${repository}`, `https://github.com/${repository}.git`, `git+https://github.com/${repository}.git`].includes(
    url,
  );
}

function archiveManifest(compressed) {
  const tar = gunzipSync(compressed, { maxOutputLength: 64 * 1024 * 1024 });
  let manifest;
  for (let offset = 0; offset + 512 <= tar.length;) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    if (header.every((byte) => byte === 0)) {
      requireCheck(tar.length - offset >= 512 && tar.subarray(offset).every((byte) => byte === 0), "invalid-npm-archive");
      requireCheck(isRecord(manifest), "missing-npm-manifest");
      return manifest;
    }
    const read = (start, length) =>
      header
        .subarray(start, start + length)
        .toString("utf8")
        .split("\0")[0]
        .trimEnd();
    const sizeText = read(124, 12).trim();
    const checksum = read(148, 8).trim();
    requireCheck(/^[0-7]+$/.test(sizeText) && /^[0-7]+$/.test(checksum), "invalid-npm-archive");
    const expected = header.reduce((sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value), 0);
    requireCheck(Number.parseInt(checksum, 8) === expected, "invalid-npm-archive");
    const size = Number.parseInt(sizeText, 8);
    const type = read(156, 1);
    const prefix = read(345, 155);
    const path = prefix ? `${prefix}/${read(0, 100)}` : read(0, 100);
    requireCheck(offset + size <= tar.length && ["", "0", "5"].includes(type), "unsupported-npm-archive");
    requireCheck(
      /^package(?:\/[^/]+)*\/?$/.test(path) && !path.split("/").some((part) => part === "." || part === "..") && !path.includes("\\"),
      "unsupported-npm-archive-path",
    );
    requireCheck(path !== "package/binding.gyp", "npm-native-build");
    requireCheck(!path.split("/").includes("node_modules"), "npm-bundled-dependencies");
    if (path.toLowerCase() === "package/package.json") {
      requireCheck(path === "package/package.json" && manifest === undefined && type !== "5" && size <= 256 * 1024, "invalid-npm-manifest");
      manifest = JSON.parse(tar.subarray(offset, offset + size).toString("utf8"));
    }
    offset += Math.ceil(size / 512) * 512;
  }
  throw new CheckFailure("invalid-npm-archive");
}

function checkFreshness(value, now) {
  const date = Date.parse(value);
  requireCheck(Number.isFinite(date) && date <= now && now - date <= 365 * 24 * 60 * 60 * 1000, "maintenance-review-required");
}

async function mcpPackage(fetcher, source, record) {
  const result = await getJson(fetcher, `${mcp}/servers/${encodeURIComponent(source.name)}/versions/latest`);
  const { server, _meta } = result;
  const official = _meta?.[registryMeta];
  requireCheck(
    server?.name === source.name &&
      matchesRepository(server.repository?.url, source.repository) &&
      official?.status === "active" &&
      official?.isLatest === true &&
      stableVersion.test(server.version),
    "mcp-identity-unverified",
  );
  requireCheck(
    Array.isArray(server.packages) &&
      server.packages.length === 1 &&
      (server.remotes === undefined || (Array.isArray(server.remotes) && server.remotes.length === 0)),
    "unsupported-mcp-distribution",
  );
  const [pkg] = server.packages;
  requireCheck(
    pkg?.registryType === "npm" &&
      pkg.identifier === source.packageName &&
      stableVersion.test(pkg.version) &&
      (pkg.registryBaseUrl === undefined || pkg.registryBaseUrl === npm) &&
      pkg.transport?.type === "stdio",
    "mcp-package-unverified",
  );
  for (const field of ["environmentVariables", "runtimeArguments", "packageArguments"]) {
    requireCheck(pkg[field] === undefined || Array.isArray(pkg[field]), "mcp-permissions-unverified");
  }
  record.evidence.mcp = {
    version: server.version,
    packageVersion: pkg.version,
    transport: "stdio",
    environmentVariableCount: pkg.environmentVariables?.length ?? 0,
    runtimeArgumentCount: pkg.runtimeArguments?.length ?? 0,
    packageArgumentCount: pkg.packageArguments?.length ?? 0,
  };
  record.findings.push("mcp-runtime-permissions-review-required");
  return pkg.version;
}

async function advisories(fetcher, name, version) {
  const result = await getJson(fetcher, osv, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ package: { name, ecosystem: "npm" }, version }),
  });
  requireCheck(
    Object.keys(result).every((key) => key === "vulns") &&
      (result.vulns === undefined ||
        (Array.isArray(result.vulns) &&
          result.vulns.every((item) => typeof item?.id === "string" && /^[A-Z0-9._-]{1,100}$/i.test(item.id)))),
    "osv-response-incomplete",
  );
  return (result.vulns ?? []).map(({ id }) => id).sort();
}

function inspectManifest(manifest, record) {
  const scripts = manifest.scripts ?? {};
  requireCheck(isRecord(scripts) && Object.values(scripts).every((value) => typeof value === "string"), "invalid-npm-scripts");
  requireCheck(
    Object.keys(scripts).every((key) => /^[A-Za-z0-9:_-]{1,128}$/.test(key)),
    "invalid-npm-scripts",
  );
  record.evidence.scripts = Object.keys(scripts).sort();
  if (manifest.bin !== undefined) record.findings.push("npm-executables-review-required");
  const dependencies = [];
  for (const field of dependencyFields) {
    const entries = manifest[field] ?? {};
    requireCheck(isRecord(entries), "invalid-npm-dependencies");
    for (const [name, spec] of Object.entries(entries)) {
      requireCheck(namePattern.test(name) && typeof spec === "string" && spec.length <= 256, "invalid-npm-dependencies");
      // Publish the classification of selectors without exposing arbitrary URLs or Git credentials.
      const selector = fullVersion.test(spec) ? "exact" : /^[v0-9<>=~^*xX|. -]+$/.test(spec) ? "range" : "unsupported";
      dependencies.push({ field, name, selector, ...(selector === "exact" ? { version: spec } : {}) });
    }
  }
  requireCheck(dependencies.length <= 128, "too-many-npm-dependencies");
  record.evidence.dependencies = dependencies;
  if (installScripts.some((name) => Object.hasOwn(scripts, name))) record.findings.push("npm-lifecycle-scripts");
  for (const field of ["bundleDependencies", "bundledDependencies"]) {
    const bundled = manifest[field];
    requireCheck(
      bundled === undefined || bundled === false || (Array.isArray(bundled) && bundled.length === 0),
      "npm-bundled-dependencies",
    );
  }
  requireCheck(!dependencies.some(({ selector }) => selector === "unsupported"), "unsupported-npm-dependency-selector");
  const runtime = dependencies.filter(({ field }) => field !== "devDependencies");
  if (runtime.length > 0) record.findings.push("npm-transitive-dependencies-review-required");
  if (runtime.some(({ selector }) => selector !== "exact")) record.findings.push("npm-dependency-ranges-review-required");
  return runtime;
}

async function inspectNpm(fetcher, source, requestedVersion, record, now) {
  const name = source.packageName ?? source.name;
  requireCheck(namePattern.test(name), "invalid-npm-identity");
  const metadata = await getJson(fetcher, `${npm}/${encodeURIComponent(name)}`);
  requireCheck(metadata.name === name, "npm-identity-mismatch");
  const version = requestedVersion ?? metadata["dist-tags"]?.latest;
  requireCheck(typeof version === "string" && stableVersion.test(version), "npm-version-unverified");
  const entry = metadata.versions?.[version];
  requireCheck(
    entry?.name === name &&
      entry.version === version &&
      !entry.deprecated &&
      matchesRepository(entry.repository?.url ?? entry.repository, source.repository),
    "npm-provenance-unverified",
  );
  checkFreshness(metadata.time?.[version], now);
  const repo = await getJson(fetcher, `${github}/repos/${source.repository}`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  requireCheck(
    repo.full_name === source.repository &&
      repo.html_url === `https://github.com/${source.repository}` &&
      repo.private === false &&
      repo.archived === false &&
      repo.disabled === false,
    "github-repository-unverified",
  );
  checkFreshness(repo.pushed_at, now);
  const { integrity, tarball } = entry.dist ?? {};
  requireCheck(
    typeof integrity === "string" && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) && typeof tarball === "string",
    "npm-integrity-unverified",
  );
  const basename = name.split("/").at(-1);
  requireCheck(tarball === `${npm}/${name}/-/${basename}-${version}.tgz`, "npm-tarball-origin-unverified");
  const bytes = await responseBytes(fetcher, tarball, {}, 16 * 1024 * 1024);
  requireCheck(`sha512-${createHash("sha512").update(bytes).digest("base64")}` === integrity, "npm-integrity-mismatch");
  const manifest = archiveManifest(bytes);
  requireCheck(
    manifest.name === name &&
      manifest.version === version &&
      (manifest.repository === source.repository || matchesRepository(manifest.repository?.url ?? manifest.repository, source.repository)),
    "npm-manifest-identity-mismatch",
  );
  requireCheck(source.kind !== "mcp" || manifest.mcpName === source.name, "npm-mcp-name-mismatch");
  record.evidence.npm = {
    name,
    version,
    integrity,
    publishedAt: new Date(metadata.time[version]).toISOString(),
    repositoryPushedAt: new Date(repo.pushed_at).toISOString(),
  };
  const dependencies = inspectManifest(manifest, record);
  const exactPackages = new Map([[`${name}@${version}`, { name, version }]]);
  for (const item of dependencies) {
    if (item.selector === "exact") exactPackages.set(`${item.name}@${item.version}`, { name: item.name, version: item.version });
  }
  requireCheck(exactPackages.size <= 12, "too-many-exact-advisory-queries");
  record.evidence.advisories = [];
  for (const pkg of exactPackages.values()) {
    const ids = await advisories(fetcher, pkg.name, pkg.version);
    record.evidence.advisories.push({ ...pkg, ids });
    if (ids.length > 0 && !record.findings.includes("known-vulnerability")) record.findings.push("known-vulnerability");
  }
  requireCheck(!record.findings.includes("known-vulnerability"), "known-vulnerability");
  requireCheck(!record.findings.includes("npm-lifecycle-scripts"), "npm-lifecycle-scripts");
}

async function discoverNpmSources(fetcher) {
  const { prefix, repository, pageSize, maxCandidates } = npmSearch;
  const search = new globalThis.URLSearchParams({ text: prefix, size: String(pageSize) });
  const results = await getJson(fetcher, `${npm}/-/v1/search?${search}`);
  requireCheck(Array.isArray(results.objects) && results.objects.length <= pageSize, "npm-search-unverified");
  const matches = new Map();
  for (const hit of results.objects) {
    const pkg = hit?.package;
    requireCheck(typeof pkg?.name === "string", "npm-search-unverified");
    if (
      namePattern.test(pkg.name) &&
      pkg.name.startsWith(prefix) &&
      pkg.name.length > prefix.length &&
      matchesRepository(pkg.links?.repository, repository)
    ) {
      matches.set(pkg.name, { kind: "npm", name: pkg.name, repository });
    }
  }
  return [...matches.values()].slice(0, maxCandidates);
}

function failureCode(error) {
  return error instanceof CheckFailure ? error.message : "source-response-unverified";
}

export async function discoverCatalog({ fetcher = globalThis.fetch, now = Date.now(), model } = {}) {
  const sourceErrors = [];
  let discovered = [];
  try {
    discovered = await discoverNpmSources(fetcher);
  } catch (error) {
    sourceErrors.push({ source: "npm-search", finding: failureCode(error) });
  }
  const unique = new Map([...discovered, ...sources].map((source) => [`${source.kind}:${source.name}`, source]));
  const candidates = [];
  for (const source of unique.values()) {
    const record = {
      id: `${source.kind}:${source.name}`,
      kind: source.kind,
      name: source.name,
      status: "quarantined",
      findings: ["human-review-required", "runtime-permissions-unverified", "build-provenance-unverified"],
      evidence: { authorizedRepository: source.repository },
    };
    try {
      const version = source.kind === "mcp" ? await mcpPackage(fetcher, source, record) : undefined;
      await inspectNpm(fetcher, source, version, record, now);
    } catch (error) {
      record.status = "blocked";
      const code = failureCode(error);
      if (!record.findings.includes(code)) record.findings.push(code);
    }
    if (model && record.status === "quarantined") await classify(fetcher, model, record);
    candidates.push(record);
  }
  return { schemaVersion: 1, generatedAt: new Date(now).toISOString(), sourceErrors, candidates };
}

async function classify(fetcher, model, record) {
  try {
    requireCheck(/^[A-Za-z0-9._:-]{1,100}$/.test(model), "invalid-model-name");
    const input = {
      kind: record.kind,
      name: record.name,
      repository: record.evidence.authorizedRepository,
      version: record.evidence.npm.version,
    };
    const result = await getJson(fetcher, "http://127.0.0.1:11434/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        format: "json",
        messages: [
          {
            role: "system",
            content: `Label the public package metadata in one JSON object with a single label key. Allowed labels: ${labels.join(", ")}.`,
          },
          { role: "user", content: JSON.stringify(input) },
        ],
      }),
    });
    const answer = JSON.parse(result.message?.content);
    requireCheck(isRecord(answer) && Object.keys(answer).length === 1 && labels.includes(answer.label), "invalid-model-label");
    record.classification = { label: answer.label, status: "pending-review" };
  } catch {
    record.findings.push("optional-classification-unavailable");
  }
}

async function main() {
  const [output = ".artifacts/catalog-quarantine.json", ...extra] = process.argv.slice(2);
  if (extra.length || !output.endsWith(".json")) {
    console.error("Usage: node scripts/catalog-discovery.mjs [output.json]");
    process.exitCode = 2;
    return;
  }
  const report = await discoverCatalog({ model: process.env.CATALOG_DISCOVERY_MODEL });
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Catalog quarantine written to ${output}`);
  if (report.sourceErrors.length || report.candidates.some(({ status }) => status === "blocked")) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
