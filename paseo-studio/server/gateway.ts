import type { AgentToolContext } from "@getpaseo/plugin/server";
import { PROJECT_CARD_KIND, PROJECT_CARD_VERSION, type Project } from "../shared/studio";
import { modelKey, type AgentGateway, type Assignment, type LaunchRequest, type ModelRequest } from "./engine";
import { chooseModel, preferOtherVendor, type CategoryCatalog, type ProviderState } from "./models";
import type { OrchestraLink } from "./orchestra";
import { withCategoryRules } from "./prompts";
import type { WorkspaceGuard } from "./workspace";

export type Paseo = AgentToolContext["paseo"];

export type AgentCondition =
  | { state: "running" }
  | { state: "idle"; lastMessage: string | null }
  | { state: "error"; message: string }
  | { state: "gone" };

const PROVIDER_WAIT_MS = 3000;

/** paseo-orchestrator가 재위임을 막고, 전용 도구를 붙이고, GPU 작업 수를 함께 셀 수 있게 합니다. */
function orchestraLabels({ role, category, requiresGpu, assignment }: LaunchRequest): Record<string, string> {
  return {
    "orchestra.category": category,
    "orchestra.gpu": String(requiresGpu),
    ...assignment.route?.labels,
    // 작업자로 표시하면 그 아래에 에이전트를 만들 수 없으므로 팀장은 따로 표시합니다.
    "orchestra.role": role === "lead" ? "lead" : "worker",
  };
}

/** 엔진의 요청을 Paseo API 호출로 바꿉니다. */
export class PaseoGateway implements AgentGateway {
  private paseo: Paseo | null = null;

  constructor(
    private readonly catalog: CategoryCatalog,
    private readonly guard: WorkspaceGuard,
    private readonly orchestra: OrchestraLink,
  ) {}

  /** Paseo 연결은 훅과 도구에서만 받을 수 있어, 처음 받은 것을 계속 씁니다. */
  connect(paseo: Paseo): boolean {
    const first = this.paseo === null;
    this.paseo = paseo;
    return first;
  }

  get connected(): boolean {
    return this.paseo !== null;
  }

  /** paseo-orchestrator가 켜져 있으면 배정을 맡기고, 아니면 순위표만 읽어 직접 고릅니다. */
  async pickModel(request: ModelRequest): Promise<Assignment | { wait: string } | null> {
    const { category, excluded, director } = request;
    const reply = category
      ? await this.orchestra.route({
          callerAgentId: request.callerAgentId,
          category,
          taskSummary: request.taskSummary,
          excludeCandidates: excluded,
          failures: request.failures,
          authorModels: [modelKey(director)],
        })
      : null;
    if (reply?.status === "ok") {
      return { choice: reply.choice, route: { id: reply.routeId, labels: reply.labels, rules: reply.rules } };
    }
    if (reply?.status === "busy") {
      return { wait: reply.message };
    }
    await this.catalog.refresh();
    const ranked = reply?.status === "exhausted" ? [] : (this.catalog.find(category)?.candidates ?? []);
    const candidates = [...ranked, director];
    const choice = chooseModel(
      request.independent ? preferOtherVendor(candidates, director) : candidates,
      excluded,
      await this.providers(),
    );
    return choice && { choice };
  }

  release({ route }: Assignment, error?: string) {
    if (route) {
      this.orchestra.release(route.id, error);
    }
  }

  async launch(request: LaunchRequest) {
    if (request.role === "worker") {
      await this.guard.begin(request.agentId, request.cwd);
    }
    try {
      await this.create(request);
    } catch (error) {
      this.release(request.assignment, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private async create(request: LaunchRequest) {
    const { choice, route } = request.assignment;
    const create = () =>
      this.api().agents.create({
        agentId: request.agentId,
        parent: request.parentAgentId,
        cwd: request.cwd,
        title: request.title,
        prompt: request.role === "worker" ? withCategoryRules(request.prompt, route?.rules ?? []) : request.prompt,
        config: {
          provider: `${choice.provider}/${choice.model}`,
          ...(choice.modeId ? { modeId: choice.modeId } : {}),
          ...(choice.thinkingOptionId ? { thinkingOptionId: choice.thinkingOptionId } : {}),
        },
        labels: {
          "studio.role": request.role,
          ...orchestraLabels(request),
        },
      });
    try {
      await create();
    } catch (error) {
      if (!/parent agent .* not found/i.test(String(error))) {
        throw error;
      }
      // 데몬이 다시 시작되면 상위 에이전트가 메모리에 없으므로 세션을 연 뒤 다시 만듭니다.
      await this.api().agents.ref(request.parentAgentId).reload();
      await create();
    }
  }

  async send(agentId: string, text: string) {
    await this.api().agents.ref(agentId).send(text, { activeTurnBehavior: "queue" });
  }

  forget(agentId: string) {
    this.guard.forget(agentId);
  }

  async stop(agentId: string) {
    this.forget(agentId);
    await this.api().agents.ref(agentId).archive();
  }

  async inspect(agentId: string): Promise<AgentCondition> {
    const agent = (await this.api().agents.ref(agentId).refresh())?.agent;
    if (!agent || agent.archivedAt) {
      return { state: "gone" };
    }
    if (agent.status === "error") {
      return { state: "error", message: agent.lastError ?? "알 수 없는 오류" };
    }
    if (agent.status === "running" || agent.status === "initializing" || (agent.backgroundWork?.count ?? 0) > 0) {
      return { state: "running" };
    }
    return { state: "idle", lastMessage: await this.lastMessage(agentId) };
  }

  async postCard(project: Project) {
    await this.api().agents.ref(project.directorId).timeline.append({
      type: "plugin",
      id: project.id,
      kind: PROJECT_CARD_KIND,
      version: PROJECT_CARD_VERSION,
      data: { projectId: project.id, title: project.title },
    });
  }

  /** 쉬고 있는 대화만 다시 열어 도구 구성을 갱신합니다. */
  async reloadIfIdle(agentId: string): Promise<boolean> {
    const handle = this.api().agents.ref(agentId);
    const agent = (await handle.refresh())?.agent;
    if (agent?.status === "running" || agent?.status === "initializing" || (agent?.backgroundWork?.count ?? 0) > 0) {
      return false;
    }
    await handle.reload();
    return true;
  }

  async hasBackgroundWork(agentId: string): Promise<boolean> {
    const agent = (await this.api().agents.ref(agentId).refresh())?.agent;
    return (agent?.backgroundWork?.count ?? 0) > 0;
  }

  async lastMessage(agentId: string): Promise<string | null> {
    const page = await this.api()
      .agents.ref(agentId)
      .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const texts = page.entries.flatMap((entry) =>
      entry.item.type === "assistant_message" ? [entry.item.text] : [],
    );
    return texts.at(-1) ?? null;
  }

  private async providers(): Promise<ProviderState[]> {
    let { entries } = await this.api().providers.snapshot();
    if (entries.some((entry) => entry.enabled !== false && entry.status === "loading")) {
      try {
        ({ entries } = await this.api().providers.waitForReady({ timeoutMs: PROVIDER_WAIT_MS }));
      } catch {
        // 시간 안에 준비되지 않은 프로바이더는 이번 선택에서 제외됩니다.
      }
    }
    return entries.map((entry) => ({
      provider: entry.provider,
      ready: entry.enabled !== false && entry.status === "ready",
      models: entry.models?.length ? new Set(entry.models.map((model) => model.id)) : null,
    }));
  }

  private api(): Paseo {
    if (!this.paseo) {
      throw new Error("Paseo에 아직 연결되지 않았습니다.");
    }
    return this.paseo;
  }
}
