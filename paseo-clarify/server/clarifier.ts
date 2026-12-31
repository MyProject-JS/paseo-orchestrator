import { setTimeout as delay } from "node:timers/promises";
import { findsNames, rankedModels, type ClarifyResult, type ClarifySettings } from "../shared/clarify";
import { modelKey, modelLabel, type EngineId, type ModelRef } from "../shared/engines";
import { hasWords } from "../shared/message";
import { EngineError, PAUSE_SHORT_MS, type Engine } from "./engine";
import { findDefect } from "./guard";
import { mask, proseOf, type Masked } from "./mask";
import { firstSuccess } from "./race";
import { addNames, readNames, referencePrompt, referringWords } from "./references";
import { readRewritten, rewritePrompt } from "./rewrite";
import type { Talk } from "./talk";

const HEDGE_MS = 1_500;
/** 글이 길면 답도 길어지므로 글자마다 더 기다립니다. */
const EXTRA_MS_PER_CHARACTER = 5;
/** 글을 다 정리한 뒤, 가리키는 말의 이름을 더 기다리는 시간 */
const NAMES_GRACE_MS = 1_000;
const TEST_LIMIT_MS = 20_000;
const TEST_SENTENCE = "이거 왜 안돼지 설정 화면좀 다시 확인해바";
const LATE = "응답이 늦어 잠시 쉬고 있습니다.";
const NO_TALK: Talk = { text: "", reveal: () => null };
const NO_NAMES: ReadonlyMap<string, string> = new Map();

/** 글과, 그 글에서 앞 대화를 가리키는 말 */
interface Request {
  masked: Masked;
  words: readonly string[];
  talk: Promise<Talk>;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describe(ref: ModelRef, reason: string): string {
  return `${modelLabel(ref)}: ${reason}`;
}

/** 순위대로 모델을 쓰다가 안 되면 바로 다음 모델로 넘어가고, 결과가 믿을 만한지 확인합니다. */
export class Clarifier {
  private readonly pauses = new Map<string, { reason: string; until: number }>();

  constructor(
    private readonly engineOf: (ref: ModelRef) => Engine,
    private readonly settings: () => ClarifySettings,
  ) {}

  /** @param readTalk 글을 받을 에이전트와 나눈 대화를 읽습니다. 에이전트가 아직 없으면 null입니다. */
  async clarify(source: string, readTalk: (() => Promise<Talk>) | null, signal: AbortSignal): Promise<ClarifyResult> {
    const startedAt = Date.now();
    const masked = mask(source);
    if (!hasWords(proseOf(masked.text))) {
      return { status: "fixed", text: source, model: null, elapsedMs: 0, skipped: [] };
    }
    const ranked = rankedModels(this.settings());
    const reasons = ranked.map((ref) => this.problem(ref));
    const usable = ranked.map((ref, rank) => ({ ref, rank })).filter(({ rank }) => reasons[rank] === null);
    const describeUpTo = (end: number) =>
      ranked.slice(0, end).flatMap((ref, rank) => {
        const reason = reasons[rank];
        return reason ? [describe(ref, reason)] : [];
      });
    if (usable.length === 0) {
      return { status: "failed", reason: describeUpTo(ranked.length).join(" ") || "쓸 모델을 정하지 않았습니다." };
    }
    const words = readTalk && findsNames(this.settings()) ? referringWords(masked.text) : [];
    const talk = readTalk && words.length > 0 ? readTalk().catch(() => NO_TALK) : Promise.resolve(NO_TALK);
    const request: Request = { masked, words, talk };
    const extraMs = source.length * EXTRA_MS_PER_CHARACTER;
    try {
      const winner = await firstSuccess(
        usable.map(({ ref, rank }) => async (runSignal) => {
          try {
            return { ref, rank, text: await this.attempt(ref, request, runSignal) };
          } catch (error) {
            reasons[rank] = messageOf(error);
            throw error;
          }
        }),
        {
          hedgeMs: HEDGE_MS + extraMs,
          timeoutMs: this.settings().timeoutSeconds * 1000 + extraMs,
          signal,
          onLate: (index) => {
            const { ref, rank } = usable[index]!;
            reasons[rank] = LATE;
            this.pause(ref, LATE, PAUSE_SHORT_MS);
          },
        },
      );
      return {
        status: "fixed",
        text: winner.text,
        model: winner.ref,
        elapsedMs: Date.now() - startedAt,
        skipped: describeUpTo(winner.rank),
      };
    } catch {
      return { status: "failed", reason: describeUpTo(ranked.length).join(" ") };
    }
  }

  /** 쉬고 있는 모델도 실제로 불러 봅니다. */
  async test(ref: ModelRef): Promise<{ ok: boolean; message: string }> {
    const problem = this.engineOf(ref).problem();
    if (problem) {
      return { ok: false, message: problem };
    }
    const startedAt = Date.now();
    const request: Request = { masked: mask(TEST_SENTENCE), words: [], talk: Promise.resolve(NO_TALK) };
    try {
      const fixed = await firstSuccess([(signal) => this.attempt(ref, request, signal)], {
        hedgeMs: TEST_LIMIT_MS,
        timeoutMs: TEST_LIMIT_MS,
      });
      this.pauses.delete(modelKey(ref));
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      return { ok: true, message: `정상입니다(${seconds}초). “${TEST_SENTENCE}” → “${fixed}”` };
    } catch (error) {
      return { ok: false, message: (error as AggregateError).errors.map(messageOf).join(" ") };
    }
  }

  async warmUp(): Promise<void> {
    const first = rankedModels(this.settings()).find((ref) => this.problem(ref) === null);
    if (!first) return;
    const engine = this.engineOf(first);
    const prompts = [this.rewritePrompt(""), ...(findsNames(this.settings()) ? [referencePrompt(NO_TALK, "", [])] : [])];
    await Promise.all(prompts.map((prompt) => engine.warmUp?.(prompt)));
  }

  /** 지금 쓸 수 없는 이유. 쓸 수 있으면 null입니다. */
  problem(ref: ModelRef): string | null {
    const paused = this.pauses.get(modelKey(ref));
    return this.engineOf(ref).problem() ?? (paused && paused.until > Date.now() ? paused.reason : null);
  }

  /** 쉬고 있는 모델을 다시 씁니다. 서비스를 정하면 그 서비스의 모델만 다시 씁니다. */
  resume(engine?: EngineId) {
    for (const key of [...this.pauses.keys()]) {
      if (!engine || key.startsWith(`${engine}/`)) this.pauses.delete(key);
    }
  }

  private rewritePrompt(text: string) {
    const { style, glossary } = this.settings();
    return rewritePrompt(style, glossary, text);
  }

  private pause(ref: ModelRef, reason: string, forMs: number) {
    this.pauses.set(modelKey(ref), { reason, until: Date.now() + forMs });
  }

  /** 글을 정리하면서, 가리키는 말이 있으면 앞 대화에서 그 이름도 함께 찾습니다. */
  private async attempt(ref: ModelRef, request: Request, signal: AbortSignal): Promise<string> {
    const { masked } = request;
    const engine = this.engineOf(ref);
    try {
      const names = this.namesFor(engine, request, signal);
      const output = readRewritten(await engine.run(this.rewritePrompt(masked.text), signal));
      const restored = output === null ? null : masked.restore(output);
      if (output === null || restored === null) {
        throw new EngineError("답의 형식이 올바르지 않습니다.");
      }
      const defect = findDefect(proseOf(masked.text), proseOf(output));
      if (defect) {
        throw new EngineError(`정리한 글을 쓰지 않았습니다. ${defect}`);
      }
      return addNames(restored, await Promise.race([names, delay(NAMES_GRACE_MS, NO_NAMES, { ref: false })]));
    } catch (error) {
      if (error instanceof EngineError && error.pauseMs > 0) {
        this.pause(ref, error.message, error.pauseMs);
      }
      throw error;
    }
  }

  /** 이름이 없어도 글은 보낼 수 있으므로, 찾지 못한 것을 실패로 보지 않습니다. */
  private async namesFor(
    engine: Engine,
    { masked, words, talk }: Request,
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, string>> {
    try {
      const known = await talk;
      if (!known.text) return NO_NAMES;
      const prompt = referencePrompt(known, proseOf(masked.text), words);
      return readNames(await engine.run(prompt, signal), words, known);
    } catch {
      return NO_NAMES;
    }
  }
}
