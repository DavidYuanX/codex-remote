import { useEffect, useState } from "react";
import { ArrowRightLeft, LoaderCircle } from "lucide-react";
import type {
  ClientRequestMethod,
  HandoffBundle,
  SessionSummary,
  UserSummary,
} from "@codex-remote/protocol";
import { createHandoff, listUserDirectory } from "../api";
import { Modal } from "./Modals";

type SessionHandoffModalProps = {
  session: SessionSummary;
  deviceId: string;
  threadId: string;
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onClose: () => void;
};

export function SessionHandoffModal({
  session,
  deviceId,
  threadId,
  sendRequest,
  onClose,
}: SessionHandoffModalProps) {
  const [directory, setDirectory] = useState<UserSummary[]>([]);
  const [targetUserId, setTargetUserId] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

  useEffect(() => {
    void listUserDirectory()
      .then((users) => setDirectory(users))
      .catch((failure) => setError(failure instanceof Error ? failure.message : String(failure)));
  }, []);

  async function submit() {
    if (!targetUserId || busy) return;
    setBusy(true);
    setError("");
    setResult("");
    try {
      const bundle = await sendRequest<HandoffBundle>(
        "handoff.export",
        { threadId, note },
        deviceId,
      );
      const handoff = await createHandoff({
        sourceDeviceId: deviceId,
        threadId,
        targetUserId,
        note,
        bundle,
      });
      const target = directory.find((entry) => entry.id === targetUserId);
      setResult(`交接包已发送至 ${target?.displayName || "目标成员"}，等待对方接收。`);
      setTargetUserId("");
      setNote("");
      void handoff;
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="跨机交接"
      subtitle="独立于会话共享：生成不可变交接包，由目标成员在自己的 Connector 上创建新会话。"
      onClose={onClose}
    >
      <div className="modal-body form-stack">
        <div className="settings-help">
          源会话：<strong>{session.name || session.preview || threadId}</strong>
          <br />
          交接完成后，目标机器会保存交接文档、transcript 和引用附件，并创建新的 Codex thread。
          <br />
          会自动附带会话中引用且位于 Connector 允许目录内的文件，最多 30 个、总计 15 MB；请确认其中没有敏感内容。
        </div>

        <label className="field">
          <span>交接给</span>
          <select
            value={targetUserId}
            onChange={(event) => setTargetUserId(event.target.value)}
          >
            <option value="">选择目标成员…</option>
            {directory
              .map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.displayName} · @{entry.username}
                </option>
              ))}
          </select>
        </label>

        <label className="field">
          <span>交接说明</span>
          <textarea
            value={note}
            onChange={(event) => setNote(event.target.value)}
            rows={5}
            maxLength={20_000}
            placeholder="说明需要对方继续什么、重点阅读哪些内容、期望产出是什么。"
          />
        </label>

        {result ? <div className="handoff-success"><ArrowRightLeft size={15} /> {result}</div> : null}
        {error ? <div className="error-banner">{error}</div> : null}

        <div className="modal-actions spaced">
          <span className="muted">对方接收后，原会话仍保留，不自动迁移原 thread。</span>
          <div className="inline-controls">
            <button className="button secondary" onClick={onClose}>关闭</button>
            <button
              className="button primary"
              disabled={!targetUserId || busy}
              onClick={() => void submit()}
            >
              {busy ? <LoaderCircle size={15} className="spin" /> : <ArrowRightLeft size={15} />}
              生成并发送交接包
            </button>
          </div>
        </div>
      </div>
    </Modal>
  );
}
