import { engineConfig, type ClarifySettings } from "../shared/clarify";
import type { HttpEngineId, ModelRef } from "../shared/engines";
import { ClaudeEngine } from "./claude-engine";
import type { Engine } from "./engine";
import { HttpEngine } from "./http-engine";
import type { KeyStore } from "./key-store";

/** 모델마다 부를 방법을 마련합니다. Claude는 켜 둔 것을 다시 씁니다. */
export class EnginePool {
  private readonly claude = new Map<string, ClaudeEngine>();

  constructor(
    private readonly claudeDirectory: string,
    private readonly keys: KeyStore,
    private readonly settings: () => ClarifySettings,
  ) {}

  get({ engine, model }: ModelRef): Engine {
    if (engine !== "claude") {
      return this.http(engine, model);
    }
    let running = this.claude.get(model);
    if (!running) {
      running = new ClaudeEngine(this.claudeDirectory, model);
      this.claude.set(model, running);
    }
    return running;
  }

  http(engine: HttpEngineId, model = ""): HttpEngine {
    return new HttpEngine(engineConfig(this.settings(), { engine, model }), this.keys.get(engine));
  }

  /** 여기에 없는 Claude 모델은 끕니다. */
  closeExcept(refs: readonly ModelRef[]) {
    for (const [model, running] of this.claude) {
      if (refs.some((ref) => ref.engine === "claude" && ref.model === model)) continue;
      this.claude.delete(model);
      void running.close();
    }
  }
}
