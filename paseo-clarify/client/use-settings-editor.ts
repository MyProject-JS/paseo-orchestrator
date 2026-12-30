import { useSettings } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef } from "react";
import { clarifySettings, type ClarifySettings } from "../shared/clarify";

const RETRY_MS = 50;
export const TYPING_DELAY_MS = 500;

/** 설정을 고쳐 저장합니다. 앞의 저장이 끝나기 전에 고친 것은 모아 두었다가 이어서 저장합니다. */
export function useSettingsEditor() {
  const settings = useSettings(clarifySettings);
  const latest = useRef(settings);
  latest.current = settings;
  const changes = useRef<Partial<ClarifySettings>>({});
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const current = latest.current;
    if (current.status !== "ready" || Object.keys(changes.current).length === 0) return;
    if (current.saving) {
      timer.current = setTimeout(flush, RETRY_MS);
      return;
    }
    const values = { ...current.values, ...changes.current };
    changes.current = {};
    void current.save(values, current.revision);
  }, []);

  const update = useCallback(
    (change: Partial<ClarifySettings>, delayMs = 0) => {
      changes.current = { ...changes.current, ...change };
      clearTimeout(timer.current);
      timer.current = setTimeout(flush, delayMs);
    },
    [flush],
  );

  useEffect(
    () => () => {
      // 화면을 닫을 때, 아직 저장하지 않은 것을 마저 저장합니다.
      if (!latest.current.saving) flush();
      clearTimeout(timer.current);
    },
    [flush],
  );

  return { settings, update };
}
