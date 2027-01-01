import { useRpc, type SettingsState } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { catalogRpc, type orchestratorSettingsSchema } from "../shared/orchestrator";

/** 열린 설정 화면과 팝오버에서만 조회합니다. 배정은 서버가 별도로 최신 목록을 읽습니다. */
export function useCatalog(hostId: string, settings: SettingsState<typeof orchestratorSettingsSchema>) {
  const fetchCatalog = useRpc(catalogRpc);
  const revision = settings.status === "ready" ? settings.revision : undefined;
  const query = useQuery({
    queryKey: ["paseo-orchestrator", "catalog", hostId, revision],
    queryFn: () => fetchCatalog({}),
    enabled: revision !== undefined,
    refetchOnMount: "always",
    refetchInterval: 30_000,
  });
  const serverRevision = query.data?.settingsRevision;
  const lastReload = useRef<number | null>(null);
  const { saving, reload } = settings;
  // 다른 기기나 설정 API에서 바뀐 순위도 같은 호스트의 최신 설정으로 다시 읽습니다.
  useEffect(() => {
    if (saving || query.isFetching || !revision || !serverRevision || revision === serverRevision) return;
    if (lastReload.current === query.dataUpdatedAt) return;
    lastReload.current = query.dataUpdatedAt;
    void reload();
  }, [revision, serverRevision, saving, reload, query.isFetching, query.dataUpdatedAt]);
  return query;
}
