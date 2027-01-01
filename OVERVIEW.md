# Orchestrator

Configure ranked fallback models per task category inside Paseo and let the main agent route delegated subagents against live provider availability, cached usage quotas, and recent failures.

## How it works

1. Open Settings > Plugins > Orchestrator to edit ranked candidates (provider, model, mode, and thinking level) for 27 preset categories in five groups: small chores (git push, file cleanup), writing, research, development, and images/video/3D. Use the built-in **Auto-Recommend (모델 자동 추천)** panel to scan live ready providers/models on your Paseo host and automatically generate cross-wallet fallback rankings (balanced, quality, or economy), or add your own custom categories at the bottom of the screen.
2. Enable orchestration per workspace using the composer pill toggle above the chat input (disabled by default on other workspaces).
3. Choose how the main agent delegates. **Active** (default) asks it to triage each request: handle design and synthesis itself, send routine chores to lighter models, and send specialized or review work to other models. **Manual** only applies the rankings when it decides to delegate.
4. When the main agent delegates work, it calls `delegate_task` once. The plugin evaluates configured rankings, provider availability, cached quota thresholds, recent failures, and local GPU limits, creates the worker, and moves to the next rank if the provider refuses the model. `resolve_orchestrator_route` returns the same decision without creating a worker, for cases that need `create_agent` directly, such as a separate worktree.
5. Each category can also carry a harness: tool servers to attach to the worker (`toolServers`), a completion check the worker must report (`verification`: code, visual, sources, or a read-only audit), and `crossVendorReview`, which prefers a reviewer from a different vendor than the author. Failed or unverified work is retried on the next rank by passing the previous `routeId` as `retryOf`.
6. When a worker finishes, the plugin reads its final answer and sends an `[ORCHESTRA_RESULT]` message to the main agent with a verdict: passed, failed verification, or stopped by an error, including errors that a provider reports as a normal answer. Workers put the verification result on the first line so it is not lost when a report is shortened.
7. A model that is refused by its provider or fails three turns in a row rests for 30 minutes. A usage limit error rests every model on the same quota for 10 minutes. Failed verification is counted separately and does not rest the model. This can be turned off, and results can be reset in Settings, which also lists the workspaces where orchestration is on.
8. Other plugins on the same host can request the same routing through a local link (named pipe on Windows, socket file elsewhere). `paseo-studio` uses it, so quotas, recent failures, GPU slots, tool servers, and completion checks apply to its workers too.
9. Spawned workers appear in the native Subagents track and log a one-line routing summary row to the parent timeline.

## Automatic fallback models

On each assignment, the plugin checks ready, enabled providers and appends up to one additional selectable current model per quota pool to each eligible ranking. Providers in the “other” group have separate pools. The list is computed in memory and uses the same quota, health, tool and review checks as saved candidates. The settings screen and composer popover refresh every 30 seconds while open.

Automatic fallbacks start enabled for presets and newly recommended rankings. Existing customized rankings, including earlier recommendations that differ from presets, keep their saved candidates until enabled individually. Editing candidates turns off automatic additions for that category. An empty ranking stays empty. Studio receives the live choices through the routing link. Reading the saved settings file alone only returns the saved list.

## Data and limits

- Reads provider catalog and cached usage summaries from the local Paseo daemon without triggering manual Antigravity refreshes.
- Stores ranking preferences in Paseo host plugin settings (`orchestrator`).
- Reads MCP server definitions from the user-level Claude (`.claude.json`) and Antigravity (`mcp_config.json`) configuration. Only server names are stored in plugin settings or shown in the UI; launch details, including environment values, are passed only to worker sessions whose category enables that server.
- Keeps per-model success, failure, and cooldown records in memory only; they are cleared when the plugin reloads.
- Checks local file existence only for explicit `inputFiles` paths passed to `delegate_task` or `resolve_orchestrator_route`.
- Reads the final turn of delegated workers to judge the result. The text is sent only to the parent conversation and is not stored by the plugin.
- Blocks recursive delegation from tagged worker agents via guard prefixes and hook checks.
