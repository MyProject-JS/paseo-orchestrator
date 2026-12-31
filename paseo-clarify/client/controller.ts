import type { PluginClientContext, PluginComposer } from "@getpaseo/plugin/client";
import type { ToastApi } from "@getpaseo/plugin/client/ui";
import { clarifySubscription, warmUpRpc, type ClarifyResult, type ClarifySettings } from "../shared/clarify";
import { SendFlow, type Delivery, type Draft } from "./send-flow";
import {
  composerNear,
  dim,
  hasAttachments,
  isComposing,
  isVisible,
  listenToComposers,
  nearestTo,
  pressSend,
  type SendModifiers,
  type WebElement,
} from "./web";

const SETTLE_MS = 30;
const WARM_UP_INTERVAL_MS = 60_000;
const NOTICE_MS = 6_000;

/** 화면에 있는 입력창 하나 */
export interface ComposerEntry {
  id: string;
  /** 입력창 안이나 가까이에 둔 화면 요소 */
  marker(): unknown;
  draft: Draft;
  /** 아직 읽지 못했으면 null */
  settings(): ClarifySettings | null;
  /** 입력창 없이 보내는 방법. 에이전트가 아직 없으면 null */
  sendText: ((text: string) => Promise<void>) | null;
  toast: ToastApi;
}

/** 입력창과 보내기 키, 보내기 흐름을 잇습니다. */
export class ClarifyController {
  readonly flow: SendFlow;
  private readonly entries = new Set<ComposerEntry>();
  private toast: ToastApi | null = null;
  private warmedAt = 0;

  constructor(private readonly client: PluginClientContext) {
    this.flow = new SendFlow({
      clarify: (id, text, signal) => this.clarify(id, text, signal),
      notify: (message) => this.toast?.show(message, { variant: "warning", durationMs: NOTICE_MS }),
      settle: () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS)),
    });
  }

  start(): () => void {
    return listenToComposers({
      onSend: (composer, modifiers, isRepeat) => this.takeSend(composer, modifiers, isRepeat),
      onType: (composer) => {
        const entry = this.entryOf(composer);
        if (!entry?.settings()?.enabled) return;
        this.flow.typeAhead(entry.id);
        this.warmUp();
      },
    });
  }

  register(entry: ComposerEntry): () => void {
    this.entries.add(entry);
    this.toast = entry.toast;
    return () => {
      this.entries.delete(entry);
    };
  }

  async preview(id: string): Promise<void> {
    const entry = [...this.entries].find((candidate) => candidate.id === id);
    const settings = entry?.settings();
    if (entry && settings) await this.flow.preview(id, entry.draft, settings);
  }

  /** 에이전트의 입력창. 탭이 가려져 있어도 글을 읽고 쓸 수 있습니다. */
  composer(agentId: string): PluginComposer | undefined {
    return this.client.composers({ agentId })[0];
  }

  openSettings() {
    this.client.openSettings("main");
  }

  private clarify(id: string, text: string, signal: AbortSignal): Promise<ClarifyResult> {
    // 새 대화의 입력창에는 아직 에이전트가 없습니다.
    const agentId = this.composer(id) ? id : undefined;
    return new Promise((resolve, reject) => {
      const onClosed = ({ error }: { error?: Error }) => reject(error ?? new Error("Paseo 서버와 연결이 끊겼습니다."));
      this.client.subscribe(clarifySubscription, { text, agentId }, resolve, { signal, onClosed }).ready.catch(reject);
    });
  }

  private takeSend(composer: WebElement, modifiers: SendModifiers, isRepeat: boolean): boolean {
    const entry = this.entryOf(composer);
    const settings = entry?.settings();
    if (!entry || !settings?.enabled) return false;
    if (settings.sendKey === "mod-enter" && !modifiers.ctrlKey && !modifiers.metaKey) return false;
    if (!this.flow.takes(entry.id, entry.draft.read(), settings)) return false;
    // 키를 누르고 있어서 되풀이된 입력으로 원문이 나가지 않게 합니다.
    if (!isRepeat) {
      void this.flow.send(entry.id, entry.draft, this.deliveryOf(entry, composer, modifiers), settings);
    }
    return true;
  }

  private deliveryOf({ id, sendText }: ComposerEntry, pressed: WebElement, modifiers: SendModifiers): Delivery {
    const direct = hasAttachments(pressed) ? null : sendText;
    let restore: (() => void) | null = null;
    // 기다리는 동안 화면 크기가 바뀌면 입력창이 새로 만들어집니다.
    const locate = () => (isVisible(pressed) ? pressed : this.composerOf(id));
    return {
      isComposing: () => isComposing(pressed),
      isVisible: () => {
        const composer = locate();
        return composer !== null && isVisible(composer);
      },
      pressSend: () => {
        const composer = locate();
        if (composer) pressSend(composer, modifiers);
      },
      direct: () => direct,
      setBusy: (busy) => {
        restore?.();
        restore = busy ? dim(pressed) : null;
      },
    };
  }

  private composerOf(id: string): WebElement | null {
    for (const entry of this.entries) {
      const composer = entry.id === id ? composerNear(entry.marker()) : null;
      if (composer) return composer;
    }
    return null;
  }

  /** 화면을 나누어 쓰면 입력창이 여럿이므로, 서로 가장 가까운 것끼리만 짝짓습니다. */
  private entryOf(composer: WebElement): ComposerEntry | undefined {
    const candidates = [...this.entries].filter((entry) => composerNear(entry.marker()) === composer);
    return nearestTo(composer, candidates, (entry) => entry.marker());
  }

  private warmUp() {
    const now = Date.now();
    if (now - this.warmedAt < WARM_UP_INTERVAL_MS) return;
    this.warmedAt = now;
    this.client.rpc(warmUpRpc, {}).catch(() => {
      this.warmedAt = 0;
    });
  }
}
