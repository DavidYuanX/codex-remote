import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  BarChart3,
  CircleDollarSign,
  Database,
  Gauge,
  List,
  LoaderCircle,
  RefreshCw,
  Server,
  TriangleAlert,
} from "lucide-react";
import type {
  ClientRequestMethod,
  DeviceSummary,
  UsageDailyStat,
  UsageModelStat,
  UsageProviderStat,
  UsageQueryResult,
} from "@codex-remote/protocol";
import { classNames, shortPath } from "../utils";

type UsageRange = "today" | "7d" | "14d" | "30d";
type UsageDetailTab = "providers" | "models" | "logs";
type UsageChartMode = "bars" | "heatmap";

type UsageViewProps = {
  devices: DeviceSummary[];
  initialDeviceId?: string | null;
  sendRequest: <T = unknown>(
    method: ClientRequestMethod,
    params?: Record<string, unknown>,
    deviceId?: string,
  ) => Promise<T>;
  onBack: () => void;
};

const RANGE_OPTIONS: Array<{ id: UsageRange; label: string; days: number }> = [
  { id: "today", label: "今天", days: 1 },
  { id: "7d", label: "7 天", days: 7 },
  { id: "14d", label: "14 天", days: 14 },
  { id: "30d", label: "30 天", days: 30 },
];

const MODEL_PRICING_LABEL: Record<UsageModelStat["pricingSource"], string> = {
  "built-in": "内置价",
  "cc-switch": "CC Switch",
  override: "自定义价",
  unpriced: "未定价",
};

function localDayStart(offsetDays = 0): number {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - offsetDays);
  return date.getTime();
}

function localDateKey(timestamp: number): string {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0";
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(2)} 亿`;
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return Math.round(value).toLocaleString("zh-CN");
}

function formatInt(value: number): string {
  return Math.round(value).toLocaleString("zh-CN");
}

function formatPercent(value: number): string {
  return `${(Math.max(0, value) * 100).toFixed(1)}%`;
}

function formatUsd(value: string | null): string {
  if (value === null) return "未定价";
  const amount = Number(value);
  if (!Number.isFinite(amount)) return "未定价";
  if (amount === 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  if (amount < 1) return `$${amount.toFixed(3)}`;
  return `$${amount.toFixed(2)}`;
}

function formatDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function rangeDays(range: UsageRange): number {
  return RANGE_OPTIONS.find((option) => option.id === range)?.days || 7;
}

function chartPoints(usage: UsageQueryResult, range: UsageRange): UsageDailyStat[] {
  const byDate = new Map(usage.daily.map((entry) => [entry.date, entry]));
  const days = rangeDays(range);
  const start = localDayStart(days - 1);
  const points: UsageDailyStat[] = [];
  for (let index = 0; index < days; index += 1) {
    const at = new Date(start);
    at.setDate(at.getDate() + index);
    const date = localDateKey(at.getTime());
    points.push(
      byDate.get(date) || {
        date,
        inputTokens: 0,
        freshInputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        requestCount: 0,
        estimatedCostUsd: null,
        pricedRequestCount: 0,
        unpricedRequestCount: 0,
      },
    );
  }
  return points;
}

export function UsageView({
  devices,
  initialDeviceId,
  sendRequest,
  onBack,
}: UsageViewProps) {
  const fallbackDevice = useMemo(
    () => devices.find((device) => device.id === initialDeviceId) || devices.find((device) => device.online) || devices[0],
    [devices, initialDeviceId],
  );
  const [deviceId, setDeviceId] = useState(() => fallbackDevice?.id || "");
  const [range, setRange] = useState<UsageRange>("7d");
  const [usage, setUsage] = useState<UsageQueryResult | null>(null);
  const [detailTab, setDetailTab] = useState<UsageDetailTab>("providers");
  const [chartMode, setChartMode] = useState<UsageChartMode>("bars");
  const [providerFilter, setProviderFilter] = useState("all");
  const [modelFilter, setModelFilter] = useState("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestSequence = useRef(0);

  useEffect(() => {
    if (devices.some((device) => device.id === deviceId)) return;
    setDeviceId(fallbackDevice?.id || "");
  }, [deviceId, devices, fallbackDevice]);

  const loadUsage = useCallback(async () => {
    if (!deviceId) {
      setUsage(null);
      setLoading(false);
      return;
    }
    const targetDevice = devices.find((device) => device.id === deviceId);
    if (!targetDevice?.online) {
      requestSequence.current += 1;
      setUsage(null);
      setLoading(false);
      setError(
        targetDevice
          ? `设备「${targetDevice.name}」当前离线，请启动 Connector 后再刷新。`
          : "选中的设备已不存在，请重新选择设备。",
      );
      return;
    }
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError("");
    try {
      const result = await sendRequest<UsageQueryResult>(
        "usage.query",
        {
          from: localDayStart(rangeDays(range) - 1),
          to: Date.now(),
        },
        deviceId,
      );
      if (sequence !== requestSequence.current) return;
      setUsage(result);
    } catch (requestError) {
      if (sequence !== requestSequence.current) return;
      setUsage(null);
      setError(requestError instanceof Error ? requestError.message : String(requestError));
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [deviceId, devices, range, sendRequest]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  const points = useMemo(
    () => (usage ? chartPoints(usage, range) : []),
    [range, usage],
  );
  const maxDailyTokens = Math.max(1, ...points.map((point) => point.totalTokens));
  const selectedDevice = devices.find((device) => device.id === deviceId) || null;
  const totalUnpriced = Boolean(usage && usage.summary.unpricedRequestCount > 0);
  const rangeLabel = RANGE_OPTIONS.find((option) => option.id === range)?.label || range;
  const providerStats = usage?.providers || [];
  const visibleProviders = useMemo(
    () =>
      providerStats.filter(
        (provider) => providerFilter === "all" || provider.provider === providerFilter,
      ),
    [providerFilter, providerStats],
  );
  const visibleModels = useMemo(
    () =>
      (usage?.models || []).filter(
        (model) =>
          (providerFilter === "all" || model.provider === providerFilter) &&
          (modelFilter === "all" || model.model === modelFilter),
      ),
    [modelFilter, providerFilter, usage?.models],
  );
  const visibleRequests = useMemo(
    () =>
      (usage?.recent || []).filter(
        (request) =>
          (providerFilter === "all" || request.provider === providerFilter) &&
          (modelFilter === "all" || request.model === modelFilter),
      ),
    [modelFilter, providerFilter, usage?.recent],
  );

  return (
    <section className="usage-view" aria-label="用量统计">
      <header className="usage-head">
        <button
          type="button"
          className="icon-button usage-back"
          onClick={onBack}
          title="返回"
          aria-label="返回"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="usage-title-block">
          <div className="usage-eyebrow"><BarChart3 size={13} /> USAGE</div>
          <h1>用量与费用</h1>
          <p>基于本机 Codex 会话日志统计，按 API 单价估算。</p>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={() => void loadUsage()}
          disabled={loading || !deviceId}
          title="刷新用量"
          aria-label="刷新用量"
        >
          <RefreshCw size={17} className={loading ? "spin" : undefined} />
        </button>
      </header>

      <div className="usage-scroll">
        <div className="usage-toolbar">
          <div className="usage-segmented" role="group" aria-label="统计时间范围">
            {RANGE_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                className={classNames(range === option.id && "active")}
                onClick={() => setRange(option.id)}
                aria-pressed={range === option.id}
              >
                {option.label}
              </button>
            ))}
          </div>
          <label className="usage-device-select">
            <span>设备</span>
            <select
              value={deviceId}
              onChange={(event) => setDeviceId(event.target.value)}
              disabled={devices.length === 0 || loading}
            >
              {devices.length === 0 ? <option value="">没有已配对设备</option> : null}
              {devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}{device.online ? "" : "（离线）"}
                </option>
              ))}
            </select>
          </label>
        </div>

        {error ? (
          <div className="usage-error" role="alert">
            <TriangleAlert size={18} />
            <div>
              <strong>无法读取用量</strong>
              <p>{error}</p>
            </div>
            <button type="button" className="button secondary" onClick={() => void loadUsage()}>
              重试
            </button>
          </div>
        ) : null}

        {!error && !usage && loading ? (
          <div className="usage-loading">
            <LoaderCircle size={24} className="spin" />
            <strong>正在扫描会话日志</strong>
            <p>首次统计可能需要几秒到一分钟，之后会复用文件缓存。</p>
          </div>
        ) : null}

        {!error && usage ? (
          <>
            <div className="usage-result-meta">
              <span>{selectedDevice?.name || "当前设备"}</span>
              <span>{rangeLabel}</span>
              <span>{usage.scannedFiles} 个会话文件</span>
              <span>{formatDateTime(usage.generatedAt)} 更新</span>
              {usage.parseErrors > 0 ? <span className="usage-warning">{usage.parseErrors} 行解析失败</span> : null}
            </div>

            <div className="usage-disclaimer">
              <CircleDollarSign size={16} />
              <span>
                金额按每次请求所用模型匹配单价；CC Switch 口径不含峰谷时段，DeepSeek 统一按高峰档估算，夜间/谷时可能高估约一倍；也不是 ChatGPT/Codex 订阅的实际账单。
              </span>
            </div>

            <div className="usage-summary-grid">
              <article className="usage-stat-card usage-stat-cost">
                <span className="usage-stat-icon"><CircleDollarSign size={17} /></span>
                <span className="usage-stat-label">估算 API 费用</span>
                <strong>{formatUsd(usage.summary.estimatedCostUsd)}</strong>
                <small>
                  {totalUnpriced
                    ? `${usage.summary.unpricedRequestCount} 次请求未定价，未计入金额`
                    : "全部请求已匹配定价"}
                </small>
              </article>
              <article className="usage-stat-card">
                <span className="usage-stat-icon"><Database size={17} /></span>
                <span className="usage-stat-label">总 Token</span>
                <strong>{formatTokens(usage.summary.totalTokens)}</strong>
                <small>
                  新增输入 {formatTokens(usage.summary.freshInputTokens)} · 输出 {formatTokens(usage.summary.outputTokens)}
                </small>
              </article>
              <article className="usage-stat-card">
                <span className="usage-stat-icon"><Gauge size={17} /></span>
                <span className="usage-stat-label">请求 / 会话</span>
                <strong>{formatInt(usage.summary.requestCount)}</strong>
                <small>{formatInt(usage.summary.sessionCount)} 个会话有 token 记录</small>
              </article>
              <article className="usage-stat-card">
                <span className="usage-stat-icon"><BarChart3 size={17} /></span>
                <span className="usage-stat-label">缓存命中率</span>
                <strong>{formatPercent(usage.summary.cacheHitRate)}</strong>
                <small>
                  缓存读 {formatTokens(usage.summary.cacheReadTokens)} · 写 {formatTokens(usage.summary.cacheWriteTokens)}
                </small>
              </article>
            </div>

            {usage.summary.requestCount === 0 ? (
              <div className="usage-empty">
                <BarChart3 size={28} />
                <strong>这个时间范围内没有 token 记录</strong>
                <p>换一个时间范围，或确认 Connector 运行在产生过 Codex 会话的机器上。</p>
              </div>
            ) : (
              <>
                <section className="usage-panel usage-chart-panel">
                  <div className="usage-panel-head">
                    <div>
                      <h2>每日 Token</h2>
                      <p>输入包含缓存读写；总量按新增输入 + 输出 + 缓存读写计算。</p>
                    </div>
                    <div className="usage-chart-actions">
                      <div className="usage-chart-mode" role="group" aria-label="图表类型">
                        <button
                          type="button"
                          className={classNames(chartMode === "bars" && "active")}
                          onClick={() => setChartMode("bars")}
                        >
                          趋势
                        </button>
                        <button
                          type="button"
                          className={classNames(chartMode === "heatmap" && "active")}
                          onClick={() => setChartMode("heatmap")}
                        >
                          热力图
                        </button>
                      </div>
                      <span>{rangeLabel}</span>
                    </div>
                  </div>
                  {chartMode === "bars" ? (
                    <div className="usage-chart" role="img" aria-label={`${rangeLabel}每日 token 用量`}>
                      {points.map((point, index) => {
                        const height = point.totalTokens > 0
                          ? Math.max(4, Math.round((point.totalTokens / maxDailyTokens) * 100))
                          : 2;
                        const showLabel = points.length <= 7 || index === 0 || index === points.length - 1 || index % 5 === 0;
                        return (
                          <div className="usage-bar-column" key={point.date} title={`${point.date}: ${formatInt(point.totalTokens)} token`}>
                            <span className="usage-bar-token">
                              {points.length <= 7 && point.totalTokens > 0 ? formatTokens(point.totalTokens) : ""}
                            </span>
                            <div className="usage-bar-track">
                              <span className={classNames("usage-bar", point.totalTokens === 0 && "is-empty")} style={{ height: `${height}%` }} />
                            </div>
                            <span className="usage-bar-label">{showLabel ? point.date.slice(5) : ""}</span>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="usage-heatmap-wrap">
                      <div className="usage-heatmap-grid" role="img" aria-label={`${rangeLabel}每日 token 热力图`}>
                        {points.map((point) => {
                          const level = point.totalTokens > 0
                            ? Math.max(1, Math.ceil((point.totalTokens / maxDailyTokens) * 4))
                            : 0;
                          return (
                            <span
                              key={point.date}
                              className={`usage-heatmap-cell level-${level}`}
                              title={`${point.date}: ${formatInt(point.totalTokens)} token · ${point.requestCount} 次请求`}
                            />
                          );
                        })}
                      </div>
                      <div className="usage-heatmap-legend">
                        <span>少</span>
                        {[0, 1, 2, 3, 4].map((level) => (
                          <i key={level} className={`usage-heatmap-cell level-${level}`} />
                        ))}
                        <span>多</span>
                      </div>
                    </div>
                  )}
                </section>

                <div className="usage-filter-bar">
                  <div className="usage-detail-tabs" role="tablist" aria-label="用量明细">
                    <button
                      type="button"
                      className={classNames(detailTab === "providers" && "active")}
                      onClick={() => setDetailTab("providers")}
                      role="tab"
                      aria-selected={detailTab === "providers"}
                    >
                      <Server size={14} /> Provider
                      <span>{usage.providers.length}</span>
                    </button>
                    <button
                      type="button"
                      className={classNames(detailTab === "models" && "active")}
                      onClick={() => setDetailTab("models")}
                      role="tab"
                      aria-selected={detailTab === "models"}
                    >
                      <Gauge size={14} /> 模型
                      <span>{usage.models.length}</span>
                    </button>
                    <button
                      type="button"
                      className={classNames(detailTab === "logs" && "active")}
                      onClick={() => setDetailTab("logs")}
                      role="tab"
                      aria-selected={detailTab === "logs"}
                    >
                      <List size={14} /> 请求日志
                      <span>{usage.recent.length}</span>
                    </button>
                  </div>
                  <div className="usage-filter-selects">
                    <label>
                      <span>Provider</span>
                      <select
                        value={providerFilter}
                        onChange={(event) => {
                          setProviderFilter(event.target.value);
                          setModelFilter("all");
                        }}
                      >
                        <option value="all">全部 Provider</option>
                        {usage.providers.map((provider) => (
                          <option key={provider.provider} value={provider.provider}>
                            {provider.provider}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>模型</span>
                      <select value={modelFilter} onChange={(event) => setModelFilter(event.target.value)}>
                        <option value="all">全部模型</option>
                        {usage.models.map((model) => (
                          <option key={model.model} value={model.model}>
                            {model.displayName}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </div>

                <section className="usage-panel">
                  <div className="usage-panel-head">
                    <div>
                      <h2>
                        {detailTab === "providers"
                          ? "Provider 用量"
                          : detailTab === "models"
                            ? "模型用量"
                            : "请求日志"}
                      </h2>
                      <p>
                        {detailTab === "providers"
                          ? "按 Provider 汇总请求、Token 与估算费用。"
                          : detailTab === "models"
                            ? "Codex 的 input_tokens 包含缓存；这里已拆成新增输入、缓存读和缓存写。"
                            : "按事件时间倒序展示会话日志中的请求记录。"}
                      </p>
                    </div>
                    <span>{rangeLabel}</span>
                  </div>
                  <div className="usage-table-wrap">
                    {detailTab === "providers" ? (
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>Provider</th>
                            <th>模型</th>
                            <th>请求</th>
                            <th>总 Token</th>
                            <th>新增输入</th>
                            <th>缓存读</th>
                            <th>输出</th>
                            <th>缓存率</th>
                            <th>估算金额</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleProviders.map((provider) => (
                            <tr key={provider.provider}>
                              <td><div className="usage-model-name"><strong>{provider.provider}</strong><span>Provider</span></div></td>
                              <td>{formatInt(provider.modelCount)}</td>
                              <td>{formatInt(provider.requestCount)}</td>
                              <td>{formatTokens(provider.totalTokens)}</td>
                              <td>{formatTokens(provider.freshInputTokens)}</td>
                              <td>{formatTokens(provider.cacheReadTokens)}</td>
                              <td>{formatTokens(provider.outputTokens)}</td>
                              <td>{formatPercent(provider.cacheHitRate)}</td>
                              <td className={classNames(provider.unpricedRequestCount > 0 && "usage-unpriced")}>
                                {formatUsd(provider.estimatedCostUsd)}
                              </td>
                            </tr>
                          ))}
                          {visibleProviders.length === 0 ? (
                            <tr><td colSpan={9} className="empty-inline">没有 Provider 记录</td></tr>
                          ) : null}
                        </tbody>
                      </table>
                    ) : detailTab === "models" ? (
                      <table className="usage-table">
                        <thead>
                          <tr>
                            <th>模型</th>
                            <th>请求</th>
                            <th>新增输入</th>
                            <th>缓存读</th>
                            <th>缓存写</th>
                            <th>输出</th>
                            <th>缓存率</th>
                            <th>估算金额</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleModels.map((model) => (
                            <tr key={model.model}>
                              <td>
                                <div className="usage-model-name">
                                  <strong>{model.displayName}</strong>
                                  <span>{model.model} · {model.provider}</span>
                                </div>
                                <span className={classNames("usage-price-badge", model.pricingSource === "unpriced" && "unpriced")}>
                                  {MODEL_PRICING_LABEL[model.pricingSource]}
                                </span>
                              </td>
                              <td>{formatInt(model.requestCount)}</td>
                              <td>{formatTokens(model.freshInputTokens)}</td>
                              <td>{formatTokens(model.cacheReadTokens)}</td>
                              <td>{formatTokens(model.cacheWriteTokens)}</td>
                              <td>{formatTokens(model.outputTokens)}</td>
                              <td>{formatPercent(model.cacheHitRate)}</td>
                              <td className={classNames(model.pricingSource === "unpriced" && "usage-unpriced")}>
                                {formatUsd(model.estimatedCostUsd)}
                              </td>
                            </tr>
                          ))}
                          {visibleModels.length === 0 ? (
                            <tr><td colSpan={8} className="empty-inline">没有匹配模型</td></tr>
                          ) : null}
                        </tbody>
                      </table>
                    ) : (
                      <table className="usage-table usage-log-table">
                        <thead>
                          <tr>
                            <th>时间</th>
                            <th>模型</th>
                            <th>Provider</th>
                            <th>项目</th>
                            <th>新增输入</th>
                            <th>缓存读</th>
                            <th>输出</th>
                            <th>总 Token</th>
                            <th>估算金额</th>
                          </tr>
                        </thead>
                        <tbody>
                          {visibleRequests.map((request) => (
                            <tr key={`${request.sessionId}:${request.at}:${request.model}`}>
                              <td>{formatDateTime(request.at)}</td>
                              <td><strong>{request.model}</strong></td>
                              <td>{request.provider}</td>
                              <td title={request.cwd}>{shortPath(request.cwd) || request.cwd}</td>
                              <td>{formatTokens(request.freshInputTokens)}</td>
                              <td>{formatTokens(request.cacheReadTokens)}</td>
                              <td>{formatTokens(request.outputTokens)}</td>
                              <td>{formatTokens(request.totalTokens)}</td>
                              <td className={classNames(request.estimatedCostUsd === null && "usage-unpriced")}>
                                {formatUsd(request.estimatedCostUsd)}
                              </td>
                            </tr>
                          ))}
                          {visibleRequests.length === 0 ? (
                            <tr><td colSpan={9} className="empty-inline">没有请求记录</td></tr>
                          ) : null}
                        </tbody>
                      </table>
                    )}
                  </div>
                </section>

                <section className="usage-panel">
                  <div className="usage-panel-head">
                    <div>
                      <h2>项目分布</h2>
                      <p>按会话工作目录聚合。</p>
                    </div>
                  </div>
                  <div className="usage-project-list">
                    {usage.projects.slice(0, 8).map((project) => {
                      const share = usage.summary.totalTokens > 0 ? project.totalTokens / usage.summary.totalTokens : 0;
                      return (
                        <div className="usage-project-row" key={project.cwd}>
                          <div className="usage-project-copy">
                            <strong title={project.cwd}>{shortPath(project.cwd) || project.cwd}</strong>
                            <span>{formatInt(project.requestCount)} 次 · {formatTokens(project.totalTokens)} token</span>
                          </div>
                          <div className="usage-share-track">
                            <span style={{ width: `${Math.max(2, share * 100)}%` }} />
                          </div>
                          <span>{formatPercent(share)}</span>
                        </div>
                      );
                    })}
                    {usage.projects.length === 0 ? <div className="empty-inline">没有项目记录</div> : null}
                  </div>
                </section>
              </>
            )}

            <section className="usage-notes">
              <strong>统计口径</strong>
              <ul>
                {usage.notes.map((note) => <li key={note}>{note}</li>)}
                <li>去重规则：优先 last_token_usage；累计值只作兜底；重复快照和 fork/replay 的相同 response_id 只计一次。</li>
              </ul>
              <code title={usage.pricingConfigPath}>定价文件：{usage.pricingConfigPath}</code>
            </section>
          </>
        ) : null}

        {!error && !usage && !loading ? (
          <div className="usage-empty">
            <Database size={28} />
            <strong>没有可查询的设备</strong>
            <p>先在设置中连接一台运行 Connector 的设备。</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}
