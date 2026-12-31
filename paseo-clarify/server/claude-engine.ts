import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ClaudeSession } from "./claude-session";
import type { Engine } from "./engine";
import type { Prompt } from "./prompt";

const IDLE_LIMIT_MS = 10 * 60_000;
const CLEAR_COMMAND = "/clear";

function systemWithExamples({ system, examples }: Prompt): string {
  return `${system}\n\n예시\n${examples.map(({ input, output }) => `${input}\n${output}`).join("\n")}`;
}

/**
 * 한 가지 일을 맡아 켜 둔 Claude Code.
 * 물을 때마다 이전 내용을 지우고, 예시 하나를 미리 물어 두어 다음 답을 빠르게 받습니다.
 */
class ClaudeWorker {
  private session: ClaudeSession | null = null;
  private sessionSystem = "";
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly directory: string,
    private readonly model: string,
  ) {}

  run(prompt: Prompt, signal: AbortSignal): Promise<string> {
    const answer = this.enqueue(async () => {
      if (signal.aborted) throw new Error("취소된 요청입니다.");
      const session = await this.open(prompt);
      return session.ask(prompt.input);
    });
    this.enqueue(() => this.renew(prompt)).catch(() => this.close());
    return answer;
  }

  warmUp(prompt: Prompt): Promise<unknown> {
    return this.enqueue(() => this.open(prompt));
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

  private async open(prompt: Prompt): Promise<ClaudeSession> {
    const system = systemWithExamples(prompt);
    if (this.session?.isOpen && this.sessionSystem === system) {
      return this.session;
    }
    await this.close();
    await mkdir(this.directory, { recursive: true });
    const systemPromptFile = join(this.directory, `${encodeURIComponent(this.model)}-${prompt.task}.txt`);
    await writeFile(systemPromptFile, system, "utf8");
    const session = new ClaudeSession({ model: this.model, systemPromptFile, cwd: this.directory });
    this.session = session;
    this.sessionSystem = system;
    await this.prime(session, prompt);
    return session;
  }

  private async renew(prompt: Prompt): Promise<void> {
    if (!this.session?.isOpen) return;
    await this.session.ask(CLEAR_COMMAND);
    await this.prime(this.session, prompt);
  }

  private async prime(session: ClaudeSession, { examples: [first] }: Prompt): Promise<void> {
    if (first) await session.ask(first.input);
  }
}

/** 이 PC에 로그인된 Claude Code를 씁니다. */
export class ClaudeEngine implements Engine {
  private readonly workers = new Map<string, ClaudeWorker>();

  constructor(
    private readonly directory: string,
    private readonly model: string,
  ) {}

  problem(): string | null {
    return this.model ? null : "모델 이름이 비어 있습니다.";
  }

  run(prompt: Prompt, signal: AbortSignal): Promise<string> {
    return this.workerFor(prompt).run(prompt, signal);
  }

  warmUp(prompt: Prompt): Promise<unknown> {
    return this.workerFor(prompt).warmUp(prompt);
  }

  async close(): Promise<void> {
    await Promise.all([...this.workers.values()].map((worker) => worker.close()));
  }

  private workerFor({ task }: Prompt): ClaudeWorker {
    let worker = this.workers.get(task);
    if (!worker) {
      worker = new ClaudeWorker(this.directory, this.model);
      this.workers.set(task, worker);
    }
    return worker;
  }
}
