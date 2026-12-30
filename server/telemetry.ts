import { inferQuotaPool, type ResolvedQuotaPool, type WorkerModelHealth } from "../shared/orchestrator";
import type { TurnOutcome } from "./worker-report";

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
  unverifiedCount: number;
  consecutiveFailures: number;
  totalDurationMs: number;
  durationSamples: number;
  lastError: string | null;
  lastStatusAtMs: number | null;
  cooldownUntilMs: number | null;
  restedAtMs: number | null;
}

const DEFAULT_FAILURE_THRESHOLD = 3;
const DEFAULT_COOLDOWN_MS = 30 * 60_000; // 30분
const QUOTA_ERROR_COOLDOWN_MS = 10 * 60_000; // 10분

const POOL_EXHAUSTED_PATTERN =
  /ai credits balance is too low|usage limit|quota exceeded|exceeded your (?:current )?quota|insufficient_quota/i;
// 순간적인 호출 제한은 모델마다 따로 걸리므로 지갑 전체를 쉬게 하지 않습니다.
const RATE_LIMIT_PATTERN = /rate limit|too many requests|resource_exhausted|\b429\b/i;
const MODEL_REFUSED_PATTERN =
  /unknown model|model\b[^\n]{0,80}\b(?:not (?:found|available|supported)|does not exist)|not_found \(code 404\)/i;

/** 같은 지갑의 다른 모델도 쓸 수 없게 된 오류라면 그 지갑을 돌려줍니다. */
export function exhaustedPoolOf(
  providerModel: string,
  message: string,
  pool: ResolvedQuotaPool = inferPool(providerModel),
): ResolvedQuotaPool | null {
  // Fable은 전용 주간 한도가 따로 있어 같은 지갑의 다른 모델까지 막지 않습니다.
  const ownLimit = providerModel.toLowerCase().includes("fable");
  return POOL_EXHAUSTED_PATTERN.test(message) && pool !== "other" && !ownLimit ? pool : null;
}

/** 다시 시도해도 이 모델로는 시작할 수 없다는 뜻이 분명한 오류인지 확인합니다. */
export const isModelRefusal = (message: string) =>
  MODEL_REFUSED_PATTERN.test(message) ||
  POOL_EXHAUSTED_PATTERN.test(message) ||
  RATE_LIMIT_PATTERN.test(message);

function inferPool(providerModel: string): ResolvedQuotaPool {
  const [provider = "", model = ""] = providerModel.split(/\/(.*)/);
  return inferQuotaPool(provider, model);
}

export class WorkerHealthTracker {
  private readonly workers = new Map<string, string>();
  // 모델 확인이 첫 턴보다 늦을 수 있어 시작 시각은 따로 보관합니다.
  private readonly turnStarts = new Map<string, number>();
  private readonly stats = new Map<string, InternalStats>();
  private readonly restingPools = new Map<
    ResolvedQuotaPool,
    { sinceMs: number; untilMs: number; lastError: string }
  >();
  // 사용자가 후보에 직접 지정한 지갑이 있을 수 있어 배정할 때 쓴 지갑을 기억합니다.
  private readonly pools = new Map<string, ResolvedQuotaPool>();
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

  setPool(providerModel: string, pool: ResolvedQuotaPool): void {
    this.pools.set(providerModel, pool);
  }

  poolOf(providerModel: string): ResolvedQuotaPool {
    return this.pools.get(providerModel) ?? inferPool(providerModel);
  }

  modelOf(agentId: string): string | undefined {
    return this.workers.get(agentId);
  }

  /** 워커의 실제 모델을 기록합니다(최대 300건 유지). */
  registerWorker(agentId: string, providerModel: string): void {
    if (!this.workers.has(agentId) && this.workers.size >= 300) {
      const oldest = this.workers.keys().next().value;
      if (oldest) {
        this.workers.delete(oldest);
        this.turnStarts.delete(oldest);
      }
    }
    this.workers.set(agentId, providerModel);
  }

  /** 대기 시간이 소요 시간에 섞이지 않도록 턴이 시작될 때마다 시각을 새로 잡습니다. */
  startTurn(agentId: string, nowMs = Date.now()): void {
    this.turnStarts.set(agentId, nowMs);
  }

  /** agent.turn.after 이벤트를 반영해 성공/실패 및 서킷 브레이커 상태를 갱신합니다. */
  recordTurnOutcome(
    agentId: string,
    outcome: TurnOutcome | { kind: "unverified" },
    nowMs = Date.now(),
  ): void {
    const startedAtMs = this.turnStarts.get(agentId);
    this.turnStarts.delete(agentId);
    const providerModel = this.workers.get(agentId);
    if (!providerModel || outcome.kind === "canceled") {
      return;
    }

    const entry = this.getOrCreate(providerModel);
    if (startedAtMs !== undefined) {
      entry.totalDurationMs += Math.max(0, nowMs - startedAtMs);
      entry.durationSamples += 1;
    }
    entry.lastStatusAtMs = nowMs;

    if (outcome.kind === "failed") {
      const message = [outcome.error?.code, outcome.error?.message].filter(Boolean).join(": ");
      this.recordFailure(providerModel, message, nowMs);
      return;
    }

    // 검증 실패는 결과물의 문제이고 모델은 응답했으므로 쉬게 하지 않습니다.
    if (outcome.kind === "completed") {
      entry.successCount += 1;
    } else {
      entry.unverifiedCount += 1;
    }
    entry.consecutiveFailures = 0;
    // 쉬기 전에 시작한 턴의 성공은 회복의 근거가 아닙니다.
    const startedAfter = (sinceMs: number) => startedAtMs !== undefined && startedAtMs > sinceMs;
    if (startedAfter(entry.restedAtMs ?? 0)) {
      entry.cooldownUntilMs = null;
    }
    const pool = this.poolOf(providerModel);
    const resting = this.restingPools.get(pool);
    if (resting && startedAfter(resting.sinceMs)) {
      this.restingPools.delete(pool);
    }
  }

  /** 실행 오류나 생성 거부를 기록합니다. 다시 해도 같은 결과인 오류는 1회만 나도 쉬게 합니다. */
  recordFailure(providerModel: string, message: string, nowMs = Date.now()): void {
    const entry = this.getOrCreate(providerModel);
    const lastError = message.slice(0, 200) || "실행 실패";
    entry.failureCount += 1;
    entry.consecutiveFailures += 1;
    entry.lastError = lastError;
    entry.lastStatusAtMs = nowMs;

    const rest = (durationMs: number) => {
      entry.cooldownUntilMs = Math.max(entry.cooldownUntilMs ?? 0, nowMs + durationMs);
      entry.restedAtMs = nowMs;
    };
    if (POOL_EXHAUSTED_PATTERN.test(message) || RATE_LIMIT_PATTERN.test(message)) {
      rest(QUOTA_ERROR_COOLDOWN_MS);
      const pool = exhaustedPoolOf(providerModel, message, this.poolOf(providerModel));
      if (pool) {
        this.restingPools.set(pool, { sinceMs: nowMs, untilMs: nowMs + QUOTA_ERROR_COOLDOWN_MS, lastError });
      }
    } else if (MODEL_REFUSED_PATTERN.test(message) || entry.consecutiveFailures >= this.failureThreshold) {
      rest(this.cooldownMs);
    }
  }

  /** 한도 오류가 나서 같은 지갑의 모델을 모두 쉬게 하는 지갑 목록입니다. */
  getRestingPools(nowMs = Date.now()): Partial<Record<ResolvedQuotaPool, UnhealthyModelEntry>> {
    const result: Partial<Record<ResolvedQuotaPool, UnhealthyModelEntry>> = {};
    for (const [pool, { untilMs, lastError }] of this.restingPools) {
      if (untilMs > nowMs) {
        result[pool] = { consecutiveFailures: 1, cooldownUntilMs: untilMs, lastError };
      }
    }
    return result;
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
      const restUntilMs = Math.max(
        entry.cooldownUntilMs ?? 0,
        this.restingPools.get(this.poolOf(providerModel))?.untilMs ?? 0,
      );
      const activeCooldown = restUntilMs > nowMs ? new Date(restUntilMs).toISOString() : null;
      list.push({
        providerModel,
        successCount: entry.successCount,
        failureCount: entry.failureCount,
        unverifiedCount: entry.unverifiedCount,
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
      this.restingPools.delete(this.poolOf(providerModel));
      const key = providerModel.toLowerCase();
      for (const existingKey of this.stats.keys()) {
        if (existingKey.toLowerCase() === key) {
          this.stats.delete(existingKey);
        }
      }
      return;
    }
    this.stats.clear();
    this.restingPools.clear();
  }

  clearAll(): void {
    this.workers.clear();
    this.turnStarts.clear();
    this.reset();
  }

  private getOrCreate(providerModel: string): InternalStats {
    let existing = this.stats.get(providerModel);
    if (!existing) {
      existing = {
        successCount: 0,
        failureCount: 0,
        unverifiedCount: 0,
        consecutiveFailures: 0,
        totalDurationMs: 0,
        durationSamples: 0,
        lastError: null,
        lastStatusAtMs: null,
        cooldownUntilMs: null,
        restedAtMs: null,
      };
      this.stats.set(providerModel, existing);
    }
    return existing;
  }
}
