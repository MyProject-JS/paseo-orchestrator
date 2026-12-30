import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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
const { chooseModel, CategoryCatalog } = load(path.join(outDir, "server/models.js"));
const { ProjectStore } = load(path.join(outDir, "server/store.js"));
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

function setup({ settings = {}, models = ["p/a", "p/b", "p/c"], failLaunch = () => null } = {}) {
  const launched = [];
  const sent = [];
  const stopped = [];
  const engine = new StudioEngine({
    settings: () => ({ enabledWorkspaceIds: [], maxConcurrent: 4, maxAttempts: 2, maxRounds: 2, leadCategory: "", ...settings }),
    describeCategories: () => "",
    onChange: () => {},
    gateway: {
      async pickModel(_category, excluded) {
        const key = models.find((model) => !excluded.includes(model));
        return key ? { provider: key.split("/")[0], model: key.split("/")[1] } : null;
      },
      async launch(request) {
        const error = failLaunch(request);
        if (error) throw new Error(error);
        launched.push(request);
      },
      async send(agentId, text) {
        sent.push({ agentId, text });
      },
      async stop(agentId) {
        stopped.push(agentId);
      },
    },
  });
  const start = async (departments) => {
    const project = engine.propose({ title: "게임", goal: "게임", contracts: "규약", departments }, DIRECTOR);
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
  return { engine, launched, sent, stopped, start, finish, submit, titles };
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
    { title: "게임", goal: "g", contracts: "c", departments: [department("code")] },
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

test("도구를 쓸 수 없는 작업자의 마지막 답변은 확인이 필요한 결과로 받는다", async () => {
  const s = setup();
  const project = await s.start([department("code")]);
  await s.submit(s.launched[0].agentId, [taskInput("t1")]);
  s.engine.markToolless(s.launched[1].agentId);
  s.engine.turnEnded(s.launched[1].agentId, completed);
  const [task] = project.departments[0].tasks;
  assert.equal(task.status, "done");
  assert.equal(task.report.issues.length, 1);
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

test("플러그인은 총괄에게만 계획 도구를 붙이고 팀장의 직접 생성을 막는다", async (t) => {
  const home = fs.mkdtempSync(path.join(buildDir, "home-"));
  const lead = { ...department("a"), status: "planning", tasks: [], rounds: 0, fixes: 0, fixRequest: null, needsWake: false, report: null };
  lead.run = { agentId: "lead-1", active: true, model: "p/a", attempts: 1, excludedModels: [], nudged: false, lastError: null, startedAt: Date.now() };
  const dir = path.join(home, "plugin-data", "paseo-studio", "projects");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "st-1.json"),
    JSON.stringify({ id: "st-1", title: "t", goal: "g", contracts: "c", cwd: home, directorId: "director", directorModel: DIRECTOR.model, status: "running", createdAt: 1, closingSummary: null, departments: [lead] }),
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
  assert.deepEqual(names(await open({})), ["studio_propose_plan", "studio_status", "studio_request_fix", "studio_close"]);
  assert.deepEqual(names(await open({ agentId: "lead-1", reason: "resume" })), ["studio_submit_tasks", "studio_report"]);
  assert.equal(await open({ background: true }), undefined);
  assert.equal(await open({ labels: { "paseo.parent-agent-id": "someone" } }), undefined);
  await assert.rejects(open({ labels: { "paseo.parent-agent-id": "lead-1" } }), /직접 만들 수 없습니다/);
});
