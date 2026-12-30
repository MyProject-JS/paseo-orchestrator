import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

/** 플러그인은 서로 다른 프로세스에서 실행되므로, 이 호스트 안에서만 열리는 통로로 배정 요청을 받습니다. */
const requestSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("route"),
    callerAgentId: z.string().min(1),
    category: z.string().min(1),
    taskSummary: z.string().min(1),
    excludeCandidates: z.array(z.string()).default([]),
    /** 이전 시도의 오류. 한도 소진이면 같은 지갑을 쓰는 모델도 함께 제외합니다. */
    failures: z.array(z.object({ model: z.string(), error: z.string() })).default([]),
    authorModels: z.array(z.string()).default([]),
  }),
  z.object({
    type: z.literal("release"),
    routeId: z.string().min(1),
    /** 에이전트를 만들지 못한 이유. 턴이 시작되지 않아 다른 방법으로는 집계할 수 없습니다. */
    error: z.string().optional(),
  }),
]);
export type RouteLinkRequest = z.infer<typeof requestSchema>;

export type RouteLinkReply =
  | {
      status: "ok";
      routeId: string;
      choice: { provider: string; model: string; modeId?: string; thinkingOptionId?: string };
      labels: Record<string, string>;
      rules: string[];
    }
  /** 자리가 나면 다시 요청해야 하는 상태 */
  | { status: "busy"; message: string }
  /** 순위표의 모델을 모두 쓸 수 없는 상태 */
  | { status: "exhausted"; message: string }
  /** 아직 준비되지 않았거나 일시적인 오류가 난 상태 */
  | { status: "unready"; message: string }
  /** 오케스트레이터가 꺼져 있거나 이 요청을 다루지 않는 상태 */
  | { status: "inactive"; message: string }
  | { status: "released" };

const MAX_REQUEST_CHARS = 64 * 1024;
const SOCKET_TIMEOUT_MS = 30_000;

export function routeLinkPath(
  paseoHome = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo"),
): string {
  if (process.platform !== "win32") {
    return path.join(paseoHome, "orchestrator-link.sock");
  }
  const id = createHash("sha256").update(path.resolve(paseoHome).toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\paseo-orchestrator-${id}`;
}

/** 연결마다 JSON 한 줄을 받아 JSON 한 줄로 답합니다. */
export function serveRouteLink(
  handle: (request: RouteLinkRequest) => Promise<RouteLinkReply>,
  linkPath = routeLinkPath(),
): () => void {
  const answer = async (line: string): Promise<RouteLinkReply> => {
    let request: RouteLinkRequest;
    try {
      request = requestSchema.parse(JSON.parse(line));
    } catch (error) {
      console.error("[paseo-orchestrator] 배정 연결 요청을 해석하지 못했습니다:", error);
      return { status: "inactive", message: "요청 형식이 맞지 않습니다." };
    }
    try {
      return await handle(request);
    } catch (error) {
      console.error("[paseo-orchestrator] 배정 연결 요청을 처리하지 못했습니다:", error);
      return { status: "unready", message: "오케스트라가 요청을 처리하지 못했습니다." };
    }
  };
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    let received = "";
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    const send = (reply: RouteLinkReply) => socket.end(`${JSON.stringify(reply)}\n`);
    socket.on("data", function read(chunk: string) {
      received += chunk;
      const end = received.indexOf("\n");
      if ((end < 0 ? received.length : end) > MAX_REQUEST_CHARS) {
        socket.off("data", read);
        send({ status: "inactive", message: "요청이 너무 깁니다." });
        return;
      }
      if (end < 0) {
        return;
      }
      socket.off("data", read);
      void answer(received.slice(0, end)).then((reply) => {
        if (!socket.destroyed) {
          send(reply);
        } else if (reply.status === "ok") {
          // 기다리다 끊은 쪽은 배정 번호를 모르므로 예약한 자리를 대신 돌려줍니다.
          void answer(JSON.stringify({ type: "release", routeId: reply.routeId }));
        }
      });
    });
  });
  server.on("error", (error) => {
    console.error("[paseo-orchestrator] 배정 연결을 열지 못했습니다:", error);
  });
  let closed = false;
  const stale = process.platform === "win32" ? Promise.resolve() : rm(linkPath, { force: true });
  void stale
    .catch(() => {})
    .then(() => {
      if (!closed) {
        server.listen(linkPath);
        server.unref();
      }
    });
  return () => {
    closed = true;
    server.close();
    for (const socket of sockets) {
      socket.destroy();
    }
  };
}
