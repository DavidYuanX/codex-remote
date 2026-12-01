import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ClientRequestMethod,
  DeviceSummary,
  JobStreamEvent,
  RelayClientEvent,
  RelayError,
  SessionSummary,
  TerminalStreamEvent,
} from "@codex-remote/protocol";
import { createId } from "./utils";

export type RelayStatus = "connecting" | "open" | "offline";

export class RelayRequestError extends Error {
  constructor(readonly relayError: RelayError) {
    super(relayError.message);
    this.name = "RelayRequestError";
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
};

const CONNECT_WAIT_MS = 10_000;

export function useRelay(enabled: boolean) {
  const [status, setStatus] = useState<RelayStatus>("connecting");
  const [syncEpoch, setSyncEpoch] = useState(0);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [online, setOnline] = useState(false);
  const socketRef = useRef<WebSocket | null>(null);
  const pendingRef = useRef(new Map<string, Pending>());
  const listenersRef = useRef(new Set<(event: RelayClientEvent) => void>());
  const terminalListenersRef = useRef(
    new Set<(event: TerminalStreamEvent) => void>(),
  );
  const jobListenersRef = useRef(
    new Set<(event: JobStreamEvent) => void>(),
  );
  const reconnectRef = useRef<number | null>(null);
  const reconnectNowRef = useRef(false);
  const connectRef = useRef<(() => void) | null>(null);
  const lastSeqRef = useRef(0);
  const attemptRef = useRef(0);

  const rejectPending = useCallback((message: string) => {
    for (const pending of pendingRef.current.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    pendingRef.current.clear();
  }, []);

  const waitForOpenSocket = useCallback((timeoutMs: number): Promise<WebSocket> => {
    const current = socketRef.current;
    if (current?.readyState === WebSocket.OPEN) return Promise.resolve(current);

    if (!current || current.readyState === WebSocket.CLOSED) {
      if (reconnectRef.current !== null) {
        window.clearTimeout(reconnectRef.current);
        reconnectRef.current = null;
      }
      setStatus("connecting");
      connectRef.current?.();
    } else if (current.readyState === WebSocket.CLOSING) {
      reconnectNowRef.current = true;
    }

    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const timer = window.setInterval(() => {
        const socket = socketRef.current;
        if (socket?.readyState === WebSocket.OPEN) {
          window.clearInterval(timer);
          resolve(socket);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          window.clearInterval(timer);
          reject(new Error("Relay is not connected"));
        }
      }, 100);
    });
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setStatus("connecting");
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = new URL(`${protocol}//${window.location.host}/ws/client`);
      if (lastSeqRef.current > 0) {
        url.searchParams.set("after", String(lastSeqRef.current));
      }
      const socket = new WebSocket(url);
      socketRef.current = socket;

      socket.onopen = () => {
        attemptRef.current = 0;
        setStatus("open");
      };

      socket.onmessage = (message) => {
        let payload: Record<string, any>;
        try {
          payload = JSON.parse(message.data) as Record<string, any>;
        } catch {
          return;
        }
        if (payload.type === "hello") {
          if (Array.isArray(payload.sessions)) setSessions(payload.sessions);
          if (Array.isArray(payload.devices)) setDevices(payload.devices);
          setOnline(Boolean(payload.online));
          return;
        }
        if (payload.type === "synced") {
          const latestSeq = Number(payload.latestSeq || 0);
          if (Number.isSafeInteger(latestSeq) && latestSeq >= 0) {
            lastSeqRef.current = Math.max(lastSeqRef.current, latestSeq);
          }
          setSyncEpoch((previous) => previous + 1);
          return;
        }
        if (payload.type === "sessions") {
          setSessions(payload.sessions || []);
          return;
        }
        if (payload.type === "terminal") {
          const terminal = payload.terminal as TerminalStreamEvent;
          for (const listener of terminalListenersRef.current) {
            listener(terminal);
          }
          return;
        }
        if (payload.type === "job") {
          const job = payload.job as JobStreamEvent;
          for (const listener of jobListenersRef.current) {
            listener(job);
          }
          return;
        }
        if (payload.type === "devices") {
          setDevices(payload.devices || []);
          setOnline((payload.devices || []).some((device: DeviceSummary) => device.online));
          return;
        }
        if (payload.type === "event") {
          const event = payload.event as RelayClientEvent;
          if ("seq" in event && Number.isSafeInteger(event.seq)) {
            if (event.seq <= lastSeqRef.current) return;
            lastSeqRef.current = event.seq;
          }
          for (const listener of listenersRef.current) {
            listener(event);
          }
          return;
        }
        if (payload.type === "response") {
          const pending = pendingRef.current.get(payload.id);
          if (!pending) return;
          pendingRef.current.delete(payload.id);
          window.clearTimeout(pending.timer);
          if (payload.ok) {
            pending.resolve(payload.result);
          } else {
            pending.reject(
              new RelayRequestError(
                payload.error || { code: "INTERNAL", message: "Request failed" },
              ),
            );
          }
        }
      };

      socket.onerror = () => {
        socket.close();
      };

      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        rejectPending("Connection to relay was lost");
        if (disposed) return;
        if (reconnectNowRef.current) {
          reconnectNowRef.current = false;
          setStatus("connecting");
          connect();
          return;
        }
        setStatus("offline");
        const base = Math.min(15_000, 800 * 2 ** Math.min(attemptRef.current, 4));
        const delay = Math.round(base * (0.7 + Math.random() * 0.6));
        attemptRef.current += 1;
        reconnectRef.current = window.setTimeout(connect, delay);
      };
    };

    connectRef.current = connect;
    connect();
    return () => {
      disposed = true;
      if (reconnectRef.current) window.clearTimeout(reconnectRef.current);
      connectRef.current = null;
      socketRef.current?.close();
      socketRef.current = null;
      rejectPending("Relay connection closed");
    };
  }, [enabled, rejectPending]);

  const resume = useCallback(() => {
    if (!enabled || document.visibilityState !== "visible") return;
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      return;
    }
    if (socket?.readyState === WebSocket.CONNECTING) return;
    if (socket?.readyState === WebSocket.CLOSING) {
      reconnectNowRef.current = true;
      return;
    }
    if (reconnectRef.current !== null) {
      window.clearTimeout(reconnectRef.current);
      reconnectRef.current = null;
    }
    setStatus("connecting");
    connectRef.current?.();
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") resume();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) resume();
    };
    const onOnline = () => resume();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
    };
  }, [enabled, resume]);

  const sendRequest = useCallback(
    <T = unknown>(
      method: ClientRequestMethod,
      params: Record<string, unknown> = {},
      deviceId?: string,
    ): Promise<T> => {
      return waitForOpenSocket(CONNECT_WAIT_MS).then(
        (socket) =>
          new Promise<T>((resolve, reject) => {
            const id = createId();
            const timer = window.setTimeout(() => {
              pendingRef.current.delete(id);
              reject(new Error("Request timed out"));
            }, method === "session.history"
              ? 120_000
              : method === "model.config.save"
                ? 120_000
              : method === "plugin.invoke"
                ? 600_000
              : method === "usage.query"
                ? 180_000
                : 60_000);
            pendingRef.current.set(id, {
              resolve: (value) => resolve(value as T),
              reject,
              timer,
            });
            try {
              socket.send(
                JSON.stringify({
                  type: "request",
                  id,
                  method,
                  params,
                  ...(deviceId ? { deviceId } : {}),
                }),
              );
            } catch (error) {
              window.clearTimeout(timer);
              pendingRef.current.delete(id);
              reject(error instanceof Error ? error : new Error(String(error)));
            }
          }),
      );
    },
    [waitForOpenSocket],
  );

  const subscribe = useCallback((listener: (event: RelayClientEvent) => void) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const subscribeTerminal = useCallback(
    (listener: (event: TerminalStreamEvent) => void) => {
      terminalListenersRef.current.add(listener);
      return () => {
        terminalListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const subscribeJob = useCallback(
    (listener: (event: JobStreamEvent) => void) => {
      jobListenersRef.current.add(listener);
      return () => {
        jobListenersRef.current.delete(listener);
      };
    },
    [],
  );

  const refreshSessions = useCallback(async () => {
    await sendRequest("sessions.list");
  }, [sendRequest]);

  return {
    status,
    syncEpoch,
    sessions,
    devices,
    online,
    sendRequest,
    subscribe,
    subscribeTerminal,
    subscribeJob,
    refreshSessions,
  };
}
