import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clarifySettings,
  clarifySubscription,
  listModelsRpc,
  rankedModels,
  saveKeyRpc,
  statusRpc,
  testModelRpc,
  warmUpRpc,
  type ClarifySettings,
  type ModelOption,
} from "./shared/clarify";
import { ENGINE_IDS, ENGINE_PRESETS, HTTP_ENGINE_IDS, modelLabel } from "./shared/engines";
import { ORIGINAL_TAG } from "./shared/message";
import { Clarifier } from "./server/clarifier";
import { EnginePool } from "./server/engine-pool";
import { KeyStore } from "./server/key-store";

const PLUGIN_ID = "paseo-clarify";
const KEY_PATTERN = /^[!-~]*$/;

const AGENT_GUIDE = `사용자 메시지 끝에 ${ORIGINAL_TAG}이 붙어 있으면, 앞의 글은 사용자가 급하게 친 글의 오타를 자동으로 고친 것이고 ${ORIGINAL_TAG}은 고치기 전의 글이다. 앞의 글을 기준으로 일하되, 뜻이 어색하면 ${ORIGINAL_TAG}에서 의도를 확인한다. 이 표시는 사용자에게 언급하지 않는다.`;

const paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");

function log(message: string, error: unknown) {
  console.error(`[${PLUGIN_ID}] ${message}:`, error);
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(clarifySettings);
  let current: ClarifySettings = clarifySettings.schema.parse({});

  const dataDirectory = join(paseoHome, "plugin-data", PLUGIN_ID);
  const keys = new KeyStore(join(dataDirectory, "keys.json"));
  const pool = new EnginePool(join(dataDirectory, "claude"), keys, () => current);
  const clarifier = new Clarifier(
    (ref) => pool.get(ref),
    () => current,
  );

  const ready = Promise.all([
    keys.load(),
    settings.read().then((state) => {
      if (state.status === "ready") current = state.values;
    }),
  ]).catch((error) => log("저장된 설정을 읽지 못했습니다", error));

  const stopSettings = settings.subscribe((state) => {
    if (state.status !== "ready") return;
    current = state.values;
    clarifier.resume();
    pool.closeExcept(rankedModels(current));
  });

  server.handle(clarifySubscription, async ({ text }, { push, signal }) => {
    await ready;
    await push(await clarifier.clarify(text, signal));
  });

  server.handle(warmUpRpc, async () => {
    await ready;
    if (current.enabled) {
      clarifier.warmUp().catch((error) => log("모델을 미리 준비하지 못했습니다", error));
    }
    return {};
  });

  server.handle(statusRpc, async () => {
    await ready;
    return {
      enginesWithKey: ENGINE_IDS.filter((id) => keys.get(id)),
      problems: rankedModels(current).flatMap((ref) => {
        const reason = clarifier.problem(ref);
        return reason ? [{ ...ref, reason }] : [];
      }),
    };
  });

  server.handle(listModelsRpc, async (_input, { paseo }) => {
    await ready;
    const services = HTTP_ENGINE_IDS.map(async (engine) =>
      (await pool.http(engine).models()).map((model) => ({ engine, model, label: modelLabel({ engine, model }) })),
    );
    // 큰 모델부터 오는 목록이라, 이 일에 알맞은 작은 모델이 앞에 오도록 뒤집습니다.
    const claude = paseo.providers.listModels("claude").then(({ models = [] }) =>
      models.map(({ id, label }) => ({ engine: "claude" as const, model: id, label: `${ENGINE_PRESETS.claude.label} · ${label}` })).reverse(),
    );
    const lists = await Promise.allSettled<ModelOption[]>([...services, claude]);
    return { models: lists.flatMap((list) => (list.status === "fulfilled" ? list.value : [])) };
  });

  server.handle(saveKeyRpc, async ({ engine, key }) => {
    await ready;
    const trimmed = key.trim();
    if (!KEY_PATTERN.test(trimmed)) {
      return { problem: "API 키에는 영문, 숫자, 기호만 들어갈 수 있습니다. 키를 다시 복사해 주십시오." };
    }
    await keys.set(engine, trimmed);
    clarifier.resume(engine);
    return { problem: null };
  });

  server.handle(testModelRpc, async (ref) => {
    await ready;
    return clarifier.test(ref);
  });

  server.addHook("agent.open.before", async ({ request }) => {
    await ready;
    const applies = current.enabled && current.attachOriginal && request.purpose !== "history" && !request.background;
    if (!applies || !request.capabilities.appendSystemPrompt) {
      return undefined;
    }
    return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), AGENT_GUIDE] };
  });

  return () => {
    stopSettings();
    pool.closeExcept([]);
  };
}
