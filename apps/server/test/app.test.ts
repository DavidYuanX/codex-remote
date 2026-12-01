import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { SessionSummary } from "@codex-remote/protocol";
import { buildApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";

function config(dataDir: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    dataDir,
    webDist: path.join(dataDir, "web"),
    adminUsername: "admin",
    adminPassword: "password123",
    cookieSecure: false,
    trustProxy: "127.0.0.1,::1",
    allowedOrigins: [],
    retentionDays: 7,
    version: "test",
  };
}

function session(deviceId: string, threadId: string): SessionSummary {
  return {
    deviceId,
    threadId,
    name: `Thread ${threadId}`,
    preview: `preview ${threadId}`,
    cwd: "/tmp/project",
    createdAt: 1,
    updatedAt: Date.now(),
    status: { type: "idle" },
    model: "test-model",
    modelProvider: "test",
    source: null,
  };
}

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const value = response.headers["set-cookie"];
  const raw = Array.isArray(value) ? String(value[0]) : String(value || "");
  return raw.split(";")[0];
}

test("HTTP APIs isolate users and expose only explicit shares", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-remote-app-"));
  const store = new Store(dir, 7);
  const admin = store.ensureAdmin("admin", "password123");
  const relay = new Relay(store);
  const app = buildApp(config(dir), store, relay);
  try {
    const adminLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "admin", password: "password123" },
    });
    assert.equal(adminLogin.statusCode, 200);
    const adminCookie = cookieFrom(adminLogin);

    const aliceResponse = await app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "alice",
        displayName: "Alice",
        password: "password123",
        role: "member",
      },
    });
    assert.equal(aliceResponse.statusCode, 201);
    const alice = aliceResponse.json().user as { id: string };

    const bobResponse = await app.inject({
      method: "POST",
      url: "/api/users",
      headers: { cookie: adminCookie },
      payload: {
        username: "bob",
        displayName: "Bob",
        password: "password123",
        role: "member",
      },
    });
    assert.equal(bobResponse.statusCode, 201);
    const bob = bobResponse.json().user as { id: string };

    const pairingResponse = await app.inject({
      method: "POST",
      url: "/api/pairing",
      headers: { cookie: adminCookie },
      payload: { userId: alice.id },
    });
    assert.equal(pairingResponse.statusCode, 200);
    const pairing = pairingResponse.json() as { code: string };
    const claim = await app.inject({
      method: "POST",
      url: "/api/pairing/claim",
      payload: { code: pairing.code, name: "Alice laptop" },
    });
    assert.equal(claim.statusCode, 200);
    const claimBody = claim.json() as { deviceId: string; userId: string };
    assert.equal(claimBody.userId, alice.id);
    store.replaceSessionsForDevice(claimBody.deviceId, [
      session(claimBody.deviceId, "thr_alice"),
    ]);

    const aliceLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "alice", password: "password123" },
    });
    const aliceCookie = cookieFrom(aliceLogin);
    const bobLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "bob", password: "password123" },
    });
    const bobCookie = cookieFrom(bobLogin);

    const aliceDevices = await app.inject({
      method: "GET",
      url: "/api/devices",
      headers: { cookie: aliceCookie },
    });
    assert.equal(aliceDevices.statusCode, 200);
    assert.equal(aliceDevices.json().devices.length, 1);

    const bobDevices = await app.inject({
      method: "GET",
      url: "/api/devices",
      headers: { cookie: bobCookie },
    });
    assert.deepEqual(bobDevices.json().devices, []);

    const ownerRename = await app.inject({
      method: "PATCH",
      url: `/api/devices/${encodeURIComponent(claimBody.deviceId)}`,
      headers: { cookie: aliceCookie },
      payload: { name: "Alice renamed laptop" },
    });
    assert.equal(ownerRename.statusCode, 200);
    const renamedDevices = await app.inject({
      method: "GET",
      url: "/api/devices",
      headers: { cookie: aliceCookie },
    });
    assert.equal(renamedDevices.json().devices[0].name, "Alice renamed laptop");

    const nonOwnerRename = await app.inject({
      method: "PATCH",
      url: `/api/devices/${encodeURIComponent(claimBody.deviceId)}`,
      headers: { cookie: bobCookie },
      payload: { name: "Bob renamed laptop" },
    });
    assert.equal(nonOwnerRename.statusCode, 403);

    const bobSessionsBefore = await app.inject({
      method: "GET",
      url: "/api/sessions",
      headers: { cookie: bobCookie },
    });
    assert.deepEqual(bobSessionsBefore.json().sessions, []);

    const bobEventsBefore = await app.inject({
      method: "GET",
      url: `/api/events?deviceId=${encodeURIComponent(claimBody.deviceId)}&threadId=thr_alice`,
      headers: { cookie: bobCookie },
    });
    assert.equal(bobEventsBefore.statusCode, 403);

    const share = await app.inject({
      method: "POST",
      url: `/api/sessions/${encodeURIComponent(claimBody.deviceId)}/thr_alice/shares`,
      headers: { cookie: aliceCookie },
      payload: { userId: bob.id, permission: "view" },
    });
    assert.equal(share.statusCode, 201);

    const bobSessionsAfter = await app.inject({
      method: "GET",
      url: "/api/sessions",
      headers: { cookie: bobCookie },
    });
    assert.equal(bobSessionsAfter.statusCode, 200);
    assert.equal(bobSessionsAfter.json().sessions.length, 1);
    assert.equal(bobSessionsAfter.json().sessions[0].permission, "view");

    const bobEventsAfter = await app.inject({
      method: "GET",
      url: `/api/events?deviceId=${encodeURIComponent(claimBody.deviceId)}&threadId=thr_alice`,
      headers: { cookie: bobCookie },
    });
    assert.equal(bobEventsAfter.statusCode, 200);

    const adminUsers = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: { cookie: adminCookie },
    });
    assert.equal(adminUsers.statusCode, 200);
    assert.equal(adminUsers.json().users.length, 3);
    assert.equal(admin.id, adminUsers.json().users[0].id);

    const bobUsers = await app.inject({
      method: "GET",
      url: "/api/users",
      headers: { cookie: bobCookie },
    });
    assert.equal(bobUsers.statusCode, 403);
  } finally {
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
