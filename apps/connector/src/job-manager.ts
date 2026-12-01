import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  JobKind,
  JobSnapshot,
  JobStatus,
  JobStreamEvent,
  JobView,
} from "@codex-remote/protocol";
import { assertAllowedCwd } from "./config.js";
import { ConnectorError } from "./errors.js";
import type { ModelConfigService } from "./model-config-service.js";
import type { SessionManager } from "./session-manager.js";

const MAX_OUTPUT_BYTES = 512 * 1024;
const MAX_JOBS_PER_THREAD = 40;
const MAX_GPT_JOB_PROMPT_CHARS = 50_000;
const SUBAGENT_CONTEXT_RULES = `Context budget rules:
- Use targeted searches and read only the relevant file ranges; do not dump whole large files or logs into the conversation.
- Prefer rg, sed, git diff and test summaries over pasting full output.
- Keep intermediate explanations short. Finish with changed files, verification results and remaining risks.`;

type StartJobInput = {
  threadId: string;
  kind: JobKind;
  label?: string;
  prompt?: string;
  command?: string;
  modelProvider?: string;
  model?: string;
  reasoningEffort?: string;
  writeAccess: boolean;
  allowGptUsage?: boolean;
};

type ManagedJob = {
  view: JobView;
  child: ChildProcessWithoutNullStreams;
  output: string;
  outputBytes: number;
  seq: number;
  stdoutBuffer: string;
  stderr: string;
  killRequested: boolean;
  killTimer: NodeJS.Timeout | null;
};

function now(): number {
  return Date.now();
}

function outputBytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function encodeUtf8(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function clipOutput(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= MAX_OUTPUT_BYTES) return value;
  return bytes.subarray(bytes.byteLength - MAX_OUTPUT_BYTES).toString("utf8");
}

function defaultLabel(kind: JobKind, input: string, siblingCount: number): string {
  const firstLine = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const prefix = kind === "subagent" ? "后台分析" : "后台命令";
  if (!firstLine) return `${prefix} ${siblingCount + 1}`;
  return firstLine.length > 64 ? `${firstLine.slice(0, 61)}…` : firstLine;
}

function jobView(job: ManagedJob): JobView {
  return { ...job.view };
}

export class JobManager {
  private readonly jobs = new Map<string, ManagedJob>();
  private shuttingDown = false;

  onEvent: (event: JobStreamEvent) => void = () => {};
  onSettled: (job: JobView) => void = () => {};

  constructor(
    private readonly sessions: SessionManager,
    private readonly modelConfig: ModelConfigService,
    private readonly allowedRoots: string[],
  ) {}

  list(threadId: string): { jobs: JobView[] } {
    return {
      jobs: [...this.jobs.values()]
        .filter((job) => job.view.threadId === threadId)
        .sort((left, right) => right.view.createdAt - left.view.createdAt)
        .map(jobView),
    };
  }

  snapshot(jobId: string, threadId?: string): JobSnapshot {
    const job = this.job(jobId, threadId);
    return {
      job: jobView(job),
      output: job.output,
      seq: job.seq,
    };
  }

  async start(input: StartJobInput): Promise<JobView> {
    if (this.shuttingDown) {
      throw new ConnectorError("INTERNAL", "Connector is shutting down");
    }
    const session = await this.sessions.resolveSession(input.threadId);
    const cwd = assertAllowedCwd(session.cwd, this.allowedRoots);
    const siblingCount = [...this.jobs.values()].filter(
      (job) => job.view.threadId === input.threadId,
    ).length;
    if (siblingCount >= MAX_JOBS_PER_THREAD) {
      throw new ConnectorError(
        "BAD_REQUEST",
        `This session already has ${MAX_JOBS_PER_THREAD} background jobs`,
      );
    }

    const commandText = input.kind === "command" ? input.command?.trim() || "" : "";
    const prompt = input.kind === "subagent" ? input.prompt?.trim() || "" : "";
    if (input.kind === "command" && !commandText) {
      throw new ConnectorError("BAD_REQUEST", "Command jobs require a command");
    }
    if (input.kind === "subagent" && !prompt) {
      throw new ConnectorError("BAD_REQUEST", "Subagent jobs require a prompt");
    }

    let executable: string;
    let args: string[];
    let env: NodeJS.ProcessEnv;
    let provider: string | null = null;
    let model: string | null = null;
    if (input.kind === "command") {
      executable = process.platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/bash";
      args = process.platform === "win32" ? ["/d", "/s", "/c", commandText] : ["-lc", commandText];
      env = { ...process.env };
    } else {
      const target = this.modelConfig.backgroundTarget(input.modelProvider, input.model);
      const usesGptQuota = target.providerId === "openai" || /^gpt-/i.test(target.modelId);
      if (usesGptQuota && !input.allowGptUsage) {
        throw new ConnectorError(
          "BAD_REQUEST",
          "GPT background jobs consume the ChatGPT Plus quota and require explicit confirmation",
        );
      }
      if (usesGptQuota && prompt.length > MAX_GPT_JOB_PROMPT_CHARS) {
        throw new ConnectorError(
          "BAD_REQUEST",
          `GPT background prompt is too large (${prompt.length}/${MAX_GPT_JOB_PROMPT_CHARS} characters); compress it or use DeepSeek`,
        );
      }
      const runtime = this.modelConfig.execConfig(target.providerId, target.modelId);
      provider = runtime.providerId;
      model = runtime.modelId;
      executable = process.env.CODEX_BIN || "codex";
      args = [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        "-C",
        cwd,
        "--sandbox",
        input.writeAccess ? "workspace-write" : "read-only",
        ...runtime.args,
        ...(input.reasoningEffort
          ? ["-c", `model_reasoning_effort=${JSON.stringify(input.reasoningEffort)}`]
          : []),
        `${SUBAGENT_CONTEXT_RULES}\n\n${prompt}`,
      ];
      env = runtime.env;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(executable, args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      throw new ConnectorError(
        "INTERNAL",
        `后台任务启动失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const createdAt = now();
    const jobId = `job_${randomUUID()}`;
    const job: ManagedJob = {
      view: {
        jobId,
        threadId: input.threadId,
        kind: input.kind,
        label: input.label?.trim() || defaultLabel(input.kind, prompt || commandText, siblingCount),
        status: "running",
        cwd,
        input: prompt || commandText,
        provider,
        model,
        reasoningEffort: input.reasoningEffort || null,
        writeAccess: input.writeAccess,
        exitCode: null,
        error: null,
        createdAt,
        startedAt: createdAt,
        finishedAt: null,
        updatedAt: createdAt,
        outputSize: 0,
      },
      child,
      output: "",
      outputBytes: 0,
      seq: 0,
      stdoutBuffer: "",
      stderr: "",
      killRequested: false,
      killTimer: null,
    };
    this.jobs.set(jobId, job);

    child.stdin.end();
    child.stdout.on("data", (chunk: Buffer | string) => {
      this.handleStdout(job, String(chunk));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      const text = String(chunk);
      job.stderr = clipOutput(`${job.stderr}${text}`);
      if (job.view.kind === "command") this.appendOutput(job, text);
    });
    child.on("error", (error) => {
      job.view.error = error.message;
    });
    child.on("close", (code, signal) => {
      this.settle(job, code, signal);
    });

    return jobView(job);
  }

  kill(jobId: string, threadId?: string, reason?: string): JobView {
    const job = this.job(jobId, threadId);
    if (job.view.status !== "running") return jobView(job);
    job.killRequested = true;
    this.appendOutput(
      job,
      `\n[已请求取消${reason?.trim() ? `：${reason.trim()}` : ""}]\n`,
    );
    try {
      if (process.platform === "win32" || !job.child.pid) {
        job.child.kill("SIGTERM");
      } else {
        process.kill(-job.child.pid, "SIGTERM");
      }
    } catch {
      job.child.kill("SIGTERM");
    }
    job.killTimer = setTimeout(() => {
      try {
        if (process.platform === "win32" || !job.child.pid) {
          job.child.kill("SIGKILL");
        } else {
          process.kill(-job.child.pid, "SIGKILL");
        }
      } catch {
        job.child.kill("SIGKILL");
      }
    }, 5_000);
    job.killTimer.unref();
    return jobView(job);
  }

  async stopAll(): Promise<void> {
    this.shuttingDown = true;
    for (const job of this.jobs.values()) {
      if (job.view.status !== "running") continue;
      try {
        if (process.platform === "win32" || !job.child.pid) {
          job.child.kill("SIGTERM");
        } else {
          process.kill(-job.child.pid, "SIGTERM");
        }
      } catch {
        job.child.kill("SIGTERM");
      }
    }
  }

  private job(jobId: string, threadId?: string): ManagedJob {
    const job = this.jobs.get(jobId);
    if (!job) throw new ConnectorError("NOT_FOUND", `Unknown background job: ${jobId}`);
    if (threadId && job.view.threadId !== threadId) {
      throw new ConnectorError("FORBIDDEN", "Background job belongs to another session");
    }
    return job;
  }

  private handleStdout(job: ManagedJob, text: string): void {
    if (job.view.kind === "command") {
      this.appendOutput(job, text);
      return;
    }
    job.stdoutBuffer += text;
    let newline = job.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = job.stdoutBuffer.slice(0, newline).replace(/\r$/, "");
      job.stdoutBuffer = job.stdoutBuffer.slice(newline + 1);
      if (line.trim()) this.handleCodexEvent(job, line);
      newline = job.stdoutBuffer.indexOf("\n");
    }
  }

  private handleCodexEvent(job: ManagedJob, line: string): void {
    let event: Record<string, any>;
    try {
      event = JSON.parse(line) as Record<string, any>;
    } catch {
      this.appendOutput(job, `${line}\n`);
      return;
    }
    if (event.type === "error" && event.message) {
      this.appendOutput(job, `\n[错误] ${String(event.message)}\n`);
      return;
    }
    if (event.type === "turn.failed") {
      const message = event.error?.message || event.message || "Codex turn failed";
      this.appendOutput(job, `\n[错误] ${String(message)}\n`);
      return;
    }
    if (event.type !== "item.completed" || !event.item) return;
    const item = event.item as Record<string, any>;
    if (item.type === "agent_message" && typeof item.text === "string") {
      this.appendOutput(job, `${item.text.trim()}\n`);
      return;
    }
    if (item.type === "command_execution" && typeof item.command === "string") {
      const status = item.exit_code == null ? "" : ` (exit ${item.exit_code})`;
      const output = typeof item.aggregated_output === "string"
        ? item.aggregated_output.trim()
        : typeof item.aggregatedOutput === "string"
          ? item.aggregatedOutput.trim()
          : "";
      this.appendOutput(
        job,
        `\n$ ${item.command}${status}\n${output ? `${output}\n` : ""}`,
      );
    }
  }

  private appendOutput(job: ManagedJob, text: string): void {
    if (!text) return;
    const next = clipOutput(`${job.output}${text}`);
    job.output = next;
    job.outputBytes = outputBytes(next);
    job.view.outputSize = job.outputBytes;
    job.view.updatedAt = now();
    const seq = ++job.seq;
    this.onEvent({
      jobId: job.view.jobId,
      threadId: job.view.threadId,
      event: {
        kind: "output",
        dataBase64: encodeUtf8(text),
        seq,
        at: job.view.updatedAt,
      },
    });
  }

  private settle(job: ManagedJob, code: number | null, signal: NodeJS.Signals | null): void {
    if (job.view.status !== "running") return;
    if (job.killTimer) clearTimeout(job.killTimer);
    job.killTimer = null;

    if (job.view.kind === "subagent") {
      if (job.stdoutBuffer.trim()) this.handleCodexEvent(job, job.stdoutBuffer.trim());
      if (code !== 0 && job.stderr.trim()) {
        this.appendOutput(job, `\n[stderr]\n${job.stderr.trim()}\n`);
      }
    } else if (code !== 0 && job.stderr.trim() && !job.output.includes(job.stderr.trim())) {
      this.appendOutput(job, `\n[stderr]\n${job.stderr.trim()}\n`);
    }

    const finishedAt = now();
    const status: JobStatus = job.killRequested
      ? "killed"
      : code === 0
        ? "succeeded"
        : "failed";
    job.view = {
      ...job.view,
      status,
      exitCode: code,
      finishedAt,
      updatedAt: finishedAt,
      error: status === "succeeded"
        ? null
        : status === "killed"
          ? "任务已取消"
          : signal
            ? `任务被信号 ${signal} 终止`
            : `任务退出码 ${code ?? "unknown"}`,
    };
    const seq = ++job.seq;
    this.onEvent({
      jobId: job.view.jobId,
      threadId: job.view.threadId,
      event: {
        kind: "settled",
        job: jobView(job),
        seq,
        at: finishedAt,
      },
    });
    this.onSettled(jobView(job));
  }
}
