const MIN_SIMILARITY = 0.5;
const MAX_GROWTH = 2;
const MIN_SHRINK = 0.5;
/** 짧은 글은 한두 글자만 바뀌어도 비율이 크게 달라져 여유를 둡니다. */
const LENGTH_SLACK = 15;

/** 한글을 자모로 나눈 두 글자 묶음. 오타는 자모 몇 개만 다르므로 묶음이 대부분 겹칩니다. */
function jamoPairs(text: string): Map<string, number> {
  const letters = text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const pairs = new Map<string, number>();
  for (let index = 0; index < letters.length - 1; index++) {
    const pair = letters.slice(index, index + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return pairs;
}

/** 0은 전혀 다른 글, 1은 같은 글입니다. */
export function similarity(left: string, right: string): number {
  const [a, b] = [jamoPairs(left), jamoPairs(right)];
  const count = (pairs: Map<string, number>) => [...pairs.values()].reduce((sum, value) => sum + value, 0);
  const total = count(a) + count(b);
  if (total === 0) {
    return left === right ? 1 : 0;
  }
  let shared = 0;
  for (const [pair, amount] of a) {
    shared += Math.min(amount, b.get(pair) ?? 0);
  }
  return (2 * shared) / total;
}

function keepsNumbers(original: string, fixed: string): boolean {
  const remaining: string[] = fixed.match(/\d+/g) ?? [];
  return (original.match(/\d+/g) ?? []).every((number) => {
    const index = remaining.indexOf(number);
    if (index < 0) return false;
    remaining.splice(index, 1);
    return true;
  });
}

/** 고치지 않고 대답했거나 내용을 바꾼 결과를 걸러 냅니다. 쓸 수 있으면 null입니다. */
export function findDefect(original: string, fixed: string): string | null {
  if (
    fixed.length > original.length * MAX_GROWTH + LENGTH_SLACK ||
    fixed.length < original.length * MIN_SHRINK - LENGTH_SLACK
  ) {
    return "길이가 크게 달라졌습니다.";
  }
  if (!keepsNumbers(original, fixed)) {
    return "숫자가 달라졌습니다.";
  }
  return similarity(original, fixed) < MIN_SIMILARITY ? "내용이 달라졌습니다." : null;
}
