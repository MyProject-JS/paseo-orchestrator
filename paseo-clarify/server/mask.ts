const SECRET = [
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/,
  // 비밀번호나 키라고 적은 말 바로 뒤의 값
  /(?<=(?:비밀번호|비번|암호|패스워드|토큰|키|[Pp]assword|PASSWORD|[Pp]asswd|\b[Pp][Ww]|[Tt]oken|TOKEN|[Kk]ey|KEY)\s*(?:은|는|이|가|:|=)?\s*)[!-~]{4,}/,
  // 글자와 숫자가 섞인 긴 문자열은 키로 봅니다.
  /(?=[\w+/=.-]*\d)(?=[\w+/=.-]*[A-Za-z])[\w+/=.-]{20,}/,
];

const sourceOf = (patterns: readonly RegExp[]) => patterns.map((pattern) => pattern.source).join("|");

/** 고치거나 밖으로 보내면 안 되는 부분입니다. 앞에 적은 규칙이 우선합니다. */
const PROTECTED = new RegExp(
  [
    sourceOf([/⟦\d+⟧/, /```[\s\S]*?(?:```|$)/, /`[^`\n]+`/, /https?:\/\/[!-~]+/]),
    `(?<secret>${sourceOf(SECRET)})`,
    sourceOf([
      // 경로나 파일 이름을 감싼 따옴표
      /"[^"\n]*[\\/.][^"\n]*"/,
      /[A-Za-z]:[\\/](?:[^\s"'<>|]*[\w)\]}]|[^\s"'<>|]*)/,
      /(?:~|\.{1,2})?[\\/]?[\w.@-]+(?:[\\/][\w.@-]+)+[\\/]?/,
      /(?<![\w/])\/[A-Za-z][\w-]*/,
      /(?<!\S)--?[A-Za-z][\w-]*/,
      /\d{2,}(?:-\d{2,})+/,
      /v?\d+(?:\.\d+)+(?::\d+)?/,
      /[\w-]+(?:\.[A-Za-z][\w-]*)+/,
      /\w+_\w+/,
      /[A-Za-z]\w*(?:-\w+)+/,
      /\w*[a-z0-9][A-Z]\w*/,
    ]),
  ].join("|"),
  "g",
);

export const TOKEN = /⟦(\d+)⟧/g;

/** 가린 표시를 빼고 사람이 쓴 글만 돌려줍니다. */
export function proseOf(masked: string): string {
  return masked.replace(TOKEN, " ");
}

export interface Masked {
  text: string;
  /** 표시가 빠지거나 겹치면 null을 돌려줍니다. */
  restore(output: string): string | null;
  /** 글의 일부에 있는 표시를 되돌립니다. 비밀이거나 없는 표시가 있으면 null을 돌려줍니다. */
  reveal(part: string): string | null;
}

export function mask(source: string): Masked {
  const kept: { value: string; isSecret: boolean }[] = [];
  const text = source.replace(PROTECTED, (value: string, ...rest: unknown[]) => {
    const { secret } = rest.at(-1) as { secret?: string };
    return `⟦${kept.push({ value, isSecret: secret !== undefined })}⟧`;
  });
  return {
    text,
    restore(output) {
      const seen = new Set<string>();
      let intact = true;
      const restored = output.replace(TOKEN, (_token, index: string) => {
        const part = kept[Number(index) - 1];
        intact &&= part !== undefined && !seen.has(index);
        seen.add(index);
        return part?.value ?? "";
      });
      return intact && seen.size === kept.length ? restored : null;
    },
    reveal(part) {
      let isKnown = true;
      const revealed = part.replace(TOKEN, (_token, index: string) => {
        const found = kept[Number(index) - 1];
        isKnown &&= found !== undefined && !found.isSecret;
        return found?.value ?? "";
      });
      return isKnown ? revealed : null;
    },
  };
}
