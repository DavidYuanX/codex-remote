import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  CheckCircle2,
  Clock3,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Square,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import type {
  JobKind,
  JobSnapshot,
  JobStreamEvent,
  JobView,
  RuntimeCatalog,
} from "@codex-remote/protocol";
import { defaultEffortFor, effortLabel, modelLabel, useRuntimeCatalog } from "./RuntimeSettings";
import type { useRelay } from "../useRelay";
import { classNames } from "../utils";

type JobsPanelProps = {
  relay: ReturnType<typeof useRelay>;
  deviceId: string;
  threadId: string;
  title: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultEffort?: string;
  defaultWriteAccess: boolean;
  readOnly: boolean;
  onClose: () => void;
};

type PanelMode = "list" | "new" | "detail";

function decodeOutput(dataBase64: string): string {
  try {
    const binary = window.atob(dataBase64);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return "";
  }
}

function statusLabel(status: JobView["status"]): string {
  if (status === "running") return "运行中";
  if (status === "succeeded") return "已完成";
  if (status === "failed") return "失败";
  return "已取消";
}

function StatusIcon({ status }: { status: JobView["status"] }) {
  if (status === "running") return <LoaderCircle size={14} className="spin" />;
  if (status === "succeeded") return <CheckCircle2 size={14} />;
  if (status === "failed") return <XCircle size={14} />;
  return <XCircle size={14} />;
}

function updateJob(jobs: JobView[], updated: JobView): JobView[] {
  const index = jobs.findIndex((job) => job.jobId === updated.jobId);
  if (index < 0) return [updated, ...jobs];
  const next = [...jobs];
  next[index] = updated;
  return next;
}

export function JobsPanel({
  relay,
  deviceId,
  threadId,
  title,
  defaultProvider,
  defaultModel,
  defaultEffort,
  defaultWriteAccess,
  readOnly,
  onClose,
}: JobsPanelProps) {
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [mode, setMode] = useState<PanelMode>("list");
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [selectedJob, setSelectedJob] = useState<JobView | null>(null);
  const [output, setOutput] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [kind, setKind] = useState<JobKind>("subagent");
  const [prompt, setPrompt] = useState("");
  const [command, setCommand] = useState("");
  const [providerId, setProviderId] = useState(defaultProvider || "");
  const [rememberedProviders, setRememberedProviders] = useState<
    NonNullable<RuntimeCatalog["providers"]>
  >([]);
  const [modelId, setModelId] = useState(defaultModel || "");
  const [effortId, setEffortId] = useState(defaultEffort || "");
  const [writeAccess, setWriteAccess] = useState(defaultWriteAccess);
  const [allowGptUsage, setAllowGptUsage] = useState(false);
  const [starting, setStarting] = useState(false);
  const outputRef = useRef<HTMLPreElement | null>(null);

  const {
    catalog,
    loading: catalogLoading,
    error: catalogError,
    reload: reloadCatalog,
  } = useRuntimeCatalog(relay, deviceId, providerId || defaultProvider);

  const providerChoices = catalog?.providers || rememberedProviders;
  const selectedProviderId = providerId || catalog?.defaultProviderId || defaultProvider || "";
  const models = catalog?.models || [];
  const selectedModel = models.find((model) => model.id === modelId) || null;
  const usesGptQuota = selectedProviderId === "openai" || Boolean(selectedModel?.id.match(/^gpt-/i));

  useEffect(() => {
    if (catalog?.providers?.length) setRememberedProviders(catalog.providers);
  }, [catalog]);

  useEffect(() => {
    if (!catalog) return;
    const nextModel =
      catalog.models.find((model) => model.id === modelId) ||
      catalog.models.find((model) => model.id === defaultModel) ||
      catalog.models.find((model) => model.id === catalog.defaultModel) ||
      catalog.models[0] ||
      null;
    if (nextModel && nextModel.id !== modelId) setModelId(nextModel.id);
    if (!nextModel) setModelId("");
  }, [catalog, defaultModel, modelId]);

  useEffect(() => {
    if (!selectedModel) {
      if (effortId) setEffortId("");
      return;
    }
    const valid = selectedModel.reasoningEfforts.some((effort) => effort.id === effortId);
    if (!valid) {
      setEffortId(
        selectedModel.reasoningEfforts.some((effort) => effort.id === defaultEffort)
          ? defaultEffort || ""
          : defaultEffortFor(selectedModel),
      );
    }
  }, [defaultEffort, effortId, selectedModel]);

  const refreshJobs = useCallback(async (quiet = false) => {
    if (!quiet) setRefreshing(true);
    try {
      const result = await relay.sendRequest<{ jobs: JobView[] }>(
        "job.list",
        { threadId },
        deviceId,
      );
      setJobs(result.jobs || []);
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (!quiet) setRefreshing(false);
      setLoading(false);
    }
  }, [deviceId, relay.sendRequest, threadId]);

  useEffect(() => {
    void refreshJobs();
  }, [refreshJobs, relay.syncEpoch]);

  const loadSnapshot = useCallback(async (jobId: string) => {
    try {
      const snapshot = await relay.sendRequest<JobSnapshot>(
        "job.snapshot",
        { jobId, threadId },
        deviceId,
      );
      setSelectedJob(snapshot.job);
      setOutput(snapshot.output);
      setError("");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }, [deviceId, relay.sendRequest, threadId]);

  useEffect(() => {
    if (!selectedJobId) return;
    setSelectedJob(jobs.find((job) => job.jobId === selectedJobId) || selectedJob);
    void loadSnapshot(selectedJobId);
  }, [loadSnapshot, selectedJobId]);

  useEffect(() => {
    return relay.subscribeJob((event: JobStreamEvent) => {
      if (event.deviceId && event.deviceId !== deviceId) return;
      if (event.threadId !== threadId) return;
      const streamEvent = event.event;
      if (streamEvent.kind === "output") {
        const chunk = decodeOutput(streamEvent.dataBase64);
        if (event.jobId === selectedJobId) {
          setOutput((previous) => `${previous}${chunk}`);
        }
        return;
      }
      setJobs((previous) => updateJob(previous, streamEvent.job));
      if (event.jobId === selectedJobId) setSelectedJob(streamEvent.job);
    });
  }, [deviceId, relay.subscribeJob, selectedJobId, threadId]);

  useEffect(() => {
    const element = outputRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [output]);

  function openNewJob() {
    setError("");
    setMode("new");
    setSelectedJobId(null);
    setSelectedJob(null);
    setOutput("");
  }

  function openJob(job: JobView) {
    setError("");
    setSelectedJobId(job.jobId);
    setSelectedJob(job);
    setOutput("");
    setMode("detail");
  }

  async function startJob() {
    const input = kind === "subagent" ? prompt.trim() : command.trim();
    if (!input || starting) return;
    if (kind === "subagent" && !selectedModel) {
      setError("请选择模型");
      return;
    }
    if (kind === "subagent" && usesGptQuota && !allowGptUsage) {
      setError("GPT 后台任务会消耗 ChatGPT Plus 配额，请先勾选确认");
      return;
    }
    setStarting(true);
    setError("");
    try {
      const job = await relay.sendRequest<JobView>(
        "job.start",
        {
          threadId,
          kind,
          prompt: kind === "subagent" ? prompt.trim() : undefined,
          command: kind === "command" ? command.trim() : undefined,
          modelProvider: kind === "subagent" ? selectedProviderId || undefined : undefined,
          model: kind === "subagent" ? selectedModel?.id : undefined,
          reasoningEffort: kind === "subagent" ? effortId || undefined : undefined,
          writeAccess,
          allowGptUsage: kind === "subagent" ? allowGptUsage : false,
        },
        deviceId,
      );
      setJobs((previous) => updateJob(previous, job));
      setPrompt("");
      setCommand("");
      setSelectedJobId(job.jobId);
      setSelectedJob(job);
      setOutput("");
      setMode("detail");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStarting(false);
    }
  }

  async function killJob() {
    if (!selectedJob || selectedJob.status !== "running") return;
    try {
      const job = await relay.sendRequest<JobView>(
        "job.kill",
        { jobId: selectedJob.jobId, threadId, reason: "用户取消" },
        deviceId,
      );
      setSelectedJob(job);
      setJobs((previous) => updateJob(previous, job));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  }

  const runningCount = jobs.filter((job) => job.status === "running").length;
  const createHint = useMemo(
    () => kind === "subagent"
      ? "独立上下文运行，不创建可见会话；完成后结果保留在本会话。"
      : "直接在当前工作区执行命令，不调用模型。",
    [kind],
  );

  return (
    <aside className="jobs-pane" aria-label="后台任务">
      <header className="jobs-head">
        {mode !== "list" ? (
          <button
            type="button"
            className="icon-button"
            onClick={() => setMode("list")}
            title="返回任务列表"
            aria-label="返回任务列表"
          >
            <ArrowLeft size={17} />
          </button>
        ) : null}
        <div className="jobs-title">
          <strong>{mode === "new" ? "新建后台任务" : mode === "detail" ? selectedJob?.label || "后台任务" : "后台任务"}</strong>
          <span>{mode === "list" ? `${title} · ${runningCount} 个运行中` : createHint}</span>
        </div>
        <div className="jobs-head-actions">
          {mode === "list" ? (
            <>
              <button
                type="button"
                className="icon-button"
                onClick={() => void refreshJobs()}
                disabled={refreshing}
                title="刷新任务"
                aria-label="刷新任务"
              >
                <RefreshCw size={16} className={refreshing ? "spin" : undefined} />
              </button>
              {!readOnly ? (
                <button type="button" className="icon-button" onClick={openNewJob} title="新建后台任务" aria-label="新建后台任务">
                  <Plus size={17} />
                </button>
              ) : null}
            </>
          ) : null}
          {!readOnly && mode === "detail" && selectedJob?.status === "running" ? (
            <button type="button" className="icon-button danger" onClick={() => void killJob()} title="取消任务" aria-label="取消任务">
              <Square size={14} fill="currentColor" />
            </button>
          ) : null}
          <button type="button" className="icon-button" onClick={onClose} title="关闭后台任务" aria-label="关闭后台任务">
            <X size={18} />
          </button>
        </div>
      </header>

      <div className="jobs-body">
        {error ? <div className="jobs-error" role="alert">{error}</div> : null}

        {mode === "list" ? (
          loading ? (
            <div className="jobs-empty"><LoaderCircle size={18} className="spin" /> 正在读取任务…</div>
          ) : jobs.length === 0 ? (
            <div className="jobs-empty">
              <div className="jobs-empty-icon"><Clock3 size={20} /></div>
              <strong>还没有后台任务</strong>
              <span>把长任务放到后台，当前会话可以继续使用。</span>
              {!readOnly ? (
                <button type="button" className="button primary" onClick={openNewJob}>
                  <Plus size={15} /> 新建任务
                </button>
              ) : (
                <span>只读共享可查看任务，不能新建或取消。</span>
              )}
            </div>
          ) : (
            <div className="jobs-list">
              {jobs.map((job) => (
                <button
                  type="button"
                  className={classNames("jobs-row", `is-${job.status}`)}
                  key={job.jobId}
                  onClick={() => openJob(job)}
                >
                  <span className="jobs-row-icon" aria-hidden="true">
                    {job.kind === "subagent" ? <Bot size={16} /> : <Terminal size={16} />}
                  </span>
                  <span className="jobs-row-copy">
                    <strong>{job.label}</strong>
                    <span>
                      <StatusIcon status={job.status} />
                      {statusLabel(job.status)}
                      {job.model ? ` · ${job.model}` : ""}
                      {job.outputSize ? ` · ${Math.ceil(job.outputSize / 1024)} KB` : ""}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )
        ) : mode === "new" ? (
          <div className="jobs-form">
            <div className="jobs-kind-switch" role="group" aria-label="任务类型">
              <button type="button" className={kind === "subagent" ? "active" : ""} onClick={() => setKind("subagent")}>
                <Bot size={15} /> AI 子任务
              </button>
              <button type="button" className={kind === "command" ? "active" : ""} onClick={() => setKind("command")}>
                <Terminal size={15} /> 命令
              </button>
            </div>

            {kind === "subagent" ? (
              <>
                <label className="jobs-field">
                  <span>供应商</span>
                  <select
                    value={selectedProviderId}
                    onChange={(event) => {
                      setProviderId(event.target.value);
                      setModelId("");
                      setEffortId("");
                      setAllowGptUsage(false);
                    }}
                    disabled={starting || catalogLoading}
                  >
                    {providerChoices.map((provider) => (
                      <option key={provider.id} value={provider.id} disabled={!provider.available}>
                        {provider.name}{provider.available ? "" : "（待配置）"}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="jobs-field-grid">
                  <label className="jobs-field">
                    <span>模型</span>
                    <select
                      value={selectedModel?.id || ""}
                      onChange={(event) => {
                        const next = models.find((model) => model.id === event.target.value);
                        setModelId(event.target.value);
                        setEffortId(defaultEffortFor(next));
                      }}
                      disabled={starting || catalogLoading || models.length === 0}
                    >
                      {models.map((model) => (
                        <option key={model.id} value={model.id}>{model.displayName}</option>
                      ))}
                    </select>
                  </label>
                  <label className="jobs-field">
                    <span>推理强度</span>
                    <select
                      value={effortId}
                      onChange={(event) => setEffortId(event.target.value)}
                      disabled={starting || !selectedModel?.reasoningEfforts.length}
                    >
                      {selectedModel?.reasoningEfforts.map((effort) => (
                        <option key={effort.id} value={effort.id}>{effortLabel(effort.id)}</option>
                      ))}
                    </select>
                  </label>
                </div>
                {catalogError ? (
                  <div className="jobs-inline-error">
                    {catalogError}
                    <button type="button" className="link-button" onClick={reloadCatalog}>重试</button>
                  </div>
                ) : null}
                {usesGptQuota ? (
                  <div className="jobs-gpt-warning">
                    <strong>GPT 将消耗 ChatGPT Plus 配额</strong>
                    <span>后台默认使用 DeepSeek；仅在你明确需要 GPT 时启用。</span>
                    <label>
                      <input
                        type="checkbox"
                        checked={allowGptUsage}
                        onChange={(event) => setAllowGptUsage(event.target.checked)}
                      />
                      允许本次后台任务使用 GPT 配额
                    </label>
                  </div>
                ) : null}
                <label className="jobs-field">
                  <span>任务说明</span>
                  <textarea
                    value={prompt}
                    onChange={(event) => setPrompt(event.target.value)}
                    placeholder="描述要在后台完成的任务。子任务使用独立上下文，请把必要信息写完整。"
                    rows={7}
                    autoFocus
                  />
                </label>
                <label className="jobs-check">
                  <input type="checkbox" checked={writeAccess} onChange={(event) => setWriteAccess(event.target.checked)} />
                  <ShieldCheck size={15} />
                  <span>允许修改当前工作区文件</span>
                </label>
              </>
            ) : (
              <label className="jobs-field">
                <span>Shell 命令</span>
                <textarea
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  placeholder="/path/to/script --flag"
                  rows={7}
                  autoFocus
                />
              </label>
            )}

            <div className="jobs-form-actions">
              <button type="button" className="button" onClick={() => setMode("list")}>取消</button>
              <button
                type="button"
                className="button primary"
                disabled={
                  readOnly ||
                  starting ||
                  (kind === "subagent" && usesGptQuota && !allowGptUsage) ||
                  !(kind === "subagent" ? prompt.trim() && selectedModel : command.trim())
                }
                onClick={() => void startJob()}
              >
                {starting ? <LoaderCircle size={15} className="spin" /> : <Play size={15} />}
                开始后台任务
              </button>
            </div>
          </div>
        ) : selectedJob ? (
          <div className="jobs-detail">
            <div className="jobs-detail-meta">
              <span className={classNames("jobs-status", `is-${selectedJob.status}`)}>
                <StatusIcon status={selectedJob.status} />
                {statusLabel(selectedJob.status)}
              </span>
              <span>{selectedJob.kind === "subagent" ? "AI 子任务" : "命令"}</span>
              {selectedJob.model ? <span>{modelLabel(catalog, selectedJob.model)}</span> : null}
              {selectedJob.reasoningEffort ? <span>{effortLabel(selectedJob.reasoningEffort)}</span> : null}
              {selectedJob.writeAccess ? <span>可写工作区</span> : <span>只读</span>}
            </div>
            <div className="jobs-detail-input">
              <span>任务</span>
              <p>{selectedJob.input}</p>
            </div>
            {selectedJob.error ? <div className="jobs-error" role="alert">{selectedJob.error}</div> : null}
            <div className="jobs-output-head">
              <span>输出</span>
              <span>{selectedJob.outputSize ? `${Math.ceil(selectedJob.outputSize / 1024)} KB` : "等待输出"}</span>
            </div>
            <pre className="jobs-output" ref={outputRef} aria-live="polite">
              {output || (selectedJob.status === "running" ? "任务已启动，等待输出…" : "没有输出。")}
            </pre>
          </div>
        ) : null}
      </div>
    </aside>
  );
}
