import type { ClarifyPrompt } from "./prompt";

export interface Engine {
  /** 부르지 않아도 알 수 있는, 지금 쓸 수 없는 이유 */
  problem(): string | null;
  run(prompt: ClarifyPrompt, signal: AbortSignal): Promise<string>;
  /** 글을 보내기 전에 미리 준비할 것이 있는 모델만 둡니다. */
  warmUp?(system: string): Promise<unknown>;
}

export const PAUSE_SHORT_MS = 60_000;
/** 사용자가 설정을 고치기 전에는 풀리지 않는 문제 */
export const PAUSE_LONG_MS = 600_000;

export class EngineError extends Error {
  /** @param pauseMs 같은 문제가 이어질 것으로 보고 이 모델을 건너뛸 시간 */
  constructor(
    message: string,
    readonly pauseMs = 0,
  ) {
    super(message);
  }
}
