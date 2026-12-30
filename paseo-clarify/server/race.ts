export interface RaceOptions {
  /** 이 시간까지 답이 없으면 다음 것을 함께 시작합니다. */
  hedgeMs: number;
  timeoutMs: number;
  /** 결과가 필요 없어지면 하던 것을 멈추고 다음 것도 시작하지 않습니다. */
  signal?: AbortSignal;
  /** 뒤에 시작한 것이 먼저 끝났거나 시간이 다 되어, 늦은 것으로 확인된 순번을 알립니다. */
  onLate?: (index: number) => void;
}

export type Runner<T> = (signal: AbortSignal) => Promise<T>;

/** 앞의 것이 실패하면 바로, 늦으면 잠시 뒤에 다음 것을 시작하고, 먼저 성공한 결과를 돌려줍니다. */
export function firstSuccess<T>(runners: readonly Runner<T>[], options: RaceOptions): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    const running = new Set<number>();
    const errors: Error[] = [];
    let next = 0;
    let hedge: NodeJS.Timeout | undefined;

    const finish = (settle: () => void) => {
      clearTimeout(hedge);
      clearTimeout(limit);
      settle();
      controller.abort();
    };
    const limit = setTimeout(() => {
      for (const index of running) options.onLate?.(index);
      finish(() => reject(new AggregateError([...errors, new Error("정한 시간 안에 답하지 않았습니다.")])));
    }, options.timeoutMs);

    const startNext = () => {
      clearTimeout(hedge);
      const index = next++;
      running.add(index);
      if (next < runners.length) {
        hedge = setTimeout(startNext, options.hedgeMs);
      }
      runners[index]!(controller.signal).then(
        (value) => {
          if (controller.signal.aborted) return;
          for (const other of running) {
            if (other < index) options.onLate?.(other);
          }
          finish(() => resolve(value));
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          running.delete(index);
          errors.push(error instanceof Error ? error : new Error(String(error)));
          if (next < runners.length) startNext();
          else if (running.size === 0) finish(() => reject(new AggregateError(errors)));
        },
      );
    };

    const stop = () => finish(() => reject(new Error("그만둔 요청입니다.")));
    options.signal?.addEventListener("abort", stop, { once: true });
    if (options.signal?.aborted) stop();
    else startNext();
  });
}
