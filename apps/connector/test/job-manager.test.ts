import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { JobStreamEvent, JobView } from "@codex-remote/protocol";
import { JobManager } from "../src/job-manager.js";
import type { ModelConfigService } from "../src/model-config-service.js";
import type { SessionManager } from "../src/session-manager.js";

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), "codex-remote-jobs-"));
  const sessions = {
    async resolveSession() {
      return { cwd: root };
    },
  } as unknown as SessionManager;
  const modelCalls: Array<{ providerId?: string; modelId?: string }> = [];
  const models = {
    backgroundTarget(providerId?: string, modelId?: string) {
      modelCalls.push({ providerId, modelId });
      return {
        providerId: providerId || "deepseek",
        providerName: providerId === "openai" ? "ChatGPT Plus" : "DeepSeek",
        modelId: modelId || "deepseek-chat",
      };
    },
    execConfig(providerId?: string, modelId?: string) {
      return {
        args: ["-c", `model="${modelId || "test-model"}"`],
        env: { ...process.env },
        providerId: providerId || "test-provider",
        providerName: providerId === "openai" ? "ChatGPT Plus" : "Test Provider",
        modelId: modelId || "test-model",
      };
    },
  } as unknown as ModelConfigService;
  const manager = new JobManager(sessions, models, [root]);
  const events: JobStreamEvent[] = [];
  const settled: JobView[] = [];
  manager.onEvent = (event) => events.push(event);
  manager.onSettled = (job) => settled.push(job);
  return { root, manager, events, settled, modelCalls };
}

function waitForSettlement(settled: JobView[]): Promise<JobView> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (settled.length > 0) {
        clearInterval(timer);
        resolve(settled[0]);
        return;
      }
      if (Date.now() - started > 5_000) {
        clearInterval(timer);
        reject(new Error("job did not settle"));
      }
    }, 20);
  });
}

test("runs a command as a session-owned background job", async () => {
  const { root, manager, events, settled } = setup();
  try {
    const job = await manager.start({
      threadId: "thread_test",
      kind: "command",
      command: "printf 'hello from job'",
      writeAccess: false,
    });
    assert.equal(job.threadId, "thread_test");
    assert.equal(job.kind, "command");
    assert.equal(manager.list("thread_test").jobs.length, 1);
    assert.equal(manager.list("other_thread").jobs.length, 0);

    const finished = await waitForSettlement(settled);
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.exitCode, 0);
    assert.equal(manager.snapshot(job.jobId, "thread_test").output, "hello from job");
    assert.ok(events.some((event) => event.event.kind === "output"));
    assert.ok(events.some((event) => event.event.kind === "settled"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runs an ephemeral Codex subagent without creating a visible session", async () => {
  const { root, manager, settled } = setup();
  const previousCodexBin = process.env.CODEX_BIN;
  const executable = path.join(root, "fake-codex");
  writeFileSync(
    executable,
    `#!/bin/sh
printf '%s\\n' '{"type":"thread.started","thread_id":"hidden"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"subagent result"}}'
printf '%s\\n' '{"type":"turn.completed"}'
`,
    "utf8",
  );
  chmodSync(executable, 0o755);
  process.env.CODEX_BIN = executable;
  try {
    const job = await manager.start({
      threadId: "thread_test",
      kind: "subagent",
      prompt: "analyze this",
      modelProvider: "test-provider",
      model: "test-model",
      reasoningEffort: "high",
      writeAccess: false,
    });
    assert.equal(job.provider, "test-provider");
    assert.equal(job.model, "test-model");
    assert.equal(manager.list("thread_test").jobs.length, 1);

    const finished = await waitForSettlement(settled);
    assert.equal(finished.status, "succeeded");
    assert.equal(manager.snapshot(job.jobId, "thread_test").output.trim(), "subagent result");
  } finally {
    if (previousCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousCodexBin;
    rmSync(root, { recursive: true, force: true });
  }
});

test("defaults background subagents to DeepSeek instead of the GPT session model", async () => {
  const { root, manager, settled, modelCalls } = setup();
  const previousCodexBin = process.env.CODEX_BIN;
  const executable = path.join(root, "fake-codex");
  writeFileSync(executable, `#!/bin/sh
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"default route"}}'
`, "utf8");
  chmodSync(executable, 0o755);
  process.env.CODEX_BIN = executable;
  try {
    const job = await manager.start({
      threadId: "thread_test",
      kind: "subagent",
      prompt: "default route task",
      writeAccess: false,
    });
    assert.equal(job.provider, "deepseek");
    assert.equal(job.model, "deepseek-chat");
    assert.deepEqual(modelCalls.at(-1), { providerId: undefined, modelId: undefined });
    const finished = await waitForSettlement(settled);
    assert.equal(finished.status, "succeeded");
  } finally {
    if (previousCodexBin === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previousCodexBin;
    rmSync(root, { recursive: true, force: true });
  }
});

test("requires explicit confirmation before a GPT background job consumes Plus quota", async () => {
  const { root, manager } = setup();
  try {
    await assert.rejects(
      manager.start({
        threadId: "thread_test",
        kind: "subagent",
        prompt: "use gpt",
        modelProvider: "openai",
        model: "gpt-6.2-sol",
        writeAccess: false,
      }),
      /require explicit confirmation/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancels a running job and keeps it attached to the original session", async () => {
  const { root, manager, settled } = setup();
  try {
    const job = await manager.start({
      threadId: "thread_test",
      kind: "command",
      command: "sleep 30",
      writeAccess: false,
    });
    const killed = manager.kill(job.jobId, "thread_test", "test cancel");
    assert.equal(killed.status, "running");
    const finished = await waitForSettlement(settled);
    assert.equal(finished.status, "killed");
    assert.equal(manager.snapshot(job.jobId, "thread_test").job.status, "killed");
  } finally {
    await manager.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});
