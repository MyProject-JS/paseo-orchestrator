import { createHash } from "node:crypto";
import net from "node:net";
import { join, resolve } from "node:path";
import { z } from "zod";

const REPLY_TIMEOUT_MS = 15_000;
const MAX_TEXT_CHARS = 500;
/** 응답을 받지 못한 횟수가 이만큼 이어지면 오케스트레이터 없이 진행합니다. */
const MAX_MISSES = 3;

const replySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ok"),
    routeId: z.string(),
    choice: z.object({
      provider: z.string(),
      model: z.string(),
      modeId: z.string().optional(),
      thinkingOptionId: z.string().optional(),
    }),
    labels: z.record(z.string(), z.string()),
    rules: z.array(z.string()),
  }),
  z.object({ status: z.enum(["busy", "unready", "exhausted", "inactive"]), message: z.string() }),
]);
export type RouteReply = z.infer<typeof replySchema>;

export interface RouteRequest {
  callerAgentId: string;
  category: string;
  taskSummary: string;
  excludeCandidates: readonly string[];
  failures: readonly { model: string; error: string }[];
  authorModels: readonly string[];
}

/** paseo-orchestrator의 server/route-link.ts와 같은 규칙으로 만든 주소 */
export function routeLinkPath(paseoHome: string): string {
  if (process.platform !== "win32") {
    return join(paseoHome, "orchestrator-link.sock");
  }
  const id = createHash("sha256").update(resolve(paseoHome).toLowerCase()).digest("hex").slice(0, 16);
  return `\\\\.\\pipe\\paseo-orchestrator-${id}`;
}

const clip = (text: string) => text.slice(0, MAX_TEXT_CHARS);

/** 모델 배정을 paseo-orchestrator에 맡깁니다. 연결할 수 없으면 null을 돌려줍니다. */
export class OrchestraLink {
  private misses = 0;

  constructor(private readonly linkPath: string) {}

  async route(request: RouteRequest): Promise<RouteReply | null> {
    let reply: RouteReply;
    try {
      reply = replySchema.parse(
        await this.exchange({
          type: "route",
          ...request,
          taskSummary: clip(request.taskSummary),
          failures: request.failures.map(({ model, error }) => ({ model, error: clip(error) })),
        }),
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        return null;
      }
      console.error("[paseo-studio] 오케스트레이터에서 배정을 받지 못했습니다:", error);
      reply = { status: "unready", message: "오케스트라의 응답을 기다리고 있습니다." };
    }
    if (reply.status !== "unready") {
      this.misses = 0;
      return reply;
    }
    // 잠깐의 오류로 GPU와 한도 보호를 건너뛰지 않되, 계속 응답이 없으면 멈춰 있지 않게 합니다.
    this.misses += 1;
    if (this.misses < MAX_MISSES) {
      return { status: "busy", message: reply.message };
    }
    this.misses = 0;
    return null;
  }

  /** 예약한 자리를 쓰지 않게 되었을 때 돌려줍니다. 알리지 못해도 예약은 저절로 만료됩니다. */
  release(routeId: string, error?: string) {
    void this.exchange({ type: "release", routeId, error: error && clip(error) }).catch(() => {});
  }

  private exchange(message: object): Promise<unknown> {
    return new Promise((done, fail) => {
      const socket = net.connect(this.linkPath);
      let received = "";
      socket.setEncoding("utf8");
      socket.setTimeout(REPLY_TIMEOUT_MS, () => socket.destroy(new Error("응답 시간이 지났습니다.")));
      socket.on("connect", () => socket.write(`${JSON.stringify(message)}\n`));
      socket.on("data", (chunk: string) => {
        received += chunk;
      });
      socket.on("error", fail);
      socket.on("close", () => {
        try {
          done(JSON.parse(received));
        } catch (error) {
          fail(error);
        }
      });
    });
  }
}
