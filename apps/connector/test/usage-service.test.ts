import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  normalizeCodexModel,
  parseCodexSessionFile,
  UsageService,
} from "../src/usage-service.js";

const SESSION_META = {
  type: "session_meta",
  timestamp: "2026-11-12T12:00:00.000Z",
  payload: {
    id: "thread-1",
    session_id: "thread-1",
        cwd: "/home/example/project",
    model_provider: "deepseek",
  },
};

const ZERO_USAGE = {
  input_tokens: 0,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 0,
};

function turnContext(
  model: string,
  timestamp = "2026-11-12T12:00:00.000Z",
  provider = "deepseek",
) {
  return {
    type: "turn_context",
    timestamp,
    payload: {
      cwd: "/home/example/project",
      model,
      model_provider: provider,
    },
  };
}

function tokenCount(
  last: Record<string, number> | null,
  total: Record<string, number>,
  timestamp = "2026-11-12T12:00:01.000Z",
) {
  return {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: last,
        total_token_usage: total,
      },
    },
  };
}

function tokenCountWithLastAt(
  total: { input: number; cached: number; output: number },
  last: { input: number; cached: number; output: number },
  limitId: string,
  timestamp: string,
) {
  return {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        total_token_usage: {
          input_tokens: total.input,
          cached_input_tokens: total.cached,
          output_tokens: total.output,
          reasoning_output_tokens: 0,
          total_tokens: total.input + total.output,
        },
        last_token_usage: {
          input_tokens: last.input,
          cached_input_tokens: last.cached,
          output_tokens: last.output,
          reasoning_output_tokens: 0,
          total_tokens: last.input + last.output,
        },
      },
      rate_limits: { limit_id: limitId },
    },
  };
}

function tokenRecord(
  usage: Record<string, number>,
  responseId: string,
  timestamp = "2026-11-12T12:00:00.900Z",
) {
  return {
    type: "token_usage_record",
    timestamp,
    payload: {
      response_id: responseId,
      usage,
    },
  };
}

async function withSessionFile(
  contents: unknown[],
  callback: (filePath: string, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-test-"));
  try {
    const filePath = path.join(root, "2026", "11", "13", "session.jsonl");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(
      filePath,
      contents.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf8",
    );
    await callback(filePath, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("normalizes provider, case, and model date suffixes", () => {
  assert.equal(normalizeCodexModel("OpenAI/GPT-5.4-2026-03-05"), "gpt-5.4");
  assert.equal(normalizeCodexModel("Azure/GPT-5.4-20260305"), "gpt-5.4");
  assert.equal(normalizeCodexModel("DeepSeek-Chat"), "deepseek-chat");
});

test("skips session files older than the requested time range", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-range-"));
  try {
    const now = Date.now();
    const recentPath = path.join(root, "2026", "11", "17", "recent.jsonl");
    const oldPath = path.join(root, "2026", "10", "01", "old.jsonl");
    await mkdir(path.dirname(recentPath), { recursive: true });
    await mkdir(path.dirname(oldPath), { recursive: true });
    const usage = {
      input_tokens: 100,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 20,
    };
    const contents = [
      SESSION_META,
      turnContext("deepseek-chat", new Date(now).toISOString()),
      tokenCount(usage, usage, new Date(now).toISOString()),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    await writeFile(recentPath, `${contents}\n`, "utf8");
    await writeFile(oldPath, `${contents}\n`, "utf8");
    const oldDate = new Date(now - 30 * 24 * 60 * 60 * 1000);
    await utimes(oldPath, oldDate, oldDate);

    const result = await new UsageService(root).query({
      from: now - 24 * 60 * 60 * 1000,
      to: now + 1000,
    });
    assert.equal(result.scannedFiles, 1);
    assert.equal(result.summary.requestCount, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prefers last_token_usage, splits cache, and ignores duplicate snapshots", async () => {
  const usage = {
    input_tokens: 1_000,
    cached_input_tokens: 600,
    cache_write_input_tokens: 100,
    output_tokens: 50,
  };
  const total = {
    input_tokens: 9_000,
    cached_input_tokens: 8_000,
    cache_write_input_tokens: 500,
    output_tokens: 400,
  };
  await withSessionFile(
    [
      SESSION_META,
      turnContext("DeepSeek-Chat-2026-01-01"),
      tokenCount(usage, total),
      tokenCount(usage, total, "2026-11-12T12:00:02.000Z"),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 1);
      assert.equal(parsed.requests[0].model, "deepseek-chat");
      assert.equal(parsed.requests[0].inputTokens, 1_000);
      assert.equal(parsed.requests[0].cacheReadTokens, 600);
      assert.equal(parsed.requests[0].cacheWriteTokens, 100);
      assert.equal(parsed.requests[0].freshInputTokens, 300);
      assert.equal(parsed.requests[0].outputTokens, 50);
      assert.equal(parsed.requests[0].totalTokens, 1_050);
    },
  );
});

test("uses token_usage_record when the following token_count has zero last usage", async () => {
  const usage = {
    input_tokens: 200,
    cached_input_tokens: 50,
    cache_write_input_tokens: 0,
    output_tokens: 20,
  };
  await withSessionFile(
    [
      SESSION_META,
      turnContext("deepseek-chat"),
      tokenRecord(usage, "resp-1"),
      tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 1);
      assert.equal(parsed.requests[0].responseId, "resp-1");
      assert.equal(parsed.requests[0].totalTokens, 220);
    },
  );
});

test("does not double-count a usage record when its token_count arrives late", async () => {
  const usage = {
    input_tokens: 30_892,
    cached_input_tokens: 20_224,
    cache_write_input_tokens: 0,
    output_tokens: 468,
  };
  await withSessionFile(
    [
      SESSION_META,
      turnContext("gpt-5.4"),
      tokenRecord(usage, "resp-delayed", "2026-11-12T12:00:00.000Z"),
      tokenCount(usage, usage, "2026-11-12T12:00:11.000Z"),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 1);
      assert.equal(parsed.requests[0].responseId, "resp-delayed");
      assert.equal(parsed.requests[0].inputTokens, 30_892);
      assert.equal(parsed.requests[0].cacheReadTokens, 20_224);
      assert.equal(parsed.requests[0].outputTokens, 468);
    },
  );
});

test("does not double-count a snapshot replayed under another rate-limit source", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("gpt-5.4"),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:01.000Z",
      ),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex_bengalfox",
        "2026-11-12T12:00:02.000Z",
      ),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 1);
      assert.equal(parsed.requests[0].inputTokens, 100);
      assert.equal(parsed.requests[0].outputTokens, 10);
    },
  );
});

test("deduplicates a same-source replay after another source advances", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("gpt-5.4"),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:01.000Z",
      ),
      tokenCountWithLastAt(
        { input: 2_000, cached: 0, output: 20 },
        { input: 100, cached: 0, output: 10 },
        "codex_bengalfox",
        "2026-11-12T12:00:02.000Z",
      ),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:03.000Z",
      ),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 2);
      assert.deepEqual(
        parsed.requests.map((request) => request.inputTokens),
        [100, 100],
      );
    },
  );
});

test("does not let a stale cross-source snapshot swallow a counter reset", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("gpt-5.4"),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:01.000Z",
      ),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex_bengalfox",
        "2026-11-12T12:00:02.000Z",
      ),
      tokenCountWithLastAt(
        { input: 2_000, cached: 0, output: 20 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:03.000Z",
      ),
      tokenCountWithLastAt(
        { input: 1_000, cached: 0, output: 10 },
        { input: 100, cached: 0, output: 10 },
        "codex",
        "2026-11-12T12:00:04.000Z",
      ),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 3);
      assert.deepEqual(
        parsed.requests.map((request) => request.inputTokens),
        [100, 100, 100],
      );
    },
  );
});

test("falls back to cumulative deltas and clamps cache fields to input", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("deepseek-chat"),
      tokenCount(null, {
        input_tokens: 1_000,
        cached_input_tokens: 400,
        cache_write_input_tokens: 100,
        output_tokens: 100,
      }),
      tokenCount(null, {
        input_tokens: 1_500,
        cached_input_tokens: 900,
        cache_write_input_tokens: 300,
        output_tokens: 150,
      }, "2026-11-12T12:00:02.000Z"),
    ],
    async (filePath) => {
      const parsed = await parseCodexSessionFile(filePath);
      assert.equal(parsed.requests.length, 2);
      assert.equal(parsed.requests[1].inputTokens, 500);
      assert.equal(parsed.requests[1].cacheReadTokens, 500);
      assert.equal(parsed.requests[1].cacheWriteTokens, 0);
      assert.equal(parsed.requests[1].freshInputTokens, 0);
      assert.equal(parsed.requests[1].outputTokens, 50);
    },
  );
});

test("deduplicates copied fork/replay requests by response id across files", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-fork-"));
  try {
    const usage = {
      input_tokens: 400,
      cached_input_tokens: 100,
      cache_write_input_tokens: 0,
      output_tokens: 40,
    };
    const first = path.join(root, "a.jsonl");
    const second = path.join(root, "b.jsonl");
    await writeFile(
      first,
      [
        SESSION_META,
        turnContext("deepseek-chat"),
        tokenRecord(usage, "resp-shared"),
        tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    await writeFile(
      second,
      [
        { ...SESSION_META, payload: { ...SESSION_META.payload, id: "thread-child" } },
        turnContext("deepseek-chat"),
        tokenRecord(usage, "resp-shared"),
        tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const result = await new UsageService(root).query({ from: 0 });
    assert.equal(result.scannedFiles, 2);
    assert.equal(result.summary.requestCount, 1);
    assert.equal(result.summary.sessionCount, 1);
    assert.equal(result.summary.totalTokens, 440);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("attributes usage to the event date and reports unpriced models", async () => {
  await withSessionFile(
    [
      { ...SESSION_META, timestamp: "2026-11-13T00:00:00.000Z" },
      turnContext("mystery-model", "2026-11-12T12:00:00.000Z"),
      tokenRecord(
        {
          input_tokens: 100,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: 10,
        },
        "resp-mystery",
        "2026-11-12T12:00:01.000Z",
      ),
      tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:02.000Z"),
    ],
    async (_filePath, root) => {
      const result = await new UsageService(root).query({ from: 0 });
      assert.equal(result.daily[0].date, "2026-11-12");
      assert.equal(result.summary.estimatedCostUsd, null);
      assert.equal(result.summary.unpricedRequestCount, 1);
      assert.equal(result.summary.unpricedTokens, 110);
      assert.equal(result.models[0].pricingSource, "unpriced");
    },
  );
});

test("aggregates requests, tokens, and model counts by provider", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-usage-providers-"));
  try {
    const deepseekFile = path.join(root, "deepseek.jsonl");
    const openaiFile = path.join(root, "openai.jsonl");
    await writeFile(
      deepseekFile,
      [
        SESSION_META,
        turnContext("deepseek-chat"),
        tokenRecord(
          {
            input_tokens: 100,
            cached_input_tokens: 20,
            cache_write_input_tokens: 0,
            output_tokens: 10,
          },
          "resp-deepseek",
        ),
        tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    await writeFile(
      openaiFile,
      [
        {
          ...SESSION_META,
          payload: { ...SESSION_META.payload, id: "thread-openai", model_provider: "openai" },
        },
        turnContext("gpt-5.4", "2026-11-12T12:01:00.000Z", "openai"),
        tokenRecord(
          {
            input_tokens: 200,
            cached_input_tokens: 50,
            cache_write_input_tokens: 0,
            output_tokens: 20,
          },
          "resp-openai",
          "2026-11-12T12:01:01.000Z",
        ),
        tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:01:02.000Z"),
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );

    const result = await new UsageService(root).query({ from: 0 });
    assert.equal(result.providers.length, 2);
    assert.deepEqual(
      result.providers.map((provider) => ({
        provider: provider.provider,
        requestCount: provider.requestCount,
        modelCount: provider.modelCount,
        totalTokens: provider.totalTokens,
      })),
      [
        { provider: "openai", requestCount: 1, modelCount: 1, totalTokens: 220 },
        { provider: "deepseek", requestCount: 1, modelCount: 1, totalTokens: 110 },
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("calculates estimated API cost from cache-normalized token categories", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("deepseek-chat"),
      tokenRecord(
        {
          input_tokens: 1_000_000,
          cached_input_tokens: 500_000,
          cache_write_input_tokens: 0,
          output_tokens: 100_000,
        },
        "resp-cost",
      ),
      tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
    ],
    async (_filePath, root) => {
      const result = await new UsageService(root).query({ from: 0 });
      assert.equal(result.summary.estimatedCostUsd, "0.359");
      assert.equal(result.summary.pricedRequestCount, 1);
      assert.equal(result.summary.unpricedRequestCount, 0);
    },
  );
});

test("uses the CC Switch default DeepSeek Flash rates", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("deepseek-flash"),
      tokenRecord(
        {
          input_tokens: 1_000_000,
          cached_input_tokens: 500_000,
          cache_write_input_tokens: 0,
          output_tokens: 100_000,
        },
        "resp-deepseek-flash-cost",
      ),
      tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
    ],
    async (_filePath, root) => {
      const result = await new UsageService(root).query({ from: 0 });
      assert.equal(result.summary.estimatedCostUsd, "0.273");
      assert.equal(result.summary.pricedRequestCount, 1);
    },
  );
});

test("prefers CC Switch model_pricing database over built-in prices", async () => {
  await withSessionFile(
    [
      SESSION_META,
      turnContext("deepseek-chat"),
      tokenRecord(
        {
          input_tokens: 1_000_000,
          cached_input_tokens: 500_000,
          cache_write_input_tokens: 0,
          output_tokens: 100_000,
        },
        "resp-cc-switch-cost",
      ),
      tokenCount(ZERO_USAGE, ZERO_USAGE, "2026-11-12T12:00:01.000Z"),
    ],
    async (_filePath, root) => {
      const dbPath = path.join(root, "cc-switch.db");
      const database = new DatabaseSync(dbPath);
      database.exec(`
        CREATE TABLE model_pricing (
          model_id TEXT PRIMARY KEY,
          display_name TEXT NOT NULL,
          input_cost_per_million TEXT NOT NULL,
          output_cost_per_million TEXT NOT NULL,
          cache_read_cost_per_million TEXT NOT NULL,
          cache_creation_cost_per_million TEXT NOT NULL
        );
        INSERT INTO model_pricing VALUES (
          'deepseek-chat', 'DeepSeek Chat', '0.30', '1.20', '0.006', '0'
        );
      `);
      database.close();

      const previousDb = process.env.CODEX_REMOTE_CC_SWITCH_DB;
      const previousFile = process.env.CODEX_REMOTE_PRICING_FILE;
      process.env.CODEX_REMOTE_CC_SWITCH_DB = dbPath;
      delete process.env.CODEX_REMOTE_PRICING_FILE;
      try {
        const result = await new UsageService(root).query({ from: 0 });
        assert.equal(result.summary.estimatedCostUsd, "0.273");
        assert.equal(result.models[0].pricingSource, "cc-switch");
        assert.equal(result.pricingConfigPath, dbPath);
      } finally {
        if (previousDb === undefined) delete process.env.CODEX_REMOTE_CC_SWITCH_DB;
        else process.env.CODEX_REMOTE_CC_SWITCH_DB = previousDb;
        if (previousFile === undefined) delete process.env.CODEX_REMOTE_PRICING_FILE;
        else process.env.CODEX_REMOTE_PRICING_FILE = previousFile;
      }
    },
  );
});

test("fails closed when an explicit CC Switch database is unavailable", async () => {
  await withSessionFile(
    [SESSION_META, turnContext("deepseek-chat")],
    async (_filePath, root) => {
      const previousDb = process.env.CODEX_REMOTE_CC_SWITCH_DB;
      const previousFile = process.env.CODEX_REMOTE_PRICING_FILE;
      process.env.CODEX_REMOTE_CC_SWITCH_DB = path.join(root, "missing.db");
      delete process.env.CODEX_REMOTE_PRICING_FILE;
      try {
        await assert.rejects(
          () => new UsageService(root).query({ from: 0 }),
          /无法读取 CC Switch 定价数据库/,
        );
      } finally {
        if (previousDb === undefined) delete process.env.CODEX_REMOTE_CC_SWITCH_DB;
        else process.env.CODEX_REMOTE_CC_SWITCH_DB = previousDb;
        if (previousFile === undefined) delete process.env.CODEX_REMOTE_PRICING_FILE;
        else process.env.CODEX_REMOTE_PRICING_FILE = previousFile;
      }
    },
  );
});
