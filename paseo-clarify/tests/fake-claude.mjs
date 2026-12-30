// 실제 Claude Code 대신 같은 형식으로 답하는 프로그램입니다.
import fs from "node:fs";
import { createInterface } from "node:readline";

const record = (entry) => fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(entry)}\n`);
const args = process.argv.slice(2);
record({ start: args, system: fs.readFileSync(args[args.indexOf("--system-prompt-file") + 1], "utf8") });

createInterface({ input: process.stdin }).on("line", (line) => {
  const { content } = JSON.parse(line).message;
  record({ content });
  if (content.includes("종료해")) process.exit(3);
  const draft = /<draft>([\s\S]*)<\/draft>/.exec(content)?.[1];
  const isError = content.includes("한도초과");
  const result = isError ? "You've hit your limit" : draft === undefined ? "" : `<fixed>${draft.replaceAll("햇", "했")}</fixed>`;
  process.stdout.write(`${JSON.stringify({ type: "result", is_error: isError, result })}\n`);
});
