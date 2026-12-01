import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginManager, type PluginPackageIndex } from "../src/plugins/manager.js";
import type { SessionManager } from "../src/session-manager.js";

const PLUGIN_ID = "test.lifecycle";
const SOURCE = `import { appendFileSync } from "node:fs";
import { join } from "node:path";
export function createPlugin(context) {
  return {
    manifest: {
      id: "test.lifecycle",
      name: "Lifecycle",
      version: "1.0.0",
      description: "test",
      actions: [{ id: "status", name: "Status", description: "Status", kind: "read" }]
    },
    isAvailable() { return true; },
    async start() { appendFileSync(join(context.workspaceRoot, "lifecycle.log"), "start\\n"); },
    async stop() { appendFileSync(join(context.workspaceRoot, "lifecycle.log"), "stop\\n"); },
    async invoke() { return { ok: true }; }
  };
}
`;

function catalog(): PluginPackageIndex {
  return {
    schemaVersion: 1,
    plugins: [{
      id: PLUGIN_ID,
      name: "Lifecycle",
      version: "1.0.0",
      description: "test",
      actions: [{ id: "status", name: "Status", description: "Status", kind: "read" }],
      entry: "index.js",
      files: [{
        path: "index.js",
        url: "https://plugins.local/lifecycle.js",
        sha256: createHash("sha256").update(SOURCE).digest("hex"),
      }],
    }],
  };
}

test("plugin lifecycle starts after install and stops before uninstall", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-plugin-lifecycle-"));
  try {
    const plugins = new PluginManager(
      { sessionManager: {} as SessionManager, allowedRoots: [root], workspaceRoot: root },
      {
        connectorVersion: "0.4.11",
        stateFile: path.join(root, "state", "plugins.json"),
        packagesRoot: path.join(root, "state", "plugin-packages"),
        catalogLoader: async () => catalog(),
        fileLoader: async () => new Uint8Array(Buffer.from(SOURCE)),
      },
    );

    await plugins.install(PLUGIN_ID);
    await plugins.startAll();
    await plugins.uninstall(PLUGIN_ID);
    const lifecycle = await readFile(path.join(root, "lifecycle.log"), "utf8");
    assert.deepEqual(lifecycle.trim().split("\n"), ["start", "stop"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
