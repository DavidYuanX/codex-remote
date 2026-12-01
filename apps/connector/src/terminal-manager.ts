import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { spawn, type IPty } from "node-pty";
import type {
  TerminalSnapshot,
  TerminalStreamEvent,
  TerminalView,
} from "@codex-remote/protocol";
import { assertAllowedCwd } from "./config.js";
import { ConnectorError } from "./errors.js";
import type { SessionManager } from "./session-manager.js";

const DEFAULT_SCROLLBACK_BYTES = 512 * 1024;

type ReplayChunk = {
  seq: number;
  data: string;
  bytes: number;
};

type ManagedTerminal = {
  pty: IPty | null;
  view: TerminalView;
  seq: number;
  replay: ReplayChunk[];
  replayBytes: number;
  closed: boolean;
};

function terminalView(terminal: ManagedTerminal): TerminalView {
  return { ...terminal.view };
}

function outputBytes(data: string): number {
  return Buffer.byteLength(data, "utf8");
}

function encodeUtf8(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function ensurePtyHelperExecutable(): void {
  try {
    const require = createRequire(import.meta.url);
    const packageRoot = path.dirname(require.resolve("node-pty/package.json"));
    const candidates = [
      path.join(packageRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
      path.join(packageRoot, "build", "Release", "spawn-helper"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      const mode = statSync(candidate).mode;
      if ((mode & 0o111) === 0) chmodSync(candidate, 0o755);
    }
  } catch (error) {
    console.warn(
      `[connector] unable to verify node-pty spawn-helper permissions: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function shellEnvironment(shell: string): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.SHELL = shell;
  return env;
}

export class TerminalManager {
  private readonly terminals = new Map<string, ManagedTerminal>();
  private shuttingDown = false;

  onEvent: (event: TerminalStreamEvent) => void = () => {};

  constructor(
    private readonly sessions: SessionManager,
    private readonly deviceId: string,
    private readonly allowedRoots: string[],
    private readonly scrollbackBytes = DEFAULT_SCROLLBACK_BYTES,
  ) {
    ensurePtyHelperExecutable();
  }

  list(threadId: string): { terminals: TerminalView[] } {
    return {
      terminals: [...this.terminals.values()]
        .filter((terminal) => terminal.view.threadId === threadId)
        .sort((left, right) => left.view.createdAt - right.view.createdAt)
        .map(terminalView),
    };
  }

  async create(input: {
    threadId: string;
    cols: number;
    rows: number;
    label?: string;
  }): Promise<TerminalView> {
    if (this.shuttingDown) {
      throw new ConnectorError("INTERNAL", "Connector is shutting down");
    }
    const session = await this.sessions.resolveSession(input.threadId);
    const cwd = assertAllowedCwd(session.cwd, this.allowedRoots);
    const shell =
      process.env.SHELL ||
      (process.platform === "win32"
        ? process.env.ComSpec || "cmd.exe"
        : "/bin/bash");
    const terminalId = `term_${randomUUID()}`;
    const siblingCount = [...this.terminals.values()].filter(
      (terminal) => terminal.view.threadId === input.threadId,
    ).length;
    let pty: IPty;
    try {
      pty = spawn(shell, [], {
        name: "xterm-256color",
        encoding: "utf8",
        cwd,
        env: shellEnvironment(shell),
        cols: input.cols,
        rows: input.rows,
      });
    } catch (error) {
      throw new ConnectorError(
        "INTERNAL",
        `终端启动失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const terminal: ManagedTerminal = {
      pty,
      seq: 0,
      replay: [],
      replayBytes: 0,
      closed: false,
      view: {
        terminalId,
        threadId: input.threadId,
        label: input.label?.trim() || `Terminal ${siblingCount + 1}`,
        cwd,
        shell,
        cols: input.cols,
        rows: input.rows,
        status: "running",
        exitCode: null,
        createdAt: Date.now(),
      },
    };
    this.terminals.set(terminalId, terminal);

    pty.onData((data) => {
      if (terminal.closed || this.terminals.get(terminalId) !== terminal) return;
      const seq = ++terminal.seq;
      this.appendReplay(terminal, { seq, data, bytes: outputBytes(data) });
      this.emit({
        terminalId,
        threadId: input.threadId,
        event: {
          kind: "output",
          dataBase64: encodeUtf8(data),
          seq,
          at: Date.now(),
        },
      });
    });

    pty.onExit(({ exitCode, signal }) => {
      if (terminal.closed || this.terminals.get(terminalId) !== terminal) return;
      terminal.pty = null;
      terminal.view = {
        ...terminal.view,
        status: "exited",
        exitCode: Number.isInteger(exitCode) ? exitCode : null,
      };
      const seq = ++terminal.seq;
      this.emit({
        terminalId,
        threadId: input.threadId,
        event: {
          kind: "exit",
          exitCode: terminal.view.exitCode,
          signal: signal == null ? null : Number(signal),
          seq,
          at: Date.now(),
        },
      });
    });

    return terminalView(terminal);
  }

  snapshot(terminalId: string): TerminalSnapshot {
    const terminal = this.requireTerminal(terminalId);
    return {
      terminal: terminalView(terminal),
      dataBase64: Buffer.from(
        terminal.replay.map((chunk) => chunk.data).join(""),
        "utf8",
      ).toString("base64"),
      seq: terminal.seq,
      replayFromSeq: terminal.replay[0]?.seq ?? terminal.seq,
    };
  }

  write(terminalId: string, dataBase64: string): { written: boolean } {
    const terminal = this.requireTerminal(terminalId);
    if (!terminal.pty) return { written: false };
    terminal.pty.write(Buffer.from(dataBase64, "base64"));
    return { written: true };
  }

  resize(terminalId: string, cols: number, rows: number): TerminalView {
    const terminal = this.requireTerminal(terminalId);
    terminal.view = { ...terminal.view, cols, rows };
    if (terminal.pty) terminal.pty.resize(cols, rows);
    return terminalView(terminal);
  }

  rename(terminalId: string, label: string): TerminalView {
    const terminal = this.requireTerminal(terminalId);
    const trimmed = label.trim();
    if (!trimmed) throw new ConnectorError("BAD_REQUEST", "Terminal label is required");
    terminal.view = { ...terminal.view, label: trimmed };
    return terminalView(terminal);
  }

  close(terminalId: string): { closed: boolean } {
    const terminal = this.requireTerminal(terminalId);
    terminal.closed = true;
    this.terminals.delete(terminalId);
    const pty = terminal.pty;
    terminal.pty = null;
    if (pty) {
      try {
        pty.kill();
      } catch {
        // The process may have exited between the lookup and the kill.
      }
    }
    const seq = ++terminal.seq;
    this.emit({
      terminalId,
      threadId: terminal.view.threadId,
      event: { kind: "closed", seq, at: Date.now() },
    });
    return { closed: true };
  }

  shutdown(): void {
    this.shuttingDown = true;
    for (const terminal of this.terminals.values()) {
      terminal.closed = true;
      const pty = terminal.pty;
      terminal.pty = null;
      if (!pty) continue;
      try {
        pty.kill();
      } catch {
        // Best-effort shutdown.
      }
    }
    this.terminals.clear();
  }

  private requireTerminal(terminalId: string): ManagedTerminal {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      throw new ConnectorError("NOT_FOUND", "Terminal not found");
    }
    return terminal;
  }

  private appendReplay(terminal: ManagedTerminal, chunk: ReplayChunk): void {
    terminal.replay.push(chunk);
    terminal.replayBytes += chunk.bytes;
    while (
      terminal.replayBytes > this.scrollbackBytes &&
      terminal.replay.length > 1
    ) {
      const removed = terminal.replay.shift();
      if (!removed) break;
      terminal.replayBytes -= removed.bytes;
    }
  }

  private emit(event: TerminalStreamEvent): void {
    try {
      this.onEvent({ ...event, deviceId: this.deviceId });
    } catch (error) {
      console.error(
        `[connector] terminal event forward failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
