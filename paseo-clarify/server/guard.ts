import { coverage, weakestCoverage } from "./letters";

const MAX_GROWTH = 2;
/** 짧은 글은 한두 글자만 바뀌어도 비율이 크게 달라져 여유를 둡니다. */
const LENGTH_SLACK = 15;

/** 정리한 글의 문장마다 글자가 이만큼은 원문에 있어야 합니다. */
const MIN_GROUNDED = 0.5;
/** 짧은 문장은 말끝만 다듬어도 비율이 크게 달라져 낮춥니다. */
const MIN_GROUNDED_SHORT = 0.4;
const SHORT_SENTENCE = 8;
const IGNORED_SENTENCE = 3;

/** 원문의 어느 부분이든 글자가 이만큼은 남아 있어야 합니다. 폭은 한글 여덟 글자쯤입니다. */
const MIN_KEPT = 0.45;
const KEPT_WIDTH = 20;
const FILLER =
  /(?<![가-힣])(?:음+|어+|아|아니|긍까|그니까|그러니까|그게\s?아니라|뭐랄까|(?:그\s?)?[뭐머]지|글고|그리고|근데|그런데|내\s?말은|있[잖자][아나]|그냥|좀|막)(?![가-힣])/g;

/** 숫자와 요일, 날짜와 시간을 나타내는 말. 짧아서 빠져도 비율로는 드러나지 않습니다. */
const FACT = /\d+|[월화수목금토일](?=요일|욜)|(?<![가-힣])(?:오늘|내일|모레|어제|오전|오후)/g;

const PROHIBITION = /(?:지|진)(?:는|도|를)?\s*(?:마|말)/;
const PROHIBITION_KEPT = /지(?:는|도|를)?\s*(?:마|말|않)|금지|말고/;

const lengthOf = (text: string) => text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;

function isInvented(sentence: string, original: string): boolean {
  const length = lengthOf(sentence);
  if (length < IGNORED_SENTENCE) return false;
  return coverage(sentence, original) < (length < SHORT_SENTENCE ? MIN_GROUNDED_SHORT : MIN_GROUNDED);
}

function keepsFacts(original: string, fixed: string): boolean {
  const kept = new Set(fixed.match(FACT));
  return (original.match(FACT) ?? []).every((fact) => kept.has(fact));
}

/** 정리하지 않고 대답했거나, 말을 지어내거나 빠뜨린 결과를 걸러 냅니다. 쓸 수 있으면 null입니다. */
export function findDefect(original: string, fixed: string): string | null {
  if (fixed.length > original.length * MAX_GROWTH + LENGTH_SLACK) {
    return "길이가 크게 늘었습니다.";
  }
  if (!keepsFacts(original, fixed)) {
    return "숫자나 날짜가 달라졌습니다.";
  }
  if (PROHIBITION.test(original) && !PROHIBITION_KEPT.test(fixed)) {
    return "하지 말라는 말이 빠졌습니다.";
  }
  if (fixed.split(/\n|(?<=[.?!])\s+/).some((sentence) => isInvented(sentence, original))) {
    return "하지 않은 말이 들어갔습니다.";
  }
  return weakestCoverage(original.replace(FILLER, " "), fixed, KEPT_WIDTH) < MIN_KEPT ? "빠진 말이 있습니다." : null;
}
