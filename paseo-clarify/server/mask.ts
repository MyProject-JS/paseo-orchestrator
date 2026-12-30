/** 고치거나 밖으로 보내면 안 되는 부분입니다. 앞에 적은 규칙이 우선합니다. */
const PROTECTED = new RegExp(
  [
    /⟦\d+⟧/,
    /```[\s\S]*?(?:```|$)/,
    /`[^`\n]+`/,
    /https?:\/\/[!-~]+/,
    /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/,
    // 경로나 파일 이름을 감싼 따옴표
    /"[^"\n]*[\\/.][^"\n]*"/,
    // 비밀번호나 키라고 적은 말 바로 뒤의 값
    /(?<=(?:비밀번호|비번|암호|패스워드|토큰|키|[Pp]assword|PASSWORD|[Pp]asswd|\b[Pp][Ww]|[Tt]oken|TOKEN|[Kk]ey|KEY)\s*(?:은|는|이|가|:|=)?\s*)[!-~]{4,}/,
    // 글자와 숫자가 섞인 긴 문자열은 키로 봅니다.
    /(?=[\w+/=.-]*\d)(?=[\w+/=.-]*[A-Za-z])[\w+/=.-]{20,}/,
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
  ]
    .map((pattern) => pattern.source)
    .join("|"),
  "g",
);

const TOKEN = /⟦(\d+)⟧/g;

/** 가린 표시를 빼고 사람이 쓴 글만 돌려줍니다. */
export function proseOf(masked: string): string {
  return masked.replace(TOKEN, " ");
}

export interface Masked {
  text: string;
  /** 표시가 빠지거나 겹치면 null을 돌려줍니다. */
  restore(output: string): string | null;
}

export function mask(source: string): Masked {
  const kept: string[] = [];
  const text = source.replace(PROTECTED, (match) => `⟦${kept.push(match)}⟧`);
  return {
    text,
    restore(output) {
      const seen = new Set<string>();
      let intact = true;
      const restored = output.replace(TOKEN, (_token, index: string) => {
        const value = kept[Number(index) - 1];
        intact &&= value !== undefined && !seen.has(index);
        seen.add(index);
        return value ?? "";
      });
      return intact && seen.size === kept.length ? restored : null;
    },
  };
}
