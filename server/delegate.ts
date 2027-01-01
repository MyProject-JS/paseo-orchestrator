import { randomUUID } from "node:crypto";
import type { AgentToolContext, AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { DEFAULT_CATEGORIES } from "../shared/orchestrator";
import { describeRouteFailure, type ResolvedRouteSuccess, type ResolveRouteResult } from "./resolve";
import { exhaustedPoolOf, isModelRefusal } from "./telemetry";

/** 이 라벨이 있는 작업자는 턴이 끝날 때 플러그인이 부모에게 결과를 직접 알립니다. */
export const REPORT_LABEL = "orchestra.report";

/**
 * 메인 AI가 어떤 카테고리가 있는지 알도록 도구 설명에 넣는 기본 목록.
 * 저장된 설정이 아니라 코드 기본값으로 고정해, 설정을 바꿔도 세션이 다시 열리지 않게 합니다.
 */
const DEFAULT_CATEGORY_HINT = DEFAULT_CATEGORIES.map((c) => `${c.id}(${c.label})`).join(", ");

export const routeInputSchema = z.object({
  category: z
    .string()
    .trim()
    .min(1)
    .default("auto")
    .describe(
      `작업 카테고리 ID 또는 이름. 기본 목록: ${DEFAULT_CATEGORY_HINT}. 해당 분야가 없으면 auto로 맡기고 제목에 분야를 적으세요. PCB·CAD 등 미등록 작업은 자동 분류합니다.`,
    ),
  taskSummary: z.string().min(1).describe("위임할 작업의 한 줄 요약"),
  inputFiles: z
    .array(z.string())
    .optional()
    .describe("이미지나 문서 등 워커가 열어야 할 로컬 절대 경로 파일 목록"),
  excludeCandidates: z
    .array(z.string())
    .optional()
    .describe("직전 시도에서 실패해 제외할 provider/model 목록"),
  failedQuotaPools: z
    .array(z.string())
    .optional()
    .describe("실행 중 한도가 소진돼 제외할 쿼터 풀 목록 (예: gemini, antigravity-3p, claude)"),
  retryOf: z
    .string()
    .optional()
    .describe("실패했거나 검증을 통과하지 못한 이전 배정의 routeId. 이미 시도한 모델을 자동으로 제외합니다."),
  authorModels: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      "검수 작업일 때, 검수할 결과물을 만든 provider/model 목록(예: antigravity/gemini-4-neon). 작성자와 다른 회사 모델을 먼저 배정합니다. 직접 만든 결과물이면 비워도 되고, 다른 모델에 맡긴 적이 있으면 꼭 적으세요.",
    ),
});
export type RouteInput = z.infer<typeof routeInputSchema>;

export const delegateInputSchema = routeInputSchema.omit({ taskSummary: true }).extend({
  title: z.string().trim().min(1).max(60).describe("작업자 탭에 표시할 짧은 제목(60자 이내)"),
  instructions: z
    .string()
    .trim()
    .min(1)
    .describe(
      "작업 지시문. 작업자는 이 대화를 볼 수 없으므로 목표, 관련 파일의 절대 경로, 이미 알아낸 것, 하지 말아야 할 것, 완료 기준을 모두 적으세요. 공통 규칙은 자동으로 붙습니다.",
    ),
});
export type DelegateInput = z.infer<typeof delegateInputSchema>;

interface DelegateDependencies {
  assign(input: RouteInput): Promise<{ error: string } | { result: ResolveRouteResult }>;
  /** 실행하지 않은 배정을 되돌리고, 이유가 있으면 그 모델의 실패로 기록합니다. */
  release(routeId: string, error?: string): void;
  /** 작업자가 생긴 배정의 자리 보호를 끝냅니다. 이후에는 실행 중인 에이전트 목록으로 셉니다. */
  confirm(routeId: string): void;
  /** 만들어졌는지 모르는 배정. 자리는 지키되, 다시 맡길 때 풀 수 있게 하고 작성자로는 보지 않습니다. */
  markUncertain(routeId: string): void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const LANDING_CHECKS = 3;
const LANDING_CHECK_INTERVAL_MS = 500;

/** 작업자가 만들어졌는지 확인할 수 없는 상태. 다른 모델로 넘어가면 같은 작업이 두 번 실행될 수 있습니다. */
class UncertainCreationError extends Error {
  constructor(
    readonly agentId: string,
    cause: string,
  ) {
    super(cause);
  }
}

/** 생성 요청이 오류로 끝난 뒤 작업자가 실제로 생겼는지 확인합니다. */
async function findLanded(
  paseo: AgentToolContext["paseo"],
  agentId: string,
  message: string,
  refused: boolean,
) {
  for (let attempt = 1; ; attempt += 1) {
    const found = await paseo.agents
      .ref(agentId)
      .refresh()
      .then((result) => result?.agent)
      .catch(() => undefined);
    if (found || refused) {
      return found;
    }
    if (attempt === LANDING_CHECKS) {
      throw new UncertainCreationError(agentId, message);
    }
    await new Promise((resolve) => setTimeout(resolve, LANDING_CHECK_INTERVAL_MS));
  }
}

async function createWorker(
  { agent, paseo }: Pick<AgentToolContext, "agent" | "paseo">,
  input: DelegateInput,
  { createAgentArgs, briefPrefix }: ResolvedRouteSuccess,
): Promise<string> {
  const agentId = randomUUID();
  // 데몬이 거부를 확정한 경우입니다. 연결 오류나 시간 초과에는 이 신호가 오지 않습니다.
  let refused = false;
  try {
    await paseo.agents.create({
      agentId,
      parent: agent.id,
      cwd: agent.cwd,
      title: input.title,
      prompt: `${briefPrefix}\n\n${input.instructions}`,
      config: { provider: createAgentArgs.provider, ...createAgentArgs.settings },
      labels: { ...createAgentArgs.labels, [REPORT_LABEL]: "parent" },
      onEvent: ({ phase }) => {
        refused = phase === "failed";
      },
    });
  } catch (error) {
    const message = messageOf(error);
    const landed = await findLanded(paseo, agentId, message, refused || isModelRefusal(message));
    if (!landed) {
      throw error;
    }
    if (landed.status === "error" || landed.archivedAt) {
      await paseo.agents
        .ref(agentId)
        .archive()
        .catch(() => {});
      throw error;
    }
  }
  return agentId;
}

/** 모델 배정과 작업자 생성을 한 번에 처리하고, 생성이 거부되면 다음 순위로 넘어갑니다. */
export async function delegateTask(
  input: DelegateInput,
  context: Pick<AgentToolContext, "agent" | "paseo" | "signal">,
  { assign, release, confirm, markUncertain }: DelegateDependencies,
): Promise<AgentToolResult> {
  const { title, instructions: _instructions, ...routeInput } = input;
  const excludeCandidates = [...(input.excludeCandidates ?? [])];
  const failedQuotaPools = [...(input.failedQuotaPools ?? [])];
  const refusals: string[] = [];
  const tried = new Set<string>();
  const withRefusals = (text: string) =>
    refusals.length > 0 ? [text, "작업자를 만들지 못한 모델:", ...refusals].join("\n") : text;

  for (;;) {
    const assigned = await assign({ ...routeInput, taskSummary: title, excludeCandidates, failedQuotaPools });
    if ("error" in assigned) {
      return { isError: true, text: withRefusals(assigned.error) };
    }
    const { result } = assigned;
    if (!result.ok) {
      return { isError: true, text: withRefusals(describeRouteFailure(result)) };
    }
    const providerModel = result.createAgentArgs.provider;
    if (tried.has(providerModel)) {
      release(result.routeId);
      return { isError: true, text: withRefusals(`이미 거부된 ${providerModel}이 다시 배정되어 멈췄습니다.`) };
    }
    tried.add(providerModel);
    if (context.signal?.aborted) {
      release(result.routeId);
      return { isError: true, text: withRefusals("요청이 취소되어 작업자를 만들지 않았습니다.") };
    }
    try {
      const agentId = await createWorker(context, input, result);
      confirm(result.routeId);
      const notes = [
        ...(result.fallbackReason ? [`폴백 사유: ${result.fallbackReason}`] : []),
        ...(result.callerAdvice ? [`위임 판단: ${result.callerAdvice}`] : []),
        ...result.warnings.map((warning) => `주의: ${warning}`),
        ...result.skipped.map((s) => `건너뜀: ${s.rank}순위 ${s.providerModel} — ${s.reason}`),
      ];
      return {
        text: withRefusals(
          [
            `맡겼습니다: [${result.category.label}] ${result.rank}순위 ${providerModel}`,
            `- agentId: ${agentId}`,
            `- routeId: ${result.routeId}`,
            ...notes.map((note) => `- ${note}`),
            "끝나면 [ORCHESTRA_RESULT] 알림이 이 대화로 옵니다. 상태를 반복해서 조회하지 말고 다른 일을 하거나 답변을 마치세요.",
          ].join("\n"),
        ),
        structuredContent: {
          agentId,
          routeId: result.routeId,
          category: result.category.id,
          rank: result.rank,
          providerModel,
          notes,
          refusals,
          next: "끝나면 [ORCHESTRA_RESULT] 알림이 이 대화로 옵니다. 상태를 반복해서 조회하지 마세요.",
        },
      };
    } catch (error) {
      const message = messageOf(error);
      if (error instanceof UncertainCreationError) {
        markUncertain(result.routeId);
        return {
          isError: true,
          text: withRefusals(
            `${providerModel} 작업자가 만들어졌는지 확인하지 못했습니다(${message.slice(0, 200)}). 같은 작업이 두 번 실행되지 않도록 다음 순위로 넘어가지 않았습니다. get_agent_status로 agentId ${error.agentId}를 확인하고, 없을 때만 retryOf "${result.routeId}"로 다시 맡기세요.`,
          ),
        };
      }
      release(result.routeId, message);
      refusals.push(`- ${providerModel}: ${message.slice(0, 200)}`);
      excludeCandidates.push(providerModel);
      const exhausted = exhaustedPoolOf(providerModel, message, result.quotaPool);
      if (exhausted) {
        failedQuotaPools.push(exhausted);
      }
    }
  }
}
