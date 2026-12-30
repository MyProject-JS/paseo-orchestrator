import { stat } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PROJECT_CARD_KIND,
  PROJECT_CARD_VERSION,
  planInputSchema,
  reportInputSchema,
  taskInputSchema,
  type ModelChoice,
} from "../shared/studio";
import { StudioError, type StudioEngine } from "./engine";
import type { CategoryCatalog } from "./models";
import { isInsideOwned, normalizeRelativePath } from "./plan";
import { projectDigest } from "./prompts";

async function answer(run: () => string | Promise<string>): Promise<AgentToolResult> {
  try {
    return { text: await run() };
  } catch (error) {
    if (error instanceof StudioError) {
      return { isError: true, text: error.message };
    }
    throw error;
  }
}

async function readModel({ agent, paseo }: AgentToolContext): Promise<ModelChoice> {
  const snapshot = (await paseo.agents.ref(agent.id).refresh())?.agent;
  const model = snapshot?.model ?? snapshot?.runtimeInfo?.model;
  if (!snapshot || !model) {
    throw new StudioError("이 대화의 모델을 확인하지 못했습니다. 모델을 직접 선택한 뒤 다시 시도하십시오.");
  }
  return {
    provider: snapshot.provider,
    model,
    modeId: snapshot.currentModeId ?? undefined,
    thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
  };
}

/** 보고한 파일이 실제로 있는지, 담당 경로 안에 있는지 확인합니다. */
async function checkReportedFiles(cwd: string, ownedPaths: readonly string[], files: readonly string[]) {
  const missing: string[] = [];
  const outside: string[] = [];
  const normalizedFiles: string[] = [];
  for (const file of files) {
    const path = normalizeRelativePath(file);
    if (path === null) {
      throw new StudioError(`작업 폴더 기준 상대 경로로 적으십시오: ${file}`);
    }
    normalizedFiles.push(path);
    if (!isInsideOwned(ownedPaths, path)) {
      outside.push(path);
    }
    await stat(join(cwd, path)).catch(() => missing.push(path));
  }
  if (missing.length > 0) {
    throw new StudioError(`보고한 파일이 없습니다: ${missing.join(", ")}. 만들거나 목록을 고친 뒤 다시 보고하십시오.`);
  }
  return {
    files: normalizedFiles,
    issues: outside.length > 0 ? [`담당 경로 밖의 파일을 바꿨습니다: ${outside.join(", ")}`] : [],
  };
}

export function createTools(engine: StudioEngine, catalog: CategoryCatalog) {
  const proposePlan = defineAgentTool({
    name: "studio_propose_plan",
    title: "Studio 계획 제출",
    description:
      "여러 분야가 필요한 큰 제작 요청을 분야별 팀으로 나눈 계획을 제출합니다. 사용자가 카드에서 승인하면 병렬로 실행됩니다. 승인 전에 다시 제출하면 이전 계획을 대신합니다.",
    input: planInputSchema,
    execute: (input, context) =>
      answer(async () => {
        const { agent, paseo } = context;
        const project = engine.propose(input, {
          id: agent.id,
          cwd: agent.cwd,
          model: await readModel(context),
        });
        await paseo.agents.ref(agent.id).timeline.append({
          type: "plugin",
          id: project.id,
          kind: PROJECT_CARD_KIND,
          version: PROJECT_CARD_VERSION,
          data: { projectId: project.id, title: project.title },
        });
        return "계획을 제출했습니다. 사용자에게 카드에서 승인하거나 수정할 점을 알려 달라고 안내하고 턴을 끝내십시오. 승인되기 전에는 직접 작업을 시작하지 마십시오.";
      }),
  });

  const status = defineAgentTool({
    name: "studio_status",
    title: "Studio 진행 상황",
    description: "이 대화에서 제출한 최근 Studio 프로젝트의 진행 상황을 조회합니다.",
    input: z.object({}),
    execute: (_input, { agent }) =>
      answer(() => {
        const project = engine.latestFor(agent.id);
        return project ? projectDigest(project) : "이 대화에서 제출한 프로젝트가 없습니다.";
      }),
  });

  const requestFix = defineAgentTool({
    name: "studio_request_fix",
    title: "Studio 보완 요청",
    description: "통합 확인 중에 한 분야를 다시 해야 할 때 그 팀장에게 보완을 요청합니다.",
    input: z.object({
      departmentId: z.string(),
      instructions: z.string().min(1).describe("재현 방법, 현재 결과, 원하는 결과"),
    }),
    execute: (input, { agent }) =>
      answer(() => {
        const department = engine.requestFix(agent.id, input.departmentId, input.instructions);
        return `${department.role} 팀장에게 보완을 요청했습니다. 턴을 끝내면 완료된 뒤 다시 알림이 옵니다.`;
      }),
  });

  const close = defineAgentTool({
    name: "studio_close",
    title: "Studio 마무리",
    description:
      "통합 확인을 마친 프로젝트를 끝냅니다. 사용자가 중단을 요청하면 outcome을 cancelled로 하여 실행 중인 에이전트를 모두 멈춥니다.",
    input: z.object({
      outcome: z.enum(["done", "failed", "cancelled"]),
      summary: z.string().min(1).describe("결과, 실제로 확인한 내용, 남은 문제"),
    }),
    execute: (input, { agent }) =>
      answer(() => {
        const project = engine.closeFor(agent.id, input.outcome, input.summary);
        return `"${project.title}" 프로젝트를 마무리했습니다.`;
      }),
  });

  const submitTasks = defineAgentTool({
    name: "studio_submit_tasks",
    title: "Studio 작업 제출",
    description: "맡은 분야를 나눈 작업을 제출합니다. 의존 관계와 경로가 겹치지 않는 작업은 병렬로 실행됩니다.",
    input: z.object({ tasks: z.array(taskInputSchema).min(1).max(12) }),
    execute: ({ tasks }, { agent }) =>
      answer(async () => {
        await catalog.refresh();
        const unknown = tasks.filter((task) => task.category && !catalog.isEmpty && !catalog.find(task.category));
        if (unknown.length > 0) {
          throw new StudioError(
            `없는 작업 유형입니다: ${unknown.map((task) => task.category).join(", ")}\n${catalog.describe()}`,
          );
        }
        engine.submitTasks(
          agent.id,
          tasks.map((task) => {
            const category = catalog.find(task.category);
            return {
              ...task,
              category: category?.id ?? "",
              requiresGpu: category?.requiresLocalGpu ?? false,
            };
          }),
        );
        return `작업 ${tasks.length}개를 제출했습니다. 턴을 끝내십시오. 모두 끝나면 결과가 이 대화로 옵니다.`;
      }),
  });

  const report = defineAgentTool({
    name: "studio_report",
    title: "Studio 결과 보고",
    description: "맡은 일의 최종 결과를 보고합니다. 보고한 뒤 턴을 끝내십시오.",
    input: reportInputSchema,
    execute: (input, { agent }) =>
      answer(async () => {
        const scope = engine.ownedPathsOf(agent.id);
        if (!scope) {
          throw new StudioError("Studio가 만든 에이전트만 보고할 수 있습니다.");
        }
        const checked = await checkReportedFiles(scope.cwd, scope.ownedPaths, input.files);
        engine.report(agent.id, { ...input, ...checked });
        return "보고를 저장했습니다. 턴을 끝내십시오.";
      }),
  });

  return {
    director: [proposePlan, status, requestFix, close],
    lead: [submitTasks, report],
    worker: [report],
  };
}
