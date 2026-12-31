import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  clarifySettings,
  clarifySubscription,
  findsNames,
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
import { readTalk } from "./server/talk";

const PLUGIN_ID = "paseo-clarify";
const KEY_PATTERN = /^[!-~]*$/;
/** 다른 에이전트가 만든 에이전트에 붙는 표시 */
const PARENT_LABEL = "paseo.parent-agent-id";

/** 에이전트에게 미리 알려 둘 것. 알릴 것이 없으면 null입니다. */
function agentGuide(settings: ClarifySettings): string | null {
  const { style, attachOriginal } = settings;
  if (style === "fix" && !attachOriginal) return null;
  return [
    "사용자의 메시지는 대개 급하게 친 글을 작은 모델이 정리한 것이다.",
    ...(findsNames(settings)
      ? [
          "‘2번(알림 문구)’처럼 앞의 대화를 가리키는 말 뒤에 붙은 괄호는 그 모델이 짐작한 이름이므로, 대화와 맞지 않으면 대화를 따른다.",
        ]
      : []),
    attachOriginal
      ? `메시지 끝에 ${ORIGINAL_TAG}이 붙어 있으면 그것이 정리하기 전의 글이다. 앞의 글을 기준으로 일하되, 뜻이 어색하면 ${ORIGINAL_TAG}에서 의도를 확인한다.`
      : "뜻이 어색하거나 대화와 맞지 않는 부탁은 짐작해서 진행하지 말고 사용자에게 확인한다.",
    "글을 정리했다는 사실은 사용자에게 언급하지 않는다.",
  ].join(" ");
}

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

  server.handle(clarifySubscription, async ({ text, agentId }, { push, signal, paseo }) => {
    await ready;
    const talk = agentId === undefined ? null : () => readTalk(paseo.agents.ref(agentId));
    await push(await clarifier.clarify(text, talk, signal));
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
    // 다른 에이전트가 시킨 일에는 사용자가 친 글이 오지 않습니다.
    const isChat = request.purpose !== "history" && !request.background && !request.labels[PARENT_LABEL];
    const applies = current.enabled && isChat && request.capabilities.appendSystemPrompt;
    const guide = applies ? agentGuide(current) : null;
    return guide ? { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), guide] } : undefined;
  });

  return () => {
    stopSettings();
    pool.closeExcept([]);
  };
}
