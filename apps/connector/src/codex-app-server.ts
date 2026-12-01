import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import os from "node:os";
import readline from "node:readline";
import { CONNECTOR_VERSION } from "./build-info.js";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

export type CodexAppServerOptions = {
  launch?: () => { args: string[]; env: NodeJS.ProcessEnv };
  onNotification: (method: string, params: Record<string, unknown>) => void;
  onServerRequest: (
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ) => void;
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
};

export class CodexRpcError extends Error {
  constructor(
    readonly code: number | string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "CodexRpcError";
  }
}

export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stopping = false;
  private childExit: Promise<void> | null = null;

  constructor(private readonly options: CodexAppServerOptions) {}

  async start(): Promise<void> {
    const bin = process.env.CODEX_BIN || "codex";
    if (this.child) throw new Error("Codex app-server is already running");
    this.stopping = false;
    this.nextId = 1;
    const launch = this.options.launch?.() || {
      args: ["app-server", "--listen", "stdio://"],
      env: { ...process.env },
    };
    const child = spawn(bin, launch.args, {
      cwd: os.homedir(),
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => this.handleLine(line));
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.error(`[codex] ${text}`);
    });
    this.childExit = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
    });
    child.on("exit", (code, signal) => {
      const wasCurrent = this.child === child;
      if (wasCurrent) {
        this.child = null;
        this.childExit = null;
      }
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Codex app-server exited"));
      }
      this.pending.clear();
      if (!this.stopping && wasCurrent) this.options.onExit(code, signal);
    });
    child.on("error", (error) => {
      console.error(`[codex] failed to start: ${error.message}`);
    });

    try {
      await this.request("initialize", {
        clientInfo: {
          name: "codex_remote_connector",
          title: "Codex Remote Connector",
          version: CONNECTOR_VERSION,
        },
        capabilities: { experimentalApi: true },
      });
      this.notify("initialized", {});
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  request<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<T> {
    if (!this.child?.stdin.writable) {
      return Promise.reject(new Error("Codex app-server is not running"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.write({ method, params });
  }

  respond(id: string | number, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: string | number, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    const exited = this.childExit;
    child?.stdin.end();
    child?.kill("SIGTERM");
    if (!child || !exited) return;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        timer.unref();
      }),
    ]);
  }

  async restart(): Promise<void> {
    await this.stop();
    this.stopping = false;
    await this.start();
  }

  private write(message: unknown): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let message: Record<string, any>;
    try {
      message = JSON.parse(line) as Record<string, any>;
    } catch {
      console.error(`[codex] non-JSON output: ${line.slice(0, 500)}`);
      return;
    }

    if (message.id !== undefined && message.method) {
      this.options.onServerRequest(
        message.id as string | number,
        String(message.method),
        (message.params || {}) as Record<string, unknown>,
      );
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new CodexRpcError(
            message.error.code,
            String(message.error.message || "Codex request failed"),
            message.error.data,
          ),
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    if (message.method) {
      this.options.onNotification(
        String(message.method),
        (message.params || {}) as Record<string, unknown>,
      );
    }
  }
}
