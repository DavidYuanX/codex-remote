import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import type { SessionSummary } from "@codex-remote/protocol";
import { Store } from "../src/store.js";
import { hashPassword, hashToken } from "../src/auth.js";

function withStore(run: (store: Store, dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-remote-store-"));
  const store = new Store(dir, 7);
  try {
    run(store, dir);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function session(threadId: string): SessionSummary {
  return {
    deviceId: "dev_test",
    threadId,
    name: "Test thread",
    preview: "hello",
    cwd: "/tmp",
    createdAt: 1,
    updatedAt: 2,
    status: { type: "idle" },
    model: "test-model",
    modelProvider: "test",
    source: null,
  };
}

test("admin password is hashed and verified", () => {
  withStore((store) => {
    const admin = store.ensureAdmin("admin", "correct horse battery staple");
    assert.equal(admin.role, "admin");
    assert.equal(store.verifyUser("admin", "correct horse battery staple")?.id, admin.id);
    assert.equal(store.verifyUser("admin", "wrong"), null);
    assert.doesNotThrow(() => store.ensureAdmin("admin", ""), "existing admin should be kept");
    assert.equal(store.verifyUser("admin", "correct horse battery staple")?.id, admin.id);
  });
});

test("upgrades the original single-admin database and assigns devices to admin", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-remote-legacy-"));
  try {
    const legacy = new DatabaseSync(path.join(dir, "codex-remote.sqlite"));
    legacy.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE pairing_codes (
        code_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE threads (
        device_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, thread_id)
      );
      CREATE TABLE session_archives (
        device_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, thread_id)
      );
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        device_id TEXT NOT NULL,
        thread_id TEXT,
        event_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE (device_id, event_id)
      );
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    legacy
      .prepare("INSERT INTO settings (key, value) VALUES ('admin_password_hash', ?)")
      .run(hashPassword("legacy-password"));
    legacy
      .prepare("INSERT INTO devices (id, name, token_hash, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, NULL, NULL)")
      .run("dev_legacy", "Legacy device", hashToken("legacy-token"), Date.now());
    legacy.close();

    const store = new Store(dir, 7);
    try {
      const admin = store.ensureAdmin("admin", "");
      assert.equal(store.verifyUser("admin", "legacy-password")?.id, admin.id);
      assert.equal(store.listDevices()[0]?.ownerUserId, admin.id);
    } finally {
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pairing codes are one-time and create revocable devices", () => {
  withStore((store) => {
    const admin = store.ensureAdmin("admin", "password123");
    store.createPairingCode("ABCDEFGH", admin.id);
    const first = store.claimPairingCode("ABCDEFGH", "Workstation");
    assert.ok(first);
    assert.equal(store.getDeviceByToken(first.token)?.name, "Workstation");
    assert.equal(store.getDeviceByToken(first.token)?.ownerUserId, admin.id);
    assert.equal(store.renameDevice(first.deviceId, "Renamed workstation", admin.id), true);
    assert.equal(store.getDeviceByToken(first.token)?.name, "Renamed workstation");
    assert.equal(store.renameDevice("dev_missing", "Missing", admin.id), false);
    assert.equal(store.renameDevice(first.deviceId, "   ", admin.id), false);
    assert.equal(store.claimPairingCode("ABCDEFGH", "Second"), null);
    assert.equal(store.revokeDevice(first.deviceId, admin.id), true);
    assert.equal(store.getDeviceByToken(first.token), null);
  });
});

test("users only see owned devices, sessions, and explicit shares", () => {
  withStore((store) => {
    const admin = store.ensureAdmin("admin", "password123");
    const alice = store.createUser({
      username: "alice",
      displayName: "Alice",
      password: "password123",
      actorUserId: admin.id,
    });
    const bob = store.createUser({
      username: "bob",
      displayName: "Bob",
      password: "password123",
      actorUserId: admin.id,
    });

    store.createPairingCode("ALICECODE", alice.id);
    const aliceDevice = store.claimPairingCode("ALICECODE", "Alice laptop")!;
    store.createPairingCode("BOBCODE1", bob.id);
    const bobDevice = store.claimPairingCode("BOBCODE1", "Bob laptop")!;

    store.replaceSessionsForDevice(aliceDevice.deviceId, [session("thr_alice")]);
    store.replaceSessionsForDevice(bobDevice.deviceId, [session("thr_bob")]);

    assert.deepEqual(
      store.listDevicesForUser(alice.id, false).map((entry) => entry.id),
      [aliceDevice.deviceId],
    );
    assert.deepEqual(
      store.listSessionsForUser(alice.id, false).map((entry) => entry.threadId),
      ["thr_alice"],
    );
    assert.deepEqual(
      store.listSessionsForUser(bob.id, false).map((entry) => entry.threadId),
      ["thr_bob"],
    );
    assert.equal(
      store.canAccessSession(alice.id, bobDevice.deviceId, "thr_bob", "view", false),
      false,
    );

    store.shareSession({
      deviceId: aliceDevice.deviceId,
      threadId: "thr_alice",
      userId: bob.id,
      permission: "view",
      actorUserId: alice.id,
    });
    assert.equal(
      store.canAccessSession(bob.id, aliceDevice.deviceId, "thr_alice", "view", false),
      true,
    );
    assert.equal(
      store.canAccessSession(bob.id, aliceDevice.deviceId, "thr_alice", "control", false),
      false,
    );
    assert.deepEqual(
      store.listSessionsForUser(bob.id, false).map((entry) => [entry.threadId, entry.permission]),
      [
        ["thr_alice", "view"],
        ["thr_bob", "control"],
      ],
    );

    store.shareDevice({
      deviceId: aliceDevice.deviceId,
      userId: bob.id,
      permission: "control",
      actorUserId: alice.id,
    });
    assert.equal(
      store.canAccessSession(bob.id, aliceDevice.deviceId, "thr_alice", "control", false),
      true,
    );
  });
});

test("sessions and events are persisted with stable sequence numbers", () => {
  withStore((store) => {
    store.replaceSessionsForDevice("dev_test", [session("thr_1"), session("thr_2")]);
    assert.equal(store.listSessions().length, 2);
    store.replaceSessionsForDevice("dev_test", [session("thr_2")]);
    assert.deepEqual(
      store.listSessions().map((entry) => entry.threadId),
      ["thr_1", "thr_2"],
    );
    store.replaceSessionsForDevice("dev_test", []);
    assert.deepEqual(
      store.listSessions().map((entry) => entry.threadId),
      ["thr_1", "thr_2"],
    );

    const event = {
      eventId: "evt_1",
      threadId: "thr_2",
      kind: "codex.notification",
      at: Date.now(),
      payload: { method: "turn/completed", params: {} },
    };
    const stored = store.addEvent("dev_test", event);
    assert.ok(stored.seq > 0);
    const duplicate = store.addEvent("dev_test", event);
    assert.equal(duplicate.seq, stored.seq);
    assert.equal(store.listEvents("dev_test", "thr_2", 0, 20).length, 1);

    const next = store.addEvent("dev_other", {
      ...event,
      eventId: "evt_2",
      threadId: "thr_3",
    });
    assert.equal(store.latestEventSeq(), next.seq);
    const replay = store.listEventsSince(stored.seq, 20);
    assert.deepEqual(replay.map((entry) => entry.seq), [next.seq]);
    assert.equal(replay[0].deviceId, "dev_other");
  });
});

test("connector refreshes retain sessions that are temporarily absent", () => {
  withStore((store) => {
    store.replaceSessionsForDevice("dev_test", [session("thr_1"), session("thr_2")]);

    const archived = store.setSessionArchived("dev_test", "thr_1", true);
    assert.equal(archived?.archived, true);
    assert.ok(archived?.archivedAt);

    store.replaceSessionsForDevice("dev_test", [session("thr_2")]);
    const retained = store.getSession("dev_test", "thr_1");
    assert.equal(retained?.archived, true);
    assert.ok(retained?.archivedAt);
    assert.deepEqual(
      store.listSessions().map((entry) => [entry.threadId, entry.archived]),
      [
        ["thr_2", false],
        ["thr_1", true],
      ],
    );

    const restored = store.setSessionArchived("dev_test", "thr_1", false);
    assert.equal(restored?.archived, false);
    assert.equal(restored?.archivedAt, null);

    store.replaceSessionsForDevice("dev_test", [session("thr_2")]);
    const retainedAfterRestore = store.getSession("dev_test", "thr_1");
    assert.equal(retainedAfterRestore?.archived, false);
    assert.deepEqual(
      store.listSessions().map((entry) => entry.threadId),
      ["thr_1", "thr_2"],
    );
  });
});
