import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  isActiveIn,
  projectActionRpc,
  projectFeed,
  refreshAgentRpc,
  studioSettings,
  type Project,
  type StudioSettings,
} from "./shared/studio";
import { StudioEngine, StudioError, type TurnOutcome } from "./server/engine";
import { PaseoGateway, type Paseo } from "./server/gateway";
import { CategoryCatalog } from "./server/models";
import { OrchestraLink, routeLinkPath } from "./server/orchestra";
import { DIRECTOR_GUIDE } from "./server/prompts";
import { ProjectStore } from "./server/store";
import { createTools, ownedPathsOf } from "./server/tools";
import { WorkspaceGuard } from "./server/workspace";

const PLUGIN_ID = "paseo-studio";
const PARENT_LABEL = "paseo.parent-agent-id";
const SWEEP_INTERVAL_MS = 30_000;
const SWEEP_GRACE_MS = 60_000;

const paseoHome = process.env.PASEO_HOME ?? join(homedir(), ".paseo");

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(studioSettings);
  let currentSettings: StudioSettings = studioSettings.schema.parse({});

  const dataDirectory = join(paseoHome, "plugin-data", PLUGIN_ID);
  const store = new ProjectStore(join(dataDirectory, "projects"));
  const guard = new WorkspaceGuard(join(dataDirectory, "checkpoints"));
  const catalog = new CategoryCatalog(paseoHome);
  const gateway = new PaseoGateway(catalog, guard, new OrchestraLink(routeLinkPath(paseoHome)));
  const listeners = new Map<string, Set<(project: Project) => void>>();

  const engine = new StudioEngine({
    gateway,
    settings: () => currentSettings,
    describeCategories: () => catalog.describe(),
    onChange(project) {
      store.save(project);
      for (const listener of listeners.get(project.id) ?? []) {
        listener(project);
      }
    },
  });
  const tools = createTools(engine, catalog, guard, (workspaceId) => isActiveIn(currentSettings, workspaceId));
  /** 응답이 끝나면 다시 열어야 하는 대화 */
  const pendingRefresh = new Set<string>();

  const ready = Promise.all([
    store.loadAll().then((projects) => engine.restore(projects)),
    catalog.refresh(),
    settings.read().then((state) => {
      if (state.status === "ready") {
        currentSettings = state.values;
      }
    }),
  ]).catch((error) => {
    console.error("[paseo-studio] 저장된 상태를 불러오지 못했습니다:", error);
  });

  const stopSettings = settings.subscribe((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
      if (gateway.connected) {
        engine.pump();
      }
    }
  });

  const connect = async (paseo: Paseo) => {
    await ready;
    if (gateway.connect(paseo)) {
      engine.pump();
    }
  };

  // 플러그인이 꺼져 있는 동안 끝난 턴은 알림이 오지 않으므로 상태를 직접 확인합니다.
  const idleOnce = new Set<string>();
  const sweep = async () => {
    if (!gateway.connected) {
      return;
    }
    for (const { agentId, startedAt } of engine.activeRuns()) {
      if (!agentId || Date.now() - (startedAt ?? 0) < SWEEP_GRACE_MS) {
        continue;
      }
      const condition = await gateway.inspect(agentId);
      if (condition.state === "running") {
        idleOnce.delete(agentId);
      } else if (!idleOnce.delete(agentId)) {
        // 다음 턴이 막 시작되는 순간일 수 있어 두 번 연속 멈춰 있을 때만 처리합니다.
        idleOnce.add(agentId);
      } else if (condition.state === "idle") {
        engine.turnEnded(agentId, {
          kind: "completed",
          lastMessage: condition.lastMessage,
          backgroundWork: false,
        });
      } else {
        engine.turnEnded(agentId, {
          kind: "failed",
          message: condition.state === "error" ? condition.message : "에이전트가 사라졌거나 보관되었습니다.",
        });
      }
    }
    // 플러그인을 다시 불러오기 전부터 기다리던 일도 다시 시작합니다.
    engine.pump();
  };
  const sweepTimer = setInterval(() => {
    void sweep().catch((error) => console.error("[paseo-studio] 상태 확인 실패:", error));
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    await connect(paseo);
    if (request.purpose === "history") {
      return undefined;
    }
    const role = engine.roleOf(request.agentId);
    const parentId = request.labels[PARENT_LABEL];

    if (!role && request.reason === "create" && parentId && engine.roleOf(parentId)) {
      throw new Error("Studio의 팀장과 작업자는 에이전트를 직접 만들 수 없습니다. 팀장은 studio_submit_tasks를 사용하십시오.");
    }
    if (role) {
      if (!request.capabilities.tools) {
        engine.markToolless(request.agentId);
        return undefined;
      }
      return { ...request, tools: [...request.tools, ...tools[role]] };
    }
    // 끈 뒤에도 진행 중인 프로젝트는 마무리할 수 있게 도구를 남깁니다.
    const active =
      isActiveIn(currentSettings, request.workspaceId) || engine.hasOpenProject(request.agentId);
    if (parentId || request.background || !active || !request.capabilities.tools) {
      return undefined;
    }
    return {
      ...request,
      tools: [...request.tools, ...tools.director],
      ...(request.capabilities.appendSystemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), DIRECTOR_GUIDE] }
        : {}),
    };
  });

  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    await connect(paseo);
    // 응답 도중에 붙인 카드는 앱이 도구 사용 묶음과 함께 접으므로 응답이 끝난 뒤에 붙입니다.
    const plan = engine.takeUnpostedPlan(agent.id);
    if (plan) {
      await gateway.postCard(plan);
    }
    if (pendingRefresh.has(agent.id) && (await gateway.reloadIfIdle(agent.id))) {
      pendingRefresh.delete(agent.id);
    }
    if (!engine.roleOf(agent.id)) {
      return;
    }
    let ended: TurnOutcome;
    if (outcome.kind === "completed") {
      const [lastMessage, backgroundWork] = await Promise.all([
        gateway.lastMessage(agent.id),
        gateway.hasBackgroundWork(agent.id),
      ]);
      ended = { kind: "completed", lastMessage, backgroundWork };
    } else if (outcome.kind === "failed") {
      ended = { kind: "failed", message: outcome.error.message };
    } else {
      ended = { kind: "canceled" };
    }
    engine.turnEnded(agent.id, ended);
  });

  const approving = new Set<string>();
  server.handle(projectActionRpc, async ({ projectId, action }, { paseo }) => {
    await connect(paseo);
    try {
      if (action === "approve") {
        const project = engine.get(projectId);
        if (approving.has(projectId)) {
          return { ok: false, message: "이미 승인을 처리하고 있습니다." };
        }
        if (project?.status === "awaiting_approval") {
          approving.add(projectId);
          await guard.checkpoint(project.id, project.cwd, "시작 전", ownedPathsOf(project)).catch((error) => {
            console.error("[paseo-studio] 시작 전 복구 지점을 남기지 못했습니다:", error);
          });
          approving.delete(projectId);
        }
        engine.approve(projectId);
        return { ok: true, message: "승인했습니다. 작업을 시작합니다." };
      }
      if (action === "discard") {
        engine.discard(projectId);
        return { ok: true, message: "계획을 폐기했습니다." };
      }
      engine.cancel(projectId);
      return { ok: true, message: "실행 중인 에이전트를 모두 중지했습니다." };
    } catch (error) {
      if (error instanceof StudioError) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  });

  server.handle(refreshAgentRpc, async ({ agentId }, { paseo }) => {
    await connect(paseo);
    const state = await settings.read();
    if (state.status === "ready") {
      currentSettings = state.values;
    }
    const applied = await gateway.reloadIfIdle(agentId);
    if (applied) {
      pendingRefresh.delete(agentId);
    } else {
      pendingRefresh.add(agentId);
    }
    return { applied };
  });

  server.handle(projectFeed, async ({ projectId }, { push, paseo }) => {
    await connect(paseo);
    const publish = (project: Project | null) => {
      void push(project && engine.view(project)).catch((error) => {
        console.error("[paseo-studio] 진행 상황을 화면에 보내지 못했습니다:", error);
      });
    };
    const group = listeners.get(projectId) ?? new Set();
    group.add(publish);
    listeners.set(projectId, group);
    publish(engine.get(projectId));
    return () => {
      group.delete(publish);
    };
  });

  return async () => {
    clearInterval(sweepTimer);
    stopSettings();
    listeners.clear();
    await store.flush();
  };
}
