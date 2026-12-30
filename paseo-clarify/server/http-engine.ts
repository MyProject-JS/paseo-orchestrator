import type { EngineConfig } from "../shared/clarify";
import { EngineError, PAUSE_LONG_MS, PAUSE_SHORT_MS, type Engine } from "./engine";
import { EXAMPLES, wrapDraft, wrapFixed, type ClarifyPrompt } from "./prompt";

const TOKENS_PER_CHARACTER = 2;
const BASE_OUTPUT_TOKENS = 200;
const LIST_LIMIT_MS = 5_000;

const STATUS_PROBLEMS: Readonly<Record<number, { message: string; pauseMs: number }>> = {
  401: { message: "API 키가 올바르지 않습니다.", pauseMs: PAUSE_LONG_MS },
  402: { message: "쓸 수 있는 금액이 남아 있지 않습니다.", pauseMs: PAUSE_LONG_MS },
  403: { message: "이 키로는 모델을 쓸 수 없습니다.", pauseMs: PAUSE_LONG_MS },
  404: { message: "주소나 모델 이름이 올바르지 않습니다.", pauseMs: PAUSE_LONG_MS },
  429: { message: "사용 한도를 넘었습니다.", pauseMs: PAUSE_SHORT_MS },
};

interface ChatResponse {
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
}

async function toEngineError(response: Response): Promise<EngineError> {
  const { message, pauseMs } = STATUS_PROBLEMS[response.status] ?? {
    message: `서비스에 문제가 있습니다(${response.status}).`,
    pauseMs: PAUSE_SHORT_MS,
  };
  const retryAfterMs = Number(response.headers.get("retry-after")) * 1000;
  const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  const detail = typeof body?.error?.message === "string" ? ` (${body.error.message.slice(0, 120)})` : "";
  return new EngineError(`${message}${detail}`, retryAfterMs > 0 ? retryAfterMs : pauseMs);
}

/** OpenAI 호환 주소를 쓰는 모델 */
export class HttpEngine implements Engine {
  constructor(
    private readonly config: EngineConfig,
    private readonly key: string,
  ) {}

  problem(): string | null {
    return this.accessProblem() ?? (this.config.model ? null : "모델 이름이 비어 있습니다.");
  }

  async run(prompt: ClarifyPrompt, signal: AbortSignal): Promise<string> {
    const response = await this.request("/chat/completions", signal, this.body(prompt));
    if (!response.ok) {
      throw await toEngineError(response);
    }
    const answer = (await response.json().catch(() => null)) as ChatResponse | null;
    const choice = answer?.choices?.[0];
    if (choice?.finish_reason === "length") {
      throw new EngineError("답이 중간에 끊겼습니다.");
    }
    return choice?.message?.content ?? "";
  }

  /** 이 서비스에서 고를 수 있는 모델. 목록을 주지 않는 서비스면 비어 있습니다. */
  async models(): Promise<string[]> {
    if (this.accessProblem()) return [];
    const controller = new AbortController();
    const limit = setTimeout(() => controller.abort(), LIST_LIMIT_MS);
    try {
      const response = await this.request("/models", controller.signal);
      if (!response.ok) return [];
      const { data } = (await response.json()) as { data?: { id?: unknown }[] };
      return (data ?? []).flatMap(({ id }) => (typeof id === "string" ? [id] : []));
    } finally {
      clearTimeout(limit);
    }
  }

  private accessProblem(): string | null {
    const { baseUrl, needsKey } = this.config;
    if (!baseUrl) return "주소가 비어 있습니다.";
    return needsKey && !this.key ? "API 키가 없습니다." : null;
  }

  private body({ system, text }: ClarifyPrompt) {
    const { model, extraBody, reasoningTokens } = this.config;
    return {
      model,
      messages: [
        { role: "system", content: system },
        ...EXAMPLES.flatMap(({ draft, fixed }) => [
          { role: "user", content: wrapDraft(draft) },
          { role: "assistant", content: wrapFixed(fixed) },
        ]),
        { role: "user", content: wrapDraft(text) },
      ],
      max_completion_tokens: BASE_OUTPUT_TOKENS + reasoningTokens + text.length * TOKENS_PER_CHARACTER,
      ...extraBody,
    };
  }

  private async request(path: string, signal: AbortSignal, body?: object): Promise<Response> {
    try {
      return await fetch(`${this.config.baseUrl}${path}`, {
        method: body ? "POST" : "GET",
        signal,
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new EngineError("서비스에 연결하지 못했습니다.", PAUSE_SHORT_MS);
    }
  }
}
