import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import Module from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// 실제 SDK를 로드하도록 테스트 빌드를 프로젝트 node_modules 아래에 둡니다.
const tmpDir = fs.mkdtempSync(path.join(rootDir, "node_modules", ".paseo-orch-test-"));
process.once("exit", () => fs.rmSync(tmpDir, { recursive: true, force: true }));
// 실행 중인 플러그인의 배정 연결과 주소가 겹치지 않게 합니다.
process.env.PASEO_HOME = tmpDir;
const outDir = path.join(tmpDir, "out");
const tsconfigPath = path.join(tmpDir, "tsconfig.json");
fs.writeFileSync(
  tsconfigPath,
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      strict: true,
      types: ["node"],
      skipLibCheck: true,
      esModuleInterop: true,
      outDir,
    },
    files: [path.join(rootDir, "index.server.ts")],
  }),
  "utf8",
);

const tscJs = path.join(rootDir, "node_modules", "typescript", "bin", "tsc");
execFileSync(process.execPath, [tscJs, "-p", tsconfigPath], { stdio: "inherit" });

const requireCjs = Module.createRequire(import.meta.url);
const contribute = requireCjs(path.join(outDir, "index.server.js")).default;
const {
  DEFAULT_CATEGORIES,
  catalogRpc,
  orchestratorSettingsSchema,
  rankCandidates,
  formatQuotaSummary,
  getActiveQuota,
  getShortModelName,
  getUnattendedModeId,
  groupCategories,
  inferQuotaPool,
  isOrchestratorActiveForWorkspace,
  migrateOrchestratorSettings,
  resolveUnattendedModeId,
} = requireCjs(
  path.join(outDir, "shared", "orchestrator.js"),
);
const {
  inferCategoryArchetype,
  getAutoFallbacks,
  inferVerification,
  isBlockedWorkerModel,
  recommendCategoryRankings,
} = requireCjs(path.join(outDir, "shared", "auto-rank.js"));
const { matchCategory, resolveCandidateForCategory } = requireCjs(
  path.join(outDir, "server", "resolve.js"),
);
const { planRouteCategory } = requireCjs(path.join(outDir, "server", "auto-category.js"));
const { loadToolServerRegistry, selectToolServers } = requireCjs(
  path.join(outDir, "server", "tool-servers.js"),
);
const { routeLinkPath } = requireCjs(path.join(outDir, "server", "route-link.js"));
const { WorkerHealthTracker } = requireCjs(path.join(outDir, "server", "telemetry.js"));
const { judgeWorkerTurn } = requireCjs(path.join(outDir, "server", "worker-report.js"));

const baseSettings = () => ({
  enabled: true,
  autoFallbacks: true,
  delegationMode: "active",
  autoCircuitBreaker: true,
  applyToAllWorkspaces: false,
  enabledWorkspaceIds: ["wks_test"],
  minSessionRemainingPct: 10,
  minWeeklyRemainingPct: 10,
  categories: DEFAULT_CATEGORIES,
});

// 2026-12-27 Paseo 모델 목록(list_models)에서 옮긴 모델별 사고 수준
const CATALOG = {
  antigravity: {
    "gemini-4-carbon": ["low", "medium", "high"],
    "gemini-4-neon": ["low", "medium", "high", "xhigh"],
    "gemini-helium": ["low", "medium", "high", "xhigh"],
    "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"],
    "claude-opus-5-5": ["low", "medium", "high"],
    "claude-sonnet-5-5": ["low", "medium", "high"],
  },
  claude: {
    "claude-fable-5-2": ["low", "medium", "high", "xhigh", "max"],
    "claude-opus-5-6": ["low", "medium", "high", "xhigh", "max"],
    "claude-sonnet-5-6": ["low", "medium", "high", "xhigh", "max"],
    "claude-haiku-5-5": ["off", "low", "medium", "high", "xhigh", "max"],
  },
  codex: {
    "gpt-6.3-astra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6.1-terra": ["low", "medium", "high", "xhigh", "max", "ultra"],
    "gpt-6-luna": ["low", "medium", "high", "xhigh", "max"],
  },
};

// SDK 실제 상태값("ready") 기준의 가용 프로바이더 맵
const readyProviders = () => ({
  antigravity: {
    status: "ready",
    enabled: true,
    availableModels: new Set(Object.keys(CATALOG.antigravity)),
  },
  claude: {
    status: "ready",
    enabled: true,
    availableModels: new Set(Object.keys(CATALOG.claude)),
  },
});

const route = (categoryQuery, overrides = {}) =>
  resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery,
    taskSummary: "테스트",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_test",
    ...overrides,
  });

test("1. SDK status 'ready'일 때 1순위를 선택하고 워커 라벨·프리픽스를 생성한다", () => {
  const result = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "search",
    taskSummary: "문서 조사",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_001",
  });
  assert.equal(result.ok, true);
  assert.equal(result.rank, 1);
  assert.equal(result.createAgentArgs.provider, "antigravity/gemini-4-neon");
  assert.equal(result.createAgentArgs.labels["orchestra.role"], "worker");
  assert.equal(result.createAgentArgs.labels["orchestra.gpu"], "false");
  assert.ok(result.briefPrefix.startsWith("[ORCHESTRA_WORKER]"));
  assert.match(result.briefPrefix, /마지막 답변에 작업 결과를 정리해 적으면 부모 에이전트에게 자동으로 전달/);
});

test("2. 프로바이더 status가 'unavailable'이면 건너뛰고 다음 순위를 선택한다", () => {
  const providers = readyProviders();
  providers.antigravity.status = "unavailable";
  const result = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "search",
    taskSummary: "웹 조사",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: providers,
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_002",
  });
  assert.equal(result.ok, true);
  assert.equal(result.rank, 2);
  assert.equal(result.createAgentArgs.provider, "claude/claude-sonnet-5-6");
});

test("3. Gemini 지갑 소진 시 1순위 Neon을 건너뛰고 2순위 Claude로 넘어간다", () => {
  const result = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "검색",
    taskSummary: "웹 리서치",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [
      {
        pool: "gemini",
        label: "Gemini 지갑",
        status: "available",
        sessionRemainingPct: 0,
        sessionResetsAt: "2099-01-01T00:00:00.000Z",
        weeklyRemainingPct: 5,
        weeklyResetsAt: "2099-01-01T00:00:00.000Z",
        fetchedAt: "2026-12-26T00:00:00.000Z",
      },
      {
        pool: "claude",
        label: "Claude 지갑",
        status: "available",
        sessionRemainingPct: 80,
        sessionResetsAt: "2099-01-01T00:00:00.000Z",
        weeklyRemainingPct: 70,
        weeklyResetsAt: "2099-01-01T00:00:00.000Z",
        fetchedAt: "2026-12-26T00:00:00.000Z",
      },
    ],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_003",
  });
  assert.equal(result.ok, true);
  assert.equal(result.rank, 2);
  assert.equal(result.createAgentArgs.provider, "claude/claude-sonnet-5-6");
  assert.equal(result.quotaPool, "claude");
});

test("4. 하위 워커(callerIsWorker=true)는 재위임이 원천 거부된다", () => {
  const result = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "search",
    taskSummary: "재위임 시도",
    workspaceId: "wks_test",
    callerIsWorker: true,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_004",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "worker_blocked");
});

test("5. 호스트 전체 GPU 합산 1건 초과 시 차단되고 목록 조회 실패 시 Fail-Closed로 막는다", () => {
  const busy = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "이미지 편집",
    taskSummary: "스프라이트 생성",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 1,
    routeId: "rt_005a",
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.code, "gpu_busy");

  const listFailed = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "image-edit",
    taskSummary: "스프라이트 생성",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    agentListFailed: true,
    routeId: "rt_005b",
  });
  assert.equal(listFailed.ok, false);
  assert.equal(listFailed.code, "gpu_busy");
});

test("6. 별칭('코딩', '이미지 분석', 'ComfyUI', '이미지 편집')이 정확히 매칭된다", () => {
  const coding = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "코딩",
    taskSummary: "기능 구현",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_006a",
  });
  assert.equal(coding.ok, true);
  assert.equal(coding.category.id, "coding");

  const vision = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "이미지 분석",
    taskSummary: "UI 분석",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_006b",
  });
  assert.equal(vision.ok, true);
  assert.equal(vision.category.id, "image-vision");

  const edit = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "ComfyUI",
    taskSummary: "이미지 생성",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_006c",
  });
  assert.equal(edit.ok, true);
  assert.equal(edit.category.id, "image-generate");
  assert.equal(edit.createAgentArgs.provider, "claude/claude-opus-5-6");
  assert.equal(route("이미지 편집").category.id, "image-edit");
});

test("7. 설명문 오탐을 막고('작업'), 모호한 검색어('이미지')는 목록과 함께 거부한다", () => {
  const notFound = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "작업",
    taskSummary: "오탐 테스트",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_007a",
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, "category_not_found");
  assert.equal(notFound.availableCategories.length, DEFAULT_CATEGORIES.length);

  const ambiguous = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "이미지",
    taskSummary: "모호성 테스트",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_007b",
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, "category_ambiguous");
  assert.equal(ambiguous.availableCategories.length, DEFAULT_CATEGORIES.length);
});

test("8. 지갑 추론, 스냅샷 실패 경고, 워크스페이스 옵트인 격리가 정확하다", () => {
  assert.equal(inferQuotaPool("antigravity", "gemini-4-carbon", "auto"), "gemini");
  assert.equal(inferQuotaPool("antigravity", "claude-opus-5-5", "auto"), "antigravity-3p");
  assert.equal(inferQuotaPool("claude", "claude-opus-5-6", "auto"), "claude");

  const snapWarn = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "search",
    taskSummary: "스냅샷 경고 테스트",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: {},
    providerSnapshotFailed: true,
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_008",
  });
  assert.equal(snapWarn.ok, true);
  assert.ok(snapWarn.warnings.some((w) => w.includes("스냅샷 조회 실패")));

  const s = baseSettings();
  assert.equal(isOrchestratorActiveForWorkspace(s, "wks_test"), true);
  assert.equal(isOrchestratorActiveForWorkspace(s, "wks_other_sanari"), false);
});

test("9. 성공 응답에 structuredContent.nextSteps 필수 후속 안내가 포함된다", () => {
  const result = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "search",
    taskSummary: "nextSteps 확인",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_009",
  });
  assert.equal(result.ok, true);
  assert.ok(Array.isArray(result.nextSteps));
  assert.equal(result.nextSteps.length, 3);
  assert.match(result.nextSteps[0], /title/);
  assert.match(result.nextSteps[0], /initialPrompt/);
  assert.match(result.nextSteps[1], /오류 문구뿐이면 실패/);
  assert.match(result.nextSteps[1], /retryOf에 "rt_009"/);
  // 2026-12-27 Gemini 지갑 소진 때 실제로 돌아온 문구
  assert.match(result.nextSteps[1], /AI credits balance is too low/);
  assert.match(result.nextSteps[1], /failedQuotaPools/);
  assert.match(result.nextSteps[2], /검증:/);
});

test("10. '이미지 검수'와 '그림 분석'이 coding/image-edit 오탐 없이 image-vision으로 매칭된다", () => {
  const review = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "이미지 검수",
    taskSummary: "시각 검수",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_010a",
  });
  assert.equal(review.ok, true);
  assert.equal(review.category.id, "image-vision");

  const analyze = resolveCandidateForCategory({
    settings: baseSettings(),
    categoryQuery: "그림 분석",
    taskSummary: "일러스트 분석",
    workspaceId: "wks_test",
    callerIsWorker: false,
    providerMap: readyProviders(),
    quotaSummaries: [],
    activeCategoryWorkerCount: 0,
    totalActiveGpuWorkerCount: 0,
    routeId: "rt_010b",
  });
  assert.equal(analyze.ok, true);
  assert.equal(analyze.category.id, "image-vision");
});

test("11. id·이름·별칭이 카테고리끼리 겹치지 않고, 모두 자기 카테고리로 연결된다", () => {
  const owner = new Map();
  for (const category of DEFAULT_CATEGORIES) {
    for (const key of [category.id, category.label, ...category.aliases]) {
      const normalized = key.trim().toLowerCase();
      const previous = owner.get(normalized);
      assert.ok(
        previous === undefined || previous === category.id,
        `"${key}"가 ${previous}와 ${category.id}에 함께 있음`,
      );
      owner.set(normalized, category.id);
      const matched = matchCategory(DEFAULT_CATEGORIES, key);
      assert.equal(matched.kind, "exact", `"${key}" 매칭 실패`);
      assert.equal(matched.category.id, category.id);
    }
  }
});

test("12. 모든 카테고리의 1·2순위가 서로 다른 지갑이고, 모델과 사고 수준이 실제 목록에 있다", () => {
  for (const category of DEFAULT_CATEGORIES) {
    assert.ok(category.group, `${category.id}: 분류 없음`);
    assert.ok(category.candidates.length >= 2, `${category.id}: 2순위 없음`);
    assert.ok(category.candidates.slice(0, 3).some((c) => c.provider === "codex"), category.id);
    const pools = category.candidates.map((c) => inferQuotaPool(c.provider, c.model, c.quotaPool));
    assert.equal(new Set(pools).size, pools.length, `${category.id}: 지갑이 겹침 ${pools}`);
    for (const c of category.candidates) {
      const levels = CATALOG[c.provider]?.[c.model];
      assert.ok(levels, `${category.id}: ${c.provider}/${c.model} 없음`);
      assert.ok(levels.includes(c.thinkingOptionId), `${category.id}: ${c.model} ${c.thinkingOptionId}`);
      assert.equal(inferQuotaPool(c.provider, c.model, "auto"), c.quotaPool);
      assert.notEqual(c.model, "claude-opus-5-5", "실행이 계속 실패한 모델");
    }
  }
});

test("13. Git과 파일 정리 지시문에만 안전 문구가 붙는다", () => {
  const git = route("git 올리기");
  assert.equal(git.category.id, "git");
  assert.match(git.briefPrefix, /강제 푸시/);
  assert.match(git.briefPrefix, /\.env/);
  assert.match(git.briefPrefix, /커밋까지만/);
  assert.match(git.briefPrefix, /새로 생긴 파일까지 모두 올리세요/);
  assert.match(git.briefPrefix, /100MB가 넘는 파일은 빼고/);
  assert.match(route("파일 정리").briefPrefix, /지우기와 덮어쓰기는 지시문에 적힌 파일만/);
  const coding = route("코딩").briefPrefix;
  assert.doesNotMatch(coding, /강제 푸시|지우기와 덮어쓰기|올릴 파일/);
  assert.match(coding, /보고는 한국어로/);
});

test("14. GPU 카테고리는 5개이고 서로 다른 GPU 작업도 합쳐서 1건만 허용한다", () => {
  const gpu = DEFAULT_CATEGORIES.filter((c) => c.requiresLocalGpu);
  assert.deepEqual(gpu.map((c) => c.id).sort(), [
    "ai-setup",
    "animation",
    "blender-3d",
    "image-edit",
    "image-generate",
  ]);
  for (const category of gpu) {
    assert.equal(category.maxConcurrent, 1);
    assert.equal(route(category.id, { totalActiveGpuWorkerCount: 1 }).code, "gpu_busy");
    assert.match(route(category.id).briefPrefix, /nvidia-smi/);
  }
  assert.equal(route("coding", { totalActiveGpuWorkerCount: 1 }).ok, true);
});

test("15. 이미지 원칙은 이미지 작업에만 붙고, 입력 파일이 없어도 실패로 몰지 않는다", () => {
  const withImageRule = DEFAULT_CATEGORIES.filter((c) =>
    route(c.id).briefPrefix.includes("이미지 작업 원칙"),
  ).map((c) => c.id);
  assert.deepEqual(withImageRule.sort(), [
    "animation",
    "blender-3d",
    "image-edit",
    "image-generate",
    "image-read",
    "image-vision",
  ]);
  assert.match(route("image-generate").briefPrefix, /입력 파일이 지정돼 있으면/);
});

test("16. 화면용 묶음은 빠뜨리는 카테고리가 없고, 짧은 모델 이름이 읽기 쉽게 나온다", () => {
  const groups = groupCategories([
    ...DEFAULT_CATEGORIES,
    { ...DEFAULT_CATEGORIES[0], id: "custom-1", label: "음성 작업", group: "" },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.name, g.categories.length]),
    [
      ["사소한 작업", 6],
      ["글·문서", 3],
      ["조사", 3],
      ["개발", 7],
      ["이미지·영상·3D", 8],
      ["직접 추가한 작업", 1],
    ],
  );
  assert.equal(getShortModelName("claude-haiku-5-5"), "Haiku 5.5");
  assert.equal(getShortModelName("gemini-4-neon"), "Gemini 4 Neon");
  assert.equal(getShortModelName("gemini-helium"), "Gemini Helium");
});

test("17. 모든 카테고리 후보의 권한 모드가 bypassPermissions/full-access로 통일돼 있다", () => {
  for (const category of DEFAULT_CATEGORIES) {
    for (const c of category.candidates) {
      assert.equal(
        c.modeId,
        getUnattendedModeId(c.provider),
        `${category.id}: ${c.provider}/${c.model} 권한 모드 불일치 (${c.modeId})`,
      );
    }
  }
  assert.equal(getUnattendedModeId("claude"), "bypassPermissions");
  assert.equal(getUnattendedModeId("antigravity"), "full-access");
});

test("18. v1→v2 마이그레이션 보존·권한 승격 및 Fable 전용 한도 소진 시 자동 폴백이 동작한다", () => {
  const migrated = migrateOrchestratorSettings(
    {
      enabled: true,
      applyToAllWorkspaces: false,
      enabledWorkspaceIds: ["wks_custom_123"],
      minSessionRemainingPct: 15,
      minWeeklyRemainingPct: 10,
      categories: [
        {
          ...DEFAULT_CATEGORIES[0],
          candidates: [{ provider: "claude", model: "claude-haiku-5-5", modeId: "auto", quotaPool: "claude" }],
        },
        {
          id: "custom-audio",
          label: "음성 작업",
          group: "",
          description: "커스텀 카테고리",
          aliases: ["음성"],
          requiresLocalGpu: false,
          maxConcurrent: null,
          candidates: [
            { provider: "claude", model: "claude-sonnet-5-6", modeId: "auto", thinkingOptionId: "medium", quotaPool: "claude" },
          ],
        },
      ],
    },
    1,
  );
  assert.deepEqual(migrated.enabledWorkspaceIds, ["wks_custom_123"]);
  assert.equal(migrated.minSessionRemainingPct, 15);
  assert.equal(migrated.categories.length, DEFAULT_CATEGORIES.length + 1);
  const custom = migrated.categories.find((c) => c.id === "custom-audio");
  assert.equal(custom.candidates[0].modeId, "bypassPermissions");

  // Fable 5.2 전용 주간 한도가 0%이면 2순위 Gemini 4 Neon으로 자동 폴백(커스텀 Fable 1순위 설정으로 검증)
  const fableSettings = {
    ...baseSettings(),
    categories: DEFAULT_CATEGORIES.map((category) =>
      category.id === "planning"
        ? {
            ...category,
            candidates: [
              {
                provider: "claude",
                model: "claude-fable-5-2",
                modeId: "bypassPermissions",
                thinkingOptionId: "high",
                quotaPool: "claude",
              },
              ...category.candidates.slice(1),
            ],
          }
        : category,
    ),
  };
  const planningFallback = route("planning", {
    settings: fableSettings,
    quotaSummaries: [
      {
        pool: "claude",
        label: "Claude 지갑",
        status: "available",
        sessionRemainingPct: 80,
        sessionResetsAt: "2099-01-01T00:00:00.000Z",
        weeklyRemainingPct: 90,
        weeklyResetsAt: "2099-01-01T00:00:00.000Z",
        fableWeeklyRemainingPct: 0,
        fableWeeklyResetsAt: "2099-01-01T00:00:00.000Z",
        fetchedAt: "2026-12-28T00:00:00.000Z",
      },
    ],
  });
  assert.equal(planningFallback.ok, true);
  assert.equal(planningFallback.rank, 2);
  assert.equal(planningFallback.createAgentArgs.provider, "antigravity/gemini-4-neon");
  assert.equal(planningFallback.createAgentArgs.settings.modeId, "full-access");
});

test("19. v2→v3 마이그레이션은 사용자 수정을 보존하면서 Fable 3칸만 Opus 5.6으로 교체하고 모든 카테고리에 안전 문구가 붙는다", () => {
  const v2Categories = DEFAULT_CATEGORIES.map((cat) => {
    if (cat.id === "planning" || cat.id === "debug") {
      return {
        ...cat,
        candidates: [
          {
            provider: "claude",
            model: "claude-fable-5-2",
            modeId: "bypassPermissions",
            thinkingOptionId: "high",
            quotaPool: "claude",
          },
          ...cat.candidates.slice(1),
        ],
      };
    }
    if (cat.id === "research") {
      return {
        ...cat,
        candidates: [
          cat.candidates[0],
          {
            provider: "claude",
            model: "claude-fable-5-2",
            modeId: "bypassPermissions",
            thinkingOptionId: "high",
            quotaPool: "claude",
          },
          ...cat.candidates.slice(2),
        ],
      };
    }
    if (cat.id === "search") {
      // 사용자가 직접 1순위를 Carbon으로 바꾼 상태
      return {
        ...cat,
        candidates: [
          {
            provider: "antigravity",
            model: "gemini-4-carbon",
            modeId: "full-access",
            thinkingOptionId: "high",
            quotaPool: "gemini",
          },
          ...cat.candidates.slice(1),
        ],
      };
    }
    return cat;
  });

  const migrated = migrateOrchestratorSettings(
    {
      enabled: true,
      applyToAllWorkspaces: false,
      enabledWorkspaceIds: ["wks_keep_1", "wks_keep_2"],
      minSessionRemainingPct: 12,
      minWeeklyRemainingPct: 8,
      categories: v2Categories,
    },
    2,
  );

  assert.deepEqual(migrated.enabledWorkspaceIds, ["wks_keep_1", "wks_keep_2"]);
  assert.equal(migrated.minSessionRemainingPct, 12);
  assert.equal(migrated.categories.find((c) => c.id === "planning").candidates[0].model, "claude-opus-5-6");
  assert.equal(migrated.categories.find((c) => c.id === "planning").candidates[0].thinkingOptionId, "high");
  assert.equal(migrated.categories.find((c) => c.id === "debug").candidates[0].model, "claude-opus-5-6");
  assert.equal(migrated.categories.find((c) => c.id === "research").candidates[1].model, "claude-opus-5-6");
  // 사용자가 수정한 search 1순위는 그대로 유지
  assert.equal(migrated.categories.find((c) => c.id === "search").candidates[0].model, "gemini-4-carbon");

  // 모든 카테고리의 지시문에 무인 실행 안전 문구가 포함됨
  for (const category of DEFAULT_CATEGORIES) {
    const res = route(category.id);
    assert.equal(res.ok, true, `${category.id} 라우팅 실패`);
    assert.ok(
      res.briefPrefix.includes("확인 창 없이 실행되는 설정입니다"),
      `${category.id}: 공통 안전 문구 누락`,
    );
  }
});

test("조회에 성공한 목록에서 빠진 공급자는 배정하지 않는다", () => {
  const result = route("search", { providerMap: { claude: readyProviders().claude } });
  assert.equal(result.rank, 2);
  assert.match(result.skipped[0].reason, /프로바이더/);
  assert.equal(route("search", { providerMap: {} }).code, "all_candidates_unavailable");
});

test("일반 잔여량이 낮더라도 전용 한도 0%인 Fable은 예비 후보에서도 제외한다", () => {
  const category = DEFAULT_CATEGORIES.find((c) => c.id === "planning");
  const fable = { ...category.candidates[0], model: "claude-fable-5-2" };
  const settings = { ...baseSettings(), categories: [{ ...category, candidates: [fable] }] };
  const quota = {
    pool: "claude", status: "available", sessionRemainingPct: 3,
    weeklyRemainingPct: 80, fableWeeklyRemainingPct: 0,
  };
  const exhausted = route("planning", { settings, quotaSummaries: [quota] });
  assert.equal(exhausted.code, "all_candidates_unavailable");
  assert.match(exhausted.skipped[0].reason, /Fable 주간 한도 소진/);

  const reset = route("planning", {
    settings,
    nowMs: Date.parse("2026-12-30T00:00:00Z"),
    quotaSummaries: [{ ...quota, fableWeeklyResetsAt: "2026-12-30T00:00:00Z" }],
  });
  assert.equal(reset.rank, 1);
  assert.deepEqual(reset.skipped, []);
});

test("잔여량이 낮은 예비 후보를 선택하면 건너뛴 목록에는 다른 후보만 남는다", () => {
  const result = route("search", {
    quotaSummaries: [{ pool: "gemini", status: "available", sessionRemainingPct: 5, weeklyRemainingPct: 50 }],
    failedQuotaPools: ["claude", "antigravity-3p"],
  });
  assert.equal(result.rank, 1);
  assert.deepEqual(result.skipped.map((entry) => entry.rank), [2, 3, 4]);
  assert.match(result.fallbackReason, /5\.0%/);
});

const FULL_HOST_PROVIDERS = [
  {
    provider: "claude",
    label: "Claude",
    status: "ready",
    enabled: true,
    defaultModeId: "auto",
    modes: [
      { id: "default", label: "Always Ask" },
      { id: "auto", label: "Auto mode" },
      { id: "bypassPermissions", label: "Bypass", isUnattended: true },
    ],
    models: [
      {
        id: "claude-opus-5-6",
        label: "Opus 5.6",
        description: "Opus 5.6 · Latest release",
        isDefault: true,
        contextWindowMaxTokens: 1000000,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      },
      {
        id: "claude-opus-5-5",
        label: "Opus 5.5",
        description: "Opus 5.5 · Previous release",
        legacy: true,
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      },
      {
        id: "claude-fable-5-2",
        label: "Fable 5.2",
        description: "Fable 5.2 · Most powerful model",
        contextWindowMaxTokens: 1000000,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      },
      {
        id: "claude-sonnet-5-6",
        label: "Sonnet 5.6",
        description: "Sonnet 5.6 · Best for everyday tasks",
        contextWindowMaxTokens: 1000000,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      },
      {
        id: "claude-haiku-5-5",
        label: "Haiku 5.5",
        description: "Haiku 5.5 · Fastest for quick answers",
        contextWindowMaxTokens: 1000000,
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      },
    ],
  },
  {
    provider: "codex",
    label: "Codex",
    status: "ready",
    enabled: true,
    defaultModeId: "auto-review",
    modes: [
      { id: "auto", label: "Default Permissions" },
      { id: "auto-review", label: "Auto-review" },
      { id: "full-access", label: "Full Access", isUnattended: true },
    ],
    models: [
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        description: "Our most capable and intuitive model.",
        isDefault: true,
        defaultThinkingOptionId: "low",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }, { id: "ultra" }, { id: "persistent" }],
      },
      {
        id: "gpt-6.2-astra",
        label: "GPT-6.2-Astra",
        description: "Previous generation model for complex coding and professional work.",
        defaultThinkingOptionId: "low",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gpt-6.2-sol",
        label: "GPT-6.2-Sol",
        description: "Fast, go-to model for coding and everyday work.",
        defaultThinkingOptionId: "low",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        description: "Efficient model that excels at visual understanding and computer use.",
        defaultThinkingOptionId: "low",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gpt-6-luna",
        label: "GPT-6-Luna",
        description: "Fast and affordable model for easier tasks.",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gpt-5.6-luna",
        label: "GPT-5.6-Luna",
        description: "Legacy fast model for simpler tasks.",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      },
    ],
  },
  {
    provider: "antigravity",
    label: "Antigravity",
    status: "ready",
    enabled: true,
    defaultModeId: "full-access",
    modes: [
      { id: "default", label: "Default" },
      { id: "auto", label: "Auto", isUnattended: false },
      { id: "full-access", label: "Full access", isUnattended: true },
    ],
    models: [
      {
        id: "gemini-4-neon",
        label: "Gemini Neon",
        isDefault: true,
        defaultThinkingOptionId: "high",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gemini-4-carbon",
        label: "Gemini Carbon",
        defaultThinkingOptionId: "high",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      },
      {
        id: "gemini-helium",
        label: "Gemini Helium",
        defaultThinkingOptionId: "high",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gemini-4-hydrogen",
        label: "Gemini Hydrogen",
        defaultThinkingOptionId: "high",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }],
      },
      {
        id: "gemini-pro-orchestrator-neon",
        label: "Orchestrator (Neon)",
        thinkingOptions: [],
      },
      {
        id: "claude-opus-5-5",
        label: "Claude Opus 5.5",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      },
      {
        id: "claude-sonnet-5-5",
        label: "Claude Sonnet 5.5",
        defaultThinkingOptionId: "medium",
        thinkingOptions: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      },
    ],
  },
  {
    provider: "copilot",
    label: "Copilot",
    status: "unavailable",
    enabled: true,
    modes: [],
    models: [],
  },
];

test("20. Codex 무인 모드·짧은 이름·쿼터 포맷 도우미가 일관되게 동작한다", () => {
  assert.equal(getUnattendedModeId("codex"), "full-access");
  assert.equal(
    resolveUnattendedModeId("codex", [
      { id: "auto" },
      { id: "full-access", isUnattended: true },
    ]),
    "full-access",
  );
  assert.equal(
    resolveUnattendedModeId("custom", [
      { id: "safe" },
      { id: "yolo", isUnattended: true },
    ]),
    "yolo",
  );
  assert.equal(getShortModelName("gpt-6.3-astra"), "GPT 6.3 Astra");
  assert.equal(getShortModelName("gpt-6.1-terra"), "GPT 6.1 Terra");

  const nowMs = Date.parse("2026-12-30T12:00:00Z");
  const summary = {
    pool: "claude",
    label: "Claude 지갑",
    status: "available",
    sessionRemainingPct: 40,
    sessionResetsAt: "2026-12-30T11:00:00Z", // 이미 만료됨
    weeklyRemainingPct: 68,
    weeklyResetsAt: "2027-01-03T15:00:00Z",
    fableWeeklyRemainingPct: 86,
    fableWeeklyResetsAt: "2027-01-03T15:00:00Z",
    fetchedAt: "2026-12-30T10:00:00Z",
  };
  assert.deepEqual(getActiveQuota(summary, nowMs), {
    session: null,
    weekly: 68,
    fableWeekly: 86,
  });
  assert.equal(
    formatQuotaSummary(summary, nowMs),
    "세션 미확인 · 주간 68.0% · Fable 주간 86.0%",
  );
});

test("21. 자동 모델 추천은 현재 준비된 프로바이더(Claude·Codex·Antigravity)만 읽어 지갑 분산 순위를 만든다", () => {
  const result = recommendCategoryRankings({
    providers: FULL_HOST_PROVIDERS,
    categories: DEFAULT_CATEGORIES,
    strategy: "balanced",
    maxCandidates: 3,
  });

  assert.equal(result.distinctPoolCount, 4);
  assert.equal(result.recommendations.length, DEFAULT_CATEGORIES.length);

  // 모든 추천 후보에서 레거시·오케스트레이터 메타·차단 모델이 배제되고 지갑이 분산된다
  for (const rec of result.recommendations) {
    assert.equal(rec.candidates.length, 3, `${rec.categoryId}: 3개 후보 누락`);
    const pools = rec.candidates.map((c) => inferQuotaPool(c.provider, c.model, c.quotaPool));
    assert.equal(new Set(pools).size, 3, `${rec.categoryId}: 지갑 중복 ${pools}`);
    for (const c of rec.candidates) {
      assert.equal(isBlockedWorkerModel(c.provider, c.model), false);
      assert.notEqual(c.model, "claude-opus-5-5");
      assert.notEqual(c.model, "gpt-6.2-astra");
      assert.notEqual(c.model, "gpt-5.6-luna");
      assert.notEqual(c.model, "gemini-pro-orchestrator-neon");
      assert.notEqual(c.thinkingOptionId, "ultra");
      assert.notEqual(c.thinkingOptionId, "persistent");
      const expectedMode = c.provider === "claude" ? "bypassPermissions" : "full-access";
      assert.equal(c.modeId, expectedMode, `${rec.categoryId}: ${c.provider} modeId 불일치`);
    }
  }

  const byId = new Map(result.recommendations.map((r) => [r.categoryId, r]));

  // 사소한 작업은 3개 지갑의 고속 모델로 배정
  assert.deepEqual(
    byId.get("git").candidates.map((c) => `${c.provider}/${c.model}`),
    ["claude/claude-haiku-5-5", "antigravity/gemini-helium", "codex/gpt-6-luna"],
  );
  // 코딩은 Opus 5.6 → GPT-6.3-Astra → Gemini Neon
  assert.deepEqual(
    byId.get("coding").candidates.map((c) => `${c.provider}/${c.model}`),
    ["claude/claude-opus-5-6", "codex/gpt-6.3-astra", "antigravity/gemini-4-neon"],
  );
  // 코드 검수는 구현 1순위(Anthropic)와 다른 회사 모델이 1순위
  assert.notEqual(byId.get("code-review").candidates[0].provider, "claude");
  // 웹 검색·심층 조사는 Gemini Neon 1순위
  assert.equal(byId.get("search").candidates[0].model, "gemini-4-neon");
  assert.equal(byId.get("research").candidates[0].model, "gemini-4-neon");
  assert.equal(byId.get("research").candidates[0].thinkingOptionId, "xhigh");
  // OCR·캡처 읽기는 시각·컴퓨터 사용 특화 모델(Terra / Sonnet / Helium)이 상위권
  assert.equal(byId.get("image-read").candidates[0].model, "gpt-6.1-terra");
  // 이미지 검수는 Opus 5.6 → Gemini Carbon → GPT-6.1 Terra 멀티모달 조합
  assert.deepEqual(
    byId.get("image-vision").candidates.map((c) => `${c.provider}/${c.model}`),
    ["claude/claude-opus-5-6", "antigravity/gemini-4-carbon", "codex/gpt-6.1-terra"],
  );
});

test("22. 자동 모델 추천은 성향(quality/economy)·단일 프로바이더·신규 커스텀 카테고리·알 수 없는 미래 모델에도 적응한다", () => {
  const economy = recommendCategoryRankings({
    providers: FULL_HOST_PROVIDERS,
    categories: DEFAULT_CATEGORIES.filter((c) => c.id === "coding"),
    strategy: "economy",
    maxCandidates: 4,
  });
  // maxCandidates=4이면 4개 지갑 모두 활용
  assert.equal(economy.recommendations[0].candidates.length, 4);
  // economy에서는 coding에도 고속/일상 모델(Sonnet/Sol/Helium 등)이 플래그십보다 우선하거나 사고 수준이 낮아진다
  assert.notEqual(economy.recommendations[0].candidates[0].thinkingOptionId, "xhigh");

  // 단일 프로바이더(Codex만 활성) 환경에서도 오류 없이 다중 후보를 추천한다
  const codexOnly = recommendCategoryRankings({
    providers: [FULL_HOST_PROVIDERS[1]],
    categories: DEFAULT_CATEGORIES.filter((c) => c.id === "coding" || c.id === "git"),
    maxCandidates: 3,
  });
  assert.equal(codexOnly.distinctPoolCount, 1);
  assert.equal(codexOnly.recommendations[0].candidates.length, 3);
  assert.equal(codexOnly.recommendations[0].candidates[0].model, "gpt-6-luna");
  assert.equal(codexOnly.recommendations[1].candidates[0].model, "gpt-6.3-astra");

  // 처음 보는 외부 프로바이더/미래 모델 + 커스텀 카테고리도 휴리스틱으로 분류·추천한다
  const unknownProvider = [
    {
      provider: "opencode",
      label: "OpenCode",
      status: "ready",
      enabled: true,
      modes: [{ id: "autonomous", label: "Autonomous", isUnattended: true }],
      models: [
        {
          id: "deepseek-r1-pro",
          label: "DeepSeek R1 Pro",
          description: "Most capable frontier reasoning model for complex coding",
          thinkingOptions: [{ id: "low" }, { id: "high" }],
        },
        {
          id: "qwen-3-mini-fast",
          label: "Qwen 3 Mini",
          description: "Fast and affordable small model for quick tasks",
          thinkingOptions: [{ id: "low" }, { id: "medium" }],
        },
      ],
    },
  ];
  const customCats = [
    { id: "custom-sql", label: "SQL 쿼리 분석", description: "복잡한 SQL 버그 원인 분석과 설계" },
    { id: "custom-rename", label: "파일 일괄 이름 변경", description: "폴더 정리와 압축" },
  ];
  assert.equal(inferCategoryArchetype(customCats[0]).id, "spreadsheet");
  assert.equal(inferCategoryArchetype(customCats[1]).id, "chore-fast");
  const customResult = recommendCategoryRankings({
    providers: unknownProvider,
    categories: customCats,
    maxCandidates: 2,
  });
  assert.equal(customResult.recommendations[0].candidates[0].model, "deepseek-r1-pro");
  assert.equal(customResult.recommendations[0].candidates[0].modeId, "autonomous");
  assert.equal(customResult.recommendations[1].candidates[0].model, "qwen-3-mini-fast");
});

test("자동 예비 후보는 기존 기본 순위에만 기본 적용하며 직접 고친 순위와 빈 작업을 보존한다", () => {
  const git = DEFAULT_CATEGORIES.find((cat) => cat.id === "git");
  const edited = { ...git, candidates: git.candidates.slice(0, 1) };
  const custom = { ...git, id: "custom-x" };
  const old = { categories: [edited, custom] };
  const migrated = migrateOrchestratorSettings(old, 6);
  assert.equal(migrated.autoFallbacks, true);
  assert.deepEqual(migrated.categories, old.categories);
  assert.deepEqual(getAutoFallbacks(FULL_HOST_PROVIDERS, migrated.categories), {});
  const defaults = orchestratorSettingsSchema.parse({});
  assert.equal(defaults.autoFallbacks, true);
  const extras = getAutoFallbacks(FULL_HOST_PROVIDERS, defaults.categories);
  assert.equal(extras.git.length, 3);
  for (const category of defaults.categories) {
    const chain = [...category.candidates, ...extras[category.id]];
    assert.equal(new Set(chain.map((c) => `${c.provider}/${c.model}`)).size, chain.length);
  }
  const manual = getAutoFallbacks(FULL_HOST_PROVIDERS, [
    { ...git, autoFallbacks: false },
    { ...custom, autoFallbacks: true },
    { ...edited, id: "empty", candidates: [], autoFallbacks: true },
  ]);
  assert.deepEqual(Object.keys(manual), ["custom-x"]);
  assert.ok(manual["custom-x"].length > 0);
  assert.deepEqual(getAutoFallbacks([], [git]), {});
});

test("자동 예비 후보는 별도 공급자를 구분하고 비활성·선택 불가·구버전·차단 모델을 제외한다", () => {
  const git = DEFAULT_CATEGORIES.find((cat) => cat.id === "git");
  const entry = (provider, models) => ({
    provider, status: "ready", enabled: true, models: models.map((id) => ({ id, label: id })),
  });
  const host = [
    entry("local-a", ["future-1", "future-2", "future-2"]),
    entry("local-b", ["vendor/model"]),
    { ...entry("disabled", ["x"]), enabled: false },
    { ...entry("waiting", ["y"]), status: "loading" },
    { ...entry("hidden", []), models: [{ id: "z", label: "z", isSelectable: false }] },
    { ...entry("old", []), models: [{ id: "old", label: "old", legacy: true }] },
    entry("antigravity", ["gemini-helium", "gemini-4-hydrogen", "claude-opus-5-5", "orchestrator"]),
  ];
  const extras = getAutoFallbacks(host, [git]).git;
  assert.deepEqual(extras.map((c) => c.model).sort(), ["future-2", "gemini-4-hydrogen", "vendor/model"]);
  assert.deepEqual(getAutoFallbacks([...host].reverse(), [git]).git, extras);
  const rec = recommendCategoryRankings({ providers: host.slice(0, 2), categories: [git] });
  assert.equal(rec.distinctPoolCount, 2);
  assert.equal(rec.recommendations[0].candidates.length, 2);
});

test("화면의 자동 순위는 공급자가 연결되거나 빠질 때 배정 번호와 함께 바뀐다", () => {
  const git = DEFAULT_CATEGORIES.find((c) => c.id === "git");
  const saved = structuredClone(git.candidates);
  const host = FULL_HOST_PROVIDERS.filter((p) => p.provider === "codex");
  const incoming = { provider: "fresh", enabled: true, status: "ready", models: [{ id: "fresh-pro", label: "Fresh Pro" }] };
  for (const providers of [host, [...host, incoming], host]) {
    const extras = getAutoFallbacks(providers, [git]).git;
    const rows = rankCandidates(git.candidates, extras);
    assert.equal(rows.length, saved.length + providers.length);
    assert.equal(rows.some((row) => row.providerModel === "fresh/fresh-pro"), providers.includes(incoming));
    assert.deepEqual(rows.filter((row) => !row.automatic).map((row) => row.candidate), saved);
    for (const row of rows.filter((row) => row.automatic)) {
      const picked = route("git", {
        autoFallbacks: extras,
        providerMap: { [row.candidate.provider]: { enabled: true, status: "ready" } },
        excludeCandidates: saved.map((c) => `${c.provider}/${c.model}`),
      });
      assert.equal(picked.rank, row.rank);
      assert.equal(picked.createAgentArgs.provider, row.providerModel);
    }
  }
  assert.deepEqual(git.candidates, saved);
  assert.equal(rankCandidates(saved).length, saved.length);
});

test("23. 서버 플러그인 RPC(catalog·autoRank)와 GPU 페이지네이션 집계가 정상 동작한다", async () => {
  const rpcHandlers = new Map();
  const hooks = new Map();
  const mockSettings = baseSettings();

  const cleanup = contribute({
    registerSettings() {
      return {
        async read() {
          return { status: "ready", revision: "rev-1", values: mockSettings };
        },
        subscribe() {
          return () => {};
        },
      };
    },
    handle(contract, handler) {
      rpcHandlers.set(contract.name, handler);
    },
    addHook(name, handler) {
      hooks.set(name, handler);
      return () => {};
    },
  });

  const mockPaseo = {
    providers: {
      async snapshot() {
        return { entries: FULL_HOST_PROVIDERS };
      },
      async waitForReady() {
        return { entries: FULL_HOST_PROVIDERS };
      },
      async listUsage() {
        return { fetchedAt: "2026-12-30T03:00:00Z", providers: [] };
      },
    },
    agents: {
      async list(opts) {
        if (!opts?.page?.cursor) {
          return {
            entries: [{ agent: { id: "ag_page1", labels: { "orchestra.category": "coding" } } }],
            pageInfo: { hasMore: true, nextCursor: "cur_2", prevCursor: null },
          };
        }
        return {
          entries: [{ agent: { id: "ag_page2_gpu", labels: { "orchestra.gpu": "true" } } }],
          pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
        };
      },
    },
  };

  try {
    // 1) autoRank RPC 동작 확인
    const autoRankHandler = rpcHandlers.get("orchestrator.auto-rank");
    assert.ok(autoRankHandler, "orchestrator.auto-rank RPC가 등록되어야 합니다");
    const autoOut = await autoRankHandler(
      { strategy: "balanced", maxCandidates: 3 },
      { paseo: mockPaseo },
    );
    assert.equal(autoOut.recommendations.length, DEFAULT_CATEGORIES.length);
    assert.equal(autoOut.distinctPoolCount, 4);

    // 2) agent.open.before에서 3개 도구(맡기기·배정·순위표) 주입 확인
    const openHook = hooks.get("agent.open.before");
    const opened = await openHook(
      {
        request: {
          purpose: "session",
          reason: "open",
          agentId: "ag_main",
          workspaceId: "wks_test",
          background: false,
          labels: {},
          capabilities: { tools: true, appendSystemPrompt: true },
          tools: [],
          appendSystemPrompt: [],
        },
      },
      { paseo: mockPaseo },
    );
    const toolNames = opened.tools.map((t) => t.name);
    assert.ok(toolNames.includes("resolve_orchestrator_route"));
    assert.ok(toolNames.includes("get_orchestrator_rankings"));
    assert.ok(toolNames.includes("delegate_task"));
    assert.ok(!toolNames.includes("recommend_orchestrator_rankings"));

    // 3) 페이지 2에 있는 GPU 워커를 놓치지 않고 gpu_busy로 차단하는지 확인
    const resolveTool = opened.tools.find((t) => t.name === "resolve_orchestrator_route");
    const gpuAttempt = await resolveTool.execute(
      { category: "image-edit", taskSummary: "배경 제거" },
      { agent: { id: "ag_main", workspaceId: "wks_test" }, paseo: mockPaseo },
    );
    assert.equal(gpuAttempt.isError, true);
    assert.equal(gpuAttempt.structuredContent.code, "gpu_busy");

    // 4) 순위표 조회는 한 작업만 짧게 볼 수 있고, 같은 내용을 두 번 싣지 않습니다.
    const rankings = opened.tools.find((t) => t.name === "get_orchestrator_rankings");
    const context = { agent: { id: "ag_main", workspaceId: "wks_test" }, paseo: mockPaseo };
    const all = await rankings.execute({}, context);
    assert.equal(all.structuredContent, undefined);
    assert.ok(all.text.length < 5_000, `${all.text.length}자`);
    const one = await rankings.execute({ category: "coding" }, context);
    assert.match(one.text, /gpt-6\.3-astra/);
    assert.doesNotMatch(one.text, /blender-3d/);
    assert.equal((await rankings.execute({ category: "없는 작업" }, context)).isError, true);

    // 설정 창을 열지 않고도 새 공급자 / 기존 공급자의 새 모델을 다음 배정에 반영합니다.
    const resolveGit = async (extra = {}) =>
      (await resolveTool.execute({ category: "git", taskSummary: "검사", ...extra }, context)).structuredContent;
    const original = structuredClone(mockSettings.categories);
    let entries = [];
    mockPaseo.providers.snapshot = async () => ({ entries });
    mockPaseo.agents.ref = () => ({ refresh: async () => null });
    mockPaseo.workspaces = { list: async () => ({ entries: [] }) };
    assert.equal((await resolveGit()).code, "all_candidates_unavailable");
    const provider = (id, model) => ({
      provider: id, enabled: true, status: "ready", modes: [{ id: "agent", isUnattended: true }],
      models: [{ id: model, label: model, thinkingOptions: [{ id: "low", label: "Low" }] }],
    });
    entries = [provider("new-ai", "model-a")];
    const added = await resolveGit();
    assert.equal(added.createAgentArgs.provider, "new-ai/model-a");
    assert.deepEqual(added.createAgentArgs.settings, { modeId: "agent", thinkingOptionId: "low" });
    assert.equal(added.rank, 5);
    assert.match(added.warnings.join(), /자동으로 보충/);
    assert.equal((await resolveGit({ retryOf: added.routeId })).code, "all_candidates_unavailable");
    entries = [provider("antigravity", "gemini-4-hydrogen")];
    assert.equal((await resolveGit()).createAgentArgs.provider, "antigravity/gemini-4-hydrogen");
    const detail = await rankings.execute({ category: "git" }, context);
    assert.match(detail.text, /5\. antigravity\/gemini-4-hydrogen \(자동 예비\)/);
    assert.match(detail.text, /gemini-helium \(사용 불가\)/);
    assert.match((await rankings.execute({}, context)).text, /자동 예비.*gemini-4-hydrogen/);
    assert.doesNotMatch(detail.text, /new-ai/);
    entries[0].models.push({ id: "gemini-helium", label: "Helium" });
    const catalog = catalogRpc.output.parse(await rpcHandlers.get("orchestrator.catalog")({}, context));
    assert.equal(catalog.settingsRevision, "rev-1");
    assert.deepEqual(catalog.autoFallbacks.git.map((c) => c.model), ["gemini-4-hydrogen"]);
    assert.ok(catalog.unavailableModels.includes("antigravity/gemini-4-neon"));
    assert.ok(!catalog.unavailableModels.includes("antigravity/gemini-helium"));
    assert.equal((await resolveGit()).rank, 1);
    assert.equal((await resolveGit({ failedQuotaPools: ["gemini"] })).code, "all_candidates_unavailable");
    entries[0].models[1].isSelectable = false;
    assert.equal((await resolveGit()).rank, 5);
    entries[0].models[0].isSelectable = false;
    assert.equal((await resolveGit()).code, "all_candidates_unavailable");
    entries = [provider("new-ai", "model-a"), provider("second-ai", "model-b")];
    mockPaseo.providers.listUsage = async () => ({
      fetchedAt: "2026-12-31T00:00:00Z",
      providers: ["second-ai", "new-ai"].map((providerId) => ({
        providerId, status: "available",
        windows: [{ id: "weekly", label: "Weekly", remainingPct: providerId === "new-ai" ? 0 : 50 }],
      })),
    });
    assert.equal((await resolveGit()).createAgentArgs.provider, "second-ai/model-b");
    mockSettings.autoFallbacks = false;
    assert.equal((await resolveGit()).code, "all_candidates_unavailable");
    assert.deepEqual(mockSettings.categories, original);
  } finally {
    cleanup();
  }
});

const BLENDER = { type: "stdio", command: "blender-mcp", args: [], env: { TOKEN: "secret" } };
const blenderRegistry = () => new Map([["blender", { config: BLENDER, owners: ["claude"] }]]);

test("24. 도구를 붙일 수 없는 프로바이더는 건너뛰고, 이미 도구를 가진 프로바이더는 그대로 쓴다", () => {
  const options = {
    toolRegistry: blenderRegistry(),
    toolUnsupportedProviders: new Set(["claude", "antigravity"]),
  };
  const native = route("blender-3d", options);
  assert.equal(native.createAgentArgs.provider, "claude/claude-opus-5-6");
  assert.match(native.briefPrefix, /전용 도구: blender/);

  const blocked = route("blender-3d", {
    ...options,
    excludeCandidates: ["claude/claude-opus-5-6"],
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.skipped.at(-1).reason, /blender.*붙일 수 없음/);

  const unregistered = route("blender-3d", { toolRegistry: new Map() });
  assert.equal(unregistered.ok, true);
  assert.match(unregistered.warnings.join(), /등록되지 않은 도구 서버\(blender\)/);
});

test("25. 코드 검수는 작성자와 다른 회사 모델을 먼저 고르고, 없을 때만 경고와 함께 같은 회사를 쓴다", () => {
  const byGemini = route("code-review", { authorModels: ["antigravity/gemini-4-neon"] });
  assert.equal(byGemini.createAgentArgs.provider, "claude/claude-opus-5-6");
  assert.equal(byGemini.rank, 2);
  assert.match(byGemini.fallbackReason, /1순위.*같은 회사/);

  const byClaude = route("code-review", { authorModels: ["claude/claude-opus-5-6"] });
  assert.equal(byClaude.createAgentArgs.provider, "antigravity/gemini-4-neon");
  assert.equal(byClaude.skipped.length, 0);

  const onlySameVendor = route("code-review", {
    authorModels: ["claude/claude-opus-5-6"],
    excludeCandidates: ["antigravity/gemini-4-neon"],
  });
  assert.equal(onlySameVendor.createAgentArgs.provider, "claude/claude-opus-5-6");
  assert.match(onlySameVendor.warnings.join(), /독립된 검수로 보기 어렵습니다/);

  // 다른 회사 모델의 한도가 임계치 아래여도 남아 있으면 같은 회사보다 먼저 씁니다.
  const lowQuota = route("code-review", {
    authorModels: ["claude/claude-opus-5-6"],
    quotaSummaries: [
      { pool: "gemini", label: "", status: "available", sessionRemainingPct: 5, weeklyRemainingPct: 50 },
      { pool: "claude", label: "", status: "available", sessionRemainingPct: 80, weeklyRemainingPct: 80 },
    ],
  });
  assert.equal(lowQuota.createAgentArgs.provider, "antigravity/gemini-4-neon");
  assert.doesNotMatch(lowQuota.warnings.join(), /독립된 검수/);

  // 검수 카테고리가 아니면 작성자 정보가 순위를 바꾸지 않습니다.
  assert.equal(route("coding", { authorModels: ["claude/claude-opus-5-6"] }).rank, 1);
});

test("26. 결과 확인 방식에 맞는 지시와 후속 절차가 붙고, 필요 없는 작업에는 붙지 않는다", () => {
  assert.match(route("coding").briefPrefix, /테스트·타입 검사·빌드[\s\S]*검증: 통과/);
  assert.match(route("coding").nextSteps.join(), /authorModels에 "claude\/claude-opus-5-6"/);
  assert.match(route("blender-3d").briefPrefix, /이미지를 직접 열어/);
  assert.match(route("search").briefPrefix, /출처 URL/);
  assert.doesNotMatch(route("git").briefPrefix, /검증:/);
});

test("27. v3·v4 설정은 사용자가 고친 순위를 보존하면서 도구·검증 기본값만 채운다", () => {
  const candidates = [DEFAULT_CATEGORIES[0].candidates[0]];
  const legacy = (id) => ({ id, label: id, candidates });
  const v3 = { ...baseSettings(), categories: [legacy("blender-3d"), legacy("custom-x")] };
  const [blender, custom] = migrateOrchestratorSettings(v3, 3).categories;
  assert.deepEqual(blender.candidates, candidates);
  assert.deepEqual(blender.toolServers, ["blender"]);
  assert.equal(blender.verification, "visual");
  assert.deepEqual([custom.toolServers, custom.verification], [[], "none"]);

  // v4 문서의 위임 설정은 보존하고, 없어진 필드는 버립니다.
  const v4 = {
    ...v3,
    delegationMode: "manual",
    autoCircuitBreaker: false,
    mcpRegistry: [],
    categories: [{ ...legacy("code-review"), harnessProfile: "readonly-audit", mcpServerIds: [] }],
  };
  const fromV4 = migrateOrchestratorSettings(v4, 4);
  assert.deepEqual(fromV4.enabledWorkspaceIds, ["wks_test"]);
  assert.deepEqual([fromV4.delegationMode, fromV4.autoCircuitBreaker], ["manual", false]);
  assert.equal("mcpRegistry" in fromV4, false);
  assert.deepEqual(fromV4.categories[0].candidates, candidates);
  assert.equal(fromV4.categories[0].verification, "audit");
  assert.equal("harnessProfile" in fromV4.categories[0], false);

  // v5에서 사용자가 끈 값은 되살리지 않습니다.
  const v5 = { ...v3, categories: [{ ...blender, toolServers: [], verification: "none" }] };
  const kept = migrateOrchestratorSettings(v5, 5).categories[0];
  assert.deepEqual([kept.toolServers, kept.verification], [[], "none"]);
});

test("28. 하네스 설정을 읽어 도구 등록부를 만들고, 빈 파일·깨진 파일·꺼진 서버를 견딘다", async () => {
  const write = (name, text) => {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, text);
    return file;
  };
  const registry = await loadToolServerRegistry([
    { provider: "claude", file: write("claude.json", JSON.stringify({ mcpServers: { blender: BLENDER, off: { command: "x", disabled: true } } })) },
    { provider: "antigravity", file: write("agy.json", JSON.stringify({ mcpServers: { blender: { command: "other" }, docs: { url: "", serverUrl: "https://example.com/mcp" }, "": { command: "x" } } })) },
    { provider: "empty", file: write("empty.json", "") },
    { provider: "null", file: write("null.json", JSON.stringify({ mcpServers: null })) },
    { provider: "broken", file: write("broken.json", "{") },
    { provider: "none", file: path.join(tmpDir, "missing.json") },
  ]);
  assert.deepEqual([...registry.keys()], ["blender", "docs"]);
  assert.deepEqual(registry.get("blender").owners, ["claude", "antigravity"]);
  assert.equal(registry.get("blender").config.command, "blender-mcp");
  assert.equal(registry.get("docs").config.type, "http");

  const pick = (provider, supported) =>
    selectToolServers({ names: ["blender"], provider, supported, registry: blenderRegistry(), existing: {} });
  assert.deepEqual(pick("codex", true), { attach: { blender: BLENDER }, missing: [] });
  assert.deepEqual(pick("claude", true), { attach: {}, missing: [] });
  assert.deepEqual(pick("codex", false), { attach: {}, missing: ["blender"] });
});

test("29. 워커 세션에 도구를 붙이고, retryOf와 작성자 추적이 다음 배정에 반영된다", async () => {
  const home = path.join(tmpDir, "home");
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { blender: BLENDER } }));
  const savedEnv = { ...process.env };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: "" });

  // 자동 예비 후보를 끄면 저장된 4순위에서 재시도가 끝나야 합니다.
  const settings = { ...baseSettings(), autoFallbacks: false };
  let settingsListener;
  const hooks = new Map();
  const rpcs = new Map();
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "r", values: settings }),
      subscribe: (listener) => {
        settingsListener = listener;
        return () => {};
      },
    }),
    handle: (contract, handler) => rpcs.set(contract.name, handler),
    addHook: (name, handler) => hooks.set(name, handler),
  });
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: FULL_HOST_PROVIDERS }),
      listUsage: async () => ({ fetchedAt: "2026-12-30T03:00:00Z", providers: [] }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: () => ({
        refresh: async () => ({ agent: { provider: "claude", model: "claude-opus-5-6", labels: {} } }),
      }),
    },
  };
  const open = (overrides) =>
    hooks.get("agent.open.before")(
      {
        request: {
          purpose: "interactive",
          reason: "create",
          agentId: "ag",
          workspaceId: "wks_test",
          provider: "codex",
          background: false,
          labels: {},
          capabilities: { tools: true, appendSystemPrompt: true, mcpServers: true },
          tools: [],
          mcpServers: {},
          ...overrides,
        },
      },
      { paseo },
    );

  try {
    const worker = { labels: { "orchestra.role": "worker", "orchestra.category": "blender-3d" } };
    const attached = await open({ ...worker, agentId: "w1", mcpServers: { keep: BLENDER } });
    assert.deepEqual(attached.mcpServers, { keep: BLENDER, blender: BLENDER });
    assert.deepEqual((await open({ ...worker, agentId: "w2", provider: "claude" })).mcpServers, {});
    const offWorkspace = await open({ ...worker, agentId: "w4", workspaceId: "wks_off" });
    assert.deepEqual(offWorkspace.mcpServers, {});
    const forged = await open({
      labels: { ...worker.labels, "orchestra.category": "coding", "orchestra.tools": "blender" },
      agentId: "w5",
    });
    assert.deepEqual(forged.mcpServers, {});
    const unsupported = await open({
      ...worker,
      agentId: "w3",
      capabilities: { tools: true, appendSystemPrompt: true, mcpServers: false },
    });
    assert.deepEqual(unsupported.mcpServers, {});
    assert.match(unsupported.appendSystemPrompt.join(), /blender.*붙이지 못했습니다/);

    const catalog = await rpcs.get("orchestrator.catalog")({}, { paseo });
    assert.deepEqual(catalog.toolServers, [{ name: "blender", owners: ["claude"] }]);
    assert.doesNotMatch(JSON.stringify(catalog), /secret/);

    const tool = (await open({ agentId: "main" })).tools.find(
      (t) => t.name === "resolve_orchestrator_route",
    );
    const call = async (input, id = "main") =>
      tool.execute(
        { taskSummary: "테스트", ...input },
        { agent: { id, provider: "claude", workspaceId: "wks_test" }, paseo },
      );
    const provider = (result) => result.structuredContent.createAgentArgs.provider;

    const first = await call({ category: "coding" });
    const second = await call({ category: "coding", retryOf: first.structuredContent.routeId });
    const third = await call({ category: "coding", retryOf: second.structuredContent.routeId });
    const fourth = await call({ category: "coding", retryOf: third.structuredContent.routeId });
    assert.deepEqual([first, second, third, fourth].map(provider), [
      "claude/claude-opus-5-6",
      "antigravity/gemini-4-neon",
      "codex/gpt-6.3-astra",
      "antigravity/claude-sonnet-5-5",
    ]);
    const exhausted = await call({ category: "coding", retryOf: fourth.structuredContent.routeId });
    assert.equal(exhausted.structuredContent.code, "all_candidates_unavailable");

    const foreign = await call({ category: "coding", retryOf: first.structuredContent.routeId }, "other");
    assert.equal(foreign.isError, true);

    const mismatched = await call({ category: "debug", retryOf: first.structuredContent.routeId });
    assert.equal(mismatched.isError, true);

    // 소진된 지갑은 이후 재시도에도 이어집니다.
    const quotaRetry = await call({
      category: "coding",
      retryOf: first.structuredContent.routeId,
      failedQuotaPools: ["gemini"],
    });
    assert.equal(provider(quotaRetry), "codex/gpt-6.3-astra");
    const afterQuota = await call({ category: "coding", retryOf: quotaRetry.structuredContent.routeId });
    assert.match(JSON.stringify(afterQuota.structuredContent.skipped), /쿼터 풀\(gemini\) 소진/);

    // 일반 세션에서 확인한 도구 미지원 정보가 다음 배정에 반영됩니다.
    const gpuRetry = await call({
      category: "blender-3d",
      excludeCandidates: ["claude/claude-opus-5-6"],
    }, "tools");
    assert.equal(gpuRetry.isError, undefined);
    await open({
      agentId: "plain",
      provider: "antigravity",
      capabilities: { tools: true, appendSystemPrompt: true, mcpServers: false },
    });
    const viaCodex = await call({
      category: "blender-3d",
      retryOf: gpuRetry.structuredContent.routeId,
    }, "tools");
    assert.equal(provider(viaCodex), "codex/gpt-6.1-terra");
    const skipped = await call({
      category: "blender-3d",
      retryOf: viaCodex.structuredContent.routeId,
    }, "tools");
    assert.equal(skipped.structuredContent.code, "all_candidates_unavailable");
    assert.match(JSON.stringify(skipped.structuredContent.skipped), /붙일 수 없음/);

    // 화면 작업을 맡긴 적이 있으면 작성자를 추측하지 않고 되묻습니다.
    await call({ category: "ui-web" }, "delegator");
    assert.equal(
      tool.input.safeParse({ category: "code-review", taskSummary: "x", authorModels: [" "] }).success,
      false,
    );
    const unclear = await call({ category: "code-review" }, "delegator");
    assert.equal(unclear.isError, true);
    assert.match(unclear.text, /authorModels[\s\S]*claude\/claude-opus-5-6/);
    const review = await call(
      { category: "code-review", authorModels: ["antigravity/gemini-4-neon"] },
      "delegator",
    );
    assert.equal(provider(review), "claude/claude-opus-5-6");

    // GPU 작업 두 건을 동시에 요청해도 한 건만 배정합니다.
    const parallel = await Promise.all([
      call({ category: "blender-3d" }, "p1"),
      call({ category: "image-generate" }, "p2"),
    ]);
    assert.deepEqual(parallel.map((r) => r.structuredContent.ok).sort(), [false, true]);
    const solo = await call({ category: "code-review" }, "solo");
    assert.equal(provider(solo), "antigravity/gemini-4-neon");

    // 실행 결과는 워커만 집계하고, 한도 오류가 난 모델은 다음 배정에서 쉽니다.
    const failed = { kind: "failed", error: { message: "usage limit reached" } };
    const endTurn = (id, outcome) => hooks.get("agent.turn.after")({ agent: { id }, outcome }, { paseo });
    const readHealth = async () =>
      (await rpcs.get("orchestrator.catalog")({}, { paseo })).workerHealth;
    await endTurn("main", failed);
    assert.deepEqual(await readHealth(), []);
    await endTurn("w1", failed);
    const [health] = await readHealth();
    assert.equal(health.providerModel, "claude/claude-opus-5-6");
    assert.ok(health.cooldownUntil);
    assert.equal(provider(await call({ category: "coding" }, "after")), "antigravity/gemini-4-neon");
    const reset = await rpcs.get("orchestrator.reset-health")({}, { paseo });
    assert.deepEqual(reset.remaining, []);
    assert.equal(provider(await call({ category: "coding" }, "after")), "claude/claude-opus-5-6");

    const leadPrompt = async () => (await open({ agentId: "main" })).appendSystemPrompt.join();
    assert.match(await leadPrompt(), /\[ORCHESTRATOR_LEAD\]/);
    settings.delegationMode = "manual";
    settingsListener({ status: "ready", revision: "r2", values: settings });
    assert.doesNotMatch(await leadPrompt(), /ORCHESTRATOR_LEAD/);
  } finally {
    cleanup();
    process.env = savedEnv;
  }
});

test("30. 메인 모델과 배정 모델의 관계를 알리고, 검수에는 직접 처리하라고 권하지 않는다", () => {
  const callerModel = "claude/claude-opus-5-6";
  assert.equal(route("git", { callerModel }).delegationKind, "downshift");
  assert.equal(route("search", { callerModel }).delegationKind, "cross-vendor");
  assert.match(route("coding", { callerModel }).callerAdvice, /직접 처리/);
  assert.equal(route("coding").delegationKind, "standard");

  // 같은 앱에서 돌더라도 만든 회사가 다르면 교차로 봅니다.
  const viaAntigravity = route("coding", {
    callerModel: "antigravity/gemini-4-neon",
    excludeCandidates: ["claude/claude-opus-5-6", "antigravity/gemini-4-neon"],
  });
  assert.equal(viaAntigravity.createAgentArgs.provider, "antigravity/claude-sonnet-5-5");
  assert.notEqual(viaAntigravity.delegationKind, "standard");

  const review = route("code-review", {
    callerModel,
    excludeCandidates: ["antigravity/gemini-4-neon"],
  });
  assert.equal(review.delegationKind, "same-model");
  assert.equal(review.callerAdvice, undefined);
});

test("31. 연속 실패한 모델은 쉬게 하되, 한도가 없는 모델로 되돌아가거나 작업을 막지 않는다", () => {
  const t0 = Date.parse("2026-12-30T10:00:00Z");
  const neon = "antigravity/gemini-4-neon";
  const crash = { kind: "failed", error: { message: "executor crash" } };
  const tracker = new WorkerHealthTracker();
  tracker.startTurn("w1", t0);
  tracker.registerWorker("w1", neon);
  tracker.recordTurnOutcome("w1", crash, t0 + 1000);
  tracker.recordTurnOutcome("w1", { kind: "canceled" }, t0 + 1500);
  tracker.recordTurnOutcome("w1", crash, t0 + 2000);
  assert.deepEqual(tracker.getUnhealthyModels(t0 + 2000), {});
  tracker.recordTurnOutcome("w1", crash, t0 + 3000);
  assert.equal(tracker.getSnapshots(t0 + 3000)[0].avgDurationMs, 1000);

  const nowMs = t0 + 4000;
  const unhealthyModels = tracker.getUnhealthyModels(nowMs);
  const rerouted = route("search", { unhealthyModels, nowMs });
  assert.equal(rerouted.rank, 2);
  assert.match(rerouted.skipped[0].reason, /쉬는 중: executor crash/);
  const disabled = { ...baseSettings(), autoCircuitBreaker: false };
  assert.equal(route("search", { settings: disabled, unhealthyModels, nowMs }).rank, 1);

  const rest = { consecutiveFailures: 3, cooldownUntilMs: nowMs + 60_000 };
  const allResting = Object.fromEntries(
    DEFAULT_CATEGORIES.find((c) => c.id === "search").candidates.map((c) => [
      `${c.provider}/${c.model}`,
      rest,
    ]),
  );
  const retried = route("search", { unhealthyModels: allResting, nowMs });
  assert.equal(retried.rank, 1);
  assert.match(retried.warnings.join(), /최근 실패한 모델/);
  const drained = route("search", {
    unhealthyModels: allResting,
    failedQuotaPools: ["gemini"],
    nowMs,
  });
  assert.equal(drained.rank, 2);

  // 이미 탈락 사유가 기록된 같은 회사 후보를 두 번 적지 않습니다.
  const review = route("code-review", {
    authorModels: [neon],
    unhealthyModels: { "claude/claude-opus-5-6": rest },
    failedQuotaPools: ["gemini", "antigravity-3p"],
    nowMs,
  });
  assert.equal(review.createAgentArgs.provider, "claude/claude-opus-5-6");
  assert.deepEqual(review.skipped.map((entry) => entry.rank).sort(), [1, 3, 4]);

  // 쉬기 전에 시작한 턴의 성공으로는 휴식을 풀지 않습니다.
  for (const [startedAt, resting] of [[t0, 1], [nowMs, 0]]) {
    tracker.startTurn("w1", startedAt);
    tracker.recordTurnOutcome("w1", { kind: "completed" }, nowMs + 1000);
    assert.equal(Object.keys(tracker.getUnhealthyModels(nowMs)).length, resting);
  }
});

test("32. 검수·탐색 작업에는 읽기 전용 지시만 붙고, 새 카테고리는 확인 방식을 추정한다", () => {
  for (const id of ["code-review", "code-explore"]) {
    const { briefPrefix, nextSteps } = route(id);
    assert.match(briefPrefix, /읽기 전용/);
    assert.doesNotMatch(briefPrefix, /고친 뒤 다시 확인|첫 줄 형식/);
    assert.doesNotMatch(nextSteps.join(), /"검증:" 줄/);
  }
  const infer = (label, description = "") =>
    inferVerification({ id: "custom", label, description, requiresLocalGpu: false });
  assert.equal(infer("3D 출력 검수", "블렌더 메시 확인"), "visual");
  assert.equal(infer("코드 리뷰", "변경 사항 검수"), "audit");
});

test("등록된 순위·수동 지정·전용 작업 규칙을 유지하고 미등록 설계 작업만 임시로 순위를 만든다", () => {
  const settings = baseSettings();
  const original = structuredClone(settings);
  const plan = (query, title, details) => planRouteCategory(settings, FULL_HOST_PROVIDERS, query, title, details);
  for (const [query, summary, id] of [
    ["auto", "KiCad 회로도 설계", "auto-pcb"],
    ["PCB", "배선 최적화", "auto-pcb"],
    ["자동", "FreeCAD 3D 모델링", "auto-cad"],
    ["산업 디자인", "기계 설계 CAD", "auto-cad"],
  ]) {
    const result = plan(query, summary);
    const category = result.settings.categories.at(-1);
    assert.equal(result.categoryQuery, id);
    assert.equal(category.id, id);
    assert.equal(category.candidates[0].model, "gpt-6.3-astra");
    assert.equal(category.verification, "visual");
    assert.equal(category.requiresLocalGpu, false);
  }
  assert.equal(plan("auto", "도면 작성", "KiCad로 PCB를 그려주세요").categoryQuery, "auto-pcb");
  assert.equal(plan("auto", "Blender로 기판 모델링").categoryQuery, "blender-3d");
  assert.equal(plan("auto", "이미지 배경 제거").categoryQuery, "image-edit");
  assert.equal(plan("auto", "구현 코드 검수").categoryQuery, "code-review");
  assert.equal(plan("coding", "PCB 배선").categoryQuery, "coding");
  assert.equal(plan("image", "PCB 배선").categoryQuery, "image");
  assert.deepEqual(settings, original);
  const off = { ...settings, autoFallbacks: false };
  assert.equal(planRouteCategory(off, FULL_HOST_PROVIDERS, "PCB", "기판").settings, off);
  const custom = { ...settings, categories: [...settings.categories, {
    ...settings.categories[0], id: "my-board", aliases: ["pcb"],
  }] };
  assert.equal(planRouteCategory(custom, FULL_HOST_PROVIDERS, "auto", "기판 설계").categoryQuery, "my-board");
});

test("미분류 분야도 모델 설명의 전문 용어와 현재 사용 가능 여부로 순위를 만든다", () => {
  const specialist = { provider: "future", enabled: true, status: "ready", models: [
    { id: "orbit-pro", label: "Pro", description: "spectroscopy astronomy" },
  ] };
  const pick = (status) => planRouteCategory(baseSettings(),
    [...FULL_HOST_PROVIDERS, { ...specialist, status }], "auto", "astronomy spectroscopy",
  ).settings.categories.at(-1);
  assert.equal(pick("ready").id, "auto-general");
  assert.equal(pick("ready").candidates[0].provider, "future");
  assert.ok(pick("offline").candidates.every((c) => c.provider !== "future"));
});

test("33. 다른 플러그인도 배정 연결로 같은 한도·최근 실패·GPU 기준을 적용받는다", async () => {
  const hooks = new Map();
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "r", values: baseSettings() }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name, handler) => hooks.set(name, handler),
  });
  const workspaces = { off: "wks_off" };
  const created = new Map();
  let listDelay = 0;
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: FULL_HOST_PROVIDERS }),
      listUsage: async () => ({ fetchedAt: "2026-12-30T03:00:00Z", providers: [] }),
    },
    agents: {
      list: async () => {
        await new Promise((resolve) => setTimeout(resolve, listDelay));
        return { entries: [], pageInfo: { hasMore: false } };
      },
      ref: (id) => ({
        refresh: async () => ({
          agent: { provider: "claude", model: "claude-opus-5-6", labels: created.get(id) ?? {}, workspaceId: workspaces[id] ?? "wks_test" },
        }),
      }),
    },
  };
  const ask = (message) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(routeLinkPath());
      let text = "";
      socket.on("connect", () => socket.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`));
      socket.on("data", (chunk) => (text += chunk));
      socket.on("error", reject);
      socket.on("close", () => resolve(JSON.parse(text)));
    });
  const route = (category, extra = {}) =>
    ask({ type: "route", callerAgentId: "studio", category, taskSummary: "작업", ...extra });
  const model = ({ choice }) => `${choice.provider}/${choice.model}`;

  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await route("coding")).status, "unready");
    const failed = { kind: "failed", error: { message: "usage limit reached" } };
    await hooks.get("agent.turn.after")({ agent: { id: "none" }, outcome: failed }, { paseo });

    const coding = await route("coding");
    assert.equal(model(coding), "claude/claude-opus-5-6");
    assert.match(coding.rules.join(), /결과 확인/);
    assert.doesNotMatch(coding.rules.join(), /첫 줄 형식|ORCHESTRA_WORKER/);
    assert.equal((await route("coding", { callerAgentId: "off" })).status, "inactive");
    assert.equal((await route("없는 유형")).labels["orchestra.category"], "auto-general");
    const pcb = await route("auto", { taskSummary: "PCB 설계" });
    assert.equal(model(pcb), "codex/gpt-6.3-astra");
    assert.match(pcb.rules.join(), /ERC·DRC/);
    const spare = await route("pcb", { failures: [{ model: model(pcb), error: "usage limit reached" }] });
    assert.notEqual(spare.choice.provider, "codex");
    assert.equal((await ask("{")).status, "inactive");
    assert.equal(model(await route("code-review", { authorModels: ["claude/claude-opus-5-6"] })), "antigravity/gemini-4-neon");

    // 한도 소진으로 실패하면 같은 지갑을 쓰는 모델도 건너뜁니다.
    const failures = [
      { model: "antigravity/gemini-4-neon", error: "usage limit reached" },
      { model: "claude/claude-opus-5-6", error: "connection timeout" },
    ];
    const gpu = await route("blender-3d", { failures, excludeCandidates: failures.map((entry) => entry.model) });
    assert.equal(model(gpu), "codex/gpt-6.1-terra");

    // 앞에서 예약한 GPU 자리를 돌려주어야 다음 작업이 시작됩니다.
    assert.equal((await route("image-generate")).status, "busy");
    assert.equal((await route("auto", { taskSummary: "Blender 3D 모델링" })).status, "busy");
    await ask({ type: "release", routeId: gpu.routeId });
    const image = await route("image-generate");
    assert.equal(image.status, "ok");

    // 에이전트를 만들지 못한 실패가 이어지면 그 모델을 쉬게 합니다.
    for (let count = 0; count < 3; count += 1) {
      const { routeId, ...assigned } = await route("coding");
      assert.equal(model(assigned), "claude/claude-opus-5-6");
      await ask({ type: "release", routeId, error: "spawn failed" });
    }
    assert.equal(model(await route("coding")), "antigravity/gemini-4-neon");

    // 실행하지 않고 돌려준 배정은 작성자로 남지 않습니다.
    const unused = await route("ui-web", { callerAgentId: "author" });
    await ask({ type: "release", routeId: unused.routeId });
    assert.equal((await route("code-review", { callerAgentId: "author" })).status, "ok");

    // 배정을 기다리다 끊으면 예약도 풀립니다.
    await ask({ type: "release", routeId: image.routeId });
    await new Promise((resolve) => {
      const socket = net.connect(routeLinkPath(), () => {
        socket.write(`${JSON.stringify({ type: "route", callerAgentId: "studio", category: "blender-3d", taskSummary: "작업" })}\n`);
        setTimeout(() => socket.destroy(), 20);
      });
      socket.on("close", resolve);
      listDelay = 80;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    listDelay = 0;
    const first = await route("blender-3d", { excludeCandidates: ["claude/claude-opus-5-6"] });
    assert.equal(first.status, "ok");

    // 에이전트가 생기는 순간과 겹쳐 읽은 목록에 그 에이전트가 없어도 GPU를 두 번 배정하지 않습니다.
    listDelay = 60;
    const overlapping = route("image-generate");
    await new Promise((resolve) => setTimeout(resolve, 30));
    created.set("gpu-1", { "orchestra.role": "worker", "orchestra.route": first.routeId });
    await hooks.get("agent.create.after")({ agent: { id: "gpu-1", workspaceId: "wks_test" } }, { paseo });
    assert.equal((await overlapping).status, "busy");
    listDelay = 0;
    const afterFinish = await route("image-generate");
    assert.equal(afterFinish.status, "ok");

    // 팀장은 배정 도구 없이 열리고, 결과는 집계됩니다.
    const lead = { "orchestra.role": "lead", "orchestra.route": "rt_lead" };
    const opened = await hooks.get("agent.open.before")(
      { request: { purpose: "interactive", reason: "create", agentId: "lead", workspaceId: "wks_test", labels: lead, capabilities: { tools: true }, tools: [] } },
      { paseo },
    );
    assert.equal(opened, undefined);

    assert.equal((await ask("가".repeat(70_000))).status, "inactive");
    const all = await Promise.all([route("coding"), route("coding", { excludeCandidates: ["x/y"] })]);
    assert.deepEqual(all.map(({ status }) => status), ["ok", "ok"]);
  } finally {
    cleanup();
  }
});

test("34. 답변 내용까지 읽어 오류·빈 응답·검증 실패를 완료와 구분한다", () => {
  const done = { kind: "completed" };
  const say = (...texts) => texts.map((text) => ({ type: "assistant_message", text }));
  const judge = (items, verification = "code", outcome = done) => judgeWorkerTurn(outcome, items, verification);

  // 2026-12-30 Gemini Carbon이 멈췄을 때 완료로 알려진 답변
  const crashed = judge(say("조사 중입니다.", "⚠ NOT_FOUND (code 404): Requested entity was not found."));
  assert.equal(crashed.verdict.kind, "failed");
  assert.match(crashed.text, /조사 중입니다/);
  assert.equal(judge(say("서버가 NOT_FOUND (code 404)를 돌려주는 문제를 고쳤습니다.")).verdict.kind, "completed");
  assert.equal(judge([{ type: "tool_call" }]).verdict.kind, "failed");
  assert.equal(judge([{ type: "error", message: "stream closed" }]).verdict.error.message, "stream closed");
  assert.equal(judge([], "code", { kind: "canceled" }).verdict.kind, "canceled");
  assert.match(judge(say("일부 진행"), "code", { kind: "failed", error: { message: "x" } }).verdict.error.message, /x/);

  // 답변을 읽지 못한 것은 실패의 근거가 아닙니다.
  assert.equal(judge([]).verdict.kind, "completed");

  assert.equal(judge(say("검증: 통과 — npm test 36개")).verdict.note, "검증 통과 — npm test 36개");
  for (const line of ["검증: 실패 — 2개 실패", "**검증: 미실시** — 도구 꺼짐", "- 검증： 실패"]) {
    assert.equal(judge(say(`${line}\n\n상세`)).verdict.kind, "unverified", line);
  }
  assert.match(judge(say("끝났습니다.")).verdict.note, /검증 결과를 적지 않았습니다/);
  for (const line of ["통과하지 못했습니다. 두 테스트 실패", "실패한 테스트 없음. 40개 통과", "통과 못함"]) {
    const { verdict } = judge(say(`검증: ${line}`));
    assert.equal(verdict.kind, "unverified", line);
    assert.match(verdict.note, /해석하지 못했습니다/);
  }
  assert.equal(judge(say("검증: 실패 ❌ — 테스트 2개 실패")).verdict.note, "검증 실패 ❌ — 테스트 2개 실패");
  const template = "검증: 통과 | 실패 | 미실시 — 근거";
  assert.equal(judge(say("검증: 실패 — 원인", `형식은 "${template}"입니다.\n${template}`)).verdict.kind, "unverified");
  assert.equal(judge(say(template)).verdict.unconfirmed, true);
  assert.match(judge(say("검증: 통과 — 1차\n검증: 실패 — 최종 빌드 실패")).verdict.note, /실패 — 최종/);
  assert.equal(judge(say("⚠ INTERNAL (code 500): 서버 오류가 발생했습니다."), "none").verdict.kind, "failed");
  for (const line of ["통과", "✅ 통과 (npm test)", "통과. 40개", "`통과` - 확인"]) {
    assert.match(judge(say(`검증: ${line}`)).verdict.note, /^검증 (✅ )?통과/, line);
  }

  for (const text of [
    "⚠ Unknown model ID: gemini-4-neon",
    "You’ve hit your usage limit. Upgrade to Pro or try again at 4:44 PM.",
    "[System Error] You’ve hit your usage limit.\n\ncode: usageLimitExceeded",
  ]) {
    assert.equal(judge(say(text)).verdict.kind, "failed", text);
  }
  assert.equal(judge(say("⚠ INTERNAL (code 500): Failed to open C:/작업/test.ts")).verdict.kind, "failed");
  for (const text of [
    "NOT_FOUND (code 404) 오류를 수정했고 회귀 테스트를 통과했습니다.",
    "NOT_FOUND (code 404): 원인을 찾아 고쳤습니다.",
    "Unknown model ID 오류를 고쳤습니다.",
    "You’ve reached your goal. All tests passed.",
    "You’ve hit your usage limit라는 문구를 처리했습니다.",
  ]) {
    assert.equal(judge(say(text)).verdict.kind, "completed", text);
  }
  const brokenOff = [...say("확인하는 중입니다."), { type: "error", message: "stream closed" }];
  assert.equal(judge(brokenOff).verdict.kind, "failed");
  assert.equal(judge([...brokenOff, ...say("다시 연결해 마쳤습니다.")]).verdict.kind, "completed");
  assert.equal(judgeWorkerTurn(done, [{ type: "tool_call" }], "code", 1).verdict.kind, "completed");
  assert.equal(judge(say("지적 사항 없음"), "audit").verdict.note, "완료");
  const trailing = judge(say("준비", "검증: 실패 — 원인", "정리도 마쳤습니다."));
  assert.equal(trailing.verdict.kind, "unverified");
  assert.equal(trailing.text, "검증: 실패 — 원인\n\n정리도 마쳤습니다.");
});

test("35. 거부된 모델은 바로 쉬고, 한도 소진은 같은 지갑 전체에 적용된다", () => {
  const t0 = Date.parse("2026-12-30T10:00:00Z");
  const opus = "claude/claude-opus-5-6";
  const pools = (tracker, at = t0) => Object.keys(tracker.getRestingPools(at));

  for (const error of ["Unknown model ID: gemini-4-neon", "⚠ NOT_FOUND (code 404): Requested entity was not found."]) {
    const tracker = new WorkerHealthTracker();
    tracker.recordFailure("antigravity/gemini-4-neon", error, t0);
    assert.deepEqual(Object.keys(tracker.getUnhealthyModels(t0)), ["antigravity/gemini-4-neon"]);
    assert.deepEqual(pools(tracker), []);
  }

  const tracker = new WorkerHealthTracker();
  tracker.registerWorker("old", opus);
  tracker.registerWorker("new", opus);
  tracker.startTurn("old", t0 - 1000);
  tracker.recordFailure(opus, "usage limit reached", t0);
  assert.deepEqual(pools(tracker), ["claude"]);
  const restingPools = tracker.getRestingPools(t0);
  assert.equal(route("translate", { restingPools, nowMs: t0 }).createAgentArgs.provider, "antigravity/gemini-4-neon");
  const off = { ...baseSettings(), autoCircuitBreaker: false };
  assert.equal(route("translate", { settings: off, restingPools, nowMs: t0 }).rank, 1);

  // 한도가 떨어지기 전에 시작한 턴이 끝나도 지갑은 계속 쉽니다.
  tracker.recordTurnOutcome("old", { kind: "completed" }, t0 + 1000);
  assert.deepEqual(pools(tracker), ["claude"]);
  tracker.startTurn("new", t0 + 2000);
  tracker.recordTurnOutcome("new", { kind: "completed" }, t0 + 3000);
  assert.deepEqual(pools(tracker), []);

  for (const [model, error] of [["claude/claude-fable-5-2", "usage limit reached"], [opus, "429 too many requests"], [opus, "RESOURCE_EXHAUSTED (code 429): Too many requests."]]) {
    const single = new WorkerHealthTracker();
    single.recordFailure(model, error, t0);
    assert.deepEqual([Object.keys(single.getUnhealthyModels(t0)), pools(single)], [[model], []]);
  }

  // 2026-12-30 Codex가 실제로 돌려준 문구
  const codexLimit = new WorkerHealthTracker();
  codexLimit.registerWorker("review", "codex/gpt-6.3-astra");
  const message = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro) or try again at 4:44 PM.";
  codexLimit.recordTurnOutcome("review", { kind: "failed", error: { code: "usageLimitExceeded", message } }, t0);
  assert.deepEqual(pools(codexLimit), ["codex"]);
  const planB = route("code-review", {
    authorModels: [opus],
    providerMap: { ...readyProviders(), codex: { status: "ready", enabled: true } },
    excludeCandidates: ["antigravity/gemini-4-neon"],
    restingPools: codexLimit.getRestingPools(t0),
    nowMs: t0,
  });
  assert.match(planB.skipped.find((entry) => entry.rank === 3).reason, /쉬는 중.*usage limit/);

  // 검증 미통과는 모델 장애로 보지 않습니다.
  tracker.registerWorker("w", "codex/gpt-6.3-astra");
  for (let count = 0; count < 4; count += 1) {
    tracker.recordTurnOutcome("w", { kind: "unverified" }, t0);
  }
  assert.deepEqual(tracker.getUnhealthyModels(t0), {});
  assert.equal(tracker.getSnapshots(t0).find((h) => h.providerModel.startsWith("codex")).unverifiedCount, 4);
});

test("36. delegate_task는 거부된 모델을 건너뛰어 작업자를 만들고, 판정과 보고를 메인에 보낸다", async () => {
  const hooks = new Map();
  const cleanup = contribute({
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "r", values: baseSettings() }),
      subscribe: () => () => {},
    }),
    handle: () => {},
    addHook: (name, handler) => hooks.set(name, handler),
  });
  const main = { id: "main", provider: "claude", workspaceId: "wks_test", cwd: "C:/work", parentAgentId: null };
  const agents = new Map([["main", { provider: "claude", model: "claude-opus-5-6", labels: {} }]]);
  const created = [];
  const sent = [];
  const archived = [];
  let entries = [];
  let createError = (options) =>
    options.config.provider === "claude/claude-opus-5-6" ? new Error("Unknown model ID") : null;
  let landsAnyway = false;
  let lookupFails = false;
  const paseo = {
    providers: {
      snapshot: async () => ({ entries: FULL_HOST_PROVIDERS }),
      listUsage: async () => ({ fetchedAt: "2026-12-30T03:00:00Z", providers: [] }),
    },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      create: async (options) => {
        const error = createError(options);
        if (!error || landsAnyway) {
          const [provider, model] = options.config.provider.split("/");
          agents.set(options.agentId, { provider, model, labels: options.labels, status: "running" });
          created.push(options);
        }
        if (error) throw error;
      },
      ref: (id) => ({
        refresh: async () => {
          if (lookupFails && id !== "main") throw new Error("connection lost");
          return agents.has(id) ? { agent: agents.get(id) } : null;
        },
        archive: async () => archived.push(id),
        send: async (text, options) => sent.push({ id, text, options }),
        timeline: { refetch: async () => ({ entries }), append: async () => {} },
      }),
    },
  };
  const end = (id, text, { outcome = { kind: "completed" }, parentAgentId = "main" } = {}) => {
    entries = [
      { turnId: "old", item: { type: "assistant_message", text: "검증: 통과 — 이전 턴" } },
      { turnId: "t1", item: { type: "assistant_message", text } },
    ];
    return hooks.get("agent.turn.after")(
      { agent: { id, title: "로그인 수정", parentAgentId }, turnId: "t1", outcome },
      { paseo },
    );
  };

  try {
    const opened = await hooks.get("agent.open.before")(
      {
        request: {
          purpose: "interactive", reason: "create", agentId: "main", workspaceId: "wks_test", provider: "claude",
          background: false, labels: {}, capabilities: { tools: true, appendSystemPrompt: true }, tools: [],
        },
      },
      { paseo },
    );
    assert.match(opened.appendSystemPrompt.join(), /delegate_task/);
    const tool = opened.tools.find((t) => t.name === "delegate_task");
    const delegate = (input, agent = main) =>
      tool.execute(
        tool.input.parse({ category: "coding", title: "로그인 수정", instructions: "C:/work/login.ts를 고치세요.", ...input }),
        { agent, paseo, signal: new AbortController().signal },
      );

    const first = await delegate();
    assert.equal(first.structuredContent.providerModel, "antigravity/gemini-4-neon");
    assert.match(first.text, /claude\/claude-opus-5-6: Unknown model ID/);
    const [worker] = created;
    assert.deepEqual([worker.parent, worker.cwd, worker.config.modeId], ["main", "C:/work", "full-access"]);
    assert.match(worker.prompt, /^\[ORCHESTRA_WORKER\][\s\S]*첫 줄 형식[\s\S]*login\.ts를 고치세요\.$/);

    // 거부된 모델은 다음 작업에서도 바로 건너뜁니다.
    const second = await delegate();
    assert.equal(second.structuredContent.providerModel, "antigravity/gemini-4-neon");
    assert.match(second.text, /쉬는 중: Unknown model ID/);
    assert.deepEqual(second.structuredContent.refusals, []);

    await end(worker.agentId, "검증: 통과 — npm test\n고쳤습니다.");
    assert.deepEqual([sent[0].id, sent[0].options], ["main", { activeTurnBehavior: "queue" }]);
    assert.match(sent[0].text, /판정: 검증 통과 — npm test[\s\S]*고쳤습니다\./);
    assert.doesNotMatch(sent[0].text, /이전 턴/);

    await end(worker.agentId, "⚠ NOT_FOUND (code 404): Requested entity was not found.");
    assert.match(sent[1].text, /판정: 실패 — ⚠ NOT_FOUND/);
    const routeId = /retryOf "(rt_\w+)"/.exec(sent[1].text)[1];
    assert.equal(routeId, first.structuredContent.routeId);
    assert.equal((await delegate({ retryOf: routeId })).structuredContent.providerModel, "codex/gpt-6.3-astra");

    // 응답만 늦은 생성은 같은 작업을 다시 맡기지 않습니다.
    const before = created.length;
    createError = () => new Error("request timed out (429 ms)");
    landsAnyway = true;
    assert.equal((await delegate()).isError, undefined);
    assert.equal(created.length, before + 1);

    // 만들어졌는지 확인할 수 없으면 다음 순위로 넘어가지 않고, 확인한 뒤에는 바로 다시 맡길 수 있습니다.
    landsAnyway = false;
    const author = { ...main, id: "author" };
    agents.set("author", agents.get("main"));
    const unsure = await delegate({ category: "image-generate" }, author);
    assert.equal(unsure.isError, true);
    assert.match(unsure.text, /만들어졌는지 확인하지 못했습니다/);
    assert.equal(created.length, before + 1);
    createError = () => null;
    assert.equal((await delegate({ category: "code-review" }, author)).isError, undefined);
    assert.match((await delegate({ category: "image-generate" }, author)).text, /gpu_busy/);
    const again = await delegate({ category: "image-generate", retryOf: /retryOf "(rt_\w+)"/.exec(unsure.text)[1] }, author);
    assert.equal(again.isError, undefined);
    // 처음 요청이 뒤늦게 시작되면 중복 작업자를 보관합니다.
    const late = { "orchestra.role": "worker", "orchestra.route": /retryOf "(rt_\w+)"/.exec(unsure.text)[1] };
    agents.set("late", { provider: "claude", model: "claude-opus-5-6", labels: late });
    await hooks.get("agent.create.after")({ agent: { id: "late", workspaceId: "wks_test" } }, { paseo });
    assert.deepEqual(archived, ["late"]);
    await hooks.get("agent.create.after")({ agent: { id: again.structuredContent.agentId, workspaceId: "wks_test" } }, { paseo });

    // 데몬이 거부를 확정하면 오류 문구를 몰라도 다음 순위로 넘어갑니다.
    createError = (options) => {
      if (!options.config.provider.startsWith("codex/")) {
        options.onEvent({ phase: "failed" });
        return new Error("처음 보는 오류");
      }
      return null;
    };
    assert.equal((await delegate({ category: "debug" })).structuredContent.providerModel, "codex/gpt-6.3-astra");

    // 모두 거부되면 이유를 모아 알립니다. 한 모델의 호출 제한은 같은 지갑의 다른 모델을 막지 않습니다.
    createError = (options) => {
      options.onEvent({ phase: "failed" });
      return new Error("429 too many requests");
    };
    const refused = await delegate({ category: "git" });
    assert.equal(refused.isError, true);
    // 저장 4개 + Claude·Gemini·Codex 예비 각 1개. 거부될 때마다 예비 후보가 늘면 안 됩니다.
    const attempted = [...refused.text.matchAll(/^- (\S+): 429 too many requests$/gm)].map((m) => m[1]);
    assert.equal(attempted.length, 7);
    assert.equal(new Set(attempted).size, 7);
    assert.ok(attempted.some((key) => key.startsWith("codex/")));
    assert.doesNotMatch(refused.text, /쿼터 풀/);

    // create_agent로 만든 작업자는 완료로 잘못 알려진 오류만 바로잡고, Studio 작업자는 건드리지 않습니다.
    const count = sent.length;
    const role = { "orchestra.role": "worker", "orchestra.category": "coding" };
    agents.set("direct", { provider: "antigravity", model: "gemini-helium", labels: role });
    agents.set("studio", { provider: "antigravity", model: "gemini-helium", labels: { ...role, "studio.role": "worker" } });
    agents.set("other", { provider: "claude", model: "claude-opus-5-6", labels: {} });
    await end("direct", "검증: 통과 — 확인");
    await end("studio", "⚠ INTERNAL (code 500): x");
    await end("other", "⚠ INTERNAL (code 500): x");
    assert.equal(sent.length, count);
    await end("direct", "⚠ INTERNAL (code 500): x");
    assert.equal(sent.length, count + 1);

    // 작업자를 조회하지 못해도 결과는 알리고, Studio 작업자에는 끼어들지 않습니다.
    for (const [agentId, labels] of [
      [worker.agentId, worker.labels],
      ["studio", agents.get("studio").labels],
    ]) {
      await hooks.get("agent.open.before")(
        {
          request: {
            purpose: "interactive", reason: "create", agentId, workspaceId: "wks_test", provider: "antigravity",
            background: false, labels, capabilities: {}, tools: [],
          },
        },
        { paseo },
      );
    }
    lookupFails = true;
    await end(worker.agentId, "검증: 통과 — 확인");
    assert.equal(sent.length, count + 2);
    await end("studio", "⚠ INTERNAL (code 500): x");
    assert.equal(sent.length, count + 2);
    lookupFails = false;

    // 생성 중인 GPU 작업의 자리는 같은 대화의 다른 배정 요청이 풀 수 없습니다.
    let finishCreate;
    createError = () => null;
    const create = paseo.agents.create;
    const board = await delegate({ category: undefined, title: "도면", instructions: "KiCad로 회로 설계" });
    assert.equal(board.structuredContent.category, "auto-pcb");
    assert.equal(created.at(-1).labels["orchestra.verification"], "visual");
    await end(board.structuredContent.agentId, "작업 종료");
    assert.match(sent.at(-1).text, /검증 결과를 적지 않았습니다/);
    const pendingRoutes = [];
    paseo.agents.create = (options) => {
      pendingRoutes.push(options.labels["orchestra.route"]);
      return new Promise((resolve) => (finishCreate = resolve)).then(() => create(options));
    };
    const generating = delegate({ category: "image-generate" });
    while (!finishCreate) await new Promise((resolve) => setTimeout(resolve, 5));
    const resolveTool = opened.tools.find((t) => t.name === "resolve_orchestrator_route");
    // 생성이 오래 걸려도 예약은 그대로입니다.
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60_000;
    const stolen = await resolveTool.execute(
      { category: "image-generate", taskSummary: "그림", excludeCandidates: ["x/y"] },
      { agent: main, paseo },
    );
    assert.equal(stolen.structuredContent.code, "gpu_busy");
    const [managed] = [...pendingRoutes].slice(-1);
    const stolenByRetry = await resolveTool.execute(
      { category: "image-generate", taskSummary: "그림", retryOf: managed },
      { agent: main, paseo },
    );
    assert.equal(stolenByRetry.structuredContent.code, "gpu_busy");
    Date.now = realNow;
    finishCreate();
    assert.equal((await generating).isError, undefined);

    await hooks.get("agent.permission.before")(
      { agent: { id: worker.agentId, title: "로그인 수정", parentAgentId: "main" }, request: { name: "Bash" } },
      { paseo },
    );
    assert.match(sent.at(-1).text, /승인이나 답을 기다리며/);
  } finally {
    cleanup();
  }
});

test("37. v5~v7에서 기본 순위만 GPT가 포함된 순위로 옮긴다", () => {
  const pick = (id) => DEFAULT_CATEGORIES.find((c) => c.id === id);
  const [helium, haiku, luna, sonnet] = pick("git").candidates;
  assert.equal(luna.model, "gpt-6-luna");
  assert.equal(helium.model, "gemini-helium");
  const oldGit = { ...pick("git"), candidates: [haiku, helium, sonnet] };
  const customFiles = { ...pick("file-ops"), candidates: [haiku, sonnet] };
  const withoutCodex = (id) => ({ ...pick(id), candidates: pick(id).candidates.filter((c) => c.provider !== "codex") });
  const v5 = { ...baseSettings(), categories: [oldGit, customFiles, withoutCodex("coding"), withoutCodex("ui-web")] };
  const [git, files, coding, web] = migrateOrchestratorSettings(v5, 5).categories;
  assert.deepEqual(git.candidates, pick("git").candidates);
  assert.deepEqual(files.candidates, customFiles.candidates);
  assert.deepEqual(coding.candidates.map((c) => c.provider), ["claude", "antigravity", "codex", "antigravity"]);
  assert.deepEqual(web.candidates, pick("ui-web").candidates);
  const customPool = { ...oldGit, candidates: [{ ...haiku, quotaPool: "other" }, helium, sonnet] };
  const [keptPool] = migrateOrchestratorSettings({ ...v5, categories: [customPool] }, 5).categories;
  assert.deepEqual(keptPool.candidates, customPool.candidates);
  // 새 순위를 받은 뒤 사용자가 되돌린 값은 다시 바꾸지 않습니다.
  assert.deepEqual(migrateOrchestratorSettings(v5, 6).categories[0].candidates, oldGit.candidates);
  const legacy = DEFAULT_CATEGORIES.map((cat) =>
    ["coding", "debug", "code-review"].includes(cat.id) ? cat : withoutCodex(cat.id));
  for (const version of [6, 7]) {
    const old = { ...baseSettings(), categories: legacy };
    assert.deepEqual(migrateOrchestratorSettings(old, version).categories, DEFAULT_CATEGORIES);
    const pinned = { ...legacy[0], autoFallbacks: false };
    assert.deepEqual(migrateOrchestratorSettings({ categories: [pinned] }, version).categories, [pinned]);
  }
});

test("38. 배정이 같은 모델만 되풀이해도 생성 시도를 멈춘다", async () => {
  // 모델 이름의 공백은 배정할 때 정리하고, 빈 이름이 있어도 설정 전체를 버리지 않습니다.
  const [opus, ...rest] = DEFAULT_CATEGORIES.find((c) => c.id === "coding").candidates;
  const withModel = (model) => ({
    ...baseSettings(),
    categories: [{ ...DEFAULT_CATEGORIES.find((c) => c.id === "coding"), candidates: [{ ...opus, model }, ...rest] }],
  });
  const spaced = { settings: withModel("claude-opus-5-6 "), excludeCandidates: ["claude/claude-opus-5-6"] };
  assert.equal(route("coding", spaced).rank, 2);
  assert.deepEqual(migrateOrchestratorSettings(withModel(" "), 5).enabledWorkspaceIds, ["wks_test"]);
  assert.equal(migrateOrchestratorSettings(withModel(" "), 5).categories.length, 1);

  // 사용자가 직접 지정한 지갑의 한도도 그 지갑 전체에 적용됩니다.
  const tracker = new WorkerHealthTracker();
  tracker.setPool("custom/model-a", "codex");
  tracker.recordFailure("custom/model-a", "usage limit reached", 1000);
  assert.deepEqual(Object.keys(tracker.getRestingPools(1000)), ["codex"]);

  const { delegateTask } = requireCjs(path.join(outDir, "server", "delegate.js"));
  const released = [];
  let attempts = 0;
  const paseo = {
    agents: {
      create: async () => {
        attempts += 1;
        throw new Error("Unknown model ID");
      },
      ref: () => ({ refresh: async () => null }),
    },
  };
  const result = await delegateTask(
    { category: "coding", title: "x", instructions: "y" },
    { agent: { id: "main", cwd: "C:/work" }, paseo },
    { assign: async () => ({ result: route("coding") }), release: (...args) => released.push(args), confirm: () => {}, markUncertain: () => {} },
  );
  assert.equal(result.isError, true);
  assert.equal(attempts, 1);
  assert.deepEqual(released, [["rt_test", "Unknown model ID"], ["rt_test"]]);
});
