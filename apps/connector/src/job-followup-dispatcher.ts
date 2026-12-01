import type { JobStatus, JobView, RelayEvent } from "@codex-remote/protocol";

export const MAX_CONSECUTIVE_AUTO_WAKES = 3;
export const DEFAULT_OUTPUT_TAIL_CHARS = 6_000;

export type ParentThreadActivity = "idle" | "busy" | "unknown";

export type FollowUpParentSession = {
  probeParentActivity(threadId: string): Promise<ParentThreadActivity>;
  /** Returns false when the parent became busy before injection and must stay queued. */
  sendFollowUp(threadId: string, text: string, clientMessageId: string): Promise<boolean>;
};

type QueuedFollowUp = {
  job: JobView;
  output: string;
};

type ThreadFollowUpState = {
  queued: QueuedFollowUp[];
  autoWakeCount: number;
  limitNotified: boolean;
  inFlight: Promise<void> | null;
};

type DispatcherOptions = {
  maxConsecutiveAutoWakes?: number;
  outputTailChars?: number;
  emit?: (event: RelayEvent) => void;
  logger?: Pick<Console, "warn" | "error">;
};

const STATUS_LABELS: Record<JobStatus, string> = {
  running: "运行中",
  succeeded: "成功",
  failed: "失败",
  killed: "已取消",
};

function tailText(value: string, maxChars: number): string {
  const normalized = value.trim();
  if (!normalized) return "(无输出)";
  if (normalized.length <= maxChars) return normalized;
  return `…${normalized.slice(-maxChars)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function buildJobFollowUpMessage(
  job: JobView,
  output: string,
  outputTailChars = DEFAULT_OUTPUT_TAIL_CHARS,
): string {
  const status = STATUS_LABELS[job.status] || job.status;
  const exitCode = job.exitCode == null ? "无" : String(job.exitCode);
  const error = job.error?.trim() || "无";
  return [
    "[Codex Remote 后台任务通知]",
    `任务状态：${status} (${job.status})`,
    `任务名称：${job.label}`,
    `任务 ID：${job.jobId}`,
    `任务类型：${job.kind === "subagent" ? "后台分析" : "后台命令"}`,
    `退出码：${exitCode}`,
    `错误：${error}`,
    "",
    `输出尾部（最多 ${outputTailChars} 字符）：`,
    "--- output tail ---",
    tailText(output, outputTailChars),
    "--- end output tail ---",
    "",
    "请继续处理：基于以上后台任务结果检查工作区和测试结果，完成必要的后续验证、修复与收尾，并向用户汇报。",
    `不要重复启动同一个任务；jobId ${job.jobId} 已经结束。如需继续执行，请基于现有结果推进，不要再次创建相同后台任务。`,
  ].join("\n");
}

/**
 * Schedules one parent-session follow-up per settled background job.
 *
 * Job settlement is the only source of notifications. Turn completion merely
 * drains jobs that were queued while the parent session was busy, so a
 * follow-up turn cannot recursively enqueue itself.
 */
export class JobFollowUpDispatcher {
  private readonly threads = new Map<string, ThreadFollowUpState>();
  private readonly enqueuedJobIds = new Set<string>();
  private readonly failureNotifiedJobIds = new Set<string>();
  private readonly maxConsecutiveAutoWakes: number;
  private readonly outputTailChars: number;
  private readonly emit: (event: RelayEvent) => void;
  private readonly logger: Pick<Console, "warn" | "error">;
  private eventSeq = 0;

  constructor(
    private readonly sessions: FollowUpParentSession,
    options: DispatcherOptions = {},
  ) {
    this.maxConsecutiveAutoWakes = Math.max(
      1,
      Math.floor(options.maxConsecutiveAutoWakes ?? MAX_CONSECUTIVE_AUTO_WAKES),
    );
    this.outputTailChars = Math.max(
      1,
      Math.floor(options.outputTailChars ?? DEFAULT_OUTPUT_TAIL_CHARS),
    );
    this.emit = options.emit || (() => {});
    this.logger = options.logger || console;
  }

  async enqueue(job: JobView, output: string): Promise<boolean> {
    if (this.enqueuedJobIds.has(job.jobId)) return false;
    this.enqueuedJobIds.add(job.jobId);
    this.threadState(job.threadId).queued.push({ job, output });
    await this.flushThread(job.threadId);
    return true;
  }

  async handleThreadIdle(threadId: string): Promise<void> {
    await this.flushThread(threadId);
  }

  async handleUserMessage(threadId: string): Promise<void> {
    const state = this.threadState(threadId);
    state.autoWakeCount = 0;
    state.limitNotified = false;
    await this.flushThread(threadId);
  }

  private threadState(threadId: string): ThreadFollowUpState {
    let state = this.threads.get(threadId);
    if (!state) {
      state = {
        queued: [],
        autoWakeCount: 0,
        limitNotified: false,
        inFlight: null,
      };
      this.threads.set(threadId, state);
    }
    return state;
  }

  private flushThread(threadId: string): Promise<void> {
    const state = this.threadState(threadId);
    if (state.inFlight) return state.inFlight;

    const run = this.drain(threadId, state)
      .catch((error: unknown) => {
        this.logger.error(
          `[connector] background follow-up dispatcher failed for ${threadId}: ${errorText(error)}`,
        );
      })
      .finally(() => {
        if (state.inFlight === run) state.inFlight = null;
      });
    state.inFlight = run;
    return run;
  }

  private async drain(threadId: string, state: ThreadFollowUpState): Promise<void> {
    while (state.queued.length > 0) {
      if (state.autoWakeCount >= this.maxConsecutiveAutoWakes) {
        this.emitLimitReached(threadId, state);
        return;
      }

      let activity: ParentThreadActivity;
      try {
        activity = await this.sessions.probeParentActivity(threadId);
      } catch (error) {
        this.logger.warn(
          `[connector] failed to probe parent session ${threadId}: ${errorText(error)}`,
        );
        return;
      }
      if (activity !== "idle") return;

      const next = state.queued[0];
      try {
        const sent = await this.sessions.sendFollowUp(
          threadId,
          buildJobFollowUpMessage(next.job, next.output, this.outputTailChars),
          `job-followup-${next.job.jobId}`,
        );
        if (!sent) return;
      } catch (error) {
        this.emitSendFailed(threadId, next.job, error);
        return;
      }

      state.queued.shift();
      state.autoWakeCount += 1;
      if (state.autoWakeCount >= this.maxConsecutiveAutoWakes && state.queued.length > 0) {
        this.emitLimitReached(threadId, state);
      }
    }
  }

  private emitLimitReached(threadId: string, state: ThreadFollowUpState): void {
    if (state.limitNotified) return;
    state.limitNotified = true;
    const pendingJobIds = state.queued.map((entry) => entry.job.jobId);
    this.logger.warn(
      `[connector] automatic follow-up limit reached for ${threadId}; ${pendingJobIds.length} notification(s) remain queued until a user message resets the limit`,
    );
    this.emitEvent("job.followup.limit-reached", threadId, {
      maxConsecutiveAutoWakes: this.maxConsecutiveAutoWakes,
      autoWakeCount: state.autoWakeCount,
      pendingJobIds,
      message: "自动唤醒次数已达上限；后续通知保持排队，用户发送消息后重置。",
    });
  }

  private emitSendFailed(threadId: string, job: JobView, error: unknown): void {
    if (this.failureNotifiedJobIds.has(job.jobId)) return;
    this.failureNotifiedJobIds.add(job.jobId);
    const message = errorText(error);
    this.logger.warn(
      `[connector] failed to inject background follow-up ${job.jobId} into ${threadId}: ${message}`,
    );
    this.emitEvent("job.followup.failed", threadId, {
      jobId: job.jobId,
      label: job.label,
      error: message,
      message: "后台任务通知注入失败；将在父会话下次空闲或用户发送消息时重试。",
    });
  }

  private emitEvent(kind: string, threadId: string, payload: Record<string, unknown>): void {
    this.eventSeq += 1;
    const at = Date.now();
    try {
      this.emit({
        eventId: `${kind}-${threadId}-${at}-${this.eventSeq}`,
        threadId,
        kind,
        at,
        payload,
      });
    } catch (error) {
      this.logger.warn(`[connector] failed to emit ${kind}: ${errorText(error)}`);
    }
  }
}
