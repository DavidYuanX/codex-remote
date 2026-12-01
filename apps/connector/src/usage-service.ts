import { createReadStream } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type {
  UsageDailyStat,
  UsageModelStat,
  UsageProjectStat,
  UsageProviderStat,
  UsageQueryResult,
  UsageRecentRequest,
  UsageSummary,
  UsageTokenBreakdown,
} from "@codex-remote/protocol";

type RawUsage = {
  input: number;
  cachedInput: number;
  cacheWriteInput: number;
  output: number;
};

/**
 * Reference implementation:
 * farion1231/cc-switch@8c76bfe1e2628fe385b2c009020036d85510b01d
 * src-tauri/src/services/session_usage_codex.rs
 */
type TokenCountersSignature = {
  input?: number;
  cachedInput?: number;
  output?: number;
  reasoningOutput?: number;
  total?: number;
};

type TokenUsageSignature = {
  total: TokenCountersSignature | null;
  last: TokenCountersSignature | null;
};

type NormalizedUsage = UsageTokenBreakdown;

type ParsedUsageRequest = NormalizedUsage & {
  at: number;
  sessionId: string;
  model: string;
  provider: string;
  cwd: string;
  responseId: string | null;
};

type ParsedSessionFile = {
  requests: ParsedUsageRequest[];
  parseErrors: number;
};

type CachedFile = {
  mtimeMs: number;
  size: number;
  parsed: ParsedSessionFile;
};

type PricingInfo = {
  modelId: string;
  displayName: string;
  inputCostPerMillion: string;
  outputCostPerMillion: string;
  cacheReadCostPerMillion: string;
  cacheCreationCostPerMillion: string;
  source: "built-in" | "cc-switch" | "override";
};

type PricingCatalog = {
  models: Map<string, PricingInfo>;
  path: string;
  notes: string[];
};

export type UsageQueryOptions = {
  from?: number;
  to?: number;
  model?: string;
  cwd?: string;
};

type TokenBucket = {
  inputTokens: number;
  freshInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  requestCount: number;
  pricedRequestCount: number;
  unpricedRequestCount: number;
  costUnits: bigint;
  sessions: Set<string>;
};

const COST_SCALE = 1_000_000_000n;
const DEFAULT_PRICING: PricingInfo[] = [
  {
    modelId: "deepseek-chat",
    displayName: "DeepSeek Chat",
    inputCostPerMillion: "0.44",
    outputCostPerMillion: "1.32",
    cacheReadCostPerMillion: "0.014",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-reasoner",
    displayName: "DeepSeek Reasoner",
    inputCostPerMillion: "0.44",
    outputCostPerMillion: "1.32",
    cacheReadCostPerMillion: "0.014",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-flash",
    displayName: "DeepSeek V4.1 Flash",
    inputCostPerMillion: "0.3",
    outputCostPerMillion: "1.2",
    cacheReadCostPerMillion: "0.006",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v4.1-flash",
    displayName: "DeepSeek V4.1 Flash",
    inputCostPerMillion: "0.3",
    outputCostPerMillion: "1.2",
    cacheReadCostPerMillion: "0.006",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v4-flash",
    displayName: "DeepSeek V4 Flash",
    inputCostPerMillion: "0.3",
    outputCostPerMillion: "1.2",
    cacheReadCostPerMillion: "0.006",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v4-flash-0731",
    displayName: "DeepSeek V4 Flash",
    inputCostPerMillion: "0.3",
    outputCostPerMillion: "1.2",
    cacheReadCostPerMillion: "0.006",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v4-flash-vision-exp",
    displayName: "DeepSeek V4 Flash Vision Exp",
    inputCostPerMillion: "0.3",
    outputCostPerMillion: "1.2",
    cacheReadCostPerMillion: "0.006",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v4-pro",
    displayName: "DeepSeek V4 Pro",
    inputCostPerMillion: "1.32",
    outputCostPerMillion: "3.96",
    cacheReadCostPerMillion: "0.044",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v3.2",
    displayName: "DeepSeek V3.2",
    inputCostPerMillion: "0.28",
    outputCostPerMillion: "0.42",
    cacheReadCostPerMillion: "0.028",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v3.1",
    displayName: "DeepSeek V3.1",
    inputCostPerMillion: "0.55",
    outputCostPerMillion: "1.67",
    cacheReadCostPerMillion: "0.055",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "deepseek-v3",
    displayName: "DeepSeek V3",
    inputCostPerMillion: "0.28",
    outputCostPerMillion: "1.11",
    cacheReadCostPerMillion: "0.028",
    cacheCreationCostPerMillion: "0",
    source: "built-in",
  },
  {
    modelId: "gpt-6.1-sol",
    displayName: "GPT-6.1 Sol",
    inputCostPerMillion: "2",
    outputCostPerMillion: "10",
    cacheReadCostPerMillion: "0.10",
    cacheCreationCostPerMillion: "2.50",
    source: "built-in",
  },
  {
    modelId: "gpt-6.1-terra",
    displayName: "GPT-6.1 Terra",
    inputCostPerMillion: "1",
    outputCostPerMillion: "5",
    cacheReadCostPerMillion: "0.05",
    cacheCreationCostPerMillion: "1.25",
    source: "built-in",
  },
  {
    modelId: "gpt-6-astra",
    displayName: "GPT-6 Astra",
    inputCostPerMillion: "10",
    outputCostPerMillion: "50",
    cacheReadCostPerMillion: "1",
    cacheCreationCostPerMillion: "12.50",
    source: "built-in",
  },
  {
    modelId: "gpt-6-sol",
    displayName: "GPT-6 Sol",
    inputCostPerMillion: "2",
    outputCostPerMillion: "10",
    cacheReadCostPerMillion: "0.20",
    cacheCreationCostPerMillion: "2.50",
    source: "built-in",
  },
  {
    modelId: "gpt-6-luna",
    displayName: "GPT-6 Luna",
    inputCostPerMillion: "0.10",
    outputCostPerMillion: "0.50",
    cacheReadCostPerMillion: "0.01",
    cacheCreationCostPerMillion: "0.125",
    source: "built-in",
  },
];

function nonNegativeInteger(value: unknown): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function firstNumber(value: unknown, keys: string[]): number {
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const parsed = nonNegativeInteger(record[key]);
    if (parsed > 0) return parsed;
  }
  return 0;
}

function parseRawUsage(value: unknown): RawUsage | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const hasCounter = [
    "input_tokens",
    "inputTokens",
    "cached_input_tokens",
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cacheReadTokens",
    "cache_write_input_tokens",
    "cache_creation_input_tokens",
    "cache_write_tokens",
    "cacheCreationTokens",
    "output_tokens",
    "outputTokens",
    "reasoning_output_tokens",
    "total_tokens",
  ].some((key) => key in record);
  if (!hasCounter) return null;
  const input = firstNumber(record, ["input_tokens", "inputTokens"]);
  const cachedInput = firstNumber(record, [
    "cached_input_tokens",
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cacheReadTokens",
  ]);
  const cacheWriteInput = firstNumber(record, [
    "cache_write_input_tokens",
    "cache_creation_input_tokens",
    "cache_write_tokens",
    "cacheCreationTokens",
  ]);
  const output = firstNumber(record, ["output_tokens", "outputTokens"]);
  return { input, cachedInput, cacheWriteInput, output };
}

/**
 * Token signatures mirror CC Switch's TokenUsageSignature: missing fields and
 * explicit zeroes are different, and the cumulative `total_tokens` field is
 * part of the signature even when it is not used for billing.
 */
function optionalNonNegativeInteger(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : undefined;
}

function parseTokenCountersSignature(value: unknown): TokenCountersSignature | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    input: optionalNonNegativeInteger(record.input_tokens),
    cachedInput: optionalNonNegativeInteger(
      record.cached_input_tokens ?? record.cache_read_input_tokens,
    ),
    output: optionalNonNegativeInteger(record.output_tokens),
    reasoningOutput: optionalNonNegativeInteger(record.reasoning_output_tokens),
    total: optionalNonNegativeInteger(record.total_tokens),
  };
}

function parseTokenSignature(value: unknown): TokenUsageSignature | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const info = value as Record<string, unknown>;
  const total = parseTokenCountersSignature(info.total_token_usage);
  const last = parseTokenCountersSignature(info.last_token_usage);
  return total || last ? { total, last } : null;
}

function counterSignatureKey(value: TokenCountersSignature | null): string {
  if (!value) return "none";
  return [
    value.input,
    value.cachedInput,
    value.output,
    value.reasoningOutput,
    value.total,
  ]
    .map((field) => (field === undefined ? "-" : String(field)))
    .join(":");
}

function tokenSignatureKey(signature: TokenUsageSignature): string {
  return `${counterSignatureKey(signature.total)}|${counterSignatureKey(signature.last)}`;
}

function normalizeUsage(raw: RawUsage): NormalizedUsage {
  const inputTokens = Math.max(0, raw.input);
  const cacheReadTokens = Math.min(Math.max(0, raw.cachedInput), inputTokens);
  const cacheWriteTokens = Math.min(
    Math.max(0, raw.cacheWriteInput),
    inputTokens - cacheReadTokens,
  );
  const freshInputTokens = Math.max(
    0,
    inputTokens - cacheReadTokens - cacheWriteTokens,
  );
  const outputTokens = Math.max(0, raw.output);
  return {
    inputTokens,
    freshInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens:
      freshInputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

function usageMatches(left: RawUsage, right: RawUsage): boolean {
  return (
    left.input === right.input &&
    left.cachedInput === right.cachedInput &&
    left.cacheWriteInput === right.cacheWriteInput &&
    left.output === right.output
  );
}

function usageKey(usage: NormalizedUsage): string {
  return [
    usage.inputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
    usage.outputTokens,
  ].join(":");
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstString(value: unknown, keys: string[]): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const found = stringValue(record[key]);
    if (found) return found;
  }
  return null;
}

function nestedString(value: unknown, keys: string[]): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    let current: unknown = record;
    for (const part of key.split(".")) {
      if (!current || typeof current !== "object") {
        current = undefined;
        break;
      }
      current = (current as Record<string, unknown>)[part];
    }
    const found = stringValue(current);
    if (found) return found;
  }
  return null;
}

function extractModel(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return (
    firstString(record, ["model", "model_id", "modelId"]) ||
    firstString(record.thread_settings, ["model"]) ||
    firstString(record.turn_settings, ["model"]) ||
    firstString(record.settings, ["model"]) ||
    nestedString(record.collaboration_mode, ["settings.model"]) ||
    firstString(record.payload, ["model"])
  );
}

function extractProvider(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  return (
    firstString(record, ["model_provider", "modelProvider", "provider"]) ||
    firstString(record.thread_settings, ["model_provider", "modelProvider"]) ||
    firstString(record.settings, ["model_provider", "modelProvider"]) ||
    firstString(record.payload, ["model_provider", "modelProvider", "provider"])
  );
}

/**
 * Rate-limit refreshes can replay an unchanged token snapshot under another
 * limit_id. CC Switch keys the latest full snapshot by this source and also
 * compares only the immediately previous snapshot across sources.
 */
function tokenSnapshotSource(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const rateLimits = (value as Record<string, unknown>).rate_limits;
  if (!rateLimits || typeof rateLimits !== "object") return null;
  return stringValue((rateLimits as Record<string, unknown>).limit_id);
}

function parseTimestamp(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 10_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

/**
 * Codex model IDs can carry a provider prefix or a date suffix. Keep the
 * normalized ID for grouping and pricing, the same way CC Switch does.
 */
export function normalizeCodexModel(raw: string): string {
  let name = raw.trim().toLowerCase();
  const slash = name.lastIndexOf("/");
  if (slash >= 0) name = name.slice(slash + 1);
  if (/-\d{4}-\d{2}-\d{2}$/.test(name)) name = name.slice(0, -11);
  if (/-\d{8}$/.test(name)) name = name.slice(0, -9);
  return name || "unknown";
}

function subtractRawUsage(previous: RawUsage, current: RawUsage): RawUsage {
  return {
    input: Math.max(0, current.input - previous.input),
    cachedInput: Math.max(0, current.cachedInput - previous.cachedInput),
    cacheWriteInput: Math.max(0, current.cacheWriteInput - previous.cacheWriteInput),
    output: Math.max(0, current.output - previous.output),
  };
}

function isRawUsageZero(usage: RawUsage): boolean {
  return (
    usage.input === 0 &&
    usage.cachedInput === 0 &&
    usage.cacheWriteInput === 0 &&
    usage.output === 0
  );
}

function updateRawUsageHighWater(previous: RawUsage | null, current: RawUsage): RawUsage {
  if (!previous) return { ...current };
  return {
    input: Math.max(previous.input, current.input),
    cachedInput: Math.max(previous.cachedInput, current.cachedInput),
    cacheWriteInput: Math.max(previous.cacheWriteInput, current.cacheWriteInput),
    output: Math.max(previous.output, current.output),
  };
}

export async function parseCodexSessionFile(
  filePath: string,
  fallbackTimestamp = Date.now(),
): Promise<ParsedSessionFile> {
  const requests: ParsedUsageRequest[] = [];
  // Keep the same duplicate-snapshot state as CC Switch: a full snapshot is
  // identified by its rate-limit source, while cross-source replays must match
  // the immediately preceding token_count signature.
  const lastSignatureBySource = new Map<string | null, string>();
  let previousTokenSignature: string | null = null;
  let pendingRecord:
    | { usage: RawUsage; at: number; responseId: string | null }
    | null = null;
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd = "";
  let model = "unknown";
  let provider = "unknown";
  let totalHighWater: RawUsage | null = null;
  let parseErrors = 0;

  const appendRequest = (
    usage: RawUsage | null,
    at: number,
    responseId: string | null,
  ): void => {
    if (!usage || isRawUsageZero(usage)) return;
    const normalized = normalizeUsage(usage);
    if (normalized.totalTokens === 0) return;
    requests.push({
      ...normalized,
      at,
      sessionId,
      model: normalizeCodexModel(model),
      provider,
      cwd,
      responseId,
    });
  };

  const input = createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });

  for await (const line of lines) {
    if (
      !line.includes('"session_meta"') &&
      !line.includes('"turn_context"') &&
      !line.includes('"token_count"') &&
      !line.includes('"token_usage_record"') &&
      !line.includes('"thread_settings_applied"')
    ) {
      continue;
    }

    let entry: Record<string, any>;
    try {
      entry = JSON.parse(line) as Record<string, any>;
    } catch {
      parseErrors += 1;
      continue;
    }
    const at = parseTimestamp(entry.timestamp, fallbackTimestamp);
    const payload = entry.payload;
    if (!payload || typeof payload !== "object") continue;

    if (entry.type === "session_meta") {
      sessionId =
        stringValue(payload.id) ||
        stringValue(payload.session_id) ||
        stringValue(payload.thread_id) ||
        sessionId;
      cwd = stringValue(payload.cwd) || cwd;
      model = extractModel(payload) || model;
      provider = extractProvider(payload) || provider;
      continue;
    }

    if (entry.type === "turn_context" || entry.type === "thread_settings_applied") {
      cwd = stringValue(payload.cwd) || cwd;
      model = extractModel(payload) || model;
      provider = extractProvider(payload) || provider;
      continue;
    }

    if (entry.type === "token_usage_record") {
      // CC Switch: this record is the companion to the *next* token_count.
      // A later record supersedes an earlier pending one.
      pendingRecord = null;
      const usage = parseRawUsage(payload.usage);
      if (!usage || isRawUsageZero(usage)) continue;
      pendingRecord = {
        usage,
        at: parseTimestamp(entry.timestamp, fallbackTimestamp),
        responseId: stringValue(payload.response_id),
      };
      continue;
    }

    if (entry.type !== "event_msg") continue;

    if (payload.type === "thread_settings_applied") {
      cwd = stringValue(payload.cwd) || cwd;
      model = extractModel(payload.thread_settings) || extractModel(payload) || model;
      provider =
        extractProvider(payload.thread_settings) || extractProvider(payload) || provider;
      continue;
    }

    if (payload.type !== "token_count" || !payload.info) continue;
    if (typeof payload.info !== "object" || Array.isArray(payload.info)) continue;
    const info = payload.info as Record<string, unknown>;
    const signature = parseTokenSignature(info);
    if (!signature) continue;

    const tokenModel =
      firstString(info, ["model", "model_name"]) ||
      firstString(payload, ["model"]);
    if (tokenModel) model = tokenModel;

    const snapshotSource = tokenSnapshotSource(payload);
    const last = parseRawUsage(info.last_token_usage);
    const total = parseRawUsage(info.total_token_usage);
    const pending = pendingRecord;
    pendingRecord = null;

    // CC Switch consumes a pending usage record only at the next token_count.
    // A nonzero matching `last` covers it; a zero `last` is the remote-compaction
    // shape where the record itself must be counted; any other mismatch is ignored.
    let recordUsage: RawUsage | null = null;
    let recordAt = at;
    let recordResponseId: string | null = null;
    let requestUsage: RawUsage | null = null;
    let responseId: string | null = null;
    let requestAt = at;
    const lastIsZero = last ? isRawUsageZero(last) : false;

    if (lastIsZero && pending) {
      recordUsage = pending.usage;
      recordAt = pending.at;
      recordResponseId = pending.responseId;
    } else if (last && !lastIsZero) {
      requestUsage = last;
      if (pending && usageMatches(last, pending.usage)) {
        responseId = pending.responseId;
      }
    } else if (!last && total) {
      requestUsage = totalHighWater
        ? subtractRawUsage(totalHighWater, total)
        : total;
    }

    if (!last && !total) continue;

    const hasTotalSnapshot = total !== null;
    const signatureKey = tokenSignatureKey(signature);
    const duplicateSnapshot =
      hasTotalSnapshot &&
      (lastSignatureBySource.get(snapshotSource) === signatureKey ||
        previousTokenSignature === signatureKey);
    if (hasTotalSnapshot) {
      lastSignatureBySource.set(snapshotSource, signatureKey);
    }
    previousTokenSignature = signatureKey;
    if (total) {
      totalHighWater = updateRawUsageHighWater(totalHighWater, total);
    }

    if (recordUsage) {
      appendRequest(recordUsage, recordAt, recordResponseId);
    }
    if (duplicateSnapshot || !requestUsage) continue;
    appendRequest(requestUsage, requestAt, responseId);
  }

  return { requests, parseErrors };
}

function scaledDecimal(value: string): bigint | null {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const sign = match[1] === "-" ? -1n : 1n;
  const whole = BigInt(match[2]);
  const fraction = (match[3] || "").padEnd(9, "0").slice(0, 9);
  return sign * (whole * COST_SCALE + BigInt(fraction || "0"));
}

function costUnits(tokens: number, pricePerMillion: string): bigint {
  const price = scaledDecimal(pricePerMillion);
  if (!price || tokens <= 0) return 0n;
  return (BigInt(tokens) * price) / 1_000_000n;
}

function requestCost(usage: NormalizedUsage, pricing: PricingInfo): bigint {
  return (
    costUnits(usage.freshInputTokens, pricing.inputCostPerMillion) +
    costUnits(usage.outputTokens, pricing.outputCostPerMillion) +
    costUnits(usage.cacheReadTokens, pricing.cacheReadCostPerMillion) +
    costUnits(usage.cacheWriteTokens, pricing.cacheCreationCostPerMillion)
  );
}

function formatCost(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const whole = absolute / COST_SCALE;
  const fraction = (absolute % COST_SCALE).toString().padStart(9, "0");
  const trimmed = fraction.replace(/0+$/, "").slice(0, 6);
  return `${negative ? "-" : ""}${whole.toString()}${trimmed ? `.${trimmed}` : ""}`;
}

function emptyBucket(): TokenBucket {
  return {
    inputTokens: 0,
    freshInputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    requestCount: 0,
    pricedRequestCount: 0,
    unpricedRequestCount: 0,
    costUnits: 0n,
    sessions: new Set(),
  };
}

function addToBucket(
  bucket: TokenBucket,
  request: ParsedUsageRequest,
  pricing: PricingInfo | undefined,
): void {
  bucket.inputTokens += request.inputTokens;
  bucket.freshInputTokens += request.freshInputTokens;
  bucket.outputTokens += request.outputTokens;
  bucket.cacheReadTokens += request.cacheReadTokens;
  bucket.cacheWriteTokens += request.cacheWriteTokens;
  bucket.totalTokens += request.totalTokens;
  bucket.requestCount += 1;
  bucket.sessions.add(request.sessionId);
  if (pricing) {
    bucket.pricedRequestCount += 1;
    bucket.costUnits += requestCost(request, pricing);
  } else {
    bucket.unpricedRequestCount += 1;
  }
}

function breakdown(bucket: UsageTokenBreakdown): UsageTokenBreakdown {
  return {
    inputTokens: bucket.inputTokens,
    freshInputTokens: bucket.freshInputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    totalTokens: bucket.totalTokens,
  };
}

function cacheHitRate(bucket: TokenBucket): number {
  return bucket.inputTokens > 0
    ? bucket.cacheReadTokens / bucket.inputTokens
    : 0;
}

function dateKey(at: number): string {
  const date = new Date(at);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function costOrNull(bucket: TokenBucket): string | null {
  return bucket.pricedRequestCount > 0 ? formatCost(bucket.costUnits) : null;
}

async function listJsonlFiles(directory: string, since?: number): Promise<string[]> {
  const files: string[] = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) continue;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (since && since > 0) {
          try {
            const fileStat = await stat(fullPath);
            if (fileStat.mtimeMs < since) continue;
          } catch {
            continue;
          }
        }
        files.push(fullPath);
      }
    }
  }
  return files.sort();
}

function parsePricingEntry(
  value: unknown,
  source: PricingInfo["source"] = "override",
): PricingInfo | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const modelId = stringValue(record.modelId) || stringValue(record.model_id);
  if (!modelId) return null;
  const numberString = (key: string, alias: string): string => {
    const candidate = record[key] ?? record[alias];
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0) {
      return String(candidate);
    }
    const string = stringValue(candidate);
    if (!string || !scaledDecimal(string)) return "0";
    return string;
  };
  return {
    modelId: normalizeCodexModel(modelId),
    displayName:
      stringValue(record.displayName) || stringValue(record.display_name) || modelId,
    inputCostPerMillion: numberString(
      "inputCostPerMillion",
      "input_cost_per_million",
    ),
    outputCostPerMillion: numberString(
      "outputCostPerMillion",
      "output_cost_per_million",
    ),
    cacheReadCostPerMillion: numberString(
      "cacheReadCostPerMillion",
      "cache_read_cost_per_million",
    ),
    cacheCreationCostPerMillion: numberString(
      "cacheCreationCostPerMillion",
      "cache_creation_cost_per_million",
    ),
    source,
  };
}

function readCcSwitchPricing(filePath: string): PricingInfo[] {
  const database = new DatabaseSync(filePath, { readOnly: true });
  try {
    const rows = database
      .prepare(
        `SELECT model_id, display_name, input_cost_per_million,
                output_cost_per_million, cache_read_cost_per_million,
                cache_creation_cost_per_million
           FROM model_pricing`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows
      .map((row) => parsePricingEntry(row, "cc-switch"))
      .filter((entry): entry is PricingInfo => entry !== null);
  } finally {
    database.close();
  }
}

async function loadPricing(): Promise<PricingCatalog> {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const configuredPath = process.env.CODEX_REMOTE_PRICING_FILE;
  const pricingCandidates = configuredPath
    ? [configuredPath]
    : [
        path.join(codexHome, "codex-remote-pricing.json"),
        path.join(os.homedir(), ".cc-switch", "model-pricing.json"),
      ];
  const configuredCcSwitchDb = process.env.CODEX_REMOTE_CC_SWITCH_DB;
  const ccSwitchDbCandidates = configuredCcSwitchDb
    ? [configuredCcSwitchDb]
    : [path.join(os.homedir(), ".cc-switch", "cc-switch.db")];
  const fallbackPath = pricingCandidates[0] || path.join(codexHome, "codex-remote-pricing.json");
  const models = new Map<string, PricingInfo>(
    DEFAULT_PRICING.map((entry) => [entry.modelId, entry]),
  );
  const notes: string[] = [];
  let loadedPath = fallbackPath;
  let loadedCcSwitch = false;

  for (const candidate of ccSwitchDbCandidates) {
    try {
      await stat(candidate);
    } catch (error) {
      if (configuredCcSwitchDb) {
        throw new Error(
          `无法读取 CC Switch 定价数据库 ${candidate}: ${(error as Error).message}`,
        );
      }
      continue;
    }
    try {
      const entries = readCcSwitchPricing(candidate);
      if (entries.length === 0) {
        throw new Error("model_pricing 表为空");
      }
      models.clear();
      for (const entry of entries) models.set(entry.modelId, entry);
      loadedPath = candidate;
      loadedCcSwitch = true;
      notes.push(`已读取 ${entries.length} 条 CC Switch 模型定价：${candidate}`);
      break;
    } catch (error) {
      throw new Error(
        `无法读取 CC Switch 定价数据库 ${candidate}: ${(error as Error).message}`,
      );
    }
  }

  if (!loadedCcSwitch) {
    notes.push(
      "未找到 CC Switch 定价数据库，当前使用 Codex Remote 内置价格；该价格可能不等于 CC Switch 实际费率。",
    );
  }

  for (const candidate of pricingCandidates) {
    try {
      const text = await readFile(candidate, "utf8");
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const entries = Array.isArray(parsed.models) ? parsed.models : [];
      let loaded = 0;
      for (const value of entries) {
        const entry = parsePricingEntry(value);
        if (!entry) continue;
        models.set(entry.modelId, entry);
        loaded += 1;
      }
      if (!loadedCcSwitch) loadedPath = candidate;
      notes.push(`已读取 ${loaded} 条自定义模型定价：${candidate}`);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (configuredPath) {
        throw new Error(`无法读取指定的定价文件 ${candidate}: ${(error as Error).message}`);
      }
      if (code !== "ENOENT") {
        notes.push(`定价文件读取失败：${candidate}`);
      }
    }
  }

  return { models, path: loadedPath, notes };
}

function dedupeRequests(requests: ParsedUsageRequest[]): ParsedUsageRequest[] {
  const seen = new Set<string>();
  const deduped: ParsedUsageRequest[] = [];
  for (const request of [...requests].sort((left, right) => left.at - right.at)) {
    const key = request.responseId
      ? `response:${request.responseId}`
      : `event:${request.at}:${request.model}:${usageKey(request)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(request);
  }
  return deduped;
}

export class UsageService {
  private readonly cache = new Map<string, CachedFile>();

  constructor(private readonly sessionsRoot?: string) {}

  async query(options: UsageQueryOptions = {}): Promise<UsageQueryResult> {
    const now = Date.now();
    const to = options.to ?? now;
    const from = options.from ?? to - 30 * 24 * 60 * 60 * 1000;
    const root =
      this.sessionsRoot ||
      process.env.CODEX_SESSIONS_DIR ||
      path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "sessions");
    const files = await listJsonlFiles(root, from);
    const pricing = await loadPricing();
    const allRequests: ParsedUsageRequest[] = [];
    let parseErrors = 0;
    let scannedFiles = 0;

    const batchSize = 8;
    for (let offset = 0; offset < files.length; offset += batchSize) {
      const batch = files.slice(offset, offset + batchSize);
      const parsedBatch = await Promise.all(
        batch.map(async (filePath) => {
          try {
            const fileStat = await stat(filePath);
            const cached = this.cache.get(filePath);
            if (
              cached &&
              cached.mtimeMs === fileStat.mtimeMs &&
              cached.size === fileStat.size
            ) {
              return cached.parsed;
            }
            const parsed = await parseCodexSessionFile(filePath, fileStat.mtimeMs);
            this.cache.set(filePath, {
              mtimeMs: fileStat.mtimeMs,
              size: fileStat.size,
              parsed,
            });
            return parsed;
          } catch {
            return { requests: [], parseErrors: 1 } satisfies ParsedSessionFile;
          }
        }),
      );
      for (const parsed of parsedBatch) {
        scannedFiles += 1;
        parseErrors += parsed.parseErrors;
        allRequests.push(...parsed.requests);
      }
    }

    const modelFilter = options.model
      ? normalizeCodexModel(options.model)
      : null;
    const requests = dedupeRequests(allRequests).filter((request) => {
      if (request.at < from || request.at > to) return false;
      if (modelFilter && normalizeCodexModel(request.model) !== modelFilter) return false;
      if (options.cwd && request.cwd !== options.cwd) return false;
      return true;
    });

    const summaryBucket = emptyBucket();
    const daily = new Map<string, TokenBucket>();
    const models = new Map<string, TokenBucket>();
    const providers = new Map<string, TokenBucket>();
    const providerModels = new Map<string, Set<string>>();
    const projects = new Map<string, TokenBucket>();
    const recent: UsageRecentRequest[] = [];

    for (const request of requests) {
      const pricingInfo = pricing.models.get(normalizeCodexModel(request.model));
      addToBucket(summaryBucket, request, pricingInfo);

      const dayKey = dateKey(request.at);
      const dayBucket = daily.get(dayKey) || emptyBucket();
      addToBucket(dayBucket, request, pricingInfo);
      daily.set(dayKey, dayBucket);

      const modelKey = normalizeCodexModel(request.model);
      const modelBucket = models.get(modelKey) || emptyBucket();
      addToBucket(modelBucket, request, pricingInfo);
      models.set(modelKey, modelBucket);

      const providerKey = request.provider || "unknown";
      const providerBucket = providers.get(providerKey) || emptyBucket();
      addToBucket(providerBucket, request, pricingInfo);
      providers.set(providerKey, providerBucket);
      const providerModelSet = providerModels.get(providerKey) || new Set<string>();
      providerModelSet.add(modelKey);
      providerModels.set(providerKey, providerModelSet);

      const projectKey = request.cwd || "未知项目";
      const projectBucket = projects.get(projectKey) || emptyBucket();
      addToBucket(projectBucket, request, pricingInfo);
      projects.set(projectKey, projectBucket);

      recent.push({
        ...breakdown(request),
        at: request.at,
        sessionId: request.sessionId,
        model: modelKey,
        provider: request.provider,
        cwd: request.cwd,
        estimatedCostUsd: pricingInfo ? formatCost(requestCost(request, pricingInfo)) : null,
      });
    }

    const summary: UsageSummary = {
      ...breakdown(summaryBucket),
      requestCount: summaryBucket.requestCount,
      sessionCount: summaryBucket.sessions.size,
      cacheHitRate: cacheHitRate(summaryBucket),
      estimatedCostUsd: costOrNull(summaryBucket),
      pricedRequestCount: summaryBucket.pricedRequestCount,
      unpricedRequestCount: summaryBucket.unpricedRequestCount,
      unpricedTokens: requests.reduce(
        (sum, request) =>
          pricing.models.has(normalizeCodexModel(request.model))
            ? sum
            : sum + request.totalTokens,
        0,
      ),
    };

    const dailyStats: UsageDailyStat[] = [...daily.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, bucket]) => ({
        date,
        ...breakdown(bucket),
        requestCount: bucket.requestCount,
        estimatedCostUsd: costOrNull(bucket),
        pricedRequestCount: bucket.pricedRequestCount,
        unpricedRequestCount: bucket.unpricedRequestCount,
      }));

    const modelStats: UsageModelStat[] = [...models.entries()]
      .map(([model, bucket]) => {
        const info = pricing.models.get(model);
        return {
          ...breakdown(bucket),
          model,
          displayName: info?.displayName || model,
          provider: [...requests]
            .reverse()
            .find((request) => request.model === model)?.provider || "unknown",
          requestCount: bucket.requestCount,
          sessionCount: bucket.sessions.size,
          cacheHitRate: cacheHitRate(bucket),
          estimatedCostUsd: costOrNull(bucket),
          pricedRequestCount: bucket.pricedRequestCount,
          unpricedRequestCount: bucket.unpricedRequestCount,
          pricingSource: info?.source || "unpriced",
        } satisfies UsageModelStat;
      })
      .sort((left, right) => right.totalTokens - left.totalTokens);

    const providerStats: UsageProviderStat[] = [...providers.entries()]
      .map(([provider, bucket]) => ({
        ...breakdown(bucket),
        provider,
        requestCount: bucket.requestCount,
        sessionCount: bucket.sessions.size,
        modelCount: providerModels.get(provider)?.size || 0,
        cacheHitRate: cacheHitRate(bucket),
        estimatedCostUsd: costOrNull(bucket),
        pricedRequestCount: bucket.pricedRequestCount,
        unpricedRequestCount: bucket.unpricedRequestCount,
      }))
      .sort((left, right) => right.totalTokens - left.totalTokens);

    const projectStats: UsageProjectStat[] = [...projects.entries()]
      .map(([cwd, bucket]) => ({
        ...breakdown(bucket),
        cwd,
        requestCount: bucket.requestCount,
        estimatedCostUsd: costOrNull(bucket),
        unpricedRequestCount: bucket.unpricedRequestCount,
      }))
      .sort((left, right) => right.totalTokens - left.totalTokens);

    const notes = [
      "token 数来自本机 Codex 会话日志；优先使用每次请求的 last_token_usage。",
      "美元金额仅按 API 单价估算，不代表 ChatGPT/Codex 订阅账单。",
      "费用按每条请求使用的模型匹配单价；CC Switch 定价表没有峰谷时间维度，DeepSeek 峰谷模型统一按高峰档记录，夜间/谷时可能高估约一倍。",
      ...pricing.notes,
    ];
    if (summary.unpricedRequestCount > 0) {
      notes.push(
        `${summary.unpricedRequestCount} 次请求缺少定价，相关 token 未计入金额。`,
      );
    }

    return {
      generatedAt: now,
      range: { from, to },
      scannedFiles,
      parseErrors,
      pricingConfigPath: pricing.path,
      summary,
      daily: dailyStats,
      models: modelStats,
      providers: providerStats,
      projects: projectStats,
      recent: recent
        .sort((left, right) => right.at - left.at)
        .slice(0, 30),
      notes,
    };
  }
}
