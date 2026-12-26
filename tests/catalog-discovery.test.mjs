import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { discoverCatalog } from "../scripts/catalog-discovery.mjs";

const now = Date.parse("2026-10-10T00:00:00Z");
const publishedAt = "2026-09-10T00:00:00Z";
const { Response } = globalThis;
const searchUrl = "https://registry.npmjs.org/-/v1/search?text=%40modelcontextprotocol%2Fserver-&size=20";

function makeArchive(manifest) {
  const payload = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write("package/package.json");
  header.write(payload.length.toString(8).padStart(11, "0"), 124);
  header.fill(32, 148, 156);
  header[156] = 48;
  header.write(
    header
      .reduce((sum, byte) => sum + byte, 0)
      .toString(8)
      .padStart(6, "0"),
    148,
  );
  return gzipSync(Buffer.concat([header, payload, Buffer.alloc(1536 - payload.length)]));
}

function fixture(options = {}) {
  const requests = [];
  const mcpName = "io.github.microsoft/playwright-mcp";
  const packages = [
    { name: "prettier", repository: "prettier/prettier", version: "3.1.0", ...options.npm },
    { name: "@playwright/mcp", repository: "microsoft/playwright-mcp", version: "0.1.0", mcpName },
    ...(options.extraPackages ?? []),
  ];
  const npm = "https://registry.npmjs.org";
  const routes = new Map();
  routes.set(searchUrl, options.search ?? { objects: [] });
  for (const { repository, ...pkg } of packages) {
    const repoUrl = `https://github.com/${repository}`;
    const manifest = { ...pkg, repository: { url: repoUrl } };
    const archive = makeArchive(pkg.name === "prettier" ? { ...manifest, repository } : manifest);
    const tarball = `${npm}/${pkg.name}/-/${pkg.name.split("/").at(-1)}-${pkg.version}.tgz`;
    routes.set(`${npm}/${encodeURIComponent(pkg.name)}`, {
      name: pkg.name,
      "dist-tags": { latest: pkg.version },
      versions: {
        [pkg.version]: {
          ...manifest,
          dist: {
            tarball: options.foreignTarball ?? tarball,
            integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
          },
        },
      },
      time: { [pkg.version]: options.publishedAt ?? publishedAt },
    });
    routes.set(tarball, options.tamper ? Buffer.from("tampered") : archive);
    routes.set(`https://api.github.com/repos/${repository}`, {
      full_name: repository,
      html_url: repoUrl,
      private: false,
      archived: false,
      disabled: false,
      pushed_at: publishedAt,
    });
  }
  routes.set(`https://registry.modelcontextprotocol.io/v0.1/servers/${encodeURIComponent(mcpName)}/versions/latest`, {
    server: {
      name: mcpName,
      version: "1.2.0",
      repository: { url: "https://github.com/microsoft/playwright-mcp" },
      packages: [{ registryType: "npm", identifier: "@playwright/mcp", version: "0.1.0", transport: { type: "stdio" } }],
      ...(options.remote ? { remotes: [{ url: "https://untrusted.example" }] } : {}),
    },
    _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
  });
  routes.set("https://api.osv.dev/v1/query", options.osv ?? {});
  routes.set("http://127.0.0.1:11434/api/chat", {
    message: { content: JSON.stringify(options.modelAnswer ?? { label: "developer-tool" }) },
  });
  return {
    requests,
    async fetcher(url, init) {
      requests.push({ url, init });
      assert.equal(init.redirect, "error");
      assert.ok(routes.has(url), `unexpected URL ${url}`);
      const data = routes.get(url);
      return Buffer.isBuffer(data) ? new Response(data) : Response.json(data);
    },
  };
}

test("matches pinned identities and exact versions without promoting them", async () => {
  const { fetcher, requests } = fixture({
    npm: { dependencies: { "exact-dep": "1.0.0", "range-dep": "^2.0.0" } },
  });
  const {
    schemaVersion,
    candidates: [npm, mcp],
  } = await discoverCatalog({ fetcher, now });
  assert.equal(schemaVersion, 1);
  assert.equal(npm.status, "quarantined");
  assert.equal(npm.evidence.npm.version, "3.1.0");
  assert.ok(npm.findings.includes("npm-transitive-dependencies-review-required"));
  assert.ok(npm.findings.includes("npm-dependency-ranges-review-required"));
  assert.deepEqual(
    npm.evidence.advisories.map(({ name }) => name),
    ["prettier", "exact-dep"],
  );
  assert.equal(mcp.status, "quarantined");
  assert.equal(mcp.evidence.mcp.packageVersion, "0.1.0");
  assert.equal(mcp.evidence.mcp.version, "1.2.0");
  assert.ok(mcp.findings.includes("mcp-runtime-permissions-review-required"));
  assert.equal(requests.filter(({ url }) => url.includes("127.0.0.1")).length, 0);
});

test("discovers new names under the authorized npm prefix and GitHub repository", async () => {
  const repository = "modelcontextprotocol/servers";
  const name = "@modelcontextprotocol/server-new";
  const otherName = "@modelcontextprotocol/server-wrong-owner";
  const hit = (name, repository) => ({ package: { name, links: { repository: `git+https://github.com/${repository}.git` } } });
  const { fetcher, requests } = fixture({
    extraPackages: [{ name, repository, version: "1.3.0" }],
    search: {
      objects: [hit(name, repository), hit(name, repository), hit(otherName, "untrusted/servers"), hit("@other/server", repository)],
    },
  });
  const report = await discoverCatalog({ fetcher, now });
  assert.deepEqual(report.sourceErrors, []);
  assert.equal(report.candidates.length, 3);
  assert.equal(report.candidates.find((candidate) => candidate.name === name).status, "quarantined");
  assert.ok(!requests.some(({ url }) => url.includes("wrong-owner") || url.includes("untrusted") || url.includes("%40other")));
});

test("a malformed search is reported while explicit candidates are checked", async () => {
  const { fetcher } = fixture({ search: { objects: [{}] } });
  const report = await discoverCatalog({ fetcher, now });
  assert.deepEqual(report.sourceErrors, [{ source: "npm-search", finding: "npm-search-unverified" }]);
  assert.equal(report.candidates.length, 2);
});

for (const [options, finding] of [
  [{ tamper: true }, "npm-integrity-mismatch"],
  [{ foreignTarball: "https://untrusted.example/pkg.tgz" }, "npm-tarball-origin-unverified"],
  [{ publishedAt: "2020-10-10T00:00:00Z" }, "maintenance-review-required"],
  [{ npm: { scripts: { preinstall: "untrusted command" } } }, "npm-lifecycle-scripts"],
  [{ npm: { dependencies: { thing: "git+https://untrusted.example/thing" } } }, "unsupported-npm-dependency-selector"],
  [{ osv: { vulns: [{ id: "GHSA-a-b-c" }] } }, "known-vulnerability"],
  [{ osv: { next_page_token: "cursor" } }, "osv-response-incomplete"],
]) {
  test(`blocks ${finding}`, async () => {
    const { fetcher, requests } = fixture(options);
    const {
      candidates: [npm],
    } = await discoverCatalog({ fetcher, now });
    assert.equal(npm.status, "blocked");
    assert.ok(npm.findings.includes(finding));
    assert.ok(!JSON.stringify(npm).includes("untrusted"));
    assert.ok(!requests.some(({ url }) => url.includes("untrusted")));
  });
}

test("blocks a remote MCP endpoint without contacting it", async () => {
  const { fetcher, requests } = fixture({ remote: true });
  const {
    candidates: [, mcp],
  } = await discoverCatalog({ fetcher, now });
  assert.equal(mcp.status, "blocked");
  assert.ok(mcp.findings.includes("unsupported-mcp-distribution"));
  assert.ok(!requests.some(({ url }) => url.includes("untrusted")));
});

test("sends only public identity metadata and accepts only a pending label", async () => {
  const { fetcher, requests } = fixture();
  const {
    candidates: [npm],
  } = await discoverCatalog({ fetcher, now, model: "local-model:latest" });
  assert.equal(npm.status, "quarantined");
  assert.deepEqual(npm.classification, { label: "developer-tool", status: "pending-review" });
  const { init } = requests.find(({ url }) => url.includes("127.0.0.1"));
  const [{ content }] = JSON.parse(init.body).messages.filter(({ role }) => role === "user");
  assert.deepEqual(JSON.parse(content), {
    kind: "npm",
    name: "prettier",
    repository: "prettier/prettier",
    version: "3.1.0",
  });
});

test("ignores model output containing additional instructions", async () => {
  const { fetcher } = fixture({ modelAnswer: { label: "developer-tool", install: true } });
  const {
    candidates: [npm],
  } = await discoverCatalog({ fetcher, now, model: "local-model" });
  assert.equal(npm.status, "quarantined");
  assert.equal(npm.classification, undefined);
  assert.ok(npm.findings.includes("optional-classification-unavailable"));
});

test("blocks failed upstream requests and preserves other candidates", async () => {
  const { fetcher } = fixture();
  const report = await discoverCatalog({
    now,
    fetcher(url, init) {
      return url === "https://registry.npmjs.org/prettier" ? new Response(null, { status: 503 }) : fetcher(url, init);
    },
  });
  assert.equal(report.candidates[0].status, "blocked");
  assert.ok(report.candidates[0].findings.includes("source-unavailable"));
  assert.equal(report.candidates[1].status, "quarantined");
});
