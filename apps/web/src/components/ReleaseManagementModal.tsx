import { useEffect, useState } from "react";
import { CheckCircle2, CloudDownload, LoaderCircle, RefreshCw } from "lucide-react";
import {
  approveRelease,
  getReleaseStatus,
  queryReleaseSource,
  saveReleaseSource,
  upgradeReleaseSource,
  type ReleaseQueryResult,
  type ReleaseStatus,
} from "../api";
import { Modal } from "./Modals";

type Channel = "stable" | "beta";

function normalizeSourceUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

export function ReleaseManagementModal({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<ReleaseStatus | null>(null);
  const [channel, setChannel] = useState<Channel>("stable");
  const [sourceUrl, setSourceUrl] = useState("");
  const [queryResult, setQueryResult] = useState<ReleaseQueryResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [upgradePending, setUpgradePending] = useState(false);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const result = await getReleaseStatus();
      setStatus(result);
      setChannel(result.approved?.channel || result.channel || "stable");
      setSourceUrl(result.sourceUrl || "");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function approve() {
    if (!status?.releaseVersion || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await approveRelease({ version: status.releaseVersion, channel });
      setNotice(`已批准 ${status.releaseVersion} 进入 ${channel} 通道`);
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function persistSource(): Promise<{ sourceUrl: string; channel: Channel }> {
    const normalized = normalizeSourceUrl(sourceUrl);
    if (!normalized) throw new Error("请输入上游 Relay 查询地址");
    const saved = await saveReleaseSource({ sourceUrl: normalized, channel });
    setSourceUrl(saved.sourceUrl);
    setChannel(saved.channel);
    return saved;
  }

  const remoteUpdateActive = status?.updateState
    ? !["healthy", "failed", "rolled-back"].includes(status.updateState.status)
    : false;
  const updateActive = upgradePending || remoteUpdateActive;

  useEffect(() => {
    if (status?.updateState && !remoteUpdateActive) setUpgradePending(false);
  }, [remoteUpdateActive, status?.updateState]);

  useEffect(() => {
    if (!updateActive) return;
    const timer = window.setInterval(() => {
      void getReleaseStatus().then(setStatus).catch(() => {});
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [updateActive]);

  async function saveSource() {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await persistSource();
      setNotice("更新源地址已保存");
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function upgradeRelay() {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await upgradeReleaseSource();
      setUpgradePending(true);
      setNotice(`Relay 升级已启动：v${result.fromVersion} → v${result.toVersion}`);
      setQueryResult(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  async function query() {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    setQueryResult(null);
    try {
      await persistSource();
      const result = await queryReleaseSource();
      setQueryResult(result);
      setNotice("查询完成，未修改当前 Relay 版本");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={status?.mode === "control" ? "发布管理" : "更新源"}
      subtitle={
        status?.mode === "control"
          ? "NUC 主控发布审批；其他 Relay 通过只读接口获取已批准版本"
          : "手动查询上游 Relay 的已批准版本；查询不会自动安装"
      }
      onClose={onClose}
    >
      <div className="modal-body form-stack">
        {loading ? (
          <div className="notice-banner">
            <LoaderCircle size={17} className="spin" />
            <span>正在读取发布状态…</span>
          </div>
        ) : null}

        {error ? <div className="error-banner">{error}</div> : null}
        {notice ? <div className="notice-banner"><CheckCircle2 size={17} /><span>{notice}</span></div> : null}

        {status?.mode === "control" ? (
          <>
            <div className="settings-row">
              <div>
                <h3>Relay 当前版本</h3>
                <p>正在运行的 Relay：v{status.currentVersion}</p>
              </div>
            </div>
            <div className="settings-row">
              <div>
                <h3>已暂存 Release</h3>
                <p>
                  {status.releaseVersion
                    ? `本地 CI 产物：v${status.releaseVersion}`
                    : "未发现已部署的发布清单"}
                </p>
              </div>
            </div>
            <div className="settings-row">
              <div>
                <h3>当前分发审批</h3>
                <p>
                  {status.approved
                    ? `v${status.approved.version} · ${status.approved.channel}`
                    : "尚未批准任何版本"}
                </p>
              </div>
            </div>
            <label className="field">
              <span>分发通道</span>
              <select value={channel} onChange={(event) => setChannel(event.target.value as Channel)}>
                <option value="stable">stable</option>
                <option value="beta">beta</option>
              </select>
            </label>
            <button
              className="button primary"
              onClick={() => void approve()}
              disabled={!status.releaseVersion || busy}
            >
              {busy ? <LoaderCircle size={16} className="spin" /> : <CheckCircle2 size={16} />}
              批准当前 Release
            </button>
          </>
        ) : status?.mode === "source" ? (
          <>
            <label className="field">
              <span>上游 Relay 查询地址</span>
              <input
                value={sourceUrl}
                onChange={(event) => {
                  setSourceUrl(event.target.value);
                  setError("");
                  setNotice("");
                  setQueryResult(null);
                }}
                onBlur={() => setSourceUrl((current) => normalizeSourceUrl(current))}
                placeholder="relay.example.com:8787"
              />
              <small>可省略 http://；保存后只会在手动点击“立即查询”时访问该地址。</small>
            </label>
            <label className="field">
              <span>查询通道</span>
              <select value={channel} onChange={(event) => setChannel(event.target.value as Channel)}>
                <option value="stable">stable</option>
                <option value="beta">beta</option>
              </select>
            </label>
            <div className="inline-controls">
              <button className="button secondary" onClick={() => void saveSource()} disabled={!sourceUrl || busy || updateActive}>
                保存更新源
              </button>
              <button className="button primary" onClick={() => void query()} disabled={!sourceUrl || busy || updateActive}>
                {busy ? <LoaderCircle size={16} className="spin" /> : <RefreshCw size={16} />}
                立即查询
              </button>
              {queryResult?.availableVersion &&
              queryResult.relayArtifact &&
              queryResult.availableVersion !== queryResult.currentVersion ? (
                <button
                  className="button primary"
                  onClick={() => void upgradeRelay()}
                  disabled={busy || updateActive}
                >
                  {updateActive ? <LoaderCircle size={16} className="spin" /> : <CloudDownload size={16} />}
                  {updateActive ? "Relay 升级中" : `升级 Relay 到 v${queryResult.availableVersion}`}
                </button>
              ) : null}
            </div>
            {status?.updateState ? (
              <div className="settings-row">
                <div>
                  <h3>Relay 升级状态</h3>
                  <p>{status.updateState.message || status.updateState.status}</p>
                  {status.updateState.error ? <p>{status.updateState.error}</p> : null}
                </div>
                {updateActive ? <LoaderCircle size={20} className="spin" /> : <CheckCircle2 size={20} />}
              </div>
            ) : null}
            {queryResult ? (
              <div className="settings-row">
                <div>
                  <h3>查询结果</h3>
                  <p>当前 Relay：v{queryResult.currentVersion}</p>
                  <p>上游最新：{queryResult.availableVersion ? `v${queryResult.availableVersion}` : "无已批准版本"}</p>
                  <p>通道：{queryResult.channel}</p>
                  <p>签名验证：{queryResult.signatureValid ? "通过" : "未通过"}</p>
                  <p>
                    本机 Relay 包：
                    {queryResult.relayArtifact
                      ? `可用 · ${queryResult.relayArtifact.platform}/${queryResult.relayArtifact.arch}`
                      : "不可用"}
                  </p>
                </div>
                <CloudDownload size={20} />
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
