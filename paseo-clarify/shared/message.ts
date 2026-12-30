const ORIGINAL_OPEN = "<원문>";
const ORIGINAL_CLOSE = "</원문>";
const MIN_LETTERS = 4;

export const ORIGINAL_TAG = ORIGINAL_OPEN;

export function joinOriginal(fixed: string, original: string): string {
  return `${fixed}\n\n${ORIGINAL_OPEN}\n${original}\n${ORIGINAL_CLOSE}`;
}

/** 예전에 보낸 글을 다시 불러와 고친 경우, 뒤에 붙은 원문을 떼어 냅니다. */
export function stripOriginal(message: string): string {
  const trimmed = message.trim();
  const start = trimmed.lastIndexOf(`\n\n${ORIGINAL_OPEN}\n`);
  return start > 0 && trimmed.endsWith(ORIGINAL_CLOSE) ? trimmed.slice(0, start) : trimmed;
}

export function hasWords(text: string): boolean {
  return (text.match(/\p{L}/gu)?.length ?? 0) >= MIN_LETTERS;
}

export function shouldClarify(text: string, maxLength: number): boolean {
  const trimmed = text.trim();
  return !trimmed.startsWith("/") && trimmed.length <= maxLength && hasWords(trimmed);
}

/** 띄어쓰기와 문장 부호만 다르면 같은 글로 봅니다. */
export function hasSameLetters(left: string, right: string): boolean {
  const letters = (text: string) => text.replace(/[^\p{L}\p{N}]/gu, "");
  return letters(left) === letters(right);
}
