import assert from "node:assert/strict";
import { test } from "node:test";
import { compile } from "./compile.mjs";

const load = compile("client/send-flow.ts", "shared/message.ts");
const { SendFlow } = load("client/send-flow.js");
const { joinOriginal, stripOriginal } = load("shared/message.js");

const OPTIONS = { attachOriginal: true, maxLength: 200, timeoutSeconds: 1 };
const TYPO = "이거 확인햇어?";
const FIXED = "이거 확인했어?";
const MESSAGE = joinOriginal(FIXED, TYPO);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 입력창 하나를 흉내 냅니다. 보낸 글은 sent에 순서대로 쌓입니다. */
function setup({ direct = true, options = OPTIONS } = {}) {
  const sent = [];
  const notices = [];
  const asked = [];
  const composer = { text: "", composing: false, visible: true, busy: false, failDirect: null };
  const flow = new SendFlow({
    clarify: (id, text, signal) =>
      new Promise((resolve, reject) => {
        const fix = (fixed = text.replaceAll("햇", "했")) =>
          resolve({ status: "fixed", text: fixed, model: null, elapsedMs: 1, skipped: [] });
        asked.push({ id, text, signal, fix, fail: (reason) => resolve({ status: "failed", reason }), reject });
      }),
    notify: (message) => notices.push(message),
    settle: tick,
  });
  const draft = {
    read: () => composer.text,
    write: (text) => {
      composer.text = text;
    },
  };
  const delivery = {
    isComposing: () => composer.composing,
    isVisible: () => composer.visible,
    pressSend() {
      sent.push(["키", composer.text]);
      composer.text = "";
    },
    direct: () =>
      direct
        ? async (text) => {
            await tick();
            if (composer.failDirect) throw new Error(composer.failDirect);
            sent.push(["바로", text]);
          }
        : null,
    setBusy: (busy) => {
      composer.busy = busy;
    },
  };
  return {
    flow,
    composer,
    sent,
    notices,
    asked,
    send: (text) => {
      if (text !== undefined) composer.text = text;
      return flow.send("a", draft, delivery, options);
    },
    takes: (text) => flow.takes("a", text, options),
    preview: () => flow.preview("a", draft, options),
    /** 화면처럼, 키를 누르면 먼저 알리고 글자를 넣습니다. */
    type(text) {
      flow.typeAhead("a");
      composer.text += text;
    },
    async settled() {
      for (let i = 0; i < 6; i++) await tick();
    },
  };
}

test("정리한 글과 원문을 함께 보내고, 기다리는 동안만 표시한다", async () => {
  const { send, composer, asked, sent, settled, flow } = setup();
  const done = send(TYPO);
  await settled();
  assert.deepEqual([composer.busy, flow.isWorking("a"), composer.text, sent.length], [true, true, TYPO, 0]);
  assert.equal(asked[0].id, "a");
  asked[0].fix();
  await done;
  assert.deepEqual(sent, [["키", MESSAGE]]);
  assert.deepEqual([composer.busy, flow.isWorking("a"), composer.text], [false, false, ""]);
  assert.equal(flow.lastRun("a").result.text, FIXED);
});

test("띄어쓰기와 문장 부호만 고쳤거나 끄면 원문을 붙이지 않는다", async () => {
  const same = setup();
  const done = same.send("이거확인했어");
  await same.settled();
  same.asked[0].fix("이거 확인했어?");
  await done;
  assert.deepEqual(same.sent, [["키", "이거 확인했어?"]]);

  const off = setup({ options: { ...OPTIONS, attachOriginal: false } });
  const plain = off.send(TYPO);
  await off.settled();
  off.asked[0].fix();
  await plain;
  assert.deepEqual(off.sent, [["키", FIXED]]);
});

test("명령, 짧은 글, 긴 글, 이미 고친 글은 맡지 않는다", async () => {
  const { takes, send, asked, settled, flow } = setup();
  for (const text of ["", "/model haiku", "ㅇㅇ", "네!!", "12345", "가".repeat(201)]) {
    assert.equal(takes(text), false, text);
  }
  assert.equal(takes(TYPO), true);
  const done = send(TYPO);
  await settled();
  asked[0].fix();
  await done;
  assert.equal(takes(MESSAGE), false);
  assert.equal(flow.originalOf(MESSAGE), TYPO);
  // 보낸 글을 다시 불러와 고치면, 붙어 있던 원문은 떼고 새로 고칩니다.
  assert.equal(takes(MESSAGE.replace("이거", "저거")), true);
  assert.equal(stripOriginal(MESSAGE), FIXED);
});

test("기다리는 중에 다시 보내면 원문이 바로 나가고, 고치기를 멈춘다", async () => {
  const { send, takes, sent, asked, settled } = setup();
  const done = send(TYPO);
  await settled();
  assert.equal(takes(TYPO), true);
  assert.equal(asked[0].signal.aborted, false);
  await send();
  await done;
  assert.deepEqual(sent, [["키", TYPO]]);
  assert.equal(asked[0].signal.aborted, true);
  asked[0].fix();
  await settled();
  assert.equal(sent.length, 1);

  // 부르기도 전에 다시 누르면 모델을 부르지 않습니다.
  await Promise.all([send(TYPO), send()]);
  assert.deepEqual([asked.length, sent.length], [1, 2]);
});

test("고치지 못하면 원문을 보내고, 같은 이유는 한 번만 알린다", async () => {
  const { send, sent, asked, notices, settled } = setup();
  for (const reason of ["키가 없습니다.", "키가 없습니다.", "한도를 넘었습니다."]) {
    const done = send(TYPO);
    await settled();
    asked.at(-1).fail(reason);
    await done;
  }
  const done = send(TYPO);
  await settled();
  asked.at(-1).reject(new Error("연결이 끊겼습니다."));
  await done;
  assert.deepEqual(sent, Array(4).fill(["키", TYPO]));
  assert.equal(notices.length, 3);
  assert.match(notices[2], /연결이 끊겼습니다/);
});

test("다음 글을 치기 시작하면 앞의 글을 꺼내 고친 뒤 순서대로 보낸다", async () => {
  const { send, type, takes, composer, sent, asked, settled, flow } = setup();
  const first = send(TYPO);
  await settled();
  type("저것도 확인햇어?");
  assert.deepEqual([composer.text, composer.busy, flow.isPending("a"), flow.isWorking("a")], ["저것도 확인햇어?", false, false, true]);
  const second = send();
  await settled();
  asked[1].fix();
  await settled();
  assert.deepEqual(sent, []);
  asked[0].fix();
  await Promise.all([first, second]);
  assert.deepEqual(sent, [
    ["바로", MESSAGE],
    ["키", joinOriginal("저것도 확인했어?", "저것도 확인햇어?")],
  ]);
  assert.equal(flow.isWorking("a"), false);
  assert.equal(takes("응"), false);
});

test("고칠 필요가 없는 글도 앞의 글이 나간 뒤에 보낸다", async () => {
  const { send, type, takes, sent, asked, settled } = setup();
  const first = send(TYPO);
  await settled();
  type("응");
  assert.deepEqual([takes("응"), takes("")], [true, false]);
  const second = send();
  await settled();
  assert.deepEqual(sent, []);
  asked[0].fix();
  await Promise.all([first, second]);
  assert.deepEqual(sent, [
    ["바로", MESSAGE],
    ["키", "응"],
  ]);
});

test("세 글을 이어서 쳐도 순서를 지킨다", async () => {
  const { send, type, sent, asked, settled } = setup();
  const runs = [send("하나 확인햇어?")];
  await settled();
  type("둘째 확인햇어?");
  runs.push(send());
  await settled();
  type("셋째 확인햇어?");
  runs.push(send());
  await settled();
  for (const { fix } of [...asked].reverse()) {
    fix();
    await settled();
  }
  await Promise.all(runs);
  assert.deepEqual(
    sent.map(([, text]) => stripOriginal(text)),
    ["하나 확인했어?", "둘째 확인했어?", "셋째 확인했어?"],
  );
});

test("꺼내서 보낼 수 없으면 원문을 바로 보내고 다음 글을 받는다", async () => {
  const { send, type, composer, sent, asked, settled } = setup({ direct: false });
  const done = send(TYPO);
  await settled();
  type("다음");
  assert.deepEqual(sent, [["키", TYPO]]);
  assert.equal(composer.text, "다음");
  asked[0].fix();
  await done;
  assert.equal(sent.length, 1);
  assert.equal(composer.text, "다음");
});

test("꺼낸 글을 보내지 못하면 입력창에 되돌려 놓는다", async () => {
  const { send, type, composer, sent, asked, notices, settled } = setup();
  const done = send(TYPO);
  await settled();
  type("다음 글");
  composer.failDirect = "연결이 끊겼습니다.";
  composer.composing = true;
  asked[0].fix();
  await settled();
  assert.equal(composer.text, "다음 글");
  composer.composing = false;
  await done;
  assert.equal(composer.text, `${TYPO}\n다음 글`);
  assert.deepEqual(sent, []);
  assert.match(notices[0], /되돌려 놓았습니다. 연결이 끊겼습니다/);
});

test("기다리는 중에 글을 고치면 보내지 않고 알린다", async () => {
  const { send, composer, sent, asked, notices, settled } = setup();
  const done = send(TYPO);
  await settled();
  composer.text = "이거 확인";
  asked[0].fix();
  await done;
  assert.deepEqual([sent.length, composer.text], [0, "이거 확인"]);
  assert.match(notices[0], /아직 보내지 않았습니다/);

  // 고친 글로 다시 보내면 앞의 요청은 버립니다.
  const again = send("하나 확인햇어?");
  await settled();
  const edited = send("둘째 확인햇어?");
  await settled();
  asked[2].fix();
  asked[1].fix();
  await Promise.all([again, edited]);
  assert.deepEqual([asked[1].signal.aborted, asked[2].signal.aborted], [true, false]);
  assert.deepEqual(sent.map(([, text]) => stripOriginal(text)), ["둘째 확인했어?"]);
});

test("보내기 단추로 이미 보냈으면 조용히 끝낸다", async () => {
  const { send, composer, sent, asked, notices, settled } = setup();
  const done = send(TYPO);
  await settled();
  composer.text = "";
  asked[0].fix();
  await done;
  assert.deepEqual([sent.length, notices.length], [0, 0]);
});

test("다른 화면으로 옮기면 바로 보내고, 보낼 수 없으면 글을 남겨 둔다", async () => {
  const moved = setup();
  const done = moved.send(TYPO);
  await moved.settled();
  moved.composer.visible = false;
  moved.asked[0].fix();
  await done;
  assert.deepEqual(moved.sent, [["바로", MESSAGE]]);
  assert.equal(moved.composer.text, "");

  const stuck = setup({ direct: false });
  const waiting = stuck.send(TYPO);
  await stuck.settled();
  stuck.composer.visible = false;
  stuck.asked[0].fix();
  await waiting;
  assert.deepEqual([stuck.sent.length, stuck.composer.text], [0, TYPO]);
  assert.match(stuck.notices[0], /돌아가 다시 보내/);
});

test("누른 직후에 들어온 마지막 글자까지 고친다", async () => {
  const { send, composer, sent, asked, settled } = setup();
  const done = send("이거 확인햇");
  composer.text = TYPO;
  await settled();
  assert.equal(asked[0].text, TYPO);
  asked[0].fix();
  await done;
  assert.deepEqual(sent, [["키", MESSAGE]]);
});

test("미리 보기는 보내지 않고 고치며, 다시 누르면 원문으로 돌린다", async () => {
  const { preview, composer, sent, asked, notices, settled } = setup();
  composer.text = TYPO;
  const done = preview();
  await settled();
  asked[0].fix();
  await done;
  assert.deepEqual([composer.text, sent.length], [MESSAGE, 0]);
  await preview();
  assert.equal(composer.text, TYPO);
  composer.text = "응";
  await preview();
  assert.match(notices[0], /정리할 글이 없습니다/);
});

test("서버가 답하지 않아도 정한 시간 뒤에는 원문을 보낸다", { timeout: 20_000 }, async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { send, sent, asked, notices, settled } = setup();
  const done = send(TYPO);
  await settled();
  context.mock.timers.tick(11_000);
  await done;
  assert.deepEqual(sent, [["키", TYPO]]);
  assert.equal(asked[0].signal.aborted, true);
  assert.match(notices[0], /Paseo 서버가 응답하지 않습니다/);
});
