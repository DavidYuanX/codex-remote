import { useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Folder,
  LoaderCircle,
  Search,
  X,
} from "lucide-react";
import type { DeviceSummary, SessionSummary } from "@codex-remote/protocol";
import type { useRelay } from "../useRelay";
import { classNames, formatRelative, sessionTitle } from "../utils";

type ArchivedSessionsModalProps = {
  relay: ReturnType<typeof useRelay>;
  sessions: SessionSummary[];
  devices: DeviceSummary[];
  onClose: () => void;
};

type ArchivedGroup = {
  key: string;
  deviceId: string;
  cwd: string;
  name: string;
  deviceName: string;
  sessions: SessionSummary[];
};

function sessionKey(session: SessionSummary): string {
  return `${session.deviceId}:${session.threadId}`;
}

function pathName(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value || "未知目录";
}

function archivedTimeMs(session: SessionSummary): number {
  if (session.archivedAt) return session.archivedAt;
  return session.updatedAt < 1_000_000_000_000
    ? session.updatedAt * 1000
    : session.updatedAt;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ArchivedSessionsModal({
  relay,
  sessions,
  devices,
  onClose,
}: ArchivedSessionsModalProps) {
  const [query, setQuery] = useState("");
  const [restoringKeys, setRestoringKeys] = useState<string[]>([]);
  const [restoringGroup, setRestoringGroup] = useState<string | null>(null);
  const [error, setError] = useState("");

  const deviceMap = useMemo(
    () => new Map(devices.map((device) => [device.id, device])),
    [devices],
  );

  const groups = useMemo<ArchivedGroup[]>(() => {
    const needle = query.trim().toLowerCase();
    const archived = sessions
      .filter((session) => session.archived)
      .filter((session) => {
        if (!needle) return true;
        const device = deviceMap.get(session.deviceId);
        return [
          session.name,
          session.preview,
          session.cwd,
          session.model,
          device?.name,
        ]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(needle));
      })
      .sort((left, right) => archivedTimeMs(right) - archivedTimeMs(left));

    const grouped = new Map<string, ArchivedGroup>();
    for (const session of archived) {
      const key = `${session.deviceId}:${session.cwd}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.sessions.push(session);
        continue;
      }
      grouped.set(key, {
        key,
        deviceId: session.deviceId,
        cwd: session.cwd,
        name: pathName(session.cwd),
        deviceName: deviceMap.get(session.deviceId)?.name || session.deviceId,
        sessions: [session],
      });
    }

    return [...grouped.values()].sort((left, right) => {
      const deviceOrder = left.deviceName.localeCompare(right.deviceName, "zh-CN");
      if (deviceOrder !== 0) return deviceOrder;
      return left.name.localeCompare(right.name, "zh-CN");
    });
  }, [deviceMap, query, sessions]);

  function setRestoring(key: string, busy: boolean): void {
    setRestoringKeys((current) =>
      busy
        ? current.includes(key)
          ? current
          : [...current, key]
        : current.filter((entry) => entry !== key),
    );
  }

  async function restoreOne(session: SessionSummary): Promise<boolean> {
    const key = sessionKey(session);
    setRestoring(key, true);
    setError("");
    try {
      await relay.sendRequest(
        "session.archive",
        { threadId: session.threadId, archived: false },
        session.deviceId,
      );
      return true;
    } catch (failure) {
      setError(errorMessage(failure));
      return false;
    } finally {
      setRestoring(key, false);
    }
  }

  async function restoreGroup(group: ArchivedGroup): Promise<void> {
    if (restoringGroup) return;
    setRestoringGroup(group.key);
    setError("");
    try {
      const results = await Promise.allSettled(
        group.sessions.map((session) =>
          relay.sendRequest(
            "session.archive",
            { threadId: session.threadId, archived: false },
            session.deviceId,
          ),
        ),
      );
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed) setError(errorMessage(failed.reason));
    } finally {
      setRestoringGroup(null);
    }
  }

  const archivedCount = sessions.filter((session) => session.archived).length;

  return (
    <div
      className="modal-backdrop archive-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        className="modal-card archive-modal"
        role="dialog"
        aria-modal="true"
        aria-label="会话归档"
      >
        <header className="modal-head">
          <div>
            <div className="eyebrow">Codex Remote</div>
            <h2>会话归档</h2>
            <p>{archivedCount} 个已归档会话，按设备和目录分组。</p>
          </div>
          <button
            type="button"
            className="icon-button"
            onClick={onClose}
            title="关闭"
            aria-label="关闭会话归档"
          >
            <X size={18} />
          </button>
        </header>

        <div className="archive-toolbar">
          <label className="search-box archive-search">
            <Search size={15} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索归档会话"
              aria-label="搜索归档会话"
            />
            {query ? (
              <button
                type="button"
                className="search-clear"
                onClick={() => setQuery("")}
                title="清空搜索"
                aria-label="清空搜索"
              >
                <X size={13} />
              </button>
            ) : null}
          </label>
        </div>

        {error ? <div className="error-banner archive-error">{error}</div> : null}

        <div className="archive-groups">
          {groups.map((group) => {
            const groupBusy = restoringGroup === group.key;
            return (
              <section className="archive-group" key={group.key}>
                <header className="archive-group-head">
                  <div className="archive-group-title">
                    <Folder size={15} />
                    <div>
                      <div className="archive-group-name">
                        <strong>{group.name}</strong>
                        <span>{group.sessions.length}</span>
                      </div>
                      <p title={group.cwd}>
                        {group.deviceName} · {group.cwd}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="button secondary small archive-restore-all"
                    disabled={Boolean(restoringGroup)}
                    onClick={() => void restoreGroup(group)}
                  >
                    {groupBusy ? (
                      <LoaderCircle size={13} className="spin" />
                    ) : (
                      <ArchiveRestore size={13} />
                    )}
                    {groupBusy ? "正在恢复" : "恢复全部"}
                  </button>
                </header>

                <div className="archive-session-list">
                  {group.sessions.map((session) => {
                    const key = sessionKey(session);
                    const busy = restoringKeys.includes(key);
                    return (
                      <div className="archive-session-row" key={key}>
                        <div className="archive-session-copy">
                          <strong>{sessionTitle(session)}</strong>
                          <span className="archive-session-time">
                            归档于 {formatRelative(archivedTimeMs(session) / 1000)}
                          </span>
                          <p>{session.preview || "没有预览内容"}</p>
                        </div>
                        <button
                          type="button"
                          className={classNames(
                            "button secondary small archive-restore-one",
                            busy && "is-busy",
                          )}
                          disabled={busy || Boolean(restoringGroup)}
                          onClick={() => void restoreOne(session)}
                        >
                          {busy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <ArchiveRestore size={13} />
                          )}
                          {busy ? "正在恢复" : "恢复"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}

          {groups.length === 0 ? (
            <div className="archive-empty">
              <span className="archive-empty-icon"><Archive size={22} /></span>
              <h3>{query ? "没有匹配的归档会话" : "还没有归档会话"}</h3>
              <p>
                {query
                  ? "换个关键词试试。"
                  : "在会话列表悬停或点击归档按钮后，会话会出现在这里。"}
              </p>
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
