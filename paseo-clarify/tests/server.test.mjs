import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compile } from "./compile.mjs";
import { reply } from "./fake-model.mjs";

const load = compile("index.server.ts");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clarify-test-"));
const claudeLog = path.join(temp, "claude.log");
const fakeClaude = fileURLToPath(new URL("./fake-claude.mjs", import.meta.url));
fs.writeFileSync(path.join(temp, "claude.cmd"), `@"${process.execPath}" "${fakeClaude}" %*\r\n`);
fs.writeFileSync(path.join(temp, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${fakeClaude}" "$@"\n`, { mode: 0o755 });
process.env.PATH = `${temp}${path.delimiter}${process.env.PATH}`;
process.env.FAKE_CLAUDE_LOG = claudeLog;
process.env.PASEO_HOME = path.join(temp, "home");

const contribute = load("index.server.js").default;
const { mask } = load("server/mask.js");
const { findDefect } = load("server/guard.js");
const { readRewritten } = load("server/rewrite.js");
const { addNames, readNames, referringWords } = load("server/references.js");
const { readTalk } = load("server/talk.js");
const { firstSuccess } = load("server/race.js");
const { clarifySettings } = load("shared/clarify.js");

let respond;
let models = [];
const requests = [];
const api = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
  requests.push({ url: request.url, headers: request.headers, body });
  const { status = 200, headers = {}, json, delayMs = 0 } = body ? respond(body) : { json: { data: models.map((id) => ({ id })) } };
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(json));
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${api.address().port}/v1`;

const answer = (content, extra = {}) => ({ json: { choices: [{ message: { content }, finish_reason: "stop", ...extra }] } });
const inputOf = (body) => body.messages.at(-1).content;
const asksNames = (body) => inputOf(body).includes("<words>");
const fixer = (body) => answer(reply(inputOf(body)));
const claudeCalls = () =>
  fs.existsSync(claudeLog) ? fs.readFileSync(claudeLog, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

const KRAFTON = { engine: "krafton", model: "raon-1-mini" };
const HAIKU = { engine: "claude", model: "haiku" };
const LOCAL = { engine: "custom", model: "tiny/fixer" };
/** 결과를 만든 모델 */
const by = ({ model }) => model && `${model.engine}/${model.model}`;

const user = (text) => ({ type: "user_message", text });
const agent = (text) => ({ type: "assistant_message", text });
/** 대화를 한 토막씩 돌려주는 가짜 에이전트. 읽은 토막의 순번을 reads에 남깁니다. */
function agentWith(turns, reads = []) {
  return {
    timeline: {
      async refetch({ direction, cursor, limit, wholeTurns }) {
        assert.deepEqual([limit, wholeTurns], [1, true]);
        const index = direction === "tail" ? turns.length - 1 : Number(cursor.slice(1)) - 1;
        reads.push(index);
        return { entries: turns[index].map((item) => ({ item })), hasOlder: index > 0, startCursor: `#${index}` };
      },
    },
  };
}
const CHOICES = [[user("화면 고쳐줘"), agent("무엇을 할지 골라 주십시오.\n1. 글자 키우기\n2. 알림 문구 바꾸기")]];

const running = [];
async function start({ settings = {}, key = "secret-key-1", turns = CHOICES, reads = [] } = {}) {
  const handlers = {};
  const hooks = {};
  let publish;
  let values = clarifySettings.schema.parse({ addresses: { krafton: baseUrl }, ...settings });
  const claudeModels = [
    { id: "big", label: "Big", extra: 1 },
    { id: "small", label: "Small" },
  ];
  const stop = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "1", values }),
      subscribe(listener) {
        publish = listener;
        return () => {};
      },
    }),
    handle: ({ name }, handler) => {
      const paseo = {
        providers: { listModels: async () => ({ models: claudeModels }) },
        agents: { ref: (id) => (assert.equal(id, "agent-1"), agentWith(turns, reads)) },
      };
      handlers[name] = (input, context) => handler(input, { paseo, ...context });
    },
    addHook: (name, handler) => {
      hooks[name] = handler;
    },
  });
  running.push(stop);
  await handlers["save-key"]({ engine: "krafton", key });
  return {
    call: (name, input = {}) => handlers[name](input),
    async clarify(text, { signal = new AbortController().signal, agentId } = {}) {
      const results = [];
      await handlers.clarify({ text, agentId }, { signal, push: async (result) => void (signal.aborted || results.push(result)) });
      assert.equal(results.length, signal.aborted ? 0 : 1);
      return results[0];
    },
    hook: (request) => hooks["agent.open.before"]({ request }),
    change(patch) {
      values = { ...values, ...patch };
      publish({ status: "ready", revision: "2", values });
    },
  };
}

beforeEach(() => {
  respond = fixer;
  requests.length = 0;
  fs.rmSync(claudeLog, { force: true });
  for (const stop of running.splice(0)) stop();
});
after(() => {
  for (const stop of running.splice(0)) stop();
  api.closeAllConnections();
  api.close();
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("코드, 경로, 주소, 키는 가렸다가 그대로 되돌린다", () => {
  const values = [
    "`npm run build`",
    "https://a.com/b?c=1",
    "C:\\work\\README.md",
    "src/client/web.ts",
    "server.log",
    "useEffect",
    "max_length",
    "paseo-studio",
    "/model",
    "--force",
    "v0.22.4",
    "me@mail.example.com",
    "010-1234-5678",
    "sk-proj-abcDEF1234567890abcd",
    "```js\nlet a = 1;\n```",
  ];
  for (const value of values) {
    const { text, restore } = mask(`여기 ${value} 좀 바꿔죠`);
    assert.equal(text, "여기 ⟦1⟧ 좀 바꿔죠", value);
    assert.equal(restore("여기 ⟦1⟧ 좀 바꿔 줘."), `여기 ${value} 좀 바꿔 줘.`);
  }
  assert.equal(mask("server.log에 잇어").text, "⟦1⟧에 잇어");
  assert.equal(mask("비번은 sample1234! 이야").text, "비번은 ⟦1⟧ 이야");
  assert.equal(mask("비번 바꿔줘 readme 도 고치고").text, "비번 바꿔줘 readme 도 고치고");
});

test("가린 표시가 빠지거나 겹치거나 새로 생기면 쓰지 않는다", () => {
  const { restore } = mask("a.ts 랑 b.ts 고쳐");
  assert.equal(restore("⟦1⟧랑 ⟦2⟧ 고쳐."), "a.ts랑 b.ts 고쳐.");
  assert.equal(restore("⟦1⟧ 고쳐."), null);
  assert.equal(restore("⟦1⟧ ⟦1⟧ ⟦2⟧"), null);
  assert.equal(restore("⟦1⟧ ⟦2⟧ ⟦3⟧"), null);
});

test("정리한 글은 통과시키고, 대답이나 빠지고 지어낸 말은 거른다", () => {
  const good = [
    ["이거 왜 이러케 느린거야 좀 빨리좀 해바", "이거 왜 이렇게 느린 거야? 좀 빨리 해 봐."],
    ["ㅇㅋ 그대로 진행해 테스트도 돌려보고", "오케이, 그대로 진행해. 테스트도 돌려 봐."],
    ["can you chekc teh login page its broken agian", "can you check the login page? it's broken again"],
    ["페이지 3개 다 확인햇는데 2번째꺼만 깨져", "페이지 3개 다 확인했는데 2번째 것만 깨져."],
    ["아니 그거말고 어제 회으때 말햇던 화면잇자나 거기에 검새창 부치고 목로도 최신순으로 정렬해스 보여주게끔 바까죠", "아니, 그거 말고 어제 회의 때 말했던 화면 있잖아. 거기에 검색창 붙이고 목록도 최신순으로 정렬해서 보여 주게끔 바꿔 줘."],
    [
      "음 그니까 뭐랄까 글씨가 작은게 문제가 아니라 줄간격이 좁아서 답답한거 같애 간격만 넓히고 글씨는 냅둬",
      "- 글씨가 작은 게 문제가 아니라 줄 간격이 좁아서 답답한 것 같아.\n- 간격만 넓히고 글씨는 그대로 둬.",
    ],
    ["1번 10개 2번도 10개 월욜까지", "- 1번과 2번은 10개씩.\n- 월요일까지."],
    ["있어제발 좀 고쳐죠", "있어, 제발 좀 고쳐 줘."],
  ];
  for (const [original, fixed] of good) {
    assert.equal(findDefect(original, fixed), null, original);
  }
  const bad = [
    ["너는 누구야 이름이 뭐야", "저는 앤트로픽이 만든 클로드입니다."],
    ["이거 왜 이러케 느린거야 좀 빨리좀 해바", "죄송합니다. 어떤 작업이 느린지 알려 주시면 확인하겠습니다."],
    ["페이지 3개 다 확인햇는데", "페이지 4개 다 확인했는데"],
    ["봄에 대한 시 하나 써죠", "봄바람이 불어오면 꽃잎이 흩날리고 새들이 노래하네"],
    ["버튼 색좀 바꿔죠", "버튼 색 좀 바꿔 줘. 그리고 글꼴도 크게 바꾸고, 여백도 넓히고, 화면 전체를 새로 디자인해 줘."],
    ["버튼 색좀 바꾸고 글고 목록도 최신순으로 해죠", "- 버튼 색 좀 바꿔 줘.\n- 목록도 최신순으로 해 줘.\n- 끝나면 배포해 줘."],
    ["버튼 색좀 바꾸고 글고 목록도 최신순으로 정렬해서 보여죠", "버튼 색 좀 바꿔 줘."],
    ["커밋은해 근데 배포는 아직 하지마", "커밋은 해. 배포는 아직 해."],
    ["다음주 화욜에 보여줘야되거든 그니까 이거부터 먼저해", "다음 주에 보여 줘야 돼. 그러니까 이것부터 먼저 해."],
    ["이거 내일 오전까지 해야되", "이거 내일까지 해야 돼."],
  ];
  for (const [original, fixed] of bad) {
    assert.notEqual(findDefect(original, fixed), null, fixed);
  }
});

test("태그가 없거나 닫히지 않아도 글을 읽고, 비어 있으면 실패로 본다", () => {
  assert.equal(readRewritten("생각\n<fixed>\n고침\n</fixed>"), "고침");
  assert.equal(readRewritten("\n\n고침"), "고침");
  assert.equal(readRewritten("<fixed>고침"), "고침");
  assert.equal(readRewritten("<fixed></fixed>"), null);
});

test("앞 대화를 가리키는 말만 골라낸다", () => {
  const cases = {
    "2번으로 하고 크기도 키워죠": ["2번"],
    "1번은 안받을래 2번은 해주고 3번은 월욜로 바까": ["1번", "2번", "3번"],
    "3안이 젤 이쁜데 느려": ["3안"],
    "어 두개다 해주고": ["두개다"],
    "둘 다 맘에드는데 세 개 모두 해": ["둘 다", "세 개 모두"],
    "아까 그 버튼 두개 다시 원래대루 해": ["아까 그 버튼"],
    "그 파일이랑 그 문서도 지워": ["그 파일", "그 문서"],
    "3번 돌려봤는데 3번다 똑같애": [],
    "페이지 3개 확인햇어 10분만 기다려": [],
    "그때 그 전에 하던거 계속해": [],
    "그거 다시 되돌려": [],
  };
  for (const [text, words] of Object.entries(cases)) assert.deepEqual(referringWords(text), words, text);
});

test("앞 대화에서 확인되는 짧은 이름만 붙인다", () => {
  const talk = mask(
    "[에이전트] 저장 버튼과 취소 버튼을 옮겼습니다(src/form.tsx). 비밀번호는 sample1234! 입니다.\n1. 알림 문구 바꾸기\n2. a.ts 지우기\n3. https://a.com/b 열기",
  );
  const token = (value) => `⟦${[...talk.text.matchAll(/⟦\d+⟧/g)].findIndex(([found]) => talk.reveal(found) === value) + 1}⟧`;
  const nameOf = (word, answered) => readNames(`${word} = ${answered}`, [word], talk).get(word);
  assert.equal(nameOf("1번", "알림 문구 바꾸기"), "알림 문구 바꾸기");
  assert.equal(nameOf("1번", "1. ‘알림 문구’ (바꾸는 일)"), "알림 문구");
  assert.equal(nameOf("2번", `${token("a.ts")} 지우기`), "a.ts 지우기");
  assert.equal(nameOf("아까 그 버튼", "저장 버튼과 취소 버튼"), "저장 버튼과 취소 버튼");
  assert.equal(nameOf("그 주소", token("https://a.com/b")), "https://a.com/b");
  assert.equal(nameOf("둘 다", `${token("src/form.tsx")}, ${token("a.ts")}`), "src/form.tsx, a.ts");
  const rejected = [
    ["1번", "모름"],
    ["1번", "로그인 화면의 결제 오류"],
    ["1번", "알림 문구를 바꾸어야 합니다."],
    ["1번", "알림 문구 바꾸기 ".repeat(5)],
    ["그 버튼", "알림 문구"],
    // 파일이 둘이라 어느 것인지 알 수 없습니다.
    ["그 파일", token("a.ts")],
    // 가린 비밀과 없는 표시는 되돌리지 않습니다.
    ["그 비번", "⟦2⟧"],
    ["2번", "⟦99⟧"],
    ["2번", ""],
  ];
  assert.equal(talk.reveal("⟦2⟧"), null);
  for (const [word, answered] of rejected) assert.equal(nameOf(word, answered), undefined, answered);
  assert.equal(readNames("3번 = 알림 문구\n설명입니다", ["1번"], talk).size, 0);
});

test("이름은 그 말 바로 뒤에 한 번만, 아직 말하지 않은 것만 붙인다", () => {
  const names = (entries) => new Map(Object.entries(entries));
  assert.equal(addNames("- 2번은 해 줘.\n- 12번은 2번 다음에.", names({ "2번": "알림 문구" })), "- 2번(알림 문구)은 해 줘.\n- 12번은 2번 다음에.");
  assert.equal(addNames("두 개 다 해 줘.", names({ 두개다: "검색, 정렬" })), "두 개 다(검색, 정렬) 해 줘.");
  assert.equal(addNames("아까 그 버튼을 지워.", names({ "아까 그버튼": "저장 버튼" })), "아까 그 버튼(저장 버튼)을 지워.");
  assert.equal(addNames("1번은 이메일로 해.", names({ "1번": "이메일" })), "1번은 이메일로 해.");
  assert.equal(addNames("그건 됐어.", names({ "2번": "알림 문구" })), "그건 됐어.");
});

test("최근 세 번의 물음과, 물음마다 마지막 답만 읽는다", async () => {
  const reads = [];
  const turns = [
    [user("첫째"), agent("첫째 답")],
    [user("둘째"), agent("하는 중"), { type: "tool_call" }, agent(`앞${"가".repeat(2000)}끝`)],
    [user(`셋째\n\n<원문>\n세째\n</원문>`), agent("셋째 답")],
    [user("넷째"), agent("시작합니다"), { type: "tool_call" }, agent("a.ts를 고쳤습니다.")],
  ];
  const talk = await readTalk(agentWith(turns, reads));
  const lines = talk.text.split("\n");
  assert.deepEqual(reads, [3, 2, 1]);
  assert.equal(lines.length, 6);
  assert.equal(lines[0], "[사용자] 둘째");
  assert.ok(lines[1].startsWith("[에이전트] …가") && lines[1].endsWith("끝") && lines[1].length < 1020);
  assert.deepEqual(lines.slice(2), ["[사용자] 셋째", "[에이전트] 셋째 답", "[사용자] 넷째", "[에이전트] ⟦1⟧를 고쳤습니다."]);
  assert.equal(talk.reveal("⟦1⟧"), "a.ts");
});

test("가리키는 말이 있을 때만 앞 대화를 읽고, 비밀은 가려서 이름을 찾는다", async () => {
  const reads = [];
  const turns = [[user("비번은 sample1234! 이야"), agent("골라 주십시오.\n1. 글자 키우기\n2. 알림 문구 바꾸기")]];
  const plugin = await start({ turns, reads });
  const { text } = await plugin.clarify("2번은 확인햇어 1번은 아직이야", { agentId: "agent-1" });
  assert.equal(text, "2번(알림 문구 바꾸기)은 확인했어 1번(글자 키우기)은 아직이야");
  assert.equal(requests.length, 2);
  const names = requests.find(({ body }) => asksNames(body));
  const rewrite = requests.find(({ body }) => !asksNames(body));
  assert.match(inputOf(names.body), /<context>\n\[사용자\] 비번은 ⟦1⟧ 이야\n\[에이전트\] 골라 주십시오\./);
  assert.match(inputOf(names.body), /<words>\n2번\n1번\n<\/words>/);
  assert.equal(inputOf(rewrite.body), "<draft>2번은 확인햇어 1번은 아직이야</draft>");
  assert.ok(!JSON.stringify(requests).includes("sample1234"));

  requests.length = 0;
  reads.length = 0;
  await plugin.clarify("이거 확인햇어?", { agentId: "agent-1" });
  // 새 대화의 첫 글에는 앞 대화가 없습니다.
  assert.equal((await plugin.clarify("2번은 확인햇어")).text, "2번은 확인했어");
  plugin.change({ readsTalk: false });
  await plugin.clarify("2번은 확인햇어", { agentId: "agent-1" });
  plugin.change({ readsTalk: true, style: "fix" });
  await plugin.clarify("2번은 확인햇어", { agentId: "agent-1" });
  assert.deepEqual([requests.length, requests.filter(({ body }) => asksNames(body)).length, reads.length], [4, 0, 0]);
});

test("이름을 찾지 못하거나 늦어도 정리한 글은 보낸다", async () => {
  const plugin = await start();
  respond = (body) => (asksNames(body) ? { status: 500, json: {} } : fixer(body));
  const failed = await plugin.clarify("2번은 확인햇어", { agentId: "agent-1" });
  assert.deepEqual([failed.text, by(failed), failed.skipped], ["2번은 확인했어", "krafton/raon-1-mini", []]);
  respond = (body) => ({ ...fixer(body), delayMs: asksNames(body) ? 3000 : 0 });
  const late = await plugin.clarify("2번은 확인햇어", { agentId: "agent-1" });
  assert.equal(late.text, "2번은 확인했어");
  assert.ok(late.elapsedMs < 1400, `${late.elapsedMs}ms`);

  const unread = await start({ turns: [] });
  respond = fixer;
  assert.equal((await unread.clarify("2번은 확인햇어", { agentId: "agent-1" })).text, "2번은 확인했어");
});

test("Claude는 정리와 이름 찾기를 따로 켜 두고 함께 묻는다", async () => {
  const plugin = await start({ settings: { ranks: [HAIKU] } });
  await plugin.call("warm-up");
  const { text } = await plugin.clarify("2번은 확인햇어", { agentId: "agent-1" });
  assert.equal(text, "2번(알림 문구 바꾸기)은 확인했어");
  const starts = claudeCalls().filter((call) => call.start);
  assert.equal(starts.length, 2);
  const pidOf = (pattern) => starts.find(({ system }) => pattern.test(system)).pid;
  const asked = claudeCalls().find(({ content }) => content?.includes("골라 주십시오"));
  assert.equal(asked.pid, pidOf(/무엇을 가리키는지 찾는 도구/));
  assert.notEqual(asked.pid, pidOf(/메시지 정리기/));
});

test("정리하는 정도에 따라 다른 지시를 보낸다", async () => {
  const plugin = await start();
  const systemOf = ({ body }) => body.messages[0].content;
  await plugin.clarify("이거 확인햇어?");
  plugin.change({ style: "fix" });
  await plugin.clarify("이거 확인햇어?");
  assert.match(systemOf(requests[0]), /메시지 정리기[\s\S]*한 줄에 하나씩/);
  assert.match(systemOf(requests[1]), /메시지 교정기/);
  assert.doesNotMatch(systemOf(requests[1]), /한 줄에 하나씩/);
});

test("크래프톤에 정해진 형식으로 보내고 비밀 값은 보내지 않는다", async () => {
  const plugin = await start();
  const result = await plugin.clarify("비번은 sample1234! 이고 server.log 확인햇어");
  assert.equal(result.status, "fixed");
  assert.equal(by(result), "krafton/raon-1-mini");
  assert.deepEqual(result.skipped, []);
  assert.equal(result.text, "비번은 sample1234! 이고 server.log 확인했어");
  const [{ url, headers, body }] = requests;
  assert.equal(url, "/v1/chat/completions");
  assert.equal(headers.authorization, "Bearer secret-key-1");
  assert.equal(body.model, "raon-1-mini");
  assert.equal(body.reasoning_effort, "none");
  assert.ok(body.max_completion_tokens < 600);
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.messages.at(-1).content, "<draft>비번은 ⟦1⟧ 이고 ⟦2⟧ 확인햇어</draft>");
  assert.ok(!JSON.stringify(body).includes("sample1234"));
  assert.equal(claudeCalls().length, 0);
});

test("키가 없으면 바로 2순위를 쓰고, 글마다 이전 내용을 지운다", async () => {
  const plugin = await start({ key: "" });
  const first = await plugin.clarify("어제 그거 커밋햇어?");
  const second = await plugin.clarify("푸시까지 다 햇어?");
  assert.equal(by(first), "claude/haiku");
  assert.equal(first.text, "어제 그거 커밋했어?");
  assert.deepEqual(first.skipped, ["크래프톤 · Raon-1 mini: API 키가 없습니다."]);
  assert.equal(second.text, "푸시까지 다 했어?");
  assert.equal(requests.length, 0);
  const calls = claudeCalls();
  assert.equal(calls.filter((call) => call.start).length, 1);
  assert.equal(calls[0].start[calls[0].start.indexOf("--model") + 1], "haiku");
  const contents = calls.filter((call) => call.content).map((call) => call.content);
  const primer = contents[0];
  assert.deepEqual(contents.slice(0, 5), [
    primer,
    "<draft>어제 그거 커밋햇어?</draft>",
    "/clear",
    primer,
    "<draft>푸시까지 다 햇어?</draft>",
  ]);
  assert.match(calls[0].system, /메시지 정리기/);
  assert.match(calls[0].system, /<fixed>/);
});

test("정한 순위대로 쓰고, 안 되는 모델은 바로 건너뛴다", async () => {
  const plugin = await start({
    settings: { ranks: [LOCAL, KRAFTON, HAIKU], addresses: { krafton: baseUrl, custom: `${baseUrl}/` } },
  });
  assert.equal(by(await plugin.clarify("하나 확인햇어?")), "custom/tiny/fixer");
  assert.equal(requests[0].url, "/v1/chat/completions");
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(requests[0].body.model, "tiny/fixer");

  respond = (body) => (body.model === "tiny/fixer" ? { status: 500, json: {} } : fixer(body));
  const second = await plugin.clarify("둘째 확인햇어?");
  assert.equal(by(second), "krafton/raon-1-mini");
  assert.ok(second.elapsedMs < 1000, `${second.elapsedMs}ms`);
  assert.deepEqual(second.skipped, ["직접 지정 · tiny/fixer: 서비스에 문제가 있습니다(500)."]);
  const third = await plugin.clarify("셋째 확인햇어?");
  assert.equal(by(third), "krafton/raon-1-mini");
  assert.deepEqual(requests.map(({ body }) => body.model), ["tiny/fixer", "tiny/fixer", "raon-1-mini", "raon-1-mini"]);

  respond = () => ({ status: 429, json: {} });
  const fourth = await plugin.clarify("넷째 확인햇어?");
  assert.equal(by(fourth), "claude/haiku");
  assert.equal(fourth.skipped.length, 2);
});

test("순위를 바꾸면 바로 새 순위로 쓰고, 빠진 Claude는 끈다", async () => {
  const plugin = await start({ settings: { ranks: [HAIKU, HAIKU] } });
  assert.equal(by(await plugin.clarify("하나 확인햇어?")), "claude/haiku");
  plugin.change({ ranks: [{ engine: "claude", model: "sonnet" }] });
  assert.equal(by(await plugin.clarify("둘째 확인햇어?")), "claude/sonnet");
  const starts = claudeCalls().filter((call) => call.start);
  assert.deepEqual(starts.map(({ start: args }) => args[args.indexOf("--model") + 1]), ["haiku", "sonnet"]);
  plugin.change({ ranks: [] });
  assert.deepEqual(await plugin.clarify("셋째 확인햇어?"), { status: "failed", reason: "쓸 모델을 정하지 않았습니다." });
});

test("고를 수 있는 모델을 쓸 수 있는 서비스에서만 받아 온다", async () => {
  models = ["raon-1-mini", "raon-1"];
  const plugin = await start();
  const { models: listed } = await plugin.call("list-models");
  assert.deepEqual(listed, [
    { engine: "krafton", model: "raon-1-mini", label: "크래프톤 · Raon-1 mini" },
    { engine: "krafton", model: "raon-1", label: "크래프톤 · raon-1" },
    { engine: "claude", model: "small", label: "Claude · Small" },
    { engine: "claude", model: "big", label: "Claude · Big" },
  ]);
  assert.deepEqual(requests.map(({ url }) => url), ["/v1/models"]);
  assert.equal(requests[0].headers.authorization, "Bearer secret-key-1");
  await plugin.call("save-key", { engine: "krafton", key: "" });
  assert.deepEqual((await plugin.call("list-models")).models.map(({ model }) => model), ["small", "big"]);
});

test("Claude가 종료되면 다시 켜고, 자주 쓰는 말이 바뀌면 새로 연다", async () => {
  const plugin = await start({ settings: { ranks: [HAIKU] } });
  const broken = await plugin.clarify("이제 그만 종료해 버려");
  assert.equal(broken.status, "failed");
  assert.match(broken.reason, /Claude · Haiku\(최신\): Claude Code가 종료되었습니다/);
  assert.match((await plugin.clarify("다시 확인햇어?")).reason, /종료되었습니다/);
  plugin.change({ glossary: "파세오, 크래프톤" });
  assert.equal((await plugin.clarify("다시 확인햇어?")).text, "다시 확인했어?");
  const starts = claudeCalls().filter((call) => call.start);
  assert.equal(starts.length, 2);
  assert.match(starts[1].system, /파세오, 크래프톤/);
});

test("Claude의 한도 안내를 고친 글로 착각하지 않는다", async () => {
  const plugin = await start({ settings: { ranks: [HAIKU] } });
  const result = await plugin.clarify("이거 한도초과 라고 나와");
  assert.equal(result.status, "failed");
  assert.match(result.reason, /You've hit your limit/);
});

test("잘못된 키는 한 번만 시도하고, 키를 바꾸면 다시 쓴다", async () => {
  const plugin = await start();
  respond = () => ({ status: 401, json: { error: { message: "invalid_api_key" } } });
  assert.equal(by(await plugin.clarify("하나 확인햇어?")), "claude/haiku");
  assert.equal(by(await plugin.clarify("둘째 확인햇어?")), "claude/haiku");
  assert.equal(requests.length, 1);
  const status = await plugin.call("status");
  assert.deepEqual(status, {
    enginesWithKey: ["krafton"],
    problems: [{ ...KRAFTON, reason: "API 키가 올바르지 않습니다. (invalid_api_key)" }],
  });
  respond = fixer;
  await plugin.call("save-key", { engine: "krafton", key: " secret-key-2\n" });
  assert.equal(by(await plugin.clarify("셋째 확인햇어?")), "krafton/raon-1-mini");
  assert.equal(requests.at(-1).headers.authorization, "Bearer secret-key-2");
  assert.match((await plugin.call("save-key", { engine: "krafton", key: "키를 복사" })).problem, /영문, 숫자, 기호만/);
});

test("응답이 늦으면 다음 모델을 함께 부르고, 늦은 쪽은 잠시 쉰다", async () => {
  const plugin = await start();
  respond = (body) => ({ ...fixer(body), delayMs: 4000 });
  const result = await plugin.clarify("이거 확인햇어?");
  assert.equal(by(result), "claude/haiku");
  assert.ok(result.elapsedMs < 3500, `${result.elapsedMs}ms`);
  assert.deepEqual(result.skipped, ["크래프톤 · Raon-1 mini: 응답이 늦어 잠시 쉬고 있습니다."]);
  assert.equal(by(await plugin.clarify("저거 확인햇어?")), "claude/haiku");
  assert.equal(requests.length, 1);
});

test("정한 시간이 지나면 기다리지 않고, 다음 글도 그 모델을 기다리지 않는다", async () => {
  const plugin = await start({ settings: { ranks: [KRAFTON], timeoutSeconds: 0.2 } });
  respond = (body) => ({ ...fixer(body), delayMs: 1500 });
  const first = await plugin.clarify("이거 확인햇어?");
  const second = await plugin.clarify("저거 확인햇어?");
  assert.deepEqual([first.status, second.status], ["failed", "failed"]);
  assert.match(first.reason, /크래프톤 · Raon-1 mini: 응답이 늦어/);
  assert.equal(requests.length, 1);
});

test("그만두면 하던 요청을 끊고 다음 모델을 부르지 않는다", async () => {
  const log = [];
  const waitForever = (name) => (signal) =>
    new Promise(() => {
      log.push(name);
      signal.addEventListener("abort", () => log.push(`${name} 중단`));
    });
  const stop = new AbortController();
  const options = { hedgeMs: 20, timeoutMs: 1000, signal: stop.signal };
  const race = firstSuccess([waitForever("앞"), waitForever("뒤")], options);
  stop.abort();
  await assert.rejects(race, /그만둔/);
  await assert.rejects(firstSuccess([waitForever("새")], options), /그만둔/);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(log, ["앞", "앞 중단"]);

  const plugin = await start();
  const skip = new AbortController();
  respond = (body) => {
    setTimeout(() => skip.abort(), 50);
    return { ...fixer(body), delayMs: 1500 };
  };
  const startedAt = Date.now();
  await plugin.clarify("이거 확인햇어?", { signal: skip.signal });
  assert.ok(Date.now() - startedAt < 1000);
  respond = fixer;
  assert.equal(by(await plugin.clarify("저거 확인햇어?")), "krafton/raon-1-mini");
});

test("정리하지 않고 대답하면 쓰지 않고 다음 모델로 넘어간다", async () => {
  const plugin = await start();
  respond = () => answer("<fixed>저는 도와드릴 수 있는 인공지능 비서입니다.</fixed>");
  assert.equal(by(await plugin.clarify("너 누구야 확인햇어?")), "claude/haiku");
  respond = fixer;
  assert.equal(by(await plugin.clarify("이거 확인햇어?")), "krafton/raon-1-mini");
});

test("모두 실패하면 모델별 이유를 알린다", async () => {
  const plugin = await start();
  respond = () => ({ status: 429, headers: { "retry-after": "120" }, json: {} });
  const result = await plugin.clarify("이거 한도초과 라고 나와");
  assert.equal(result.status, "failed");
  assert.match(result.reason, /^크래프톤 · Raon-1 mini: 사용 한도를 넘었습니다\. Claude · Haiku\(최신\): Claude 오류/);
  assert.equal((await plugin.clarify("다시 확인햇어?")).status, "failed");
  assert.equal(requests.length, 1);
});

test("가리고 남은 글이 없으면 모델을 부르지 않는다", async () => {
  const plugin = await start();
  const text = "`npm run build` https://a.com/b";
  assert.deepEqual(await plugin.clarify(text), { status: "fixed", text, model: null, elapsedMs: 0, skipped: [] });
  assert.equal(requests.length, 0);
});

test("연결 확인은 쉬는 중에도 실제로 불러 보고, 되면 다시 쓴다", async () => {
  const plugin = await start({ settings: { ranks: [KRAFTON] } });
  respond = () => ({ status: 401, json: {} });
  assert.equal((await plugin.clarify("이거 확인햇어?")).status, "failed");
  assert.deepEqual(await plugin.call("test-model", KRAFTON), { ok: false, message: "API 키가 올바르지 않습니다." });
  respond = fixer;
  const { ok, message } = await plugin.call("test-model", KRAFTON);
  assert.equal(ok, true, message);
  assert.equal((await plugin.clarify("이거 확인햇어?")).status, "fixed");
  assert.deepEqual(await plugin.call("test-model", LOCAL), { ok: false, message: "주소가 비어 있습니다." });
});

test("미리 준비하기는 먼저 쓸 모델이 Claude일 때만 켠다", async () => {
  const plugin = await start();
  await plugin.call("warm-up");
  assert.equal(claudeCalls().length, 0);
  await plugin.call("save-key", { engine: "krafton", key: "" });
  await plugin.call("warm-up");
  assert.equal(by(await plugin.clarify("이거 확인햇어?")), "claude/haiku");
  // 정리와 이름 찾기를 하나씩 켭니다.
  assert.equal(claudeCalls().filter((call) => call.start).length, 2);
});

test("에이전트에게 정리한 글임을 알리되, 필요 없는 세션은 건드리지 않는다", async () => {
  const plugin = await start();
  const request = {
    agentId: "a",
    purpose: "interactive",
    background: false,
    labels: {},
    capabilities: { appendSystemPrompt: true },
    appendSystemPrompt: ["기존"],
  };
  const opened = await plugin.hook(request);
  assert.equal(opened.appendSystemPrompt.length, 2);
  assert.equal(opened.appendSystemPrompt[0], "기존");
  assert.match(opened.appendSystemPrompt[1], /괄호는 그 모델이 짐작한 이름[\s\S]*사용자에게 확인한다/);
  assert.doesNotMatch(opened.appendSystemPrompt[1], /<원문>/);
  assert.equal(await plugin.hook({ ...request, purpose: "history" }), undefined);
  assert.equal(await plugin.hook({ ...request, background: true }), undefined);
  assert.equal(await plugin.hook({ ...request, labels: { "paseo.parent-agent-id": "b" } }), undefined);
  assert.equal(await plugin.hook({ ...request, capabilities: { appendSystemPrompt: false } }), undefined);
  const guideWith = async (settings) => (plugin.change(settings), (await plugin.hook(request))?.appendSystemPrompt[1]);
  assert.match(await guideWith({ attachOriginal: true }), /괄호는[\s\S]*<원문>에서 의도를 확인한다/);
  assert.doesNotMatch(await guideWith({ style: "fix" }), /괄호는/);
  assert.equal(await guideWith({ attachOriginal: false }), undefined);
  assert.equal(await guideWith({ style: "organize", enabled: false }), undefined);
});
