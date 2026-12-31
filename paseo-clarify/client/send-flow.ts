import type { ClarifyResult } from "../shared/clarify";
import { hasSameLetters, joinOriginal, shouldClarify, stripOriginal } from "../shared/message";

const REMEMBERED_MESSAGES = 50;
const REPEAT_NOTICE_MS = 10 * 60_000;
/** 서버가 시간 초과를 알릴 때까지 더 기다리는 시간 */
const RESPONSE_MARGIN_MS = 10_000;

export interface Draft {
  read(): string;
  write(text: string): void;
}

type SendText = (text: string) => Promise<void>;

export interface Delivery {
  /** 한글 입력기가 글자를 조합하는 중인지 알려 줍니다. */
  isComposing(): boolean;
  isVisible(): boolean;
  /** 보내기 키를 다시 눌러 Paseo가 평소처럼 보내게 합니다. */
  pressSend(): void;
  /** 입력창을 거치지 않고 보내는 방법. 첨부가 있거나 에이전트가 아직 없으면 null입니다. */
  direct(): SendText | null;
  setBusy(busy: boolean): void;
}

export interface FlowOptions {
  attachOriginal: boolean;
  maxLength: number;
  timeoutSeconds: number;
}

export interface FlowDeps {
  /** signal이 중단되면 서버도 정리를 멈춥니다. */
  clarify(id: string, text: string, signal: AbortSignal): Promise<ClarifyResult>;
  notify(message: string): void;
  /** 방금 누른 키 앞의 글자가 입력창에 모두 반영될 때까지 기다립니다. */
  settle(): Promise<void>;
}

export type LastRun = { source: string; result: ClarifyResult };

/** 보내기를 누른 글 하나 */
class Job {
  text: string;
  cancelled = false;
  /** 다음 글을 치기 시작해 입력창에서 꺼냈으면, 그 글을 보낼 방법 */
  taken: SendText | null = null;
  /** 꺼낸 글보다 먼저 나가야 하는 글 */
  before: Promise<void> | undefined;
  /** 중단하면 정리를 그만두고 원문을 씁니다. */
  readonly fixing = new AbortController();
  finish!: () => void;
  readonly finished = new Promise<void>((resolve) => {
    this.finish = resolve;
  });

  constructor(
    readonly draft: Draft,
    readonly delivery: Delivery,
  ) {
    this.text = draft.read();
  }

  cancel() {
    this.cancelled = true;
    this.fixing.abort();
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_resolve, reject) => {
    setTimeout(() => reject(new Error("Paseo 서버가 응답하지 않습니다.")), ms);
  });
}

/** 보내기 키를 누른 순간부터 글이 나갈 때까지의 흐름입니다. 화면이나 React에 기대지 않습니다. */
export class SendFlow {
  /** 입력창마다 지금 정리하고 있는 글 */
  private readonly jobs = new Map<string, Job>();
  /** 입력창에서 꺼냈지만 아직 나가지 않은 글이 모두 나갈 때 */
  private readonly leaving = new Map<string, Promise<void>>();
  private readonly previews = new Set<string>();
  /** 정리한 글과 그 원문 */
  private readonly produced = new Map<string, string>();
  private readonly lastRuns = new Map<string, LastRun>();
  private readonly listeners = new Set<() => void>();
  private lastNotice = { reason: "", at: 0 };

  constructor(private readonly deps: FlowDeps) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isWorking(id: string): boolean {
    return this.isPending(id) || this.leaving.has(id) || this.previews.has(id);
  }

  isPending(id: string): boolean {
    return this.jobs.has(id);
  }

  lastRun(id: string): LastRun | null {
    return this.lastRuns.get(id) ?? null;
  }

  originalOf(text: string): string | null {
    return this.produced.get(text) ?? null;
  }

  /** 지금 누른 보내기를 맡아야 하는지. 맡지 않은 글은 Paseo가 평소처럼 바로 보냅니다. */
  takes(id: string, text: string, options: FlowOptions): boolean {
    const isWaiting = this.isPending(id) || this.leaving.has(id);
    return (isWaiting && text.trim() !== "") || this.needsFix(text, options);
  }

  needsFix(text: string, { maxLength }: FlowOptions): boolean {
    return !this.produced.has(text) && shouldClarify(stripOriginal(text), maxLength);
  }

  /** 글을 정리한 뒤 보냅니다. 기다리는 중에 다시 부르면 원문을 바로 보냅니다. */
  async send(id: string, draft: Draft, delivery: Delivery, options: FlowOptions): Promise<void> {
    const waiting = this.jobs.get(id);
    if (waiting && waiting.text === draft.read() && !delivery.isComposing()) {
      waiting.fixing.abort();
      return;
    }
    waiting?.cancel();
    const job = new Job(draft, delivery);
    this.jobs.set(id, job);
    delivery.setBusy(true);
    this.emit();
    try {
      await this.deps.settle();
      if (job.cancelled) return;
      if (!job.taken) job.text = draft.read();
      const message = await this.messageFor(id, job.text, options, job.fixing);
      await (job.taken ? job.before : this.leaving.get(id));
      if (!job.cancelled) await this.deliver(job, message);
    } finally {
      if (this.jobs.get(id) === job) {
        this.jobs.delete(id);
        delivery.setBusy(false);
      }
      job.finish();
      this.emit();
    }
  }

  /** 정리하는 중에 다음 글을 치기 시작하면, 보낼 글을 꺼내 입력창을 비웁니다. */
  typeAhead(id: string) {
    const job = this.jobs.get(id);
    if (!job || job.text !== job.draft.read()) return;
    this.jobs.delete(id);
    job.delivery.setBusy(false);
    const direct = job.delivery.direct();
    if (direct) {
      job.taken = direct;
      job.before = this.leaving.get(id);
      const left = Promise.all([job.before, job.finished]).then(() => {
        if (this.leaving.get(id) === left) this.leaving.delete(id);
        this.emit();
      });
      this.leaving.set(id, left);
      job.draft.write("");
    } else {
      // 꺼내서 보낼 수 없는 글은 정리를 그만두고 원문을 바로 보냅니다.
      job.cancel();
      job.delivery.pressSend();
    }
    this.emit();
  }

  /** 보내지 않고 입력창의 글만 정리합니다. 이미 정리한 글이면 원문으로 되돌립니다. */
  async preview(id: string, draft: Draft, options: FlowOptions): Promise<void> {
    const text = draft.read();
    const original = this.originalOf(text);
    if (original !== null) {
      draft.write(original);
      return;
    }
    if (this.isWorking(id)) return;
    if (!this.needsFix(text, options)) {
      this.deps.notify("정리할 글이 없습니다. 아주 짧거나 정한 길이보다 긴 글, /로 시작하는 명령은 그대로 둡니다.");
      return;
    }
    this.previews.add(id);
    this.emit();
    try {
      const message = await this.messageFor(id, text, options);
      if (!this.isPending(id) && draft.read() === text && message !== text) draft.write(message);
    } finally {
      this.previews.delete(id);
      this.emit();
    }
  }

  /** 보낼 글을 만듭니다. 정리할 필요가 없거나 정리하지 못했으면 받은 글 그대로입니다. */
  private async messageFor(
    id: string,
    text: string,
    options: FlowOptions,
    fixing = new AbortController(),
  ): Promise<string> {
    if (!this.needsFix(text, options)) return text;
    const source = stripOriginal(text);
    const result = await this.clarify(id, source, options, fixing);
    if (!result) return text;
    this.lastRuns.set(id, { source, result });
    if (result.status === "failed") {
      this.notifyFailure(result.reason);
      return text;
    }
    return this.compose(source, result.text, options);
  }

  /** 중단되면 null을 돌려줍니다. */
  private async clarify(
    id: string,
    source: string,
    { timeoutSeconds }: FlowOptions,
    fixing: AbortController,
  ): Promise<ClarifyResult | null> {
    if (fixing.signal.aborted) return null;
    const stopped = new Promise<null>((resolve) => {
      fixing.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    try {
      return await Promise.race([
        this.deps.clarify(id, source, fixing.signal),
        stopped,
        rejectAfter(timeoutSeconds * 1000 + RESPONSE_MARGIN_MS),
      ]);
    } catch (error) {
      fixing.abort();
      return { status: "failed", reason: messageOf(error) };
    }
  }

  private compose(source: string, fixed: string, { attachOriginal }: FlowOptions): string {
    const message = attachOriginal && !hasSameLetters(fixed, source) ? joinOriginal(fixed, source) : fixed;
    this.produced.delete(message);
    this.produced.set(message, source);
    if (this.produced.size > REMEMBERED_MESSAGES) {
      this.produced.delete(this.produced.keys().next().value!);
    }
    return message;
  }

  private async deliver(job: Job, message: string): Promise<void> {
    const { draft, delivery, text } = job;
    if (job.taken) {
      await job.taken(message).catch((error) => this.putBack(job, error));
      return;
    }
    const current = draft.read();
    if (delivery.isComposing() || current !== text) {
      // 비어 있으면 보내기 단추 등으로 이미 보낸 것입니다.
      if (current !== "") {
        this.deps.notify("글이 바뀌어 아직 보내지 않았습니다. 다 쓰신 뒤 다시 보내 주십시오.");
      }
      return;
    }
    if (delivery.isVisible()) {
      if (message !== text) draft.write(message);
      delivery.pressSend();
      return;
    }
    try {
      const direct = delivery.direct();
      if (!direct) throw new Error("그 대화로 돌아가 다시 보내 주십시오.");
      await direct(message);
      if (draft.read() === text) draft.write("");
    } catch (error) {
      this.deps.notify(`화면을 옮기신 뒤 글을 보내지 못했습니다. ${messageOf(error)}`);
    }
  }

  /** 꺼냈다가 보내지 못한 글을 입력창에 되돌려 놓습니다. */
  private async putBack({ draft, delivery, text }: Job, error: unknown): Promise<void> {
    while (delivery.isComposing()) await this.deps.settle();
    const typed = draft.read();
    draft.write(typed ? `${text}\n${typed}` : text);
    this.deps.notify(`글을 보내지 못해 입력창에 되돌려 놓았습니다. ${messageOf(error)}`);
  }

  /** 같은 문제를 글마다 되풀이해 알리지 않습니다. */
  private notifyFailure(reason: string) {
    const now = Date.now();
    if (reason === this.lastNotice.reason && now - this.lastNotice.at < REPEAT_NOTICE_MS) return;
    this.lastNotice = { reason, at: now };
    this.deps.notify(`글을 정리하지 못해 원문을 그대로 씁니다. ${reason}`);
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }
}
