import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { catalogRpc } from "../shared/orchestrator";

/** 열린 설정 화면과 팝오버에서만 조회합니다. 배정은 서버가 별도로 최신 목록을 읽습니다. */
export function useCatalog(revision: string | undefined) {
  const fetchCatalog = useRpc(catalogRpc);
  return useQuery({
    queryKey: ["paseo-orchestrator", "catalog", revision],
    queryFn: () => fetchCatalog({}),
    enabled: revision !== undefined,
    staleTime: 15_000,
    refetchInterval: 30_000,
  });
}
