import { Platform } from "react-native";

/** Paseo가 입력창에 붙여 둔 이름표. 보내기 키를 먼저 받을 공식 방법이 없어 화면 요소로 찾습니다. */
const COMPOSER = "[data-testid='message-input-root']";
const AUTOCOMPLETE = "[data-testid='composer-autocomplete-popover']";
const INPUT = "textarea, [contenteditable='true']";
const PRESSABLE = "button, [role='button']";
const MOUSE = "(hover: hover) and (pointer: fine)";

const IME_KEY_CODE = 229;
const DOCUMENT_POSITION_FOLLOWING = 4;
const BUSY_OPACITY = "0.5";

export interface WebElement {
  readonly isConnected: boolean;
  readonly parentElement: WebElement | null;
  readonly style: { opacity: string };
  closest(selector: string): WebElement | null;
  querySelector(selector: string): WebElement | null;
  querySelectorAll(selector: string): Iterable<WebElement>;
  contains(other: WebElement): boolean;
  compareDocumentPosition(other: WebElement): number;
  getClientRects(): { readonly length: number };
  dispatchEvent(event: WebKeyEvent): boolean;
}

export interface SendModifiers {
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
}

interface WebKeyEvent extends SendModifiers {
  readonly target: WebElement | null;
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

type Listener = (event: WebKeyEvent) => void;

declare const document: {
  querySelector(selector: string): WebElement | null;
  addEventListener(type: string, listener: Listener, capture: true): void;
  removeEventListener(type: string, listener: Listener, capture: true): void;
};
declare const KeyboardEvent: new (type: string, init: object) => WebKeyEvent;
declare function matchMedia(query: string): { readonly matches: boolean };

const isWeb = Platform.OS === "web";
const replayed = new WeakSet<WebKeyEvent>();
/** 글자를 조합하고 있는 입력창 */
let composing: WebElement | null = null;

/** 마우스와 자판으로 쓰는 화면인지. 터치 화면에서는 Enter가 줄바꿈입니다. */
export function hasKeyboard(): boolean {
  return isWeb && matchMedia(MOUSE).matches;
}

/** 표식이 들어 있거나 표식과 가장 가까운 입력창 */
export function composerNear(marker: unknown): WebElement | null {
  const element = marker as WebElement | null;
  if (!isWeb || !element?.isConnected) return null;
  const around = element.closest(COMPOSER);
  if (around) return around;
  for (let scope = element.parentElement; scope; scope = scope.parentElement) {
    const found = scope.querySelector(COMPOSER);
    if (found) return found;
  }
  return null;
}

/** 여러 표식 가운데 입력창과 가장 가까운 것 */
export function nearestTo<T>(composer: WebElement, items: readonly T[], markerOf: (item: T) => unknown): T | undefined {
  for (let scope: WebElement | null = composer; scope; scope = scope.parentElement) {
    const found = items.find((item) => scope!.contains(markerOf(item) as WebElement));
    if (found) return found;
  }
  return undefined;
}

export function isVisible(composer: WebElement): boolean {
  const input = composer.querySelector(INPUT);
  return Boolean(input?.isConnected && input.getClientRects().length > 0);
}

export function isComposing(composer: WebElement): boolean {
  return Boolean(composing?.isConnected && composer.contains(composing));
}

/** 첨부는 입력칸 앞에 놓이고 저마다 지우기 단추가 있습니다. */
export function hasAttachments(composer: WebElement): boolean {
  const input = composer.querySelector(INPUT);
  return [...composer.querySelectorAll(PRESSABLE)].some(
    (button) => input && button.compareDocumentPosition(input) & DOCUMENT_POSITION_FOLLOWING,
  );
}

/** 입력칸을 흐리게 하고, 되돌리는 함수를 돌려줍니다. */
export function dim(composer: WebElement): () => void {
  const surface = composer.querySelector(INPUT)?.parentElement;
  if (!surface) return () => {};
  const { opacity } = surface.style;
  surface.style.opacity = BUSY_OPACITY;
  return () => {
    surface.style.opacity = opacity;
  };
}

export function pressSend(composer: WebElement, { ctrlKey, metaKey }: SendModifiers) {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
    ctrlKey,
    metaKey,
  });
  replayed.add(event);
  composer.querySelector(INPUT)?.dispatchEvent(event);
}

export interface ComposerKeys {
  /** 보내기 키를 눌렀습니다. true를 돌려주면 Paseo에 전하지 않습니다. */
  onSend(composer: WebElement, modifiers: SendModifiers, isRepeat: boolean): boolean;
  /** 글자를 치거나 붙여 넣으려 합니다. 글자가 들어가기 전에 부릅니다. */
  onType(composer: WebElement): void;
}

function entersText({ key, code, keyCode, ctrlKey, metaKey }: WebKeyEvent): boolean {
  if (key === "Enter") return false;
  return ctrlKey || metaKey ? code === "KeyV" : key.length === 1 || keyCode === IME_KEY_CODE;
}

/** 입력창에서 누르는 키를 Paseo보다 먼저 받습니다. */
export function listenToComposers({ onSend, onType }: ComposerKeys): () => void {
  if (!isWeb) return () => {};
  const onKeyDown = (event: WebKeyEvent) => {
    if (replayed.has(event) || event.isComposing) return;
    const composer = event.target?.closest(INPUT)?.closest(COMPOSER);
    if (!composer) return;
    if (entersText(event)) {
      onType(composer);
      return;
    }
    const isSendKey = event.key === "Enter" && event.keyCode !== IME_KEY_CODE && !event.shiftKey && !event.altKey;
    if (!isSendKey || !hasKeyboard() || document.querySelector(AUTOCOMPLETE)) return;
    const { ctrlKey, metaKey, repeat } = event;
    if (onSend(composer, { ctrlKey, metaKey }, repeat)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const onCompositionStart = ({ target }: WebKeyEvent) => {
    composing = target;
  };
  const onCompositionEnd = () => {
    composing = null;
  };
  const listeners: [string, Listener][] = [
    ["keydown", onKeyDown],
    ["compositionstart", onCompositionStart],
    ["compositionend", onCompositionEnd],
  ];
  for (const [type, listener] of listeners) document.addEventListener(type, listener, true);
  return () => {
    for (const [type, listener] of listeners) document.removeEventListener(type, listener, true);
  };
}
