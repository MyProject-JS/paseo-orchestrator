import { z } from "zod";

export const engineIdSchema = z.enum(["krafton", "lg", "custom", "claude"]);
export type EngineId = z.infer<typeof engineIdSchema>;
export type HttpEngineId = Exclude<EngineId, "claude">;

export const ENGINE_IDS = engineIdSchema.options;
export const HTTP_ENGINE_IDS = ENGINE_IDS.filter((id): id is HttpEngineId => id !== "claude");

export interface EnginePreset {
  label: string;
  /** OpenAI 호환 주소. Claude는 이 PC의 Claude Code로 실행하므로 비워 둡니다. */
  baseUrl: string;
  /** 처음에 고르는 모델과 화면에 보여 줄 이름 */
  model: string;
  modelName: string;
  /** 서비스마다 따로 보내야 하는 요청 값 */
  extraBody: Readonly<Record<string, unknown>>;
  /** 답하기 전에 생각하는 모델을 위해 더 잡아 두는 출력 토큰 */
  reasoningTokens: number;
  needsKey: boolean;
  keyPage: string | null;
  note: string;
}

export const ENGINE_PRESETS: Readonly<Record<EngineId, EnginePreset>> = {
  krafton: {
    label: "크래프톤",
    baseUrl: "https://raon-api.krafton.ai/v1",
    model: "raon-1-mini",
    modelName: "Raon-1 mini",
    extraBody: { reasoning_effort: "none" },
    reasoningTokens: 0,
    needsKey: true,
    keyPage: "https://raon-console.krafton.ai/api-keys",
    note: "무료로 제공되는 동안 입력한 글이 모델 개선에 쓰일 수 있습니다. 크래프톤 계정 설정에서 학습 활용 동의를 끌 수 있습니다.",
  },
  lg: {
    label: "LG",
    baseUrl: "https://api.exaone.ai/v1",
    model: "k-exaone",
    modelName: "K-EXAONE",
    extraBody: { reasoning_effort: "low" },
    reasoningTokens: 4096,
    needsKey: true,
    keyPage: "https://docs.exaone.ai/",
    note: "항상 생각한 뒤 답하는 큰 모델이라 느릴 수 있습니다. 비상업적 용도로만 쓸 수 있고, 키는 30일마다 새로 발급받아야 합니다.",
  },
  custom: {
    label: "직접 지정",
    baseUrl: "",
    model: "",
    modelName: "",
    extraBody: {},
    reasoningTokens: 1024,
    needsKey: false,
    keyPage: null,
    note: "OpenAI 호환 주소면 무엇이든 쓸 수 있습니다. 이 PC에서 실행하는 모델은 키를 비워 두어도 됩니다.",
  },
  claude: {
    label: "Claude",
    baseUrl: "",
    model: "haiku",
    modelName: "Haiku(최신)",
    extraBody: {},
    reasoningTokens: 0,
    needsKey: false,
    keyPage: null,
    note: "이 PC에 로그인된 Claude Code를 쓰므로 API 키가 필요 없습니다. Claude 사용 한도에 포함됩니다.",
  },
};

/** 어느 서비스의 어떤 모델인지 */
export const modelRefSchema = z.object({ engine: engineIdSchema, model: z.string() });
export type ModelRef = z.infer<typeof modelRefSchema>;

export function modelKey({ engine, model }: ModelRef): string {
  return `${engine}/${model}`;
}

export function parseModelKey(key: string): ModelRef {
  const slash = key.indexOf("/");
  return { engine: engineIdSchema.parse(key.slice(0, slash)), model: key.slice(slash + 1) };
}

export function modelLabel({ engine, model }: ModelRef): string {
  const preset = ENGINE_PRESETS[engine];
  const name = model === preset.model ? preset.modelName : model;
  return name ? `${preset.label} · ${name}` : preset.label;
}

export function presetModel(engine: EngineId): ModelRef {
  return { engine, model: ENGINE_PRESETS[engine].model };
}
