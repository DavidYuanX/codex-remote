import assert from "node:assert/strict";
import test from "node:test";
import type { JobStatus, JobView, RelayEvent } from "@codex-remote/protocol";
import {
  JobFollowUpDispatcher,
  buildJobFollowUpMessage,
  type FollowUpParentSession,
  type ParentThreadActivity,
} from "../src/job-followup-dispatcher.js";

function makeJob(overrides: Partial<JobView> = {}): JobView {
  return {
    jobId: "job_test",
    threadId: "thread_parent",
    kind: "command",
    label: "运行测试",
    status: "succeeded",
    cwd: "/tmp/project",
    input: "pnpm test",
    provider: null,
    model: null,
    reasoningEffort: null,
    writeAccess: false,
    exitCode: 0,
    error: null,
    createdAt: 1,
    startedAt: 2,
    finishedAt: 3,
    updatedAt: 3,
    outputSize: 5,
    ...overrides,
  };
}

class FakeParentSession implements FollowUpParentSession {
  activity: ParentThreadActivity = "idle";
  acceptSend = true;
  sent: Array<{ threadId: string; text: string; clientMessageId: string }> = [];

  async probeParentActivity(): Promise<ParentThreadActivity> {
    return this.activity;
  }

  async sendFollowUp(threadId: string, text: string, clientMessageId: string): Promise<boolean> {
    if (!this.acceptSend) return false;
    this.sent.push({ threadId, text, clientMessageId });
    this.activity = "busy";
    return true;
  }

  idle(): void {
    this.activity = "idle";
  }
}

function setup(options: { maxConsecutiveAutoWakes?: number } = {}) {
  const sessions = new FakeParentSession();
  const events: RelayEvent[] = [];
  const dispatcher = new JobFollowUpDispatcher(sessions, {
    maxConsecutiveAutoWakes: options.maxConsecutiveAutoWakes,
    outputTailChars: 120,
    emit: (event) => events.push(event),
    logger: { warn: () => {}, error: () => {} },
  });
  return { sessions, dispatcher, events };
}

test("builds follow-up text with status, label, job id, exit code, error and bounded output tail", () => {
  const output = `${"old-prefix-".repeat(30)}FINAL-OUTPUT`;
  const message = buildJobFollowUpMessage(
    makeJob({ label: "构建项目", jobId: "job_build", status: "failed", exitCode: 23, error: "build failed" }),
    output,
    80,
  );

  assert.match(message, /任务状态：失败 \(failed\)/);
  assert.match(message, /任务名称：构建项目/);
  assert.match(message, /任务 ID：job_build/);
  assert.match(message, /退出码：23/);
  assert.match(message, /错误：build failed/);
  assert.match(message, /输出尾部（最多 80 字符）/);
  assert.match(message, /FINAL-OUTPUT/);
  assert.equal(message.includes("old-prefix-".repeat(30)), false);
  assert.match(message, /请继续处理/);
  assert.match(message, /不要重复启动同一个任务/);
});

test("notifies success, failure and cancellation once per job id", async () => {
  const cases: Array<{ status: JobStatus; exitCode: number | null; error: string | null }> = [
    { status: "succeeded", exitCode: 0, error: null },
    { status: "failed", exitCode: 1, error: "command failed" },
    { status: "killed", exitCode: null, error: "任务已取消" },
  ];

  for (const entry of cases) {
    const { sessions, dispatcher } = setup();
    const job = makeJob({
      jobId: `job_${entry.status}`,
      status: entry.status,
      exitCode: entry.exitCode,
      error: entry.error,
    });

    assert.equal(await dispatcher.enqueue(job, "done"), true);
    assert.equal(await dispatcher.enqueue(job, "duplicate output"), false);
    assert.equal(sessions.sent.length, 1);
    assert.match(sessions.sent[0].text, new RegExp(`任务状态：.*\\(${entry.status}\\)`));
    assert.equal(sessions.sent[0].clientMessageId, `job-followup-${job.jobId}`);
  }
});

test("queues while the parent is busy and injects when it becomes idle", async () => {
  const { sessions, dispatcher } = setup();
  sessions.activity = "busy";

  await dispatcher.enqueue(makeJob({ jobId: "job_busy" }), "result");
  assert.equal(sessions.sent.length, 0);

  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 1);
  assert.match(sessions.sent[0].text, /job_busy/);
});

test("keeps the notification queued when the parent becomes busy during injection", async () => {
  const { sessions, dispatcher, events } = setup();
  sessions.acceptSend = false;

  await dispatcher.enqueue(makeJob({ jobId: "job_race" }), "result");
  assert.equal(sessions.sent.length, 0);
  assert.equal(events.some((event) => event.kind === "job.followup.failed"), false);

  sessions.acceptSend = true;
  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 1);
  assert.match(sessions.sent[0].text, /job_race/);
});

test("stops automatic injection at the consecutive wake limit and emits one visible event", async () => {
  const { sessions, dispatcher, events } = setup({ maxConsecutiveAutoWakes: 3 });
  sessions.activity = "busy";

  for (let index = 1; index <= 4; index += 1) {
    await dispatcher.enqueue(
      makeJob({ jobId: `job_${index}`, label: `任务 ${index}` }),
      `result ${index}`,
    );
  }
  assert.equal(sessions.sent.length, 0);

  for (let index = 0; index < 3; index += 1) {
    sessions.idle();
    await dispatcher.handleThreadIdle("thread_parent");
  }
  assert.equal(sessions.sent.length, 3);

  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 3, "the fourth notification stays queued");

  const limitEvents = events.filter((event) => event.kind === "job.followup.limit-reached");
  assert.equal(limitEvents.length, 1);
  assert.deepEqual((limitEvents[0].payload as { pendingJobIds: string[] }).pendingJobIds, ["job_4"]);
});

test("a normal user message resets the consecutive limit and releases queued notifications", async () => {
  const { sessions, dispatcher } = setup({ maxConsecutiveAutoWakes: 1 });
  sessions.activity = "busy";
  await dispatcher.enqueue(makeJob({ jobId: "job_1" }), "one");
  await dispatcher.enqueue(makeJob({ jobId: "job_2" }), "two");

  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 1);

  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 1);

  sessions.activity = "busy";
  await dispatcher.handleUserMessage("thread_parent");
  assert.equal(sessions.sent.length, 1, "user reset does not bypass an active turn");
  sessions.idle();
  await dispatcher.handleThreadIdle("thread_parent");
  assert.equal(sessions.sent.length, 2);
  assert.match(sessions.sent[1].text, /job_2/);
});

test("turn completion alone never creates recursive follow-ups", async () => {
  const { sessions, dispatcher } = setup();
  await dispatcher.enqueue(makeJob({ jobId: "job_once" }), "result");
  assert.equal(sessions.sent.length, 1);

  for (let index = 0; index < 5; index += 1) {
    sessions.idle();
    await dispatcher.handleThreadIdle("thread_parent");
  }
  assert.equal(sessions.sent.length, 1);
});
