import { useEffect, useMemo, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Inbox, LoaderCircle, X } from "lucide-react";
import type {
  ClientRequestMethod,
  DeviceSummary,
  HandoffBundle,
  HandoffSummary,
  SessionSummary,
} from "@codex-remote/protocol";
import {
  acceptHandoff,
  completeHandoff,
  declineHandoff,
  getHandoffBundle,
  listHandoffs,
} from "../api";
import { formatRelative } from "../utils";
import { Modal } from "./Modals";

type HandoffInboxModalProps = {
  devices: DeviceSummary[];
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onCreated: (session: SessionSummary) => void;
  onClose: () => void;
};

function statusLabel(status: HandoffSummary["status"]): string {
  if (status === "pending") return "待接收";
  if (status === "accepted") return "接收中";
  if (status === "completed") return "已完成";
  if (status === "declined") return "已拒绝";
  return "失败";
}

export function HandoffInboxModal({
  devices,
  sendRequest,
  onCreated,
  onClose,
}: HandoffInboxModalProps) {
  const [incoming, setIncoming] = useState<HandoffSummary[]>([]);
  const [outgoing, setOutgoing] = useState<HandoffSummary[]>([]);
  const [targetDevice, setTargetDevice] = useState<Record<string, string>>({});
  const [targetCwd, setTargetCwd] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const controllableDevices = useMemo(
    () => devices.filter((device) => device.online && device.permission !== "view"),
    [devices],
  );

  async function load() {
    setLoading(true);
    setError("");
    try {
      const result = await listHandoffs();
      setIncoming(result.incoming);
      setOutgoing(result.outgoing);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function accept(item: HandoffSummary) {
    const deviceId = targetDevice[item.id] || controllableDevices[0]?.id || "";
    if (!deviceId || busyId) {
      setError("请选择在线且可控制的 Connector。");
      return;
    }
    setBusyId(item.id);
    setError("");
    try {
      await acceptHandoff(item.id);
      const bundle = await getHandoffBundle(item.id);
      const imported = await sendRequest<{ session: SessionSummary; handoffDir: string }>(
        "handoff.import",
        {
          bundle: bundle as unknown as Record<string, unknown>,
          cwd: targetCwd[item.id]?.trim() || undefined,
        },
        deviceId,
      );
      await completeHandoff(item.id, deviceId, imported.session.threadId);
      onCreated(imported.session);
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
      await load();
    } finally {
      setBusyId("");
    }
  }

  async function decline(item: HandoffSummary) {
    setBusyId(item.id);
    setError("");
    try {
      await declineHandoff(item.id);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusyId("");
    }
  }

  return (
    <Modal
      title="跨机交接"
      subtitle="接收交接包后，在你的 Connector 工作区创建新的 Codex 会话。"
      onClose={onClose}
    >
      <div className="modal-body form-stack handoff-inbox">
        {loading ? (
          <div className="handoff-empty"><LoaderCircle size={18} className="spin" /> 正在读取交接记录…</div>
        ) : null}
        {error ? <div className="error-banner">{error}</div> : null}

        <section className="handoff-section">
          <div className="section-head">
            <h3><ArrowDownLeft size={15} /> 收到的交接</h3>
            <span className="muted">{incoming.filter((item) => item.status === "pending" || item.status === "accepted").length} 个待处理</span>
          </div>
          {incoming.length === 0 && !loading ? (
            <div className="handoff-empty"><Inbox size={18} /> 暂无收到的交接。</div>
          ) : null}
          {incoming.map((item) => {
            const active = item.status === "pending" || item.status === "accepted";
            return (
              <article className="handoff-card" key={item.id}>
                <div className="handoff-card-head">
                  <div>
                    <strong>{item.sourceSessionName || item.sourceThreadId}</strong>
                    <span>{item.sourceDisplayName} · {item.sourceDeviceName || item.sourceDeviceId}</span>
                  </div>
                  <span className={`handoff-status ${item.status}`}>{statusLabel(item.status)}</span>
                </div>
                <p>{item.note || "未填写交接说明。"}</p>
                <div className="handoff-meta">
                  <span>{formatRelative(item.createdAt / 1000)}</span>
                  <span>{Math.max(1, Math.round(item.bundleBytes / 1024))} KB</span>
                  {item.targetThreadId ? <code>{item.targetThreadId}</code> : null}
                </div>
                {active ? (
                  <div className="handoff-accept">
                    <select
                      value={targetDevice[item.id] || controllableDevices[0]?.id || ""}
                      onChange={(event) => setTargetDevice((current) => ({ ...current, [item.id]: event.target.value }))}
                      aria-label="目标 Connector"
                    >
                      {controllableDevices.length === 0 ? <option value="">没有可控设备</option> : null}
                      {controllableDevices.map((device) => (
                        <option key={device.id} value={device.id}>{device.name}</option>
                      ))}
                    </select>
                    <input
                      value={targetCwd[item.id] || ""}
                      onChange={(event) => setTargetCwd((current) => ({ ...current, [item.id]: event.target.value }))}
                      placeholder="目标工作目录，留空使用默认允许根目录"
                    />
                    <button
                      className="button primary small"
                      disabled={Boolean(busyId) || controllableDevices.length === 0}
                      onClick={() => void accept(item)}
                    >
                      {busyId === item.id ? <LoaderCircle size={14} className="spin" /> : <ArrowDownLeft size={14} />}
                      接收并创建会话
                    </button>
                    {item.status === "pending" ? (
                      <button
                        className="button secondary small"
                        disabled={Boolean(busyId)}
                        onClick={() => void decline(item)}
                      >
                        <X size={14} /> 拒绝
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </article>
            );
          })}
        </section>

        <section className="handoff-section">
          <div className="section-head">
            <h3><ArrowUpRight size={15} /> 我发起的交接</h3>
            <span className="muted">{outgoing.length} 条</span>
          </div>
          {outgoing.length === 0 && !loading ? <div className="handoff-empty">还没有发起过交接。</div> : null}
          {outgoing.map((item) => (
            <article className="handoff-card compact" key={item.id}>
              <div className="handoff-card-head">
                <div>
                  <strong>{item.sourceSessionName || item.sourceThreadId}</strong>
                  <span>交给 {item.targetDisplayName}</span>
                </div>
                <span className={`handoff-status ${item.status}`}>{statusLabel(item.status)}</span>
              </div>
              {item.targetDeviceName || item.targetThreadId ? (
                <div className="handoff-meta">
                  {item.targetDeviceName ? <span>{item.targetDeviceName}</span> : null}
                  {item.targetThreadId ? <code>{item.targetThreadId}</code> : null}
                </div>
              ) : null}
            </article>
          ))}
        </section>
      </div>
    </Modal>
  );
}
