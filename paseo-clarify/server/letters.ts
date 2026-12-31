/** 한글을 자모로 나눈 두 글자 묶음. 오타는 자모 몇 개만 다르므로 묶음이 대부분 겹칩니다. */
function jamoPairs(text: string): string[] {
  const letters = text.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return Array.from({ length: Math.max(0, letters.length - 1) }, (_, index) => letters.slice(index, index + 2));
}

/** part의 글자 묶음마다 whole에도 나오는지 */
function matches(part: string, whole: string): boolean[] {
  const known = new Set(jamoPairs(whole));
  return jamoPairs(part).map((pair) => known.has(pair));
}

const share = (hits: readonly boolean[]) => (hits.length === 0 ? 0 : hits.filter(Boolean).length / hits.length);

/** part의 글자 가운데 whole에도 나오는 비율. 글자가 거의 없으면 0입니다. */
export function coverage(part: string, whole: string): number {
  return share(matches(part, whole));
}

/** part를 일정한 폭으로 훑어, whole에 가장 적게 남은 곳의 비율을 구합니다. 한 부분만 통째로 빠져도 낮아집니다. */
export function weakestCoverage(part: string, whole: string, width: number): number {
  const hits = matches(part, whole);
  if (hits.length === 0) return 1;
  const starts = Array.from({ length: Math.max(1, hits.length - width + 1) }, (_, start) => start);
  return Math.min(...starts.map((start) => share(hits.slice(start, start + width))));
}
