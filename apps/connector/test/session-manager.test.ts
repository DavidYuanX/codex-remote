import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RelayEvent } from "@codex-remote/protocol";
import { CodexRpcError, type CodexAppServer } from "../src/codex-app-server.js";
import { MessageSenderStore } from "../src/message-senders.js";
import { ModelConfigService } from "../src/model-config-service.js";
import { SessionManager } from "../src/session-manager.js";

class FakeCodex {
  calls: Array<{ method: string; params: Record<string, any> }> = [];
  responses = new Map<string, unknown>();
  responseQueues = new Map<string, unknown[]>();
  errors = new Map<string, Error>();
  errorQueues = new Map<string, Error[]>();
  responsesSent: Array<{ id: string | number; result: unknown }> = [];

  async request<T>(method: string, params: Record<string, any> = {}): Promise<T> {
    this.calls.push({ method, params });
    const queuedError = this.errorQueues.get(method)?.shift();
    if (queuedError) throw queuedError;
    const error = this.errors.get(method);
    if (error) throw error;
    const queued = this.responseQueues.get(method);
    if (queued?.length) return queued.shift() as T;
    return (this.responses.get(method) ?? {}) as T;
  }

  respond(id: string | number, result: unknown): void {
    this.responsesSent.push({ id, result });
  }

  respondError(): void {}
}

function setup(options: { messageSendersFile?: string } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-remote-root-"));
  const fake = new FakeCodex();
  const manager = new SessionManager(
    fake as unknown as CodexAppServer,
    "dev_test",
    [root],
    path.join(root, "attachments"),
    options.messageSendersFile,
  );
  const events: RelayEvent[] = [];
  manager.onEvent = (event) => events.push(event);
  return { root, fake, manager, events };
}

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nKsAAAAASUVORK5CYII=";

test("reads the current Codex model and provider from config/read", async () => {
  const { root, fake, manager } = setup();
  const previousCodexHome = process.env.CODEX_HOME;
  const previousApiKey = process.env.DEEPSEEK_API_KEY;
  process.env.CODEX_HOME = path.join(root, "codex-home");
  process.env.DEEPSEEK_API_KEY = "test-secret";
  fake.responses.set("config/read", {
    config: {
      model: "deepseek-chat",
      model_provider: "deepseek",
      model_catalog_json: "/home/example/.codex/model-catalog.json",
      model_providers: {
        deepseek: {
          name: "DeepSeek",
          base_url: "https://api.deepseek.com/v1",
          wire_api: "responses",
          env_key: "DEEPSEEK_API_KEY",
        },
      },
    },
  });

  try {
    const native = await manager.nativeModelConfig();
    assert.deepEqual(native, {
      model: "deepseek-chat",
      providerId: "deepseek",
      providerName: "DeepSeek",
      baseUrl: "https://api.deepseek.com/v1",
      wireApi: "responses",
      envKey: "DEEPSEEK_API_KEY",
      apiKeyConfigured: true,
      configPath: path.join(root, "codex-home", "config.toml"),
      catalogPath: "/home/example/.codex/model-catalog.json",
    });
    assert.equal(fake.calls.at(-1)?.method, "config/read");
  } finally {
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousApiKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousApiKey;
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads text files only from Connector allowed roots", async () => {
  const { root, manager } = setup();
  const outside = mkdtempSync(path.join(os.tmpdir(), "codex-remote-outside-"));
  try {
    const markdownPath = path.join(root, "notes.md");
    writeFileSync(markdownPath, "# Notes\n\nHello\n");
    const file = await manager.readWorkspaceFile(markdownPath);
    assert.equal(file.path, markdownPath);
    assert.equal(file.name, "notes.md");
    assert.equal(file.mimeType, "text/markdown");
    assert.equal(file.text, "# Notes\n\nHello\n");
    assert.equal(file.truncated, false);

    const htmlPath = path.join(root, "report.html");
    writeFileSync(htmlPath, Buffer.from("<!doctype html><pre>PK\u0000\u0000report</pre>", "utf8"));
    const html = await manager.readWorkspaceFile(htmlPath);
    assert.equal(html.mimeType, "text/html");
    assert.equal(html.text.includes("\u0000"), false);
    assert.equal(html.text.includes("\uFFFD"), true);

    const outsidePath = path.join(outside, "secret.txt");
    writeFileSync(outsidePath, "secret");
    await assert.rejects(
      manager.readWorkspaceFile(outsidePath),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "FORBIDDEN",
    );
    await assert.rejects(
      manager.openWorkspaceFile(outsidePath),
      (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "FORBIDDEN",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("stores uploaded images in the private attachment directory", () => {
  const { root, manager } = setup();
  try {
    const uploaded = manager.uploadAttachment({
      name: "手机截图.png",
      mediaType: "image/png",
      dataBase64: PNG_BASE64,
    });
    assert.equal(uploaded.name, "手机截图.png");
    assert.equal(uploaded.mediaType, "image/png");
    assert.equal(path.relative(path.join(root, "attachments"), uploaded.path).startsWith(".."), false);

    const read = manager.readAttachment(uploaded.path);
    assert.equal(read.dataBase64, PNG_BASE64);
    assert.equal(read.mediaType, "image/png");

    assert.throws(
      () => manager.uploadAttachment({
        name: "fake.png",
        mediaType: "image/png",
        dataBase64: Buffer.from("not an image").toString("base64"),
      }),
      /not a valid image/,
    );
    assert.throws(
      () => manager.readAttachment(path.join(root, "outside.png")),
      /outside the attachment store/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sends localImage input when the selected model supports images", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("model/list", {
      data: [
        {
          id: "image_model",
          displayName: "Image Model",
          isDefault: true,
          input_modalities: ["text", "image"],
          supportedReasoningEfforts: ["high"],
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_image",
        cwd: root,
        preview: "image",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "image_model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_image", status: "inProgress", items: [] },
    });

    const attachment = manager.uploadAttachment({
      name: "shot.png",
      mediaType: "image/png",
      dataBase64: PNG_BASE64,
    });
    await manager.sendMessage("thr_image", "", "client_image", {
      attachments: [attachment],
    });

    const turnStart = fake.calls.find((call) => call.method === "turn/start");
    assert.deepEqual(turnStart?.params.input, [
      { type: "localImage", path: attachment.path },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects images before starting a turn on a text-only model", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("model/list", {
      data: [
        {
          id: "text_model",
          displayName: "Text Model",
          isDefault: true,
          supportedReasoningEfforts: [],
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_text",
        cwd: root,
        preview: "text",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "text_model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});

    const attachment = manager.uploadAttachment({
      name: "shot.png",
      mediaType: "image/png",
      dataBase64: PNG_BASE64,
    });
    await assert.rejects(
      manager.sendMessage("thr_text", "look", "client_text", {
        attachments: [attachment],
      }),
      /不支持图片输入/,
    );
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lists and normalizes Codex threads", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/list", {
      data: [
        {
          id: "thr_1",
          name: "Demo",
          preview: "hello",
          cwd: root,
          createdAt: 10,
          updatedAt: 20,
          status: { type: "idle" },
          model: "model",
          modelProvider: "provider",
          source: "vscode",
        },
      ],
      nextCursor: null,
    });
    const sessions = await manager.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].threadId, "thr_1");
    assert.equal(sessions[0].deviceId, "dev_test");
    assert.equal(sessions[0].name, "Demo");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("history combines paginated items with turns", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        name: "Demo",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", {
      data: [
        {
          turnId: "turn_1",
          item: { id: "item_1", type: "userMessage", content: [{ type: "text", text: "hi" }] },
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/turns/list", {
      data: [{ id: "turn_1", status: "completed", items: [] }],
    });
    const result = await manager.history("thr_1", 100);
    assert.equal(result.session.threadId, "thr_1");
    assert.equal(result.items.length, 1);
    assert.equal(result.turns.length, 1);
    assert.equal(
      fake.calls.find((call) => call.method === "thread/items/list")?.params.sortDirection,
      "desc",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("exports and imports a complete cross-machine handoff bundle", async () => {
  const { root, fake, manager } = setup();
  try {
    const documentPath = path.join(root, "product-plan.md");
    writeFileSync(documentPath, "# Product plan\n");
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_source",
        name: "产品方案",
        preview: "产品方案",
        cwd: root,
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", {
      data: [
        {
          turnId: "turn_1",
          item: {
            id: "item_2",
            type: "agentMessage",
            text: `方案文档见 [产品方案](${documentPath})`,
          },
        },
        {
          turnId: "turn_1",
          item: {
            id: "item_1",
            type: "userMessage",
            clientId: "client_source",
            content: [{ type: "text", text: "请补充产品方案" }],
          },
        },
      ],
      nextCursor: null,
    });
    const bundle = await manager.exportHandoff(
      "thr_source",
      "请研发继续实现",
      { userId: "usr_product", displayName: "产品 A" },
    );
    assert.equal(bundle.source.threadId, "thr_source");
    assert.equal(bundle.transcript.length, 2);
    assert.equal(bundle.artifacts.length, 1);
    assert.equal(bundle.artifacts[0].path, documentPath);
    assert.match(bundle.handoffMarkdown, /请研发继续实现/);

    fake.responses.set("thread/start", {
      thread: {
        id: "thr_target",
        name: "交接会话",
        preview: "交接",
        cwd: root,
        createdAt: 3,
        updatedAt: 3,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("turn/start", {
      turn: { id: "turn_target", status: "inProgress", items: [] },
    });
    const imported = await manager.importHandoff(
      bundle as unknown as Record<string, unknown>,
      root,
      { userId: "usr_dev", displayName: "研发 B" },
    );
    assert.equal(imported.session.threadId, "thr_target");
    assert.equal(existsSync(path.join(imported.handoffDir, "handoff.md")), true);
    assert.equal(existsSync(path.join(imported.handoffDir, "transcript.jsonl")), true);
    assert.match(
      readFileSync(path.join(imported.handoffDir, "manifest.json"), "utf8"),
      /product-plan.md/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("labels shared-session user messages with the sender from persistent metadata", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-remote-senders-"));
  const sendersFile = path.join(root, "message-senders.json");
  const sender = { userId: "usr_david", displayName: "David" };
  new MessageSenderStore(sendersFile).set("thr_shared", "client_david", sender);
  const { fake, manager, events } = setup({ messageSendersFile: sendersFile });
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_shared",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", {
      data: [
        {
          turnId: "turn_1",
          item: {
            id: "item_1",
            type: "userMessage",
            clientId: "client_david",
            content: [{ type: "text", text: "hello" }],
          },
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/turns/list", { data: [] });

    const history = await manager.history("thr_shared", 100);
    assert.deepEqual(history.items[0].sender, sender);

    manager.handleNotification("item/completed", {
      threadId: "thr_shared",
      turnId: "turn_1",
      item: {
        id: "item_1",
        type: "userMessage",
        clientId: "client_david",
        content: [{ type: "text", text: "hello" }],
      },
    });
    const event = events.at(-1);
    assert.deepEqual((event?.payload as any)?.params?.sender, sender);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retries history when a newly created rollout is briefly empty", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.errorQueues.set("thread/read", [
      new CodexRpcError(
        "internal",
        "failed to read thread: thread-store internal error: failed to read session metadata /tmp/rollout.jsonl: rollout at /tmp/rollout.jsonl is empty",
      ),
    ]);
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_new",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", { data: [], nextCursor: null });
    fake.responses.set("thread/turns/list", { data: [] });

    const result = await manager.history("thr_new", 100);
    assert.equal(result.session.threadId, "thr_new");
    assert.equal(
      fake.calls.filter((call) => call.method === "thread/read").length,
      2,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("does not retry unrelated thread metadata errors", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.errorQueues.set("thread/read", [
      new CodexRpcError("internal", "thread metadata is corrupted"),
    ]);

    await assert.rejects(manager.history("thr_bad", 100), /metadata is corrupted/);
    assert.equal(
      fake.calls.filter((call) => call.method === "thread/read").length,
      1,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loads older history pages before the returned cursor", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", {
      data: [
        { turnId: "turn_2", item: { id: "item_2", type: "agentMessage", text: "newer" } },
        { turnId: "turn_1", item: { id: "item_1", type: "userMessage", content: [] } },
      ],
      nextCursor: "older-anchor",
    });
    const result = await manager.history("thr_1", 100, "page-anchor");
    assert.deepEqual(result.items.map((entry) => entry.item.id), ["item_1", "item_2"]);
    assert.deepEqual(result.turns, []);
    assert.equal(result.nextCursor, "older-anchor");
    assert.deepEqual(
      fake.calls.find((call) => call.method === "thread/items/list")?.params,
      {
        threadId: "thr_1",
        cursor: "page-anchor",
        limit: 100,
        sortDirection: "desc",
      },
    );
    assert.equal(fake.calls.some((call) => call.method === "thread/turns/list"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovers when a history cursor is no longer valid", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "idle" },
        modelProvider: "provider",
      },
    });
    fake.errorQueues.set("thread/items/list", [
      new CodexRpcError(-32602, "invalid cursor"),
    ]);
    fake.responses.set("thread/items/list", {
      data: [
        { turnId: "turn_2", item: { id: "item_2", type: "agentMessage", text: "latest" } },
      ],
      nextCursor: "fresh-anchor",
    });

    const result = await manager.history("thr_1", 100, "stale-anchor");
    const requests = fake.calls.filter((call) => call.method === "thread/items/list");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].params.cursor, "stale-anchor");
    assert.equal(requests[1].params.cursor, undefined);
    assert.deepEqual(result.items.map((entry) => entry.item.id), ["item_2"]);
    assert.equal(result.nextCursor, "fresh-anchor");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("history restores pending approvals for the selected thread", async () => {
  const { root, fake, manager } = setup();
  try {
    manager.handleServerRequest(88, "item/commandExecution/requestApproval", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "item_1",
      command: "echo approval",
      cwd: root,
      startedAtMs: Date.now(),
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        preview: "hello",
        cwd: root,
        createdAt: 10,
        updatedAt: 20,
        status: { type: "active" },
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/items/list", { data: [], nextCursor: null });
    fake.responses.set("thread/turns/list", { data: [] });

    const result = await manager.history("thr_1", 100);
    assert.equal(result.approvals?.length, 1);
    assert.equal(result.approvals?.[0].command, "echo approval");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects working directories outside allowed roots", async () => {
  const { root, manager } = setup();
  try {
    await assert.rejects(
      manager.createSession({ cwd: path.dirname(root) }),
      /outside configured allowed roots/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("forwards command approval decisions back to app-server", async () => {
  const { root, fake, manager, events } = setup();
  try {
    manager.handleServerRequest(77, "item/commandExecution/requestApproval", {
      threadId: "thr_1",
      turnId: "turn_1",
      itemId: "item_1",
      command: "rm -rf build",
      cwd: root,
      reason: "cleanup",
      startedAtMs: Date.now(),
    });
    const requested = events.find((event) => event.kind === "approval.requested");
    assert.ok(requested);
    const view = requested.payload as Record<string, any>;
    assert.equal(view.command, "rm -rf build");
    await manager.respondApproval(String(view.approvalKey), "accept");
    assert.deepEqual(fake.responsesSent[0], {
      id: 77,
      result: { decision: "accept" },
    });
    assert.equal(events.some((event) => event.kind === "approval.resolved"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sends a new turn for an idle thread", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });
    const result = await manager.sendMessage("thr_1", "do it", "client_1");
    assert.equal(result.turn.id, "turn_1");
    assert.equal(result.threadId, "thr_1");
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("persists the sender for remotely sent messages", async () => {
  const senderRoot = mkdtempSync(path.join(os.tmpdir(), "codex-remote-send-sender-"));
  const sendersFile = path.join(senderRoot, "message-senders.json");
  const { root, fake, manager } = setup({ messageSendersFile: sendersFile });
  const sender = { userId: "usr_yuanhang", displayName: "袁航" };
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });

    await manager.sendMessage("thr_1", "do it", "client_1", { sender });
    assert.deepEqual(new MessageSenderStore(sendersFile).get("thr_1", "client_1"), sender);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(senderRoot, { recursive: true, force: true });
  }
});

test("reuses the known idle state after a turn completes", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_cached",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responseQueues.set("turn/start", [
      { turn: { id: "turn_1", status: "inProgress", items: [] } },
      { turn: { id: "turn_2", status: "inProgress", items: [] } },
    ]);

    await manager.sendMessage("thr_cached", "first", "client_1");
    manager.handleNotification("turn/completed", {
      threadId: "thr_cached",
      turn: { id: "turn_1", status: "completed" },
    });
    fake.calls.length = 0;

    const result = await manager.sendMessage("thr_cached", "second", "client_2");

    assert.equal(result.turn.id, "turn_2");
    assert.equal(fake.calls.some((call) => call.method === "thread/read"), false);
    assert.equal(fake.calls.some((call) => call.method === "thread/turns/list"), false);
    assert.equal(fake.calls.filter((call) => call.method === "turn/start").length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalidates the idle cache when an external turn becomes active", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_external",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });

    await manager.sendMessage("thr_external", "first", "client_1");
    manager.handleNotification("turn/completed", {
      threadId: "thr_external",
      turn: { id: "turn_1", status: "completed" },
    });
    manager.handleNotification("thread/status/changed", {
      threadId: "thr_external",
      status: { type: "active" },
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_external",
        cwd: root,
        preview: "working elsewhere",
        createdAt: 1,
        updatedAt: 3,
        status: { type: "active" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/turns/list", {
      data: [{ id: "turn_external", status: "inProgress", items: [] }],
    });
    fake.responses.set("turn/steer", { turnId: "turn_external" });
    fake.calls.length = 0;

    const result = await manager.sendMessage("thr_external", "join", "client_2");

    assert.equal(result.turn.id, "turn_external");
    assert.equal(
      fake.calls.find((call) => call.method === "turn/steer")?.params.expectedTurnId,
      "turn_external",
    );
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("steers an active turn when a message is sent during a running task", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_active",
        cwd: root,
        preview: "working",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "active" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("thread/turns/list", {
      data: [{ id: "turn_active", status: "inProgress", items: [] }],
    });
    fake.responses.set("turn/steer", { turnId: "turn_active" });

    const result = await manager.sendMessage("thr_active", "also check tests", "client_steer");

    assert.equal(result.turn.id, "turn_active");
    const steer = fake.calls.find((call) => call.method === "turn/steer");
    assert.equal(steer?.params.expectedTurnId, "turn_active");
    assert.equal(steer?.params.clientUserMessageId, "client_steer");
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refreshes a stale active turn before steering the current turn", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_rotated",
        cwd: root,
        preview: "working",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "active" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responseQueues.set("thread/turns/list", [
      { data: [{ id: "turn_old", status: "inProgress", items: [] }] },
      { data: [{ id: "turn_current", status: "inProgress", items: [] }] },
    ]);
    fake.errorQueues.set("turn/steer", [
      new Error("expected turn turn_old does not match active turn turn_current"),
    ]);
    fake.responses.set("turn/steer", { turnId: "turn_current" });

    const result = await manager.sendMessage("thr_rotated", "keep going", "client_rotated");

    assert.equal(result.turn.id, "turn_current");
    const steerCalls = fake.calls.filter((call) => call.method === "turn/steer");
    assert.deepEqual(
      steerCalls.map((call) => call.params.expectedTurnId),
      ["turn_old", "turn_current"],
    );
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects sending when the model provider changed", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("config/read", {
      config: { model_provider: "DeepSeek" },
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_old",
        cwd: root,
        preview: "old chat",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "deepseek-flash",
        modelProvider: "custom",
      },
    });
    await assert.rejects(
      () => manager.sendMessage("thr_old", "continue", "client_provider"),
      /This chat uses custom, but your current provider is DeepSeek/,
    );
    assert.equal(fake.calls.some((call) => call.method === "thread/fork"), false);
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("routes new and resumed sessions to their own managed providers", async () => {
  const { root, fake } = setup();
  try {
    const modelConfig = new ModelConfigService(path.join(root, "model-config.json"));
    const providers = ["provider-a", "provider-b"].map((id) => ({
      id,
      name: id,
      baseUrl: `http://localhost/${id}`,
      wireApi: "responses" as const,
      envKey: "SHARED_TEST_API_KEY",
      apiKey: `test-key-for-${id}`,
      models: [{
        id: "shared-model-name",
        displayName: `Model from ${id}`,
        description: "",
        contextWindow: 4096,
        maxContextWindow: 4096,
        inputModalities: ["text"],
        defaultReasoningEffort: null,
        reasoningEfforts: [],
      }],
    }));
    modelConfig.save({
      enabled: true,
      activeProviderId: providers[0]!.id,
      activeModelId: "shared-model-name",
      providers,
    });
    for (const provider of providers) {
      const launch = modelConfig.launchConfig(provider.id);
      assert.ok(launch.args.includes(`model_provider="${provider.id}"`));
      assert.equal(launch.env[provider.envKey], provider.apiKey);
    }
    const makeManager = (server: FakeCodex) => new SessionManager(
      server as unknown as CodexAppServer, "dev_test", [root], undefined,
      path.join(root, "senders.json"), modelConfig,
    );
    const manager = makeManager(fake);
    assert.equal((await manager.runtimeCatalog("provider-b")).models[0]?.displayName, "Model from provider-b");
    const threads = providers.map(({ id }) => ({
      id: `thread-${id}`, cwd: root, preview: "", modelProvider: id,
      model: "shared-model-name", status: { type: "idle" },
    }));
    fake.responseQueues.set("thread/start", threads.map((thread) => ({ thread })));
    await manager.createSession({ cwd: root });
    await manager.createSession({ cwd: root, modelProvider: "provider-b" });
    assert.deepEqual(fake.calls.filter((call) => call.method === "thread/start").map((call) => (
      [call.params.modelProvider, call.params.model]
    )), providers.map(({ id }) => [id, "shared-model-name"]));

    const restarted = new FakeCodex();
    restarted.responseQueues.set("thread/read", threads.map((thread) => ({ thread })));
    restarted.responses.set("turn/start", { turn: { id: "turn", status: "inProgress" } });
    const resumed = makeManager(restarted);
    await Promise.all(threads.map((thread) => resumed.sendMessage(thread.id, "continue", "message")));
    assert.deepEqual(restarted.calls.filter((call) => call.method === "thread/resume").map((call) => (
      [call.params.threadId, call.params.modelProvider]
    )).sort(), threads.map((thread) => [thread.id, thread.modelProvider]));
    assert.equal(restarted.calls.filter((call) => call.method === "turn/start").length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects sending to a writer-owned thread without forking", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_busy",
        cwd: root,
        preview: "busy",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "active" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/turns/list", {
      data: [{ id: "turn_busy", status: "inProgress", items: [] }],
    });
    fake.errors.set(
      "thread/resume",
      new Error("thread thr_busy already has an active writer"),
    );
    await assert.rejects(
      () => manager.sendMessage("thr_busy", "continue remotely", "client_2"),
      /open in another Codex client/,
    );
    assert.equal(fake.calls.some((call) => call.method === "thread/fork"), false);
    assert.equal(fake.calls.some((call) => call.method === "turn/start"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads and caches the runtime model catalog", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("model/list", {
      data: [
        {
          id: "model_default",
          displayName: "Default Model",
          description: "Default choice",
          isDefault: true,
          context_window: 128000,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "medium", description: "Balanced" },
            { reasoningEffort: "high", description: "Deep" },
          ],
        },
        {
          id: "model_alt",
          displayName: "Alternate Model",
          hidden: false,
          input_modalities: ["text", "image"],
          maxContextWindow: 200000,
          supportedReasoningEfforts: ["low", "max"],
        },
        { id: "model_hidden", hidden: true },
      ],
      nextCursor: null,
    });

    const catalog = await manager.runtimeCatalog();
    assert.equal(catalog.defaultModel, "model_default");
    assert.deepEqual(
      catalog.models.map((model) => model.id),
      ["model_default", "model_alt"],
    );
    assert.deepEqual(
      catalog.models[0].reasoningEfforts.map((effort) => effort.id),
      ["low", "medium", "high"],
    );
    assert.deepEqual(
      catalog.models[1].reasoningEfforts.map((effort) => effort.id),
      ["low", "max"],
    );
    assert.deepEqual(catalog.models[0].inputModalities, ["text"]);
    assert.deepEqual(catalog.models[1].inputModalities, ["text", "image"]);
    assert.equal(catalog.models[0].contextWindow, 128000);
    assert.equal(catalog.models[0].maxContextWindow, 128000);
    assert.equal(catalog.models[1].contextWindow, null);
    assert.equal(catalog.models[1].maxContextWindow, 200000);

    await manager.runtimeCatalog();
    assert.equal(fake.calls.filter((call) => call.method === "model/list").length, 1);
    assert.deepEqual(
      fake.calls.find((call) => call.method === "model/list")?.params,
      { limit: 100, includeHidden: false, cursor: undefined },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applies model and reasoning effort to turns", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("model/list", {
      data: [
        {
          id: "model_default",
          displayName: "Default Model",
          isDefault: true,
          context_window: 128000,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: ["low", "medium", "high"],
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model_default",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });

    await manager.sendMessage("thr_1", "do it", "client_1", {
      model: "model_default",
      reasoningEffort: "high",
    });
    const turnStart = fake.calls.find((call) => call.method === "turn/start");
    assert.equal(turnStart?.params.model, "model_default");
    assert.equal(turnStart?.params.effort, "high");

    await assert.rejects(
      manager.sendMessage("thr_1", "bad model", "client_2", { model: "missing" }),
      /Unknown model/,
    );
    await assert.rejects(
      manager.sendMessage("thr_1", "bad effort", "client_3", {
        model: "model_default",
        reasoningEffort: "ultra",
      }),
      /does not support reasoning effort/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renames a session through the Codex thread name API", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_rename",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/name/set", {});

    const result = await manager.renameSession("thr_rename", "  新的会话名称  ");

    assert.equal(result.name, "新的会话名称");
    const renameCall = fake.calls.find((call) => call.method === "thread/name/set");
    assert.deepEqual(renameCall?.params, {
      threadId: "thr_rename",
      name: "新的会话名称",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maps approval permissions onto thread and turn settings", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });

    const cases = [
      {
        mode: "request-approval",
        permissions: ":workspace",
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
      },
      {
        mode: "auto-review",
        permissions: ":workspace",
        approvalPolicy: "on-request",
        approvalsReviewer: "auto_review",
      },
      {
        mode: "full-access",
        permissions: ":danger-full-access",
        approvalPolicy: "never",
        approvalsReviewer: undefined,
      },
    ] as const;

    for (const entry of cases) {
      await manager.sendMessage("thr_1", entry.mode, `client_${entry.mode}`, {
        permissionMode: entry.mode,
      });
      const turnStart = fake.calls.filter((call) => call.method === "turn/start").at(-1);
      assert.equal(turnStart?.params.permissions, entry.permissions);
      assert.equal(turnStart?.params.approvalPolicy, entry.approvalPolicy);
      assert.equal(turnStart?.params.approvalsReviewer, entry.approvalsReviewer);
      assert.equal("sandbox" in (turnStart?.params || {}), false);
      assert.equal("sandboxPolicy" in (turnStart?.params || {}), false);
      await manager.interrupt("thr_1", "turn_1");
    }

    const resume = fake.calls.find((call) => call.method === "thread/resume");
    assert.equal(resume?.params.permissions, ":workspace");
    assert.equal(resume?.params.approvalPolicy, "on-request");
    assert.equal(resume?.params.approvalsReviewer, "user");
    assert.equal("sandbox" in (resume?.params || {}), false);
    assert.equal("sandboxPolicy" in (resume?.params || {}), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applies loaded thread settings immediately and updates the running reviewer", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "inProgress", items: [] },
    });
    fake.responses.set("thread/settings/update", {});
    fake.responses.set("turn/settings/update", {});

    await manager.sendMessage("thr_1", "start", "client_1");
    const result = await manager.updateSessionSettings("thr_1", {
      permissionMode: "auto-review",
    });

    assert.equal(result.applied, true);
    const threadUpdate = fake.calls.find(
      (call) => call.method === "thread/settings/update",
    );
    assert.deepEqual(threadUpdate?.params, {
      threadId: "thr_1",
      permissions: ":workspace",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
    const turnUpdate = fake.calls.find(
      (call) => call.method === "turn/settings/update",
    );
    assert.deepEqual(turnUpdate?.params, {
      threadId: "thr_1",
      turnId: "turn_1",
      approvalsReviewer: "auto_review",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defers settings changes when the app-server cannot update a loaded thread", async () => {
  const { root, fake, manager } = setup();
  try {
    fake.responses.set("model/list", {
      data: [
        {
          id: "model",
          displayName: "Model",
          isDefault: true,
          defaultReasoningEffort: "high",
          supportedReasoningEfforts: ["high"],
        },
      ],
      nextCursor: null,
    });
    fake.responses.set("thread/read", {
      thread: {
        id: "thr_1",
        cwd: root,
        preview: "hello",
        createdAt: 1,
        updatedAt: 2,
        status: { type: "idle" },
        model: "model",
        modelProvider: "provider",
      },
    });
    fake.responses.set("thread/resume", {});
    fake.responses.set("turn/start", {
      turn: { id: "turn_1", status: "completed", items: [] },
    });
    fake.errors.set(
      "thread/settings/update",
      new CodexRpcError(-32601, "method not found"),
    );

    await manager.sendMessage("thr_1", "start", "client_1");
    const result = await manager.updateSessionSettings("thr_1", {
      model: "model",
      reasoningEffort: "high",
    });

    assert.equal(result.applied, false);
    assert.equal(result.settings.model, "model");
    assert.equal(result.settings.reasoningEffort, "high");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
