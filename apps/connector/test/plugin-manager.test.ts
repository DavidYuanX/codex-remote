import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PluginManager, type PluginPackageIndex } from "../src/plugins/manager.js";
import type { SessionManager } from "../src/session-manager.js";

const PLUGIN_ID = "example.workspace-tool";
const PLUGIN_SOURCE = `export function createPlugin(context) {
  return {
    manifest: {
      id: "example.workspace-tool",
      name: "Workspace Tool",
      version: "0.2.0",
      description: "test",
      actions: [{ id: "status", name: "状态", description: "状态", kind: "read" }],
      minConnectorVersion: "0.4.0",
      requirements: { workspaceFiles: ["workspace-tool/package.json"] }
    },
    isAvailable() { return true; },
    async invoke(action) { return { action, workspaceRoot: context.workspaceRoot }; }
  };
}
`;

function catalog(): PluginPackageIndex {
  return {
    schemaVersion: 1,
    plugins: [
      {
        id: PLUGIN_ID,
        name: "Workspace Tool",
        version: "0.2.0",
        description: "test",
        actions: [{ id: "status", name: "状态", description: "状态", kind: "read" }],
        minConnectorVersion: "0.4.0",
        requirements: {
          workspaceFiles: [
            "workspace-tool/package.json",
          ],
        },
        entry: "index.js",
        files: [
          {
            path: "index.js",
            url: "https://plugins.local/index.js",
            sha256: createHash("sha256").update(PLUGIN_SOURCE).digest("hex"),
          },
        ],
      },
    ],
  };
}

function manager(root: string): PluginManager {
  return new PluginManager(
    {
      sessionManager: {} as SessionManager,
      allowedRoots: [root],
      workspaceRoot: root,
    },
    {
      connectorVersion: "0.4.0",
      stateFile: path.join(root, "state", "plugins.json"),
      packagesRoot: path.join(root, "state", "plugin-packages"),
      catalogLoader: async () => catalog(),
      fileLoader: async () => new Uint8Array(Buffer.from(PLUGIN_SOURCE)),
    },
  );
}

test("plugin manager installs and invokes an independent plugin package", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-plugin-manager-"));
  try {
    await mkdir(path.join(root, "workspace-tool"), { recursive: true });
    await writeFile(path.join(root, "workspace-tool", "package.json"), "{}");

    const plugins = manager(root);
    const initial = (await plugins.list()).find((plugin) => plugin.id === PLUGIN_ID);
    assert.equal(initial?.available, true);
    assert.equal(initial?.installed, false);

    const installed = await plugins.install(PLUGIN_ID);
    assert.equal(installed.installed, true);
    assert.equal(installed.installedVersion, "0.2.0");

    const status = await plugins.invoke(
      PLUGIN_ID,
      "status",
      {},
      { userId: "u1", displayName: "Yuanhang" },
    );
    assert.deepEqual(status, { action: "status", workspaceRoot: root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("plugin manager keeps incompatible plugins unavailable", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-plugin-manager-unavailable-"));
  try {
    const plugins = new PluginManager(
      { sessionManager: {} as SessionManager, allowedRoots: [root], workspaceRoot: root },
      {
        connectorVersion: "0.3.0",
        stateFile: path.join(root, "state", "plugins.json"),
        packagesRoot: path.join(root, "state", "plugin-packages"),
        catalogLoader: async () => catalog(),
        fileLoader: async () => new Uint8Array(Buffer.from(PLUGIN_SOURCE)),
      },
    );
    const entry = (await plugins.list()).find((plugin) => plugin.id === PLUGIN_ID);
    assert.equal(entry?.available, false);
    assert.equal(entry?.compatible, false);
    await assert.rejects(
      () => plugins.install(PLUGIN_ID),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "BAD_REQUEST",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
