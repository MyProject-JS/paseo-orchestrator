import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { stripOriginal } from "../shared/message";
import { mask, type Masked } from "./mask";

const MAX_EXCHANGES = 3;
const MAX_PAGES = 5;
const MAX_REQUEST_LENGTH = 500;
const MAX_ANSWER_LENGTH = 1_000;
const MAX_LAST_ANSWER_LENGTH = 4_000;
const ONE_TURN = { limit: 1, wholeTurns: true } as const;

type Agent = ReturnType<PluginHandlerContext["paseo"]["agents"]["ref"]>;

/** 최근에 주고받은 글. 경로, 코드, 비밀은 가려져 있습니다. */
export type Talk = Pick<Masked, "text" | "reveal">;

async function* newestFirst({ timeline }: Agent) {
  let page = await timeline.refetch({ direction: "tail", ...ONE_TURN });
  for (let count = 1; ; count++) {
    yield* [...page.entries].reverse();
    if (count === MAX_PAGES || !page.hasOlder || !page.startCursor) return;
    page = await timeline.refetch({ direction: "before", cursor: page.startCursor, ...ONE_TURN });
  }
}

/** 물음은 대개 답의 끝에 있어, 길면 앞을 잘라 냅니다. */
function lastPart(text: string, length: number): string {
  return text.length > length ? `…${text.slice(-length)}` : text;
}

/** 사용자의 글과, 글마다 에이전트가 마지막에 한 답을 모읍니다. */
export async function readTalk(agent: Agent): Promise<Talk> {
  const lines: string[] = [];
  let exchanges = 0;
  let hasAnswer = false;
  for await (const { item } of newestFirst(agent)) {
    if (item.type === "assistant_message" && !hasAnswer && item.text.trim()) {
      hasAnswer = true;
      const length = lines.length === 0 ? MAX_LAST_ANSWER_LENGTH : MAX_ANSWER_LENGTH;
      lines.push(`[에이전트] ${lastPart(item.text.trim(), length)}`);
    } else if (item.type === "user_message") {
      hasAnswer = false;
      lines.push(`[사용자] ${lastPart(stripOriginal(item.text), MAX_REQUEST_LENGTH)}`);
      if (++exchanges === MAX_EXCHANGES) break;
    }
  }
  return mask(lines.reverse().join("\n"));
}
