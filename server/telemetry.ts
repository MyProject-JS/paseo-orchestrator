import type { WorkerModelHealth } from "../shared/orchestrator";

/**
 * 워커 실행 결과(성공/실패/지연 시간)를 추적하고 연속 실패 모델에 자동 서킷 브레이커(일시 쿨다운)를 적용합니다.
 * 호스트 프로세스 메모리에 경량 상태로 유지되며, 설정 화면에서 언제든 조회·초기화할 수 있습니다.
 */

export interface UnhealthyModelEntry {
  consecutiveFailures: number;
  cooldownUntilMs: number;
  lastError?: string;
}

interface InternalStats {
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  totalDurationMs: number;
  durationSamples: number;
  lastError: string | null;
  lastStatusAtMs: number | null;
  cooldownUntilMs: number | null;
}

interface TrackedWorker {
  providerModel: string;
  startedAtMs: number | null;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30 * 60_000; // 30분
const QUOTA_ERROR_COOLDOWN_MS = 10 * 60_000; // 10분

const QUOTA_ERROR_PATTERN =
  /ai credits balance is too low|usage limit|rate limit|quota exceeded|insufficient_quota|too many requests|\b429\b/i;

export class WorkerHealthTracker {
  private readonly workers = new Map<string, TrackedWorker>();
  private readonly stats = new Map<string, InternalStats>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(options?: { failureThreshold?: number; cooldownMs?: number }) {
    this.failureThreshold = options?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownMs = options?.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  }

  /** 이미 추적 등록된 워커인지 확인합니다. */
  hasWorker(agentId: string): boolean {
    return this.workers.has(agentId);
  }

  /** 워커의 실제 모델을 기록합니다(최대 300건 유지). */
  registerWorker(agentId: string, providerModel: string): void {
    if (!this.workers.has(agentId) && this.workers.size >= 300) {
      const oldest = this.workers.keys().next().value;
      if (oldest) {
        this.workers.delete(oldest);
      }
    }
    this.workers.set(agentId, {
      providerModel,
      startedAtMs: this.workers.get(agentId)?.startedAtMs ?? null,
    });
  }

  /** 대기 시간이 소요 시간에 섞이지 않도록 턴이 시작될 때마다 시각을 새로 잡습니다. */
  startTurn(agentId: string, nowMs = Date.now()): void {
    const tracked = this.workers.get(agentId);
    if (tracked) {
      tracked.startedAtMs = nowMs;
    }
  }

  /** agent.turn.after 이벤트를 반영해 성공/실패 및 서킷 브레이커 상태를 갱신합니다. */
  recordTurnOutcome(
    agentId: string,
    outcome:
      | { kind: "completed" }
      | { kind: "failed"; error?: { message?: string; code?: string } }
      | { kind: "canceled"; reason?: string },
    nowMs = Date.now(),
  ): void {
    const tracked = this.workers.get(agentId);
    const providerModel = tracked?.providerModel;
    if (!providerModel) {
      return;
    }

    if (outcome.kind === "canceled") {
      return;
    }

    const entry = this.getOrCreate(providerModel);
    if (tracked && tracked.startedAtMs !== null) {
      entry.totalDurationMs += Math.max(0, nowMs - tracked.startedAtMs);
      entry.durationSamples += 1;
      tracked.startedAtMs = null;
    }
    entry.lastStatusAtMs = nowMs;

    if (outcome.kind === "completed") {
      entry.successCount += 1;
      entry.consecutiveFailures = 0;
      entry.cooldownUntilMs = null;
      return;
    }

    // outcome.kind === "failed"
    const errMsg = [outcome.error?.code, outcome.error?.message]
      .filter(Boolean)
      .join(": ")
      .slice(0, 200);
    entry.failureCount += 1;
    entry.consecutiveFailures += 1;
    entry.lastError = errMsg || "실행 실패";

    if (QUOTA_ERROR_PATTERN.test(entry.lastError)) {
      // 한도·크레딧 소진 오류는 1회만 나도 짧은 쿨다운을 즉시 겁니다.
      entry.cooldownUntilMs = Math.max(
        entry.cooldownUntilMs ?? 0,
        nowMs + QUOTA_ERROR_COOLDOWN_MS,
      );
    } else if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.cooldownUntilMs = Math.max(
        entry.cooldownUntilMs ?? 0,
        nowMs + this.cooldownMs,
      );
    }
  }

  /** 현재 라우팅 시점에 쿨다운이 활성화된 모델 맵을 반환합니다. */
  getUnhealthyModels(nowMs = Date.now()): Record<string, UnhealthyModelEntry> {
    const result: Record<string, UnhealthyModelEntry> = {};
    for (const [providerModel, entry] of this.stats.entries()) {
      if (entry.cooldownUntilMs !== null && entry.cooldownUntilMs > nowMs) {
        result[providerModel.toLowerCase()] = {
          consecutiveFailures: entry.consecutiveFailures,
          cooldownUntilMs: entry.cooldownUntilMs,
          lastError: entry.lastError ?? undefined,
        };
      }
    }
    return result;
  }

  /** 설정 화면과 조회 도구용 모델별 실행 통계를 반환합니다. */
  getSnapshots(nowMs = Date.now()): WorkerModelHealth[] {
    const list: WorkerModelHealth[] = [];
    for (const [providerModel, entry] of this.stats.entries()) {
      const activeCooldown =
        entry.cooldownUntilMs !== null && entry.cooldownUntilMs > nowMs
          ? new Date(entry.cooldownUntilMs).toISOString()
          : null;
      list.push({
        providerModel,
        successCount: entry.successCount,
        failureCount: entry.failureCount,
        consecutiveFailures: entry.consecutiveFailures,
        avgDurationMs:
          entry.durationSamples > 0
            ? Math.round(entry.totalDurationMs / entry.durationSamples)
            : null,
        lastError: entry.lastError,
        lastStatusAt:
          entry.lastStatusAtMs !== null
            ? new Date(entry.lastStatusAtMs).toISOString()
            : null,
        cooldownUntil: activeCooldown,
      });
    }
    return list.sort((a, b) => {
      if (Boolean(a.cooldownUntil) !== Boolean(b.cooldownUntil)) {
        return a.cooldownUntil ? -1 : 1;
      }
      return b.failureCount + b.successCount - (a.failureCount + a.successCount);
    });
  }

  /** 특정 모델 또는 전체 서킷 브레이커·실행 통계를 초기화합니다. */
  reset(providerModel?: string): void {
    if (providerModel) {
      const key = providerModel.toLowerCase();
      for (const existingKey of this.stats.keys()) {
        if (existingKey.toLowerCase() === key) {
          this.stats.delete(existingKey);
        }
      }
      return;
    }
    this.stats.clear();
  }

  clearAll(): void {
    this.workers.clear();
    this.stats.clear();
  }

  private getOrCreate(providerModel: string): InternalStats {
    let existing = this.stats.get(providerModel);
    if (!existing) {
      existing = {
        successCount: 0,
        failureCount: 0,
        consecutiveFailures: 0,
        totalDurationMs: 0,
        durationSamples: 0,
        lastError: null,
        lastStatusAtMs: null,
        cooldownUntilMs: null,
      };
      this.stats.set(providerModel, existing);
    }
    return existing;
  }
}
