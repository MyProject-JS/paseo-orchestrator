import { stat } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool, type AgentToolContext, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  planInputSchema,
  reportInputSchema,
  taskInputSchema,
  verdictInputSchema,
  type ModelChoice,
  type Project,
  type ResolvedTask,
  type TaskInput,
} from "../shared/studio";
import { StudioError, type StudioEngine } from "./engine";
import type { CategoryCatalog } from "./models";
import { isInsideOwned, normalizeRelativePath } from "./plan";
import { projectDigest } from "./prompts";
import type { WorkspaceGuard } from "./workspace";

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

export const ownedPathsOf = (project: Project) =>
  project.departments.flatMap((department) => department.ownedPaths);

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

export function createTools(
  engine: StudioEngine,
  catalog: CategoryCatalog,
  guard: WorkspaceGuard,
  isActive: (workspaceId: string | null) => boolean,
) {
  /** 담당 경로 밖의 변경을 이미 한 번 알린 작업자 */
  const warned = new Set<string>();

  /** 파일을 되돌리거나 마무리하는 동안 다른 도구가 상태를 바꾸지 못하게 합니다. */
  const busy = new Set<string>();
  const requireIdle = (projectId: string) => {
    if (busy.has(projectId)) {
      throw new StudioError("되돌리기나 마무리를 처리하고 있습니다. 끝난 뒤 다시 호출하십시오.");
    }
  };
  const exclusively = async <Result>(projectId: string, run: () => Promise<Result>): Promise<Result> => {
    requireIdle(projectId);
    busy.add(projectId);
    try {
      return await run();
    } finally {
      busy.delete(projectId);
    }
  };

  const resolveTasks = (tasks: readonly TaskInput[]): ResolvedTask[] => {
    const unknown = tasks.filter((task) => task.category && !catalog.isEmpty && !catalog.find(task.category));
    if (unknown.length > 0) {
      throw new StudioError(
        `없는 작업 유형입니다: ${unknown.map((task) => task.category).join(", ")}\n${catalog.describe()}`,
      );
    }
    return tasks.map((task) => {
      const category = catalog.find(task.category);
      return { ...task, category: category?.id ?? "", requiresGpu: category?.requiresLocalGpu ?? false };
    });
  };

  const saveCheckpoint = async (projectId: string, cwd: string, label: string, paths: readonly string[]) => {
    try {
      await guard.checkpoint(projectId, cwd, label, paths);
      return [];
    } catch (error) {
      console.error("[paseo-studio] 복구 지점을 남기지 못했습니다:", error);
      return ["복구 지점을 남기지 못해 이 결과만 되돌릴 수는 없습니다."];
    }
  };

  const proposePlan = defineAgentTool({
    name: "studio_propose_plan",
    title: "Studio 계획 제출",
    description:
      "여러 분야가 필요한 큰 제작 요청을 분야별 팀으로 나눈 계획을 제출합니다. 사용자가 카드에서 승인하면 병렬로 실행됩니다. 승인 전에 다시 제출하면 이전 계획을 대신합니다.",
    input: planInputSchema,
    execute: (input, context) =>
      answer(async () => {
        const { agent } = context;
        if (!isActive(agent.workspaceId)) {
          throw new StudioError(
            "이 워크스페이스에서는 Studio가 꺼져 있습니다. 사용자가 입력창 위의 Studio 버튼으로 켜야 쓸 수 있습니다. 요청은 직접 처리하십시오.",
          );
        }
        await catalog.refresh();
        const departments = input.departments.map((department) => ({
          ...department,
          tasks: resolveTasks(department.tasks),
        }));
        engine.propose({ ...input, departments }, {
          id: agent.id,
          cwd: agent.cwd,
          model: await readModel(context),
        });
        return "계획을 제출했습니다. 턴을 끝내면 답변 아래에 승인 카드가 나타납니다. 사용자에게 카드에서 승인하거나 수정할 점을 알려 달라고 안내하고 턴을 끝내십시오. 승인되기 전에는 직접 작업을 시작하지 마십시오.";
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
        const current = engine.latestFor(agent.id);
        if (current) {
          requireIdle(current.id);
        }
        const department = engine.requestFix(agent.id, input.departmentId, input.instructions);
        return `${department.role} 팀장에게 보완을 요청했습니다. 턴을 끝내면 완료된 뒤 다시 알림이 옵니다.`;
      }),
  });

  const close = defineAgentTool({
    name: "studio_close",
    title: "Studio 마무리",
    description:
      "통합 확인을 마친 프로젝트를 끝냅니다. done이면 먼저 독립 검수자가 합격 기준을 판정합니다. 사용자가 중단을 요청하면 outcome을 cancelled로 하여 실행 중인 에이전트를 모두 멈춥니다.",
    input: z.object({
      outcome: z.enum(["done", "failed", "cancelled"]),
      summary: z.string().min(1).describe("결과, 실제로 확인한 내용, 남은 문제"),
    }),
    execute: (input, { agent }) =>
      answer(async () => {
        const current = engine.latestFor(agent.id);
        const finish = () => engine.closeFor(agent.id, input.outcome, input.summary);
        const project =
          current?.status === "integrating" && input.outcome !== "cancelled"
            ? await exclusively(current.id, async () => {
                await saveCheckpoint(current.id, current.cwd, "통합 확인", ownedPathsOf(current));
                return finish();
              })
            : finish();
        return project.status === "verifying"
          ? "독립 검수를 시작했습니다. 턴을 끝내십시오. 결과가 이 대화로 옵니다."
          : `"${project.title}" 프로젝트를 마무리했습니다.`;
      }),
  });

  const restore = defineAgentTool({
    name: "studio_restore",
    title: "Studio 되돌리기",
    description:
      "통합 확인 중에 파일을 이전 복구 지점으로 되돌립니다. checkpoint를 비우면 복구 지점 목록을 보여 줍니다. 되돌리기 직전 상태도 저장됩니다.",
    input: z.object({
      checkpoint: z.string().regex(/^[0-9a-f]{4,40}$/).optional().describe("목록에 나온 복구 지점 ID"),
      paths: z.array(z.string().min(1)).default([]).describe("되돌릴 파일이나 폴더. 작업 폴더 기준 상대 경로"),
    }),
    execute: ({ checkpoint, paths }, { agent }) =>
      answer(async () => {
        const project = engine.latestFor(agent.id);
        if (!project) {
          throw new StudioError("이 대화에서 만든 프로젝트가 없습니다.");
        }
        const checkpoints = await guard.list(project.id, project.cwd);
        if (!checkpoint) {
          return checkpoints.map(({ id, time, label }) => `${id} ${time} ${label}`).join("\n") || "복구 지점이 없습니다.";
        }
        if (project.status !== "integrating") {
          throw new StudioError("다른 에이전트가 작업하지 않는 통합 확인 중에만 되돌릴 수 있습니다.");
        }
        if (!checkpoints.some(({ id }) => id === checkpoint)) {
          throw new StudioError("없는 복구 지점입니다. checkpoint를 비워 목록을 확인하십시오.");
        }
        const targets = paths.map(normalizeRelativePath);
        const owned = ownedPathsOf(project);
        if (targets.length === 0 || !targets.every((path) => path !== null && isInsideOwned(owned, path))) {
          throw new StudioError(`되돌릴 경로를 프로젝트의 담당 경로 안에서 적으십시오: ${owned.join(", ")}`);
        }
        try {
          await exclusively(project.id, () =>
            guard.restore(project.id, project.cwd, checkpoint, targets as string[]),
          );
        } catch (error) {
          if (error instanceof StudioError) {
            throw error;
          }
          throw new StudioError(`되돌리지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
        }
        return `${paths.join(", ")}을(를) ${checkpoint} 시점으로 되돌렸습니다.`;
      }),
  });

  const verdict = defineAgentTool({
    name: "studio_verdict",
    title: "Studio 검수 판정",
    description: "합격 기준을 모두 판정합니다. 판정한 뒤 턴을 끝내십시오.",
    input: verdictInputSchema,
    execute: (input, { agent }) =>
      answer(() => {
        engine.judge(agent.id, input);
        return "판정을 저장했습니다. 턴을 끝내십시오.";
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
        engine.submitTasks(agent.id, resolveTasks(tasks));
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
        const scope = engine.reportScope(agent.id);
        const { project, ownedPaths } = scope;
        const { files, issues } = await checkReportedFiles(project.cwd, ownedPaths, input.files);
        if (scope.role === "worker") {
          const outside =
            (await guard.changesOutside(agent.id, project.cwd, [...ownedPaths, ...scope.concurrentPaths])) ?? [];
          const shown = outside.slice(0, 20).join(", ") + (outside.length > 20 ? ` 외 ${outside.length - 20}개` : "");
          if (outside.length > 0 && !warned.has(agent.id)) {
            warned.add(agent.id);
            throw new StudioError(
              `작업 중에 담당 경로 밖의 파일이 바뀌었습니다: ${shown}\n직접 바꾼 파일이면 원래대로 돌려놓고, 꼭 필요한 변경이면 summary에 이유를 적으십시오. 직접 바꾸지 않았다면 건드리지 말고 그대로 다시 보고하십시오.`,
            );
          }
          if (outside.length > 0) {
            issues.push(`작업 중에 담당 경로 밖의 파일이 바뀌었습니다: ${shown}`);
          }
          issues.push(...(await saveCheckpoint(project.id, project.cwd, `작업 완료: ${scope.title}`, ownedPaths)));
        }
        engine.report(agent.id, { ...input, files, issues });
        guard.forget(agent.id);
        warned.delete(agent.id);
        return "보고를 저장했습니다. 턴을 끝내십시오.";
      }),
  });

  return {
    director: [proposePlan, status, requestFix, restore, close],
    lead: [submitTasks, report],
    worker: [report],
    reviewer: [verdict],
  };
}
