import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import type { SessionSummary } from "@codex-remote/protocol";
import { buildApp } from "../src/app.js";
import type { ServerConfig } from "../src/config.js";
import { Relay } from "../src/relay.js";
import { Store } from "../src/store.js";
import { installWebSocketServer } from "../src/ws.js";

function config(dataDir: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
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

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const value = response.headers["set-cookie"];
  const raw = Array.isArray(value) ? String(value[0]) : String(value || "");
  return raw.split(";")[0];
}

function waitOpen(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("websocket open timeout")), 5_000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

type MessageCollector = {
  wait: (predicate: (payload: Record<string, any>) => boolean) => Promise<Record<string, any>>;
  dispose: () => void;
};

function collectMessages(socket: WebSocket): MessageCollector {
  const messages: Record<string, any>[] = [];
  const waiters: Array<{
    predicate: (payload: Record<string, any>) => boolean;
    resolve: (payload: Record<string, any>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  const onMessage = (data: WebSocket.RawData) => {
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(data.toString()) as Record<string, any>;
    } catch {
      return;
    }
    messages.push(payload);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (!waiter.predicate(payload)) continue;
      waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
    }
  };
  socket.on("message", onMessage);
  return {
    wait(predicate) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error("websocket message timeout"));
          }, 5_000),
        };
        waiters.push(waiter);
      });
    },
    dispose() {
      socket.off("message", onMessage);
      for (const waiter of waiters) clearTimeout(waiter.timer);
      waiters.splice(0);
    },
  };
}

function session(deviceId: string): SessionSummary {
  return {
    deviceId,
    threadId: "thr_alice",
    name: "Alice thread",
    preview: "secret only alice can see",
    cwd: "/tmp/alice",
    createdAt: 1,
    updatedAt: Date.now(),
    status: { type: "idle" },
    model: "test-model",
    modelProvider: "test",
    source: null,
  };
}

test("WebSocket clients receive only authorized devices and session events", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codex-remote-ws-"));
  const store = new Store(dir, 7);
  const admin = store.ensureAdmin("admin", "password123");
  const relay = new Relay(store);
  const app = buildApp(config(dir), store, relay);
  const closeWs = installWebSocketServer(app.server, relay, store, config(dir));
  const sockets: WebSocket[] = [];
  try {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert.ok(address && typeof address === "object");
    const base = `127.0.0.1:${address.port}`;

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
    store.createPairingCode("WSALICE1", alice.id);
    const pairing = store.claimPairingCode("WSALICE1", "Alice laptop")!;
    const deviceId = pairing.deviceId;
    store.replaceSessionsForDevice(deviceId, [session(deviceId)]);

    const login = async (username: string) => {
      const response = await app.inject({
        method: "POST",
        url: "/api/login",
        payload: { username, password: "password123" },
      });
      assert.equal(response.statusCode, 200);
      return cookieFrom(response);
    };
    const aliceCookie = await login("alice");
    const bobCookie = await login("bob");

    const aliceWs = new WebSocket(`ws://${base}/ws/client`, {
      headers: { cookie: aliceCookie },
    });
    const bobWs = new WebSocket(`ws://${base}/ws/client`, {
      headers: { cookie: bobCookie },
    });
    const connectorWs = new WebSocket(`ws://${base}/ws/connector`, {
      headers: { Authorization: `Bearer ${pairing.token}` },
    });
    const aliceMessages = collectMessages(aliceWs);
    const bobMessages = collectMessages(bobWs);
    sockets.push(aliceWs, bobWs, connectorWs);
    await Promise.all([waitOpen(aliceWs), waitOpen(bobWs), waitOpen(connectorWs)]);

    const aliceHello = await aliceMessages.wait((payload) => payload.type === "hello");
    const bobHello = await bobMessages.wait((payload) => payload.type === "hello");
    assert.equal(aliceHello.sessions.length, 1);
    assert.deepEqual(bobHello.sessions, []);

    connectorWs.send(JSON.stringify({ type: "sessions", sessions: [session(deviceId)] }));
    const aliceSessions = await aliceMessages.wait((payload) => payload.type === "sessions");
    assert.equal(aliceSessions.sessions.length, 1);

    connectorWs.send(
      JSON.stringify({
        type: "event",
        event: {
          eventId: "evt_private",
          threadId: "thr_alice",
          kind: "codex.notification",
          at: Date.now(),
          payload: { method: "turn/completed", params: {} },
        },
      }),
    );
    const aliceEvent = await aliceMessages.wait((payload) => payload.type === "event");
    assert.equal(aliceEvent.event.threadId, "thr_alice");

    let bobReceivedPrivateEvent = false;
    const bobListener = (data: WebSocket.RawData) => {
      const payload = JSON.parse(data.toString()) as Record<string, any>;
      if (payload.type === "event") bobReceivedPrivateEvent = true;
    };
    bobWs.on("message", bobListener);
    await new Promise((resolve) => setTimeout(resolve, 150));
    bobWs.off("message", bobListener);
    assert.equal(bobReceivedPrivateEvent, false);

    const share = await app.inject({
      method: "POST",
      url: `/api/sessions/${encodeURIComponent(deviceId)}/thr_alice/shares`,
      headers: { cookie: aliceCookie },
      payload: { userId: bob.id, permission: "view" },
    });
    assert.equal(share.statusCode, 201);

    connectorWs.send(
      JSON.stringify({
        type: "event",
        event: {
          eventId: "evt_shared",
          threadId: "thr_alice",
          kind: "codex.notification",
          at: Date.now(),
          payload: { method: "turn/completed", params: {} },
        },
      }),
    );
    const bobEvent = await bobMessages.wait((payload) => payload.type === "event");
    assert.equal(bobEvent.event.threadId, "thr_alice");
    aliceMessages.dispose();
    bobMessages.dispose();
  } finally {
    await Promise.all(
      sockets.map(
        (socket) =>
          new Promise<void>((resolve) => {
            if (socket.readyState === WebSocket.CLOSED) return resolve();
            socket.once("close", () => resolve());
            socket.close();
          }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    closeWs();
    await app.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
