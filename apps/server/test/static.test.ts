import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import Fastify from "fastify";
import { serveFile } from "../src/app.js";

const source = `export const loaded = true;\n${"// mobile bundle\n".repeat(200)}`;

function createApp(root: string) {
  const app = Fastify();
  app.get("/*", async (request, reply) => serveFile(request, reply, root, true));
  return app;
}

test("compresses static assets with Brotli or gzip", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "codex-remote-static-"));
  writeFileSync(path.join(root, "app.js"), source);
  const app = createApp(root);
  try {
    const brotli = await app.inject({
      url: "/app.js",
      headers: { "accept-encoding": "gzip, br" },
    });
    assert.equal(brotli.statusCode, 200);
    assert.equal(brotli.headers["content-encoding"], "br");
    assert.equal(brotli.headers.vary, "Accept-Encoding");
    assert.equal(brotliDecompressSync(brotli.rawPayload).toString(), source);

    const gzip = await app.inject({
      url: "/app.js",
      headers: { "accept-encoding": "gzip" },
    });
    assert.equal(gzip.headers["content-encoding"], "gzip");
    assert.equal(gunzipSync(gzip.rawPayload).toString(), source);

    const identity = await app.inject({ url: "/app.js" });
    assert.equal(identity.headers["content-encoding"], undefined);
    assert.equal(identity.body, source);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
