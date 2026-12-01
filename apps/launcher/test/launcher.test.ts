import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isActiveUpdateStatus,
  isTerminalUpdateStatus,
  readCurrentPointer,
  readUpdateState,
  selectReleaseArtifact,
  writeCurrentPointer,
  writeUpdateState,
} from "../src/index.js";

test("persists current pointer and update state atomically", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-launcher-state-"));
  try {
    writeCurrentPointer(root, {
      version: "1.2.3",
      releasePath: "releases/1.2.3",
      updatedAt: 123,
    });
    assert.deepEqual(readCurrentPointer(root), {
      version: "1.2.3",
      releasePath: "releases/1.2.3",
      updatedAt: 123,
    });

    writeUpdateState(root, {
      attemptId: "attempt-1",
      status: "waiting-health",
      fromVersion: "1.2.2",
      toVersion: "1.2.3",
      startedAt: 100,
      updatedAt: 200,
    });
    assert.equal(readUpdateState(root)?.status, "waiting-health");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("selects only the exact platform and architecture artifact", () => {
  const manifest = {
    releaseVersion: "1.2.3",
    connectors: [
      { version: "1.2.3", platform: "linux", arch: "x64", url: "connector-linux", sha256: "a" },
      { version: "1.2.3", platform: "darwin", arch: "arm64", url: "connector-mac", sha256: "b" },
    ],
    relays: [
      { version: "1.2.3", platform: "linux", arch: "x64", url: "relay-linux", sha256: "c" },
      { version: "1.2.3", platform: "darwin", arch: "arm64", url: "relay-mac", sha256: "d" },
    ],
  };
  assert.equal(selectReleaseArtifact(manifest, "connector", "darwin", "arm64").url, "connector-mac");
  assert.equal(selectReleaseArtifact(manifest, "relay", "linux", "x64").url, "relay-linux");
  assert.throws(() => selectReleaseArtifact(manifest, "connector", "win32", "x64"));
});

test("classifies active and terminal update states", () => {
  assert.equal(isActiveUpdateStatus("preflight"), true);
  assert.equal(isActiveUpdateStatus("healthy"), false);
  assert.equal(isTerminalUpdateStatus("failed"), true);
  assert.equal(isTerminalUpdateStatus("activating"), false);
});
