import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 실제 SDK를 찾을 수 있도록 테스트 빌드를 node_modules 아래에 둡니다.
const buildDir = fs.mkdtempSync(path.join(rootDir, "node_modules", ".studio-test-"));
process.once("exit", () => fs.rmSync(buildDir, { recursive: true, force: true }));
const outDir = path.join(buildDir, "out");
const tsconfig = path.join(buildDir, "tsconfig.json");
fs.writeFileSync(
  tsconfig,
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      strict: true,
      types: ["node"],
      skipLibCheck: true,
      esModuleInterop: true,
      rootDir,
      outDir,
    },
    files: [path.join(rootDir, "index.server.ts")],
  }),
);
execFileSync(process.execPath, [path.join(rootDir, "node_modules/typescript/bin/tsc"), "-p", tsconfig], {
  stdio: "inherit",
});

const load = createRequire(import.meta.url);
const { StudioEngine } = load(path.join(outDir, "server/engine.js"));
const { checkNodes, normalizeRelativePath, pathsOverlap } = load(path.join(outDir, "server/plan.js"));
const { chooseModel, preferOtherVendor, CategoryCatalog } = load(path.join(outDir, "server/models.js"));
const { ProjectStore } = load(path.join(outDir, "server/store.js"));
const { WorkspaceGuard } = load(path.join(outDir, "server/workspace.js"));
const { OrchestraLink, routeLinkPath } = load(path.join(outDir, "server/orchestra.js"));
const { PaseoGateway } = load(path.join(outDir, "server/gateway.js"));
const { createTools } = load(path.join(outDir, "server/tools.js"));
const contribute = load(path.join(outDir, "index.server.js")).default;

const DIRECTOR = { id: "director", cwd: "/work", model: { provider: "p", model: "base" } };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const completed = { kind: "completed", lastMessage: "끝", backgroundWork: false };

const department = (id, extra = {}) => ({
  id,
  role: id,
  title: id,
  goal: `${id} 완성`,
  ownedPaths: [`game/${id}`],
  deliverables: ["결과"],
  dependsOn: [],
  tasks: [],
  ...extra,
});
const taskInput = (id, extra = {}) => ({
  id,
  title: id,
  instructions: "만들기",
  acceptance: "확인",
  ownedPaths: [`game/code/${id}`],
  dependsOn: [],
  category: "",
  requiresGpu: false,
  ...extra,
});
const report = (status = "done") => ({ status, summary: "요약", files: [], verification: "확인함", issues: [] });

function setup({ settings = {}, models = ["p/a", "p/b", "p/c"], failLaunch = () => null, wait = () => null } = {}) {
  const launched = [];
  const released = [];
  const sent = [];
  const stopped = [];
  const engine = new StudioEngine({
    settings: () => ({ enabledWorkspaceIds: [], maxConcurrent: 4, maxAttempts: 2, maxRounds: 2, maxReviews: 0, leadCategory: "", reviewCategory: "", ...settings }),
    describeCategories: () => "",
    onChange: () => {},
    gateway: {
      async pickModel(request) {
        const reason = wait(request);
        if (reason) return { wait: reason };
        const key = models.find((model) => !request.excluded.includes(model));
        return key ? { choice: { provider: key.split("/")[0], model: key.split("/")[1] } } : null;
      },
      release: (assignment) => released.push(assignment),
      async launch({ assignment, ...request }) {
        const launching = { ...request, choice: assignment.choice };
        const error = failLaunch(launching);
        if (error) throw new Error(error);
        launched.push(launching);
      },
      async send(agentId, text) {
        sent.push({ agentId, text });
      },
      forget: () => {},
      async stop(agentId) {
        stopped.push(agentId);
      },
    },
  });
  const start = async (departments) => {
    const project = engine.propose({ title: "게임", goal: "게임", contracts: "규약", acceptance: ["켜진다", "점수가 오른다"], departments }, DIRECTOR);
    engine.approve(project.id);
    await tick();
    return project;
  };
  const finish = async (agentId, status = "done") => {
    engine.report(agentId, report(status));
    engine.turnEnded(agentId, completed);
    await tick();
  };
  const submit = async (agentId, tasks) => {
    engine.submitTasks(agentId, tasks);
    engine.turnEnded(agentId, completed);
    await tick();
  };
  const titles = () => launched.map((request) => request.title);
  return { engine, launched, released, sent, stopped, start, finish, submit, titles };
}

test("경로는 작업 폴더 안의 상대 경로만 받고 겹침을 폴더 단위로 판단한다", () => {
  assert.equal(normalizeRelativePath("./game\\Assets/"), "game/Assets");
  for (const bad of ["../x", "a/../../x", "C:\\x", "/etc", "~/x", "a/*.fbx"]) {
    assert.equal(normalizeRelativePath(bad), null, bad);
  }
  assert.equal(pathsOverlap(["game/a"], ["game/a/b"]), true);
  assert.equal(pathsOverlap(["game/a"], ["game/ab"]), false);
  assert.equal(pathsOverlap(["."], ["game"]), true);
});

test("중복 ID, 없는 의존, 순환, 담당 범위 이탈을 거부한다", () => {
  const node = (id, dependsOn = [], ownedPaths = ["a"]) => ({ id, dependsOn, ownedPaths });
  assert.match(checkNodes([node("x"), node("x")]).errors.join(), /중복/);
  assert.match(checkNodes([node("x", ["y"])]).errors.join(), /없는 항목/);
  assert.match(checkNodes([node("x", ["y"]), node("y", ["x"])]).errors.join(), /순환/);
  assert.match(checkNodes([node("x", [], ["b"])], { within: ["a"] }).errors.join(), /밖의 경로/);
});

test("승인하기 전에는 아무 에이전트도 실행하지 않는다", async () => {
  const { engine, launched } = setup();
  const project = engine.propose(
    { title: "게임", goal: "g", contracts: "c", acceptance: ["a"], departments: [department("code")] },
    DIRECTOR,
  );
  engine.pump();
  await tick();
  assert.equal(launched.length, 0);
  assert.equal(engine.takeUnpostedPlan(DIRECTOR.id), project);
  assert.equal(engine.takeUnpostedPlan(DIRECTOR.id), null);
  engine.discard(project.id);
  assert.throws(() => engine.approve(project.id), /승인을 기다리는/);
});

test("총괄, 팀장, 작업자 순서로 병렬 실행하고 결과를 통합 요청으로 올린다", async () => {
  const s = setup();
  const project = await s.start([department("model"), department("code"), department("scene", { dependsOn: ["model", "code"] })]);
  assert.deepEqual(s.titles(), ["model 팀장", "code 팀장"]);
  assert.ok(s.launched.every((request) => request.parentAgentId === DIRECTOR.id));

  const [model, code] = s.launched;
  await s.submit(code.agentId, [taskInput("t1"), taskInput("t2"), taskInput("t3", { dependsOn: ["t1"] })]);
  assert.deepEqual(s.titles().slice(2), ["t1", "t2"]);
  assert.equal(s.launched[2].parentAgentId, code.agentId);
  assert.equal(s.engine.roleOf(s.launched[2].agentId), "worker");

  await s.finish(s.launched[2].agentId);
  assert.equal(s.titles().at(-1), "t3");
  await s.finish(s.launched[3].agentId);
  assert.equal(s.sent.length, 0);
  await s.finish(s.launched[4].agentId);
  assert.equal(s.sent.at(-1).agentId, code.agentId);

  await s.finish(code.agentId);
  await s.finish(model.agentId);
  assert.equal(s.titles().at(-1), "scene 팀장");
  await s.finish(s.launched.at(-1).agentId);
  assert.equal(project.status, "integrating");
  assert.equal(s.sent.at(-1).agentId, DIRECTOR.id);

  s.engine.closeFor(DIRECTOR.id, "done", "완료");
  assert.equal(project.status, "done");
});

test("경로가 겹치거나 GPU를 함께 쓰는 작업은 동시에 실행하지 않는다", async () => {
  const s = setup({ settings: { maxConcurrent: 10 } });
  await s.start([department("code")]);
  await s.submit(s.launched[0].agentId, [
    taskInput("whole", { ownedPaths: ["game/code"] }),
    taskInput("part"),
    taskInput("other"),
  ]);
  assert.deepEqual(s.titles().slice(1), ["whole"]);
  await s.finish(s.launched[1].agentId);
  assert.deepEqual(s.titles().slice(2), ["part", "other"]);

  const g = setup({ settings: { maxConcurrent: 10 } });
  await g.start([department("code")]);
  await g.submit(g.launched[0].agentId, [
    taskInput("render", { requiresGpu: true }),
    taskInput("bake", { requiresGpu: true }),
    taskInput("logic"),
  ]);
  assert.deepEqual(g.titles().slice(1), ["render", "logic"]);
});

test("동시 실행 수를 넘기지 않는다", async () => {
  const s = setup({ settings: { maxConcurrent: 2 } });
  await s.start([department("a"), department("b"), department("c")]);
  assert.equal(s.launched.length, 2);
  await s.finish(s.launched[0].agentId);
  assert.equal(s.launched.length, 3);
});

test("실패하면 다른 모델로 다시 시도하고, 계속 실패하면 뒤따르는 분야를 보류한다", async () => {
  const s = setup();
  const project = await s.start([department("a"), department("b", { dependsOn: ["a"] })]);
  s.engine.turnEnded(s.launched[0].agentId, { kind: "failed", message: "한도 초과" });
  await tick();
  assert.equal(s.launched[1].choice.model, "b");
  assert.deepEqual(project.departments[0].run.failures, [{ model: "p/a", error: "한도 초과" }]);
  s.engine.turnEnded(s.launched[1].agentId, { kind: "failed", message: "한도 초과" });
  await tick();
  assert.deepEqual(project.departments.map((d) => d.status), ["failed", "blocked"]);
  assert.equal(project.status, "integrating");

  s.engine.requestFix(DIRECTOR.id, "a", "다시");
  await tick();
  assert.deepEqual(project.departments.map((d) => d.status), ["planning", "pending"]);
  assert.match(s.launched.at(-1).prompt, /다시/);
});

test("에이전트를 만들지 못한 경우와 남은 모델이 없는 경우를 처리한다", async () => {
  const s = setup({ failLaunch: ({ choice }) => (choice.model === "a" ? "생성 실패" : null) });
  await s.start([department("a")]);
  await tick();
  assert.equal(s.launched[0].choice.model, "b");

  const none = setup({ models: [] });
  const project = await none.start([department("a")]);
  await tick();
  assert.equal(project.departments[0].status, "failed");
});

test("보고 없이 끝나면 한 번만 재촉하고, 배경 작업이 남아 있으면 기다린다", async () => {
  const s = setup();
  await s.start([department("a")]);
  const lead = s.launched[0].agentId;
  s.engine.turnEnded(lead, { ...completed, backgroundWork: true });
  assert.equal(s.sent.length, 0);
  s.engine.turnEnded(lead, completed);
  assert.equal(s.sent.length, 1);
  s.engine.turnEnded(lead, completed);
  await tick();
  assert.equal(s.sent.length, 1);
  assert.equal(s.launched.length, 2);
});

test("보고 도구를 쓸 수 없는 모델의 결과는 완료로 보지 않고 다른 모델로 다시 시도한다", async () => {
  const s = setup();
  const project = await s.start([department("code")]);
  await s.submit(s.launched[0].agentId, [taskInput("t1")]);
  s.engine.markToolless(s.launched[1].agentId);
  s.engine.turnEnded(s.launched[1].agentId, completed);
  await tick();
  assert.equal(s.launched[2].title, "t1");
  assert.equal(s.launched[2].choice.model, "b");
  assert.equal(project.departments[0].tasks[0].status, "running");
});

test("작업 제출 횟수를 제한하고 끝나지 않은 작업이 있으면 보고를 거부한다", async () => {
  const s = setup({ settings: { maxRounds: 1 } });
  await s.start([department("code")]);
  const lead = s.launched[0].agentId;
  s.engine.submitTasks(lead, [taskInput("t1")]);
  s.engine.submitTasks(lead, [taskInput("t2")]);
  assert.throws(() => s.engine.report(lead, report()), /끝나지 않은/);
  s.engine.turnEnded(lead, completed);
  await tick();
  for (const request of s.launched.slice(1)) await s.finish(request.agentId);
  assert.throws(() => s.engine.submitTasks(lead, [taskInput("t3")]), /횟수/);
});

test("끝난 분야에 보완을 요청하면 같은 팀장에게 전달하고 다시 통합한다", async () => {
  const s = setup();
  const project = await s.start([department("a")]);
  const lead = s.launched[0].agentId;
  await s.finish(lead);
  s.engine.requestFix(DIRECTOR.id, "a", "크기 수정");
  assert.equal(s.sent.at(-1).agentId, lead);
  assert.match(s.sent.at(-1).text, /크기 수정/);
  await s.finish(lead);
  assert.equal(project.status, "integrating");
});

test("중지하면 실행 중인 에이전트만 멈추고 더 시작하지 않는다", async () => {
  const s = setup();
  const project = await s.start([department("a"), department("b", { dependsOn: ["a"] })]);
  s.engine.cancel(project.id);
  assert.deepEqual(s.stopped, [s.launched[0].agentId]);
  assert.deepEqual(s.engine.view(project).departments.map((d) => d.status), ["cancelled", "cancelled"]);
  s.engine.turnEnded(s.launched[0].agentId, completed);
  await tick();
  assert.equal(s.launched.length, 1);
});

test("저장한 프로젝트를 불러와 이어서 진행한다", async () => {
  const dir = fs.mkdtempSync(path.join(buildDir, "store-"));
  const s = setup();
  const project = await s.start([department("a")]);
  const store = new ProjectStore(dir);
  store.save(project);
  await store.flush();
  const restored = setup();
  restored.engine.restore(await new ProjectStore(dir).loadAll());
  await restored.finish(s.launched[0].agentId);
  assert.equal(restored.engine.get(project.id).status, "integrating");
});

test("다른 프로그램이 읽는 중이라 저장이 막히면 잠시 뒤 다시 저장한다", { skip: process.platform !== "win32" }, async () => {
  const dir = path.join(buildDir, "locked");
  const store = new ProjectStore(dir);
  await store.loadAll();
  store.save({ id: "x", status: "running" });
  await store.flush();
  const target = path.join(dir, "x.json");
  const reader = fs.openSync(target, "r");
  setTimeout(() => fs.closeSync(reader), 60);
  store.save({ id: "x", status: "done" });
  await store.flush();
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).status, "done");
});

test("준비된 모델 중 제외되지 않은 첫 순위를 고르고, 순위표가 없으면 빈 목록으로 동작한다", async () => {
  const candidates = [
    { provider: "off", model: "x" },
    { provider: "p", model: "missing" },
    { provider: "p", model: "a" },
    { provider: "p", model: "b" },
  ];
  const providers = [
    { provider: "off", ready: false, models: null },
    { provider: "p", ready: true, models: new Set(["a", "b"]) },
  ];
  assert.equal(chooseModel(candidates, [], providers).model, "a");
  assert.equal(chooseModel(candidates, ["p/a"], providers).model, "b");
  assert.equal(chooseModel(candidates, ["p/a", "p/b"], providers), null);

  const catalog = new CategoryCatalog(path.join(os.tmpdir(), "no-such-paseo-home"));
  await catalog.refresh();
  assert.equal(catalog.isEmpty, true);
});

test("작업을 직접 적은 분야는 팀장 없이 실행하고, 보완할 때는 팀장을 둔다", async () => {
  const s = setup();
  const project = await s.start([
    department("code", { tasks: [taskInput("t1"), taskInput("t2")] }),
    department("scene", { dependsOn: ["code"], tasks: [taskInput("t3", { ownedPaths: ["game/scene"] })] }),
  ]);
  assert.deepEqual(s.titles(), ["t1", "t2"]);
  assert.equal(s.launched[0].parentAgentId, DIRECTOR.id);
  await s.finish(s.launched[0].agentId);
  await s.finish(s.launched[1].agentId);
  assert.equal(s.titles().at(-1), "t3");
  assert.equal(project.departments[0].status, "done");
  await s.finish(s.launched[2].agentId, "failed");
  assert.equal(project.departments[1].status, "failed");
  assert.equal(project.status, "integrating");
  s.engine.requestFix(DIRECTOR.id, "code", "고치기");
  await tick();
  assert.equal(s.titles().at(-1), "code 팀장");
  assert.match(s.launched.at(-1).prompt, /고치기/);

  assert.throws(
    () => s.engine.propose({ title: "x", goal: "x", contracts: "x", acceptance: ["x"], departments: [department("code", { tasks: [taskInput("t", { ownedPaths: ["other"] })] })] }, { ...DIRECTOR, id: "d2" }),
    /밖의 경로/,
  );
});

const verdict = (...passed) => ({
  notes: "",
  results: passed.map((ok, index) => ({ criterion: index + 1, passed: ok, evidence: "눌러 봄" })),
});

test("마무리하기 전에 독립 검수하고, 불합격이면 돌려보내고, 합격이면 끝낸다", async () => {
  const s = setup({ settings: { maxReviews: 2 } });
  const project = await s.start([department("a")]);
  await s.finish(s.launched[0].agentId);
  s.engine.closeFor(DIRECTOR.id, "done", "다 됨");
  await tick();
  assert.equal(project.status, "verifying");
  const first = s.launched.at(-1);
  assert.equal(first.role, "reviewer");
  assert.equal(s.engine.roleOf(first.agentId), "reviewer");
  assert.throws(() => s.engine.judge(first.agentId, verdict(true)), /빠짐없이/);
  assert.throws(() => s.engine.report(first.agentId, report()), /보고를 받을 수 없/);
  s.engine.judge(first.agentId, verdict(true, false));
  s.engine.turnEnded(first.agentId, completed);
  assert.equal(project.status, "integrating");
  assert.match(s.sent.at(-1).text, /불합격/);

  s.engine.closeFor(DIRECTOR.id, "done", "고침");
  await tick();
  const second = s.launched.at(-1);
  assert.notEqual(second.agentId, first.agentId);
  s.engine.judge(second.agentId, verdict(true, true));
  s.engine.turnEnded(second.agentId, completed);
  assert.equal(project.status, "done");
  assert.match(s.sent.at(-1).text, /통과/);
  assert.deepEqual(s.engine.view(project).acceptance.map((item) => item.passed), [true, true]);
});

test("검수 횟수를 다 쓰거나 검수자를 실행하지 못하면 그 사실을 남기고 끝낸다", async () => {
  const s = setup({ settings: { maxReviews: 1 } });
  const project = await s.start([department("a")]);
  await s.finish(s.launched[0].agentId);
  s.engine.closeFor(DIRECTOR.id, "done", "다 됨");
  await tick();
  s.engine.judge(s.launched.at(-1).agentId, verdict(false, true));
  s.engine.turnEnded(s.launched.at(-1).agentId, completed);
  s.engine.closeFor(DIRECTOR.id, "done", "고침");
  assert.equal(project.status, "done");
  assert.match(project.review.note, /다시 검수하지 않았/);

  const broken = setup({ settings: { maxReviews: 1 }, failLaunch: ({ role }) => (role === "reviewer" ? "실패" : null) });
  const other = await broken.start([department("a")]);
  await broken.finish(broken.launched[0].agentId);
  broken.engine.closeFor(DIRECTOR.id, "done", "다 됨");
  await tick();
  await tick();
  assert.equal(other.status, "done");
  assert.match(other.review.note, /검수를 하지 못했습니다/);
  assert.match(broken.sent.at(-1).text, /하지 못했습니다/);
});

test("검수 중에 중지하면 검수자를 멈춘다", async () => {
  const s = setup({ settings: { maxReviews: 1 } });
  const project = await s.start([department("a")]);
  await s.finish(s.launched[0].agentId);
  s.engine.closeFor(DIRECTOR.id, "done", "다 됨");
  await tick();
  s.engine.cancel(project.id);
  assert.deepEqual(s.stopped, [s.launched.at(-1).agentId]);
});

test("자리가 없으면 실패로 세지 않고 기다렸다가 시작한다", async () => {
  let busy = true;
  const s = setup({ settings: { maxAttempts: 1 }, wait: ({ taskSummary }) => (busy && taskSummary === "render" ? "GPU 사용 중" : null) });
  const project = await s.start([
    department("code", { tasks: [taskInput("render", { requiresGpu: true }), taskInput("logic")] }),
  ]);
  await tick();
  const [render] = project.departments[0].tasks;
  assert.deepEqual(s.titles(), ["logic"]);
  assert.equal(render.status, "pending");
  assert.equal(render.run.attempts, 0);
  assert.equal(s.engine.view(project).departments[0].tasks[0].note, "GPU 사용 중");
  s.engine.pump();
  await tick();
  assert.deepEqual(s.titles(), ["logic"]);

  const cancelled = setup({ wait: () => "GPU 사용 중" });
  const stopped = await cancelled.start([department("code", { tasks: [taskInput("render")] })]);
  await tick();
  cancelled.engine.cancel(stopped.id);
  assert.equal(cancelled.engine.view(stopped).departments[0].tasks[0].note, null);

  busy = false;
  render.run.waiting.until = 0;
  s.engine.pump();
  await tick();
  assert.deepEqual(s.titles(), ["logic", "render"]);
  assert.equal(render.run.waiting, null);
  assert.doesNotMatch(s.launched[1].prompt, /GPU 사용 중/);
});

test("모델을 고르는 사이에 중지하면 예약한 자리를 돌려준다", async () => {
  const s = setup();
  const project = s.engine.propose({ title: "게임", goal: "g", contracts: "c", acceptance: ["a"], departments: [department("a")] }, DIRECTOR);
  s.engine.approve(project.id);
  s.engine.cancel(project.id);
  await tick();
  assert.equal(s.launched.length, 0);
  assert.equal(s.released.length, 1);
});

test("오케스트레이터의 배정을 그대로 쓰고, 없거나 꺼져 있으면 순위표로 고른다", async (t) => {
  const home = fs.mkdtempSync(path.join(buildDir, "home-"));
  const received = [];
  let reply;
  const server = net.createServer((socket) =>
    socket.on("data", (data) => {
      received.push(JSON.parse(data));
      socket.end(JSON.stringify(reply) + "\n");
    }),
  );
  const created = [];
  const fail = { create: false };
  const gateway = new PaseoGateway(new CategoryCatalog(home), new WorkspaceGuard(path.join(home, "data")), new OrchestraLink(routeLinkPath(home)));
  gateway.connect({
    providers: { snapshot: async () => ({ entries: [{ provider: "p", status: "ready", models: [] }] }) },
    agents: {
      create: async (request) => {
        if (fail.create) throw new Error("실패");
        created.push(request);
      },
    },
  });
  const request = {
    callerAgentId: "director", category: "blender-3d", taskSummary: "차", excluded: ["x/y"], failures: [{ model: "x/y", error: "usage limit".padEnd(9000, ".") }],
    director: { provider: "p", model: "base" }, independent: false,
  };
  assert.deepEqual(await gateway.pickModel(request), { choice: request.director });

  await new Promise((resolve) => server.listen(routeLinkPath(home), resolve));
  t.after(() => server.close());
  reply = { status: "busy", message: "GPU 사용 중" };
  assert.deepEqual(await gateway.pickModel(request), { wait: "GPU 사용 중" });
  assert.deepEqual(received[0], {
    type: "route", callerAgentId: "director", category: "blender-3d", taskSummary: "차",
    excludeCandidates: ["x/y"], failures: [{ model: "x/y", error: "usage limit".padEnd(500, ".") }], authorModels: ["p/base"],
  });
  reply = { status: "inactive", message: "꺼짐" };
  assert.deepEqual(await gateway.pickModel(request), { choice: request.director });
  // 잠깐의 오류는 기다리고, 계속되면 순위표로 진행합니다.
  reply = { status: "unready", message: "준비 중" };
  assert.deepEqual(await gateway.pickModel(request), { wait: "준비 중" });
  reply = "깨진 응답";
  assert.match((await gateway.pickModel(request)).wait, /응답을 기다/);
  assert.deepEqual(await gateway.pickModel(request), { choice: request.director });

  const labels = { "orchestra.role": "worker", "orchestra.depth": "1", "orchestra.route": "rt_1", "orchestra.category": "blender-3d" };
  reply = { status: "ok", routeId: "rt_1", choice: { provider: "q", model: "m" }, labels, rules: ["- 전용 도구: blender"] };
  const assignment = await gateway.pickModel(request);
  const launch = (role) =>
    gateway.launch({ agentId: role, parentAgentId: "director", role, title: "t", prompt: "지시", cwd: home, category: "blender-3d", requiresGpu: true, assignment });
  await launch("worker");
  assert.equal(created[0].config.provider, "q/m");
  assert.match(created[0].prompt, /^지시[\s\S]*전용 도구: blender/);
  assert.equal(created[0].labels["orchestra.route"], "rt_1");
  assert.equal(created[0].labels["orchestra.gpu"], "true");
  await launch("lead");
  assert.equal(created[1].labels["orchestra.role"], "lead");
  assert.equal(created[1].labels["orchestra.route"], "rt_1");
  assert.equal(created[1].prompt, "지시");

  fail.create = true;
  await assert.rejects(launch("worker"), /실패/);
  while (received.at(-1).type !== "release") await tick();
  assert.deepEqual(received.at(-1), { type: "release", routeId: "rt_1", error: "실패" });
});

test("검수자는 다른 회사의 모델을 먼저 고른다", () => {
  const ranked = [
    { provider: "claude", model: "claude-a" },
    { provider: "antigravity", model: "claude-b" },
    { provider: "antigravity", model: "gemini-c" },
  ];
  assert.deepEqual(
    preferOtherVendor(ranked, { provider: "claude", model: "claude-z" }).map((choice) => choice.model),
    ["gemini-c", "claude-a", "claude-b"],
  );
});

function workspace() {
  const root = fs.mkdtempSync(path.join(buildDir, "work-"));
  const write = (file, body) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), body);
  };
  const read = (file) => (fs.existsSync(path.join(root, file)) ? fs.readFileSync(path.join(root, file), "utf8") : null);
  return { root, write, read, guard: new WorkspaceGuard(fs.mkdtempSync(path.join(buildDir, "data-"))) };
}

test("복구 지점은 사용자의 저장소와 줄바꿈을 건드리지 않고, 되돌린 것도 다시 되돌릴 수 있다", async () => {
  const { root, write, read, guard } = workspace();
  execFileSync("git", ["init", "-q"], { cwd: root });
  write(".gitattributes", "* text=auto eol=lf\n");
  write("game/a b.txt", "하나\r\n");
  write("other.txt", "밖");
  const status = () => execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
  const before = status();
  await guard.checkpoint("p", root, "시작 전", ["game"]);
  assert.equal(status(), before);

  write("game/a b.txt", "둘");
  write("game/new.txt", "새 파일");
  await guard.checkpoint("p", root, "작업 완료", ["game"]);
  const [latest, first] = await guard.list("p", root);
  assert.deepEqual([latest.label, first.label], ["작업 완료", "시작 전"]);

  write("other.txt", "밖에서 바뀜");
  await guard.restore("p", root, first.id, ["game"]);
  assert.equal(read("game/a b.txt"), "하나\r\n");
  assert.equal(read("game/new.txt"), null);
  assert.equal(read("other.txt"), "밖에서 바뀜");
  await assert.rejects(guard.restore("p", root, latest.id, ["."]), /한 번도 저장하지 않은/);
  assert.equal(read("other.txt"), "밖에서 바뀜");
  await guard.restore("p", root, latest.id, ["game"]);
  assert.equal(read("game/a b.txt"), "둘");
  assert.equal(read("game/new.txt"), "새 파일");
  await assert.rejects(guard.restore("p", root, latest.id, ["none"]), /한 번도 저장하지 않은/);
});

test("워크트리의 .git 파일, 하위 저장소, 파일과 폴더의 뒤바뀜, 대소문자만 바꾼 이름도 저장하고 되돌린다", async () => {
  const { root, write, read, guard } = workspace();
  const names = () => fs.readdirSync(root).sort();
  write(".git", "gitdir: C:/elsewhere\n");
  write("sub/.git", "gitdir: C:/elsewhere\n");
  write("sub/a.txt", "하위");
  write("swap", "파일");
  write("Name.txt", "처음");
  await guard.checkpoint("p", root, "시작 전", ["."]);
  const [first] = await guard.list("p", root);

  fs.rmSync(path.join(root, "swap"));
  write("swap/inner.txt", "폴더");
  fs.renameSync(path.join(root, "Name.txt"), path.join(root, "name.txt"));
  write("name.txt", "바뀜");
  await guard.restore("p", root, first.id, ["."]);
  assert.deepEqual(names(), [".git", "Name.txt", "sub", "swap"]);
  assert.equal(read("swap"), "파일");
  assert.equal(read("Name.txt"), "처음");
  assert.equal(read("sub/a.txt"), "하위");
  assert.match(read(".git"), /elsewhere/);

  const [, changed] = await guard.list("p", root);
  assert.match(changed.label, /되돌리기 직전/);
  await guard.restore("p", root, changed.id, ["."]);
  assert.deepEqual(names(), [".git", "name.txt", "sub", "swap"]);
  assert.equal(read("swap/inner.txt"), "폴더");
  assert.equal(read("name.txt"), "바뀜");
});

test("되돌리기는 대소문자가 다른 경로를 처리하고, 저장하지 않은 큰 파일과 경로는 건드리지 않는다", async () => {
  const { root, write, read, guard } = workspace();
  write("Game/Code/A.txt", "처음");
  write("game/b/user.txt", "사용자");
  await guard.checkpoint("p", root, "작업 완료: A\n둘째 줄", ["game/code"]);
  await guard.checkpoint("p", root, "작업 완료: B", ["game/b"]);
  const [, onlyA] = await guard.list("p", root);
  assert.equal(onlyA.label, "작업 완료: A 둘째 줄");
  await assert.rejects(guard.restore("p", root, onlyA.id, ["game/b"]), /한 번도 저장하지 않은/);
  assert.equal(read("game/b/user.txt"), "사용자");

  if (process.platform === "win32") {
    write("Game/Code/A.txt", "바뀜");
    await guard.restore("p", root, onlyA.id, ["game/code"]);
    assert.equal(read("Game/Code/A.txt"), "처음");
  }

  const large = path.join(root, "Game/Code/A.txt/big.bin");
  fs.rmSync(path.join(root, "Game/Code/A.txt"));
  write("Game/Code/A.txt/big.bin", "");
  fs.truncateSync(large, 51 * 1024 * 1024);
  await assert.rejects(guard.restore("p", root, onlyA.id, ["Game/Code"]), /덮어쓰지 않았/);
  assert.equal(fs.statSync(large).size, 51 * 1024 * 1024);

  if (process.platform === "win32") {
    fs.rmSync(path.join(root, "Game/Code/A.txt"), { recursive: true });
    write("Game/Code/a.txt", "");
    fs.truncateSync(path.join(root, "Game/Code/a.txt"), 51 * 1024 * 1024);
    await assert.rejects(guard.restore("p", root, onlyA.id, ["game/code"]), /덮어쓰지 않았/);
    assert.equal(fs.statSync(path.join(root, "Game/Code/a.txt")).size, 51 * 1024 * 1024);
  }
});

test("되돌리는 동안에는 마무리와 보완 요청을 받지 않는다", async () => {
  const { root, write, read, guard } = workspace();
  write("game/code/t1", "처음");
  const s = setup();
  const project = s.engine.propose(
    { title: "게임", goal: "g", contracts: "c", acceptance: ["a"], departments: [department("code", { tasks: [taskInput("t1")] })] },
    { ...DIRECTOR, cwd: root },
  );
  await guard.checkpoint(project.id, root, "시작 전", ["game/code"]);
  s.engine.approve(project.id);
  await tick();
  await s.finish(s.launched[0].agentId);
  write("game/code/t1", "바뀜");
  const { director } = createTools(s.engine, new CategoryCatalog(root), guard, () => true);
  const call = (name, input) => director.find((tool) => tool.name === name).execute(input, { agent: { id: DIRECTOR.id } });
  const [first] = await guard.list(project.id, root);
  const finish = { outcome: "done", summary: "끝" };
  const restoring = call("studio_restore", { checkpoint: first.id, paths: ["game/code"] });
  while (!(await guard.list(project.id, root)).some(({ label }) => label.startsWith("되돌리기 직전"))) {}
  const [closed, fixed] = await Promise.all([
    call("studio_close", finish),
    call("studio_request_fix", { departmentId: "code", instructions: "x" }),
  ]);
  assert.match(closed.text, /처리하고 있습니다/);
  assert.match(fixed.text, /처리하고 있습니다/);
  assert.equal((await restoring).isError, undefined);
  assert.equal(read("game/code/t1"), "처음");
  assert.equal((await call("studio_close", finish)).isError, undefined);
  assert.equal(project.status, "done");
});

test("선행 분야가 실패하면 미리 적어 둔 작업도 시작하지 않는다", async () => {
  const s = setup();
  const project = await s.start([
    department("a", { tasks: [taskInput("t1", { ownedPaths: ["game/a"] })] }),
    department("b", { dependsOn: ["a"], tasks: [taskInput("t2", { ownedPaths: ["game/b"] })] }),
    department("c", { tasks: [taskInput("t3", { ownedPaths: ["game/c"] })] }),
  ]);
  const byTitle = (title) => s.launched.find((launched) => launched.title === title);
  await s.finish(byTitle("t1").agentId, "failed");
  await tick();
  assert.equal(project.departments[1].status, "blocked");
  assert.equal(byTitle("t2"), undefined);
  await s.finish(byTitle("t3").agentId);
  assert.equal(project.status, "integrating");
});

test("새 항목이 없는 이전 프로젝트 파일도 읽고, 합격 기준이 없으면 검수하지 않는다", async () => {
  const s = setup({ settings: { maxReviews: 2 } });
  const project = await s.start([department("a")]);
  await s.finish(s.launched[0].agentId);
  const { acceptance: _acceptance, review: _review, ...old } = JSON.parse(JSON.stringify(project));
  const next = setup({ settings: { maxReviews: 2 } });
  next.engine.restore([old]);
  assert.equal(next.engine.roleOf("none"), null);
  assert.deepEqual(next.engine.view(next.engine.get(project.id)).acceptance, []);
  assert.equal(next.engine.closeFor(DIRECTOR.id, "done", "끝").status, "done");
});

test("중지한 뒤에 온 보고는 확인하지 않고 거절한다", async () => {
  const s = setup();
  const project = await s.start([department("code", { tasks: [taskInput("t1")] })]);
  s.engine.cancel(project.id);
  assert.throws(() => s.engine.reportScope(s.launched[0].agentId), /보고를 받을 수 없/);
});

test("담당 경로 밖을 바꾼 작업자에게 한 번 돌려놓을 기회를 주고, 남으면 기록한다", async () => {
  const { root, write, guard } = workspace();
  write("game/code/t1", "");
  write("shared.txt", "원본");
  const s = setup();
  const project = s.engine.propose(
    { title: "게임", goal: "g", contracts: "c", acceptance: ["a"], departments: [department("code", { tasks: [taskInput("t1"), taskInput("t2")] })] },
    { ...DIRECTOR, cwd: root },
  );
  s.engine.approve(project.id);
  await tick();
  const [first] = s.launched;
  await guard.begin(first.agentId, root);
  const catalog = new CategoryCatalog(root);
  const { worker } = createTools(s.engine, catalog, guard, () => true);
  const send = () => worker[0].execute({ status: "done", summary: "s", files: ["game/code/t1"], verification: "v" }, { agent: { id: first.agentId } });

  write("game/code/t2/x", "동시에 실행된 다른 작업");
  write("shared.txt", "바뀜!");
  const warning = await send();
  assert.equal(warning.isError, true);
  assert.match(warning.text, /shared\.txt/);
  assert.doesNotMatch(warning.text, /t2/);
  assert.equal((await send()).isError, undefined);
  assert.match(project.departments[0].tasks[0].report.issues.join(), /shared\.txt/);
  assert.match((await guard.list(project.id, root))[0].label, /t1/);
});

test("플러그인은 총괄에게만 계획 도구를 붙이고 팀장의 직접 생성을 막는다", async (t) => {
  const home = fs.mkdtempSync(path.join(buildDir, "home-"));
  const lead = { ...department("a"), status: "planning", tasks: [], rounds: 0, fixes: 0, fixRequest: null, needsWake: false, report: null };
  lead.run = { agentId: "lead-1", active: true, model: "p/a", attempts: 1, excludedModels: [], nudged: false, lastError: null, startedAt: Date.now() };
  const dir = path.join(home, "plugin-data", "paseo-studio", "projects");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "st-1.json"),
    JSON.stringify({ id: "st-1", title: "t", goal: "g", contracts: "c", cwd: home, directorId: "director", directorModel: DIRECTOR.model, acceptance: ["a"], review: { rounds: 0, verdict: null, note: null, run: { agentId: null, active: false } }, status: "running", createdAt: 1, closingSummary: null, departments: [lead] }),
  );

  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  const entry = path.join(outDir, "index.server.js");
  delete load.cache[entry];
  const plugin = load(entry).default;
  process.env.PASEO_HOME = previous ?? "";
  if (previous === undefined) delete process.env.PASEO_HOME;
  assert.equal(typeof contribute, "function");

  const hooks = {};
  const handlers = {};
  let enabledWorkspaceIds = [];
  const cleanup = plugin({
    registerSettings: (definition) => ({
      read: async () => ({ status: "ready", revision: "1", values: definition.schema.parse({ enabledWorkspaceIds }) }),
      subscribe: () => () => {},
    }),
    addHook: (name, handler) => {
      hooks[name] = handler;
      return () => {};
    },
    handle: (contract, handler) => {
      handlers[contract.name] = handler;
    },
  });
  t.after(cleanup);

  const open = (request) =>
    hooks["agent.open.before"](
      {
        request: {
          agentId: "new",
          workspaceId: "ws-1",
          purpose: "interactive",
          reason: "create",
          labels: {},
          background: false,
          tools: [],
          capabilities: { tools: true, appendSystemPrompt: true, mcpServers: true, disabledTools: [] },
          ...request,
        },
      },
      { paseo: {} },
    );
  const names = (result) => result?.tools.map((tool) => tool.name);
  assert.equal(await open({}), undefined);

  const agent = { status: "running" };
  let reloads = 0;
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent }), reload: async () => void (reloads += 1) }) },
  };
  enabledWorkspaceIds = ["ws-1"];
  assert.deepEqual(await handlers["studio.refresh-agent"]({ agentId: "new" }, { paseo }), { applied: false });
  agent.status = "idle";
  await hooks["agent.turn.after"]({ agent: { id: "new" }, outcome: { kind: "completed" } }, { paseo });
  await hooks["agent.turn.after"]({ agent: { id: "new" }, outcome: { kind: "completed" } }, { paseo });
  assert.equal(reloads, 1);
  assert.equal(await open({ workspaceId: "ws-2" }), undefined);
  assert.equal(await open({ workspaceId: null }), undefined);
  assert.ok(names(await open({ agentId: "director", workspaceId: "ws-2", reason: "resume" })));
  const [propose] = (await open({})).tools;
  const refused = await propose.execute({}, { agent: { id: "new", workspaceId: "ws-2" }, paseo });
  assert.match(refused.text, /꺼져 있습니다/);
  assert.deepEqual(names(await open({})), ["studio_propose_plan", "studio_status", "studio_request_fix", "studio_restore", "studio_close"]);
  assert.deepEqual(names(await open({ agentId: "lead-1", reason: "resume" })), ["studio_submit_tasks", "studio_report"]);
  assert.equal(await open({ background: true }), undefined);
  assert.equal(await open({ labels: { "paseo.parent-agent-id": "someone" } }), undefined);
  await assert.rejects(open({ labels: { "paseo.parent-agent-id": "lead-1" } }), /직접 만들 수 없습니다/);
});
