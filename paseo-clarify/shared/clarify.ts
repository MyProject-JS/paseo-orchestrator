import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { ENGINE_PRESETS, engineIdSchema, modelKey, modelRefSchema, presetModel, type ModelRef } from "./engines";

export const MAX_RANKS = 3;

/** organize는 하려는 말이 바로 보이게 정리하고, fix는 오타와 문장만 바로잡습니다. */
const rewriteStyleSchema = z.enum(["organize", "fix"]);
export const REWRITE_STYLES = rewriteStyleSchema.options;
export type RewriteStyle = z.infer<typeof rewriteStyleSchema>;

export const clarifySettings = defineSettings({
  id: "main",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(true),
    /** 앞의 모델부터 쓰고, 안 되면 바로 다음 모델로 넘어갑니다. */
    ranks: z
      .array(modelRefSchema)
      .max(MAX_RANKS)
      .default([presetModel("krafton"), presetModel("claude")]),
    /** 서비스마다 바꾼 주소. 비어 있으면 기본 주소를 씁니다. */
    addresses: z.partialRecord(engineIdSchema, z.string()).default({}),
    style: rewriteStyleSchema.default("organize"),
    /** ‘2번’처럼 앞 대화를 가리키는 말이 있으면, 최근 대화를 모델에 보내 무엇인지 찾습니다. */
    readsTalk: z.boolean().default(true),
    /** 정리한 글 아래에 원문을 붙입니다. */
    attachOriginal: z.boolean().default(false),
    /** Paseo의 보내기 키 설정과 같아야 합니다. */
    sendKey: z.enum(["enter", "mod-enter"]).default("enter"),
    maxLength: z.number().int().positive().default(1000),
    timeoutSeconds: z.number().positive().default(8),
    /** 비슷하게 잘못 친 말을 이 표기로 고칩니다. */
    glossary: z.string().default("파세오, 플러그인, 에이전트, 워크스페이스, 커밋, 푸시, 배포"),
  }),
});
export type ClarifySettings = z.infer<typeof clarifySettings.schema>;

export function engineConfig({ addresses }: ClarifySettings, { engine, model }: ModelRef) {
  const preset = ENGINE_PRESETS[engine];
  return {
    ...preset,
    baseUrl: (addresses[engine]?.trim() || preset.baseUrl).replace(/\/+$/, ""),
    model: model.trim(),
  };
}
export type EngineConfig = ReturnType<typeof engineConfig>;

/** 앞 대화를 가리키는 말의 이름을 찾는지 */
export function findsNames({ style, readsTalk }: ClarifySettings): boolean {
  return style === "organize" && readsTalk;
}

/** 같은 모델을 두 번 고르면 앞의 것만 씁니다. */
export function rankedModels({ ranks }: ClarifySettings): ModelRef[] {
  return [...new Map(ranks.map((ref) => [modelKey(ref), ref])).values()];
}

const clarifyResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("fixed"),
    text: z.string(),
    /** 모델을 부르지 않았으면 null */
    model: modelRefSchema.nullable(),
    elapsedMs: z.number(),
    /** 앞 순위의 모델을 쓰지 못한 이유 */
    skipped: z.array(z.string()),
  }),
  z.object({ status: z.literal("failed"), reason: z.string() }),
]);
export type ClarifyResult = z.infer<typeof clarifyResultSchema>;

/** 결과를 한 번 보내고 끝납니다. 그 전에 구독을 그만두면 정리도 멈춥니다. */
export const clarifySubscription = defineSubscription({
  name: "clarify",
  input: z.object({
    text: z.string().min(1),
    /** 글을 받을 에이전트. 아직 없으면 비워 둡니다. */
    agentId: z.string().optional(),
  }),
  event: clarifyResultSchema,
});

/** 글을 쓰기 시작할 때 불러, 보낼 때 기다리는 시간을 줄입니다. */
export const warmUpRpc = defineRpc({
  name: "warm-up",
  input: z.object({}),
  output: z.object({}),
});

export const statusRpc = defineRpc({
  name: "status",
  input: z.object({}),
  output: z.object({
    enginesWithKey: z.array(engineIdSchema),
    /** 순위에 있는 모델 가운데 지금 쓸 수 없는 것과 그 이유 */
    problems: z.array(modelRefSchema.extend({ reason: z.string() })),
  }),
});
export type ClarifyStatus = z.infer<typeof statusRpc.output>;

/** 고를 수 있는 모델을 각 서비스에서 받아 옵니다. */
export const listModelsRpc = defineRpc({
  name: "list-models",
  input: z.object({}),
  output: z.object({ models: z.array(modelRefSchema.extend({ label: z.string() })) }),
});
export type ModelOption = z.infer<typeof listModelsRpc.output>["models"][number];

export const saveKeyRpc = defineRpc({
  name: "save-key",
  input: z.object({ engine: engineIdSchema, key: z.string().max(1000) }),
  /** 저장하지 않은 이유. 저장했으면 null */
  output: z.object({ problem: z.string().nullable() }),
});

export const testModelRpc = defineRpc({
  name: "test-model",
  input: modelRefSchema,
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
