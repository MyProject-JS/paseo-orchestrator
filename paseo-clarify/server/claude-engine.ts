import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeSession } from "./claude-session";
import type { Engine } from "./engine";
import { EXAMPLES, wrapDraft, wrapFixed, type ClarifyPrompt } from "./prompt";

const IDLE_LIMIT_MS = 10 * 60_000;
const CLEAR_COMMAND = "/clear";

function withExamples(system: string): string {
  const examples = EXAMPLES.map(({ draft, fixed }) => `${wrapDraft(draft)}\n${wrapFixed(fixed)}`);
  return `${system}\n\n예시\n${examples.join("\n")}`;
}

/**
 * 이 PC에 로그인된 Claude Code를 켜 둔 채로 씁니다.
 * 글마다 이전 내용을 지우고, 예문 하나를 미리 물어 두어 다음 글의 답을 빠르게 받습니다.
 */
export class ClaudeEngine implements Engine {
  private session: ClaudeSession | null = null;
  private sessionSystem = "";
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly directory: string,
    private readonly model: string,
  ) {}

  problem(): string | null {
    return this.model ? null : "모델 이름이 비어 있습니다.";
  }

  run({ system, text }: ClarifyPrompt, signal: AbortSignal): Promise<string> {
    const answer = this.enqueue(async () => {
      if (signal.aborted) throw new Error("취소된 요청입니다.");
      const session = await this.open(system);
      return session.ask(wrapDraft(text));
    });
    this.enqueue(() => this.renew()).catch(() => this.close());
    return answer;
  }

  warmUp(system: string): Promise<unknown> {
    return this.enqueue(() => this.open(system));
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    const session = this.session;
    this.session = null;
    await session?.close();
  }

  /** 요청을 한 줄로 세워, 준비가 끝난 뒤에 다음 글을 묻습니다. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job);
    this.queue = result.catch(() => {});
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.close(), IDLE_LIMIT_MS);
    this.idleTimer.unref();
    return result;
  }

  private async open(system: string): Promise<ClaudeSession> {
    if (this.session?.isOpen && this.sessionSystem === system) {
      return this.session;
    }
    await this.close();
    await mkdir(this.directory, { recursive: true });
    const systemPromptFile = join(this.directory, `${encodeURIComponent(this.model)}.txt`);
    await writeFile(systemPromptFile, withExamples(system), "utf8");
    const session = new ClaudeSession({ model: this.model, systemPromptFile, cwd: this.directory });
    this.session = session;
    this.sessionSystem = system;
    await this.prime(session);
    return session;
  }

  private async renew(): Promise<void> {
    if (!this.session?.isOpen) return;
    await this.session.ask(CLEAR_COMMAND);
    await this.prime(this.session);
  }

  private prime(session: ClaudeSession): Promise<string> {
    return session.ask(wrapDraft(EXAMPLES[0].draft));
  }
}
