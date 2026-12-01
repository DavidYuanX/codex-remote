import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ServerConfig } from "../src/config.js";
import { ReleaseService } from "../src/release-service.js";
import { Store } from "../src/store.js";

function setup(control: boolean) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-release-service-"));
  const releasesDir = path.join(dir, "releases");
  const dataDir = path.join(dir, "data");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const manifest = {
    schemaVersion: 1,
    releaseVersion: "9.9.9",
    generatedAt: new Date(0).toISOString(),
    connectors: [
      { version: "9.9.9", platform: "linux", arch: "x64", url: "releases/c-linux", sha256: "c" },
    ],
    relays: [
      {
        version: "9.9.9",
        platform: process.platform,
        arch: process.arch,
        url: "releases/r-test",
        sha256: "r",
      },
    ],
    plugins: [],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const signature = sign(null, manifestBytes, privateKey);
  mkdirSync(releasesDir, { recursive: true });
  writeFileSync(path.join(releasesDir, "index.json"), manifestBytes);
  writeFileSync(path.join(releasesDir, "index.json.sig"), `${signature.toString("base64")}\n`);
  writeFileSync(path.join(releasesDir, "public-key.pem"), publicKey.export({ type: "spki", format: "pem" }));
  const store = new Store(dataDir, 7);
  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 8787,
    dataDir,
    webDist: path.join(dir, "web"),
    releasesDir,
    adminUsername: "admin",
    adminPassword: "",
    cookieSecure: false,
    trustProxy: "127.0.0.1",
    allowedOrigins: [],
    retentionDays: 7,
    version: "9.9.8",
    releaseControlEnabled: control,
  };
  return {
    dir,
    manifestBytes,
    signature,
    config,
    store,
    service: new ReleaseService(config, store),
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("control node approves only the locally signed release", () => {
  const ctx = setup(true);
  try {
    const status = ctx.service.status();
    assert.equal(status.mode, "control");
    assert.equal(status.releaseVersion, "9.9.9");
    const approval = ctx.service.approve({ version: "9.9.9", channel: "stable" }, "usr_admin");
    assert.equal(approval.version, "9.9.9");
    assert.equal(ctx.service.publicApproved("stable").approved, true);
    assert.equal(ctx.service.publicApproved("beta").approved, false);
    assert.throws(() => ctx.service.approve({ version: "9.9.8", channel: "stable" }, "usr_admin"));
  } finally {
    ctx.cleanup();
  }
});

test("downstream Relay manually queries and verifies the upstream manifest", async () => {
  const ctx = setup(false);
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://localhost");
    if (url.pathname === "/api/release/approved") {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        approved: true,
        version: "9.9.9",
        channel: "stable",
        approvedAt: 123,
        manifestUrl: "/releases/index.json",
        signatureUrl: "/releases/index.json.sig",
      }));
      return;
    }
    if (url.pathname === "/releases/index.json") {
      response.end(ctx.manifestBytes);
      return;
    }
    if (url.pathname === "/releases/index.json.sig") {
      response.end(`${ctx.signature.toString("base64")}\n`);
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not start");
    const source = ctx.service.setSource({ sourceUrl: `127.0.0.1:${address.port}`, channel: "stable" });
    assert.equal(source.sourceUrl, `http://127.0.0.1:${address.port}`);
    const result = await ctx.service.querySource("usr_admin");
    assert.equal(result.availableVersion, "9.9.9");
    assert.equal(result.signatureValid, true);
    assert.equal(result.relayArtifact?.version, "9.9.9");
    const previousRoot = process.env.CODEX_REMOTE_HOME;
    process.env.CODEX_REMOTE_HOME = path.join(ctx.dir, "connector-install");
    try {
      await assert.rejects(
        ctx.service.upgradeFromSource("usr_admin"),
        /Stable Relay launcher is not installed/,
      );
    } finally {
      if (previousRoot === undefined) delete process.env.CODEX_REMOTE_HOME;
      else process.env.CODEX_REMOTE_HOME = previousRoot;
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.cleanup();
  }
});
