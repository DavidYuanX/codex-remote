import { useCallback, useEffect, useRef, useState } from "react";
import {
  LoaderCircle,
  Plus,
  RotateCcw,
  SquareTerminal,
  X,
} from "lucide-react";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm } from "@xterm/xterm";
import type {
  TerminalSnapshot,
  TerminalStreamEvent,
  TerminalView,
} from "@codex-remote/protocol";
import type { useRelay } from "../useRelay";
import { classNames, createId, shortPath } from "../utils";
import "@xterm/xterm/css/xterm.css";

type TerminalPanelProps = {
  relay: ReturnType<typeof useRelay>;
  deviceId: string;
  threadId: string;
  title?: string;
  onClose: () => void;
};

type PendingTerminal = {
  key: string;
  label: string;
};

type TerminalShortcut = {
  label: string;
  sequence?: string;
  latch?: "ctrl" | "alt";
};

const TOUCH_TAP_SLOP = 24;

const TERMINAL_SHORTCUTS: TerminalShortcut[] = [
  { label: "ESC", sequence: "\x1b" },
  { label: "↑", sequence: "\x1b[A" },
  { label: "TAB", sequence: "\t" },
  { label: "ENTER", sequence: "\r" },
  { label: "^C", sequence: "\x03" },
  { label: "^U", sequence: "\x15" },
  { label: "^W", sequence: "\x17" },
  { label: "CTRL", latch: "ctrl" },
  { label: "←", sequence: "\x1b[D" },
  { label: "↓", sequence: "\x1b[B" },
  { label: "→", sequence: "\x1b[C" },
  { label: "HOME", sequence: "\x1b[H" },
  { label: "END", sequence: "\x1b[F" },
  { label: "^R", sequence: "\x12" },
  { label: "^L", sequence: "\x0c" },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function terminalControlCode(codePoint: number): number {
  if (codePoint >= 97 && codePoint <= 122) return codePoint - 96;
  if (codePoint >= 64 && codePoint <= 95) return codePoint - 64;
  if (codePoint === 32) return 0;
  if (codePoint === 47) return 31;
  if (codePoint === 63) return 127;
  return codePoint;
}

function applyTerminalModifiers(data: string, ctrl: boolean, alt: boolean): string {
  if (!data || (!ctrl && !alt)) return data;
  const modifier = 1 + (ctrl ? 4 : 0) + (alt ? 2 : 0);
  const final = data[data.length - 1] || "";
  if (/^\x1b(?:\[|O)[0-9;]*[ABCDHF]$/.test(data)) {
    return `\x1b[1;${modifier}${final}`;
  }
  const pageKey = /^\x1b\[([56])~$/.exec(data);
  if (pageKey) return `\x1b[${pageKey[1]};${modifier}~`;
  if (data === "\x1b") return data;

  let result = data;
  if (ctrl) {
    const first = result.codePointAt(0);
    if (first != null) {
      const controlled = terminalControlCode(first);
      if (controlled !== first) {
        result =
          String.fromCharCode(controlled) +
          result.slice(String.fromCodePoint(first).length);
      }
    }
  }
  if (alt) result = `\x1b${result}`;
  return result;
}

export function TerminalPanel({
  relay,
  deviceId,
  threadId,
  title,
  onClose,
}: TerminalPanelProps) {
  const [terminals, setTerminals] = useState<TerminalView[]>([]);
  const [pending, setPending] = useState<PendingTerminal[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const generationRef = useRef(0);
  const cancelledPendingRef = useRef(new Set<string>());
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const renameTimerRef = useRef<number | null>(null);

  const updateTerminal = useCallback(
    (terminalId: string, update: Partial<TerminalView>) => {
      setTerminals((previous) =>
        previous.map((terminal) =>
          terminal.terminalId === terminalId
            ? { ...terminal, ...update }
            : terminal,
        ),
      );
    },
    [],
  );

  const loadTerminals = useCallback(async () => {
    const generation = ++generationRef.current;
    setLoading(true);
    setError("");
    setTerminals([]);
    setPending([]);
    setActiveId(null);
    setEditingId(null);
    try {
      const result = await relay.sendRequest<{ terminals?: TerminalView[] }>(
        "terminal.list",
        { threadId },
        deviceId,
      );
      if (generation !== generationRef.current) return;
      const listed = Array.isArray(result.terminals) ? result.terminals : [];
      if (listed.length > 0) {
        setTerminals(listed);
        setActiveId(listed[0].terminalId);
        return;
      }

      const created = await relay.sendRequest<TerminalView>(
        "terminal.create",
        { threadId, cols: 100, rows: 30, label: "终端 1" },
        deviceId,
      );
      if (generation !== generationRef.current) return;
      setTerminals([created]);
      setActiveId(created.terminalId);
    } catch (failure) {
      if (generation === generationRef.current) setError(errorMessage(failure));
    } finally {
      if (generation === generationRef.current) setLoading(false);
    }
  }, [deviceId, relay.sendRequest, threadId]);

  useEffect(() => {
    void loadTerminals();
    return () => {
      generationRef.current += 1;
    };
  }, [loadTerminals, reloadKey]);

  useEffect(
    () => () => {
      if (renameTimerRef.current != null) {
        window.clearTimeout(renameTimerRef.current);
      }
    },
    [],
  );

  async function addTerminal(): Promise<void> {
    if (creating) return;
    const label = `终端 ${terminals.length + pending.length + 1}`;
    const key = `pending-${createId()}`;
    setCreating(true);
    setError("");
    setPending((previous) => [...previous, { key, label }]);
    try {
      const created = await relay.sendRequest<TerminalView>(
        "terminal.create",
        { threadId, cols: 100, rows: 30, label },
        deviceId,
      );
      if (cancelledPendingRef.current.has(key)) {
        await relay
          .sendRequest("terminal.close", { terminalId: created.terminalId, threadId }, deviceId)
          .catch(() => undefined);
        return;
      }
      setTerminals((previous) => [...previous, created]);
      setActiveId(created.terminalId);
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      cancelledPendingRef.current.delete(key);
      setPending((previous) => previous.filter((entry) => entry.key !== key));
      setCreating(false);
    }
  }

  function cancelPending(key: string): void {
    cancelledPendingRef.current.add(key);
    setPending((previous) => previous.filter((entry) => entry.key !== key));
  }

  async function closeTerminal(terminalId: string): Promise<void> {
    cancelScheduledRename();
    setError("");
    try {
      await relay.sendRequest("terminal.close", { terminalId, threadId }, deviceId);
      const currentIndex = terminals.findIndex(
        (terminal) => terminal.terminalId === terminalId,
      );
      const remaining = terminals.filter(
        (terminal) => terminal.terminalId !== terminalId,
      );
      setTerminals(remaining);
      if (activeId === terminalId) {
        const next =
          remaining[Math.min(Math.max(currentIndex, 0), remaining.length - 1)] ||
          remaining[0] ||
          null;
        setActiveId(next?.terminalId || null);
      }
      if (editingId === terminalId) setEditingId(null);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  function startRename(terminal: TerminalView): void {
    setEditingId(terminal.terminalId);
    setRenameDraft(terminal.label);
  }

  function cancelScheduledRename(): void {
    if (renameTimerRef.current == null) return;
    window.clearTimeout(renameTimerRef.current);
    renameTimerRef.current = null;
  }

  function scheduleRename(terminal: TerminalView): void {
    cancelScheduledRename();
    renameTimerRef.current = window.setTimeout(() => {
      renameTimerRef.current = null;
      startRename(terminal);
    }, 180);
  }

  async function commitRename(terminal: TerminalView): Promise<void> {
    const label = renameDraft.trim();
    setEditingId(null);
    if (!label || label === terminal.label) return;
    try {
      const updated = await relay.sendRequest<TerminalView>(
        "terminal.rename",
        { terminalId: terminal.terminalId, label, threadId },
        deviceId,
      );
      updateTerminal(terminal.terminalId, updated);
    } catch (failure) {
      setError(errorMessage(failure));
    }
  }

  function handleTabKeys(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    if (terminals.length === 0) return;
    event.preventDefault();
    const currentIndex = Math.max(
      0,
      terminals.findIndex((terminal) => terminal.terminalId === activeId),
    );
    let nextIndex = currentIndex;
    if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + terminals.length) % terminals.length;
    } else if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % terminals.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = terminals.length - 1;
    }
    const next = terminals[nextIndex];
    if (!next) return;
    setActiveId(next.terminalId);
    window.requestAnimationFrame(() =>
      tabRefs.current.get(next.terminalId)?.focus(),
    );
  }

  function handleTabWheel(event: React.WheelEvent<HTMLDivElement>): void {
    const delta =
      Math.abs(event.deltaY) >= Math.abs(event.deltaX)
        ? event.deltaY
        : event.deltaX;
    if (!delta) return;
    event.currentTarget.scrollLeft += delta;
    event.preventDefault();
  }

  const activeTerminal =
    terminals.find((terminal) => terminal.terminalId === activeId) || null;

  return (
    <aside className="terminal-pane" aria-label="命令行">
      <header className="terminal-head">
        <div className="terminal-title">
          <SquareTerminal size={15} />
          <strong>命令行</strong>
          <span title={title}>{title || shortPath(activeTerminal?.cwd || "")}</span>
        </div>

        <div className="terminal-tabbar">
          <div
            className="terminal-tabs"
            role="tablist"
            aria-label="终端标签"
            onKeyDown={handleTabKeys}
            onWheel={handleTabWheel}
          >
            {terminals.map((terminal) =>
              editingId === terminal.terminalId ? (
                <input
                  key={terminal.terminalId}
                  className="terminal-tab terminal-tab-input"
                  value={renameDraft}
                  autoFocus
                  aria-label="重命名终端"
                  onChange={(event) => setRenameDraft(event.target.value)}
                  onBlur={() => void commitRename(terminal)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      event.currentTarget.blur();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      setRenameDraft(terminal.label);
                      event.currentTarget.blur();
                    }
                  }}
                />
              ) : (
                <div
                  key={terminal.terminalId}
                  className={classNames(
                    "terminal-tab",
                    activeId === terminal.terminalId && "active",
                    terminal.status === "exited" && "exited",
                  )}
                >
                  <button
                    ref={(element) => {
                      if (element) tabRefs.current.set(terminal.terminalId, element);
                      else tabRefs.current.delete(terminal.terminalId);
                    }}
                    type="button"
                    role="tab"
                    aria-selected={activeId === terminal.terminalId}
                    tabIndex={activeId === terminal.terminalId ? 0 : -1}
                    className="terminal-tab-main"
                    onClick={(event) => {
                      if (event.detail >= 3) {
                        cancelScheduledRename();
                        void closeTerminal(terminal.terminalId);
                        return;
                      }
                      setActiveId(terminal.terminalId);
                    }}
                    onAuxClick={(event) => {
                      if (event.button !== 1) return;
                      event.preventDefault();
                      void closeTerminal(terminal.terminalId);
                    }}
                    onMouseDown={(event) => {
                      if (event.button === 1) event.preventDefault();
                    }}
                    onDoubleClick={() => scheduleRename(terminal)}
                    title={`${terminal.label} · 双击重命名 · 中键关闭`}
                  >
                    <span className="terminal-tab-dot" />
                    <span>{terminal.label}</span>
                  </button>
                  <button
                    type="button"
                    className="terminal-tab-close"
                    onClick={() => void closeTerminal(terminal.terminalId)}
                    title="关闭终端"
                    aria-label={`关闭 ${terminal.label}`}
                  >
                    <X size={11} />
                  </button>
                </div>
              ),
            )}
            {pending.map((entry) => (
              <div key={entry.key} className="terminal-tab pending">
                <span className="terminal-tab-main">
                  <LoaderCircle size={11} className="spin" />
                  <span>{entry.label}</span>
                </span>
                <button
                  type="button"
                  className="terminal-tab-close"
                  onClick={() => cancelPending(entry.key)}
                  title="取消创建"
                  aria-label="取消创建终端"
                >
                  <X size={11} />
                </button>
              </div>
            ))}
          </div>
          <button
            type="button"
            className="terminal-tab-add"
            onClick={() => void addTerminal()}
            disabled={creating || loading}
            title="新建终端"
            aria-label="新建终端"
          >
            {creating ? (
              <LoaderCircle size={14} className="spin" />
            ) : (
              <Plus size={14} />
            )}
          </button>
        </div>

        <div className="terminal-head-actions">
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            title="收起命令行（终端会继续运行）"
            aria-label="收起命令行"
          >
            <X size={17} />
          </button>
        </div>
      </header>

      {error ? (
        <div className="terminal-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setReloadKey((value) => value + 1)}>
            <RotateCcw size={12} /> 重试
          </button>
        </div>
      ) : null}

      <div className="terminal-body">
        {loading ? (
          <div className="terminal-empty">
            <LoaderCircle size={20} className="spin" />
            <span>正在连接工作机终端</span>
          </div>
        ) : terminals.length > 0 ? (
          <div className="terminal-layers">
            {terminals.map((terminal) => {
              const active = terminal.terminalId === activeId;
              return (
                <div
                  key={`${deviceId}:${terminal.terminalId}`}
                  className={classNames("terminal-layer", active && "active")}
                  aria-hidden={!active}
                >
                  <TerminalXterm
                    relay={relay}
                    deviceId={deviceId}
                    threadId={threadId}
                    terminal={terminal}
                    active={active}
                    onTerminalUpdate={updateTerminal}
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <div className="terminal-empty">
            <SquareTerminal size={22} />
            <span>没有打开的终端</span>
            <button type="button" className="button secondary" onClick={() => void addTerminal()}>
              <Plus size={14} /> 新建终端
            </button>
          </div>
        )}
      </div>

      {activeTerminal ? (
        <footer className="terminal-foot">
          <span>{shortPath(activeTerminal.cwd)}</span>
          <span>{activeTerminal.shell}</span>
          <span className={activeTerminal.status === "running" ? "is-running" : "is-exited"}>
            {activeTerminal.status === "running"
              ? "运行中"
              : `已退出${activeTerminal.exitCode == null ? "" : ` (${activeTerminal.exitCode})`}`}
          </span>
          <span>{activeTerminal.cols}×{activeTerminal.rows}</span>
        </footer>
      ) : null}
    </aside>
  );
}

function TerminalXterm({
  relay,
  deviceId,
  threadId,
  terminal,
  active,
  onTerminalUpdate,
}: {
  relay: ReturnType<typeof useRelay>;
  deviceId: string;
  threadId: string;
  terminal: TerminalView;
  active: boolean;
  onTerminalUpdate: (terminalId: string, update: Partial<TerminalView>) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<XTerm | null>(null);
  const updateRef = useRef(onTerminalUpdate);
  updateRef.current = onTerminalUpdate;
  const inputSinkRef = useRef<((data: string) => void) | null>(null);
  const ctrlLatchedRef = useRef(false);
  const altLatchedRef = useRef(false);
  const [streamError, setStreamError] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [ctrlLatched, setCtrlLatched] = useState(false);
  const [altLatched, setAltLatched] = useState(false);
  const [inputOpen, setInputOpen] = useState(false);
  const [inputDraft, setInputDraft] = useState("");
  const inputEditorRef = useRef<HTMLTextAreaElement | null>(null);
  const sendRequest = relay.sendRequest;
  const subscribeTerminal = relay.subscribeTerminal;
  const syncEpoch = relay.syncEpoch;

  function clearLatchedModifiers(): void {
    ctrlLatchedRef.current = false;
    altLatchedRef.current = false;
    setCtrlLatched(false);
    setAltLatched(false);
  }

  const focusTerminal = useCallback((force = false): void => {
    const textarea = hostRef.current?.querySelector<HTMLTextAreaElement>(
      ".xterm-helper-textarea",
    );
    if (force && textarea && document.activeElement === textarea) {
      textarea.blur();
    }
    if (terminalRef.current) terminalRef.current.focus();
    else textarea?.focus({ preventScroll: true });
  }, []);

  function sendShortcut(shortcut: TerminalShortcut): void {
    if (shortcut.latch) {
      const next = !(
        shortcut.latch === "ctrl" ? ctrlLatchedRef.current : altLatchedRef.current
      );
      if (shortcut.latch === "ctrl") {
        ctrlLatchedRef.current = next;
        setCtrlLatched(next);
      } else {
        altLatchedRef.current = next;
        setAltLatched(next);
      }
      // Do not focus xterm here: tapping a modifier key must not summon the
      // mobile soft keyboard by itself.
      return;
    }

    const data = applyTerminalModifiers(
      shortcut.sequence || "",
      ctrlLatchedRef.current,
      altLatchedRef.current,
    );
    clearLatchedModifiers();
    inputSinkRef.current?.(data);
    // Shortcut taps send terminal input directly. Focusing the helper textarea
    // here would reopen the soft keyboard after every arrow/Tab/Enter press.
  }

  function openInputEditor(): void {
    setInputOpen(true);
  }

  function commitInput(execute: boolean): void {
    if (!inputDraft) return;
    const newline = execute && !inputDraft.endsWith("\n") ? "\n" : "";
    inputSinkRef.current?.(inputDraft + newline);
    setInputDraft("");
    setInputOpen(false);
    window.setTimeout(() => focusTerminal(true), 0);
  }

  useEffect(() => {
    if (!inputOpen) return;
    const timer = window.setTimeout(() => {
      inputEditorRef.current?.focus({ preventScroll: true });
    }, 30);
    return () => window.clearTimeout(timer);
  }, [inputOpen]);

  useEffect(() => {
    if (!active) {
      ctrlLatchedRef.current = false;
      altLatchedRef.current = false;
      setCtrlLatched(false);
      setAltLatched(false);
      return;
    }
    focusTerminal();
  }, [active, focusTerminal]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let ready = false;
    let lastSeq = -1;
    let exited = terminal.status === "exited";
    let inputBuffer = "";
    let inputTimer: number | null = null;
    let resizeTimer: number | null = null;
    let resizeFrame: number | null = null;
    let lastSize = "";
    const queued: TerminalStreamEvent[] = [];

    const xterm = new XTerm({
      cursorBlink: true,
      cursorStyle: "block",
      fontFamily: '"SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 12.5,
      lineHeight: 1.16,
      scrollback: 8000,
      convertEol: true,
      allowProposedApi: true,
      theme: {
        background: "#09090b",
        foreground: "#d4d4d8",
        cursor: "#67d98b",
        cursorAccent: "#09090b",
        selectionBackground: "rgba(103, 217, 139, 0.24)",
        black: "#18181b",
        red: "#f07178",
        green: "#67d98b",
        yellow: "#e6c07b",
        blue: "#82aaff",
        magenta: "#c792ea",
        cyan: "#89ddff",
        white: "#d4d4d8",
        brightBlack: "#52525b",
        brightRed: "#ff8b92",
        brightGreen: "#8ceaa7",
        brightYellow: "#f1d28d",
        brightBlue: "#9cc0ff",
        brightMagenta: "#d9a9f5",
        brightCyan: "#a6e8ff",
        brightWhite: "#f4f4f5",
      },
    });
    const fit = new FitAddon();
    const webLinks = new WebLinksAddon((event, uri) => {
      event.preventDefault();
      window.open(uri, "_blank", "noopener,noreferrer");
    });
    xterm.loadAddon(fit);
    xterm.loadAddon(webLinks);
    xterm.open(host);
    terminalRef.current = xterm;
    xterm.options.disableStdin = exited;

    const cellHeight = (): number => {
      const screen = host.querySelector<HTMLElement>(".xterm-screen");
      const height = screen?.getBoundingClientRect().height || host.clientHeight;
      return Math.max(1, height / Math.max(1, xterm.rows));
    };

    let touch: {
      startX: number;
      startY: number;
      lastY: number;
      moved: boolean;
    } | null = null;
    let scrollRemainder = 0;

    const handleTouchStart = (event: TouchEvent): void => {
      if (event.touches.length !== 1) {
        touch = null;
        return;
      }
      const point = event.touches[0];
      scrollRemainder = 0;
      touch = {
        startX: point.clientX,
        startY: point.clientY,
        lastY: point.clientY,
        moved: false,
      };
    };

    const handleTouchMove = (event: TouchEvent): void => {
      if (!touch || event.touches.length !== 1) return;
      const point = event.touches[0];
      const totalX = Math.abs(point.clientX - touch.startX);
      const totalY = Math.abs(point.clientY - touch.startY);
      if (!touch.moved) {
        if (totalY < TOUCH_TAP_SLOP && totalX < TOUCH_TAP_SLOP) return;
        touch.moved = true;
      }
      if (event.cancelable) event.preventDefault();
      if (totalY < totalX) {
        touch.lastY = point.clientY;
        return;
      }
      scrollRemainder -= (point.clientY - touch.lastY) / cellHeight();
      touch.lastY = point.clientY;
      const lines = Math.trunc(scrollRemainder);
      if (!lines) return;
      scrollRemainder -= lines;
      xterm.scrollLines(lines);
    };

    const handleTouchEnd = (event: TouchEvent): void => {
      const gesture = touch;
      touch = null;
      if (!gesture || gesture.moved) return;
      const point = event.changedTouches[0];
      if (!point) return;
      const moved = Math.hypot(point.clientX - gesture.startX, point.clientY - gesture.startY);
      if (moved <= TOUCH_TAP_SLOP) focusTerminal(true);
    };

    const handleTouchCancel = (): void => {
      touch = null;
    };

    host.addEventListener("touchstart", handleTouchStart, { passive: true });
    host.addEventListener("touchmove", handleTouchMove, { passive: false });
    host.addEventListener("touchend", handleTouchEnd, { passive: true });
    host.addEventListener("touchcancel", handleTouchCancel, { passive: true });

    const markExited = (exitCode: number | null): void => {
      if (exited) return;
      exited = true;
      xterm.options.disableStdin = true;
      xterm.writeln("");
      xterm.writeln(
        `\x1b[2m[进程已退出${exitCode == null ? "" : `，代码 ${exitCode}`}]\x1b[0m`,
      );
      updateRef.current(terminal.terminalId, { status: "exited", exitCode });
    };

    const writeEvent = (event: TerminalStreamEvent): void => {
      if (event.event.seq <= lastSeq) return;
      lastSeq = event.event.seq;
      if (event.event.kind === "output") {
        xterm.write(base64ToBytes(event.event.dataBase64));
      } else if (event.event.kind === "exit") {
        markExited(event.event.exitCode);
      } else if (event.event.kind === "closed") {
        exited = true;
        xterm.options.disableStdin = true;
        setStreamError("终端已关闭");
      }
    };

    const applyLive = (event: TerminalStreamEvent): void => {
      if (ready) writeEvent(event);
      else {
        if (queued.length >= 2_000) queued.shift();
        queued.push(event);
      }
    };

    const unsubscribe = subscribeTerminal((event) => {
      if (disposed) return;
      if (event.deviceId && event.deviceId !== deviceId) return;
      if (event.threadId !== threadId || event.terminalId !== terminal.terminalId) return;
      applyLive(event);
    });

    const flushInput = (): void => {
      inputTimer = null;
      if (!inputBuffer || exited || disposed) {
        inputBuffer = "";
        return;
      }
      const dataBase64 = utf8ToBase64(inputBuffer);
      inputBuffer = "";
      void sendRequest("terminal.write", { terminalId: terminal.terminalId, dataBase64, threadId }, deviceId)
        .catch((failure) => {
          if (!disposed) setStreamError(errorMessage(failure));
        });
    };

    const queueInput = (data: string): void => {
      if (!data || exited || disposed) return;
      inputBuffer += data;
      if (inputTimer == null) inputTimer = window.setTimeout(flushInput, 8);
    };
    inputSinkRef.current = queueInput;

    const inputDisposable = xterm.onData((data) => {
      const modified = applyTerminalModifiers(
        data,
        ctrlLatchedRef.current,
        altLatchedRef.current,
      );
      if (ctrlLatchedRef.current || altLatchedRef.current) {
        clearLatchedModifiers();
      }
      queueInput(modified);
    });

    const fitAndResize = (): void => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        return;
      }
      const size = `${xterm.cols}x${xterm.rows}`;
      if (size === lastSize || xterm.cols < 20 || xterm.rows < 5) return;
      lastSize = size;
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        if (disposed) return;
        void sendRequest(
          "terminal.resize",
          { terminalId: terminal.terminalId, cols: xterm.cols, rows: xterm.rows, threadId },
          deviceId,
        )
          .catch(() => undefined);
      }, 140);
    };

    const resizeObserver = new ResizeObserver(() => {
      if (resizeFrame != null) cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => {
        resizeFrame = null;
        fitAndResize();
      });
    });
    resizeObserver.observe(host);
    fitAndResize();
    if (active) focusTerminal();

    void sendRequest<TerminalSnapshot>(
      "terminal.snapshot",
      { terminalId: terminal.terminalId, threadId },
      deviceId,
    )
      .then((snapshot) => {
        if (disposed) return;
        xterm.reset();
        xterm.write(base64ToBytes(snapshot.dataBase64));
        lastSeq = snapshot.seq;
        ready = true;
        if (snapshot.terminal.status === "exited") {
          markExited(snapshot.terminal.exitCode);
        }
        updateRef.current(terminal.terminalId, snapshot.terminal);
        for (const event of queued.splice(0)) writeEvent(event);
        fitAndResize();
      })
      .catch((failure) => {
        if (!disposed) setStreamError(errorMessage(failure));
      });

    return () => {
      disposed = true;
      inputSinkRef.current = null;
      terminalRef.current = null;
      unsubscribe();
      resizeObserver.disconnect();
      if (resizeFrame != null) cancelAnimationFrame(resizeFrame);
      if (resizeTimer != null) window.clearTimeout(resizeTimer);
      if (inputTimer != null) window.clearTimeout(inputTimer);
      host.removeEventListener("touchstart", handleTouchStart);
      host.removeEventListener("touchmove", handleTouchMove);
      host.removeEventListener("touchend", handleTouchEnd);
      host.removeEventListener("touchcancel", handleTouchCancel);
      inputDisposable.dispose();
      xterm.dispose();
    };
  }, [
    deviceId,
    reloadKey,
    sendRequest,
    subscribeTerminal,
    syncEpoch,
    terminal.terminalId,
    threadId,
  ]);

  return (
    <div className={classNames("terminal-xterm", active && "active")}>
      <div className="terminal-host-wrap">
        <div
          ref={hostRef}
          className="terminal-host"
          onClick={() => focusTerminal()}
        />
        {streamError ? (
          <div className="terminal-stream-error" role="alert">
            <span>{streamError}</span>
            <button
              type="button"
              onClick={() => {
                setStreamError("");
                setReloadKey((value) => value + 1);
              }}
            >
              <RotateCcw size={12} /> 重新连接
            </button>
          </div>
        ) : null}
      </div>

      <div className="terminal-keybar" role="toolbar" aria-label="终端快捷键">
        <button
          type="button"
          className="terminal-key"
          title="打开可长按粘贴和自由移动光标的输入板"
          onClick={openInputEditor}
        >
          输入
        </button>
        {TERMINAL_SHORTCUTS.map((shortcut) => {
          const latched =
            shortcut.latch === "ctrl"
              ? ctrlLatched
              : shortcut.latch === "alt"
                ? altLatched
                : false;
          return (
            <button
              key={shortcut.latch || shortcut.label}
              type="button"
              className={classNames("terminal-key", latched && "is-latched")}
              aria-pressed={shortcut.latch ? latched : undefined}
              title={
                shortcut.latch === "ctrl"
                  ? "下一次输入附加 Ctrl"
                  : shortcut.latch === "alt"
                    ? "下一次输入附加 Alt"
                    : `发送 ${shortcut.label}`
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => sendShortcut(shortcut)}
            >
              {shortcut.label}
            </button>
          );
        })}
      </div>

      {/* The MIT xterm terminal relies on xterm's hidden textarea and has no
          mobile line editor. This sheet is the only custom mobile input layer. */}
      {inputOpen ? (
        <div
          className="terminal-input-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setInputOpen(false);
          }}
        >
          <section
            className="terminal-input-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="terminal-input-title"
          >
            <header className="terminal-input-head">
              <div>
                <h2 id="terminal-input-title">终端输入板</h2>
                <p>这里可以长按粘贴、拖动光标和修改长命令。</p>
              </div>
              <button
                type="button"
                className="terminal-input-close"
                onClick={() => setInputOpen(false)}
                aria-label="关闭终端输入板"
              >
                <X size={18} />
              </button>
            </header>
            <textarea
              ref={inputEditorRef}
              className="terminal-input-editor"
              autoFocus
              value={inputDraft}
              onChange={(event) => setInputDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setInputOpen(false);
                } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  commitInput(true);
                }
              }}
              rows={6}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              placeholder="在这里输入或长按粘贴命令…"
            />
            <div className="terminal-input-actions">
              <button
                type="button"
                className="terminal-input-secondary"
                onClick={() => setInputDraft("")}
                disabled={!inputDraft}
              >
                清空
              </button>
              <button
                type="button"
                className="terminal-input-secondary"
                onClick={() => commitInput(false)}
                disabled={!inputDraft}
              >
                仅发送
              </button>
              <button
                type="button"
                className="terminal-input-primary"
                onClick={() => commitInput(true)}
                disabled={!inputDraft}
              >
                发送并回车
              </button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
