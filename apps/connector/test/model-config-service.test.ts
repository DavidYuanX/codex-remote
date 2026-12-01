import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ManagedModelConfigInput } from "@codex-remote/protocol";
import { ModelConfigService } from "../src/model-config-service.js";

function input(overrides: Partial<ManagedModelConfigInput> = {}): ManagedModelConfigInput {
  return {
    enabled: true,
    activeProviderId: "deepseek",
    activeModelId: "deepseek-chat",
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1/",
        wireApi: "responses",
        envKey: "DEEPSEEK_API_KEY",
        apiKey: "test-secret-key",
        clearApiKey: false,
        models: [
          {
            id: "deepseek-chat",
            displayName: "DeepSeek Chat",
            description: "General coding model",
            contextWindow: 131_072,
            maxContextWindow: 131_072,
            inputModalities: ["text"],
            defaultReasoningEffort: "high",
            reasoningEfforts: [
              { id: "low", description: "Fast" },
              { id: "high", description: "Deep" },
            ],
          },
        ],
      },
    ],
    ...overrides,
  };
}

async function withConfig(
  callback: (service: ModelConfigService, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "codex-model-config-"));
  try {
    await callback(new ModelConfigService(path.join(root, "model-config.json")), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("stores configuration and catalog with private permissions", async () => {
  await withConfig(async (service) => {
    service.save(input());

    const configMode = (await stat(service.file)).mode & 0o777;
    const catalogMode = (await stat(service.catalogFile)).mode & 0o777;
    assert.equal(configMode, 0o600);
    assert.equal(catalogMode, 0o600);

    const stored = JSON.parse(await readFile(service.file, "utf8")) as {
      providers: Array<{ apiKey?: string; baseUrl: string }>;
    };
    assert.equal(stored.providers[0]?.apiKey, "test-secret-key");
    assert.equal(stored.providers[0]?.baseUrl, "https://api.deepseek.com/v1");
  });
});

test("get never exposes the API key", async () => {
  await withConfig(async (service) => {
    service.save(input());
    const config = service.get();
    const serialized = JSON.stringify(config);
    assert.equal(config.providers[0]?.apiKeyConfigured, true);
    assert.equal(serialized.includes("test-secret-key"), false);
    assert.equal("apiKey" in (config.providers[0] || {}), false);
  });
});

test("launch config maps the active provider and model to Codex overrides", async () => {
  await withConfig(async (service) => {
    service.save(input());
    const launch = service.launchConfig();
    const args = launch.args.join(" ");

    assert.match(args, /model="deepseek-chat"/);
    assert.match(args, /model_provider="deepseek"/);
    assert.match(args, /model_catalog_json="[^"]*model-catalog\.json"/);
    assert.match(args, /model_providers\.deepseek\.base_url="https:\/\/api\.deepseek\.com\/v1"/);
    assert.match(args, /model_providers\.deepseek\.env_key="DEEPSEEK_API_KEY"/);
    assert.match(args, /model_providers\.deepseek\.wire_api="responses"/);
    assert.equal(launch.env.DEEPSEEK_API_KEY, "test-secret-key");
  });
});

test("routes background jobs to DeepSeek by default and honors an explicit GPT choice", async () => {
  await withConfig(async (service) => {
    const deepseek = input().providers[0]!;
    const openai = {
      ...deepseek,
      id: "openai",
      name: "ChatGPT Plus",
      baseUrl: "https://api.openai.com/v1",
      envKey: "OPENAI_API_KEY",
      apiKey: undefined,
      models: deepseek.models.map((model) => ({ ...model, id: "gpt-6.2-sol" })),
    };
    service.save(input({ activeProviderId: "openai", activeModelId: "gpt-6.2-sol", providers: [openai, deepseek] }));

    assert.deepEqual(service.backgroundTarget(), {
      providerId: "deepseek",
      providerName: "DeepSeek",
      modelId: "deepseek-chat",
    });
    assert.deepEqual(service.backgroundTarget("openai", "gpt-6.2-sol"), {
      providerId: "openai",
      providerName: "ChatGPT Plus",
      modelId: "gpt-6.2-sol",
    });
  });
});

test("keeps ChatGPT sign-in available alongside a managed DeepSeek key", async () => {
  await withConfig(async (service) => {
    const deepseek = input().providers[0]!;
    const openai = {
      ...deepseek,
      id: "openai",
      name: "ChatGPT Plus",
      baseUrl: "https://api.openai.com/v1",
      envKey: "OPENAI_API_KEY",
      apiKey: undefined,
    };
    const saved = service.save(input({ activeProviderId: "openai", providers: [openai, deepseek] }));
    assert.equal(saved.providers[0]?.apiKeyConfigured, true);
    assert.equal(service.runtimeCatalog()?.providers?.[0]?.available, true);
    const native = service.launchConfig();
    assert.ok(native.args.includes('model_provider="openai"'));
    assert.ok(!native.args.some((entry) => entry.startsWith("model_providers.openai.")));
    assert.equal(native.env.OPENAI_API_KEY, undefined);
    const custom = service.launchConfig("deepseek");
    assert.ok(custom.args.includes('model_provider="deepseek"'));
    assert.equal(custom.env.DEEPSEEK_API_KEY, "test-secret-key");
  });
});

test("uses the managed placeholder key for a loopback routing provider", async () => {
  await withConfig(async (service) => {
    const previous = process.env.CUSTOM_API_KEY;
    delete process.env.CUSTOM_API_KEY;
    try {
      const config = input();
      config.providers[0] = {
        ...config.providers[0]!,
        baseUrl: "http://127.0.0.1:15721/v1",
        envKey: "CUSTOM_API_KEY",
        apiKey: undefined,
      };
      const saved = service.save(config);
      assert.equal(saved.providers[0]?.apiKeyConfigured, true);

      const launch = service.launchConfig();
      assert.equal(launch.env.CUSTOM_API_KEY, "PROXY_MANAGED");
    } finally {
      if (previous === undefined) delete process.env.CUSTOM_API_KEY;
      else process.env.CUSTOM_API_KEY = previous;
    }
  });
});

test("rejects activating a remote provider without an API key", async () => {
  await withConfig(async (service) => {
    const config = input();
    config.providers[0] = {
      ...config.providers[0]!,
      envKey: "CODEX_REMOTE_TEST_MISSING_KEY",
      apiKey: undefined,
    };
    const previous = process.env.CODEX_REMOTE_TEST_MISSING_KEY;
    delete process.env.CODEX_REMOTE_TEST_MISSING_KEY;
    try {
      assert.throws(() => service.save(config), /needs an API Key/);
    } finally {
      if (previous === undefined) delete process.env.CODEX_REMOTE_TEST_MISSING_KEY;
      else process.env.CODEX_REMOTE_TEST_MISSING_KEY = previous;
    }
  });
});

test("disabled managed config does not override Codex startup", async () => {
  await withConfig(async (service) => {
    service.save(input({ enabled: false }));
    const launch = service.launchConfig();
    assert.deepEqual(launch.args, ["app-server", "--listen", "stdio://"]);
  });
});

test("missing managed config still starts the Codex app server", async () => {
  await withConfig(async (service) => {
    const launch = service.launchConfig();
    assert.deepEqual(launch.args, ["app-server", "--listen", "stdio://"]);
  });
});

test("rejects an active model that does not belong to the active provider", async () => {
  await withConfig(async (service) => {
    assert.throws(
      () => service.save(input({ activeModelId: "missing-model" })),
      /Active model must exist in the active provider/,
    );
  });
});

test("creates a private backup before replacing an existing config", async () => {
  await withConfig(async (service) => {
    service.save(input());
    const original = await readFile(service.file, "utf8");
    service.save(input({ activeModelId: "deepseek-chat", activeProviderId: "deepseek" }));

    const backup = await readFile(`${service.file}.bak`, "utf8");
    assert.equal(backup, original);
    assert.equal((await stat(`${service.file}.bak`)).mode & 0o777, 0o600);
  });
});

test("writes model capability metadata to the Codex catalog", async () => {
  await withConfig(async (service) => {
    service.save(input());
    const catalog = JSON.parse(await readFile(service.catalogFile, "utf8")) as {
      models: Array<Record<string, unknown>>;
    };
    const model = catalog.models[0] || {};
    assert.equal(model.slug, "deepseek-chat");
    assert.equal(model.display_name, "DeepSeek Chat");
    assert.equal(model.context_window, 131_072);
    assert.equal(model.max_context_window, 131_072);
    assert.deepEqual(model.input_modalities, ["text"]);
    assert.equal(model.default_reasoning_level, "high");
    assert.deepEqual(model.supported_reasoning_levels, [
      { effort: "low", description: "Fast" },
      { effort: "high", description: "Deep" },
    ]);
  });
});
