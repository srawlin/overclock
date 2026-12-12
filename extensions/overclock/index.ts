import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { installContextBudget } from "./context-budget"
import { installProviderTuning } from "./provider-tuning"
import { CEREBRAS_MODELS } from "./model"
import { OVERCLOCK_GUIDANCE } from "./prompt"
import {
	initMetrics,
	logMetrics,
	setMetricsSession,
	toolEnd,
	toolStart,
	turnEnd,
	turnFirstToken,
	turnStart,
} from "./metrics"
import { registerSubAgentTools } from "./subagents"
import { activityComponent, logoComponent, type Activity } from "./logo"
import { checkPiUpdate } from "./version-check"
import { envVar } from "./knobs"

let sessionCaptured = false
function captureSession(ctx: ExtensionContext | undefined) {
	if (sessionCaptured) return
	sessionCaptured = true
	setMetricsSession((ctx?.sessionManager as { getSessionId?: () => string } | undefined)?.getSessionId?.())
}

// ---- latency telemetry ----------------------------------------------------
// The "is overclock fast?" signal. The main loop runs one assistant turn at a
// time, so a single activeKey suffices; sub-agent inner requests bypass
// extension hooks entirely (they self-report via the `subagent` metric), so
// these `turn`/`tool` records are main-loop only — no double counting.
let activeTurnKey: string | undefined
let turnSeq = 0

// Per-run rollup, reset at agent_start. Lets a single number (wall + turns +
// throughput) compare one run vs. another.
const run = {
	t0: 0,
	turns: 0,
	outputTok: 0,
	firstTokSum: 0,
	firstTokMin: Infinity,
	toolTotalMs: 0,
	nTools: 0,
	toolErrs: 0,
}

function contentPartTypes(message: unknown): string[] {
	const content = (message as { content?: unknown } | undefined)?.content
	if (!Array.isArray(content)) return []
	return (content as { type?: string }[]).map((p) => p?.type).filter((t): t is string => typeof t === "string")
}

// Content that means the assistant has actually started emitting (text, a
// thinking token, or a tool call) — firstTokenMs marks that moment, not the
// empty skeleton that arrives in message_start.
const HAS_OUTPUT = (types: string[]) => types.some((t) => t === "text" || t === "thinking" || t === "toolCall")

const DEFAULT_API_BASE = "https://api.cerebras.ai/v1"

// OVERCLOCK_API_BASE overrides the endpoint — used by the e2e test's local mock
// and handy for proxies/gateways. Validated (F5): https required, http only for
// loopback — anything else would send the API key and transcript in the clear.
export function resolveApiBase(): string {
	const raw = envVar("API_BASE")
	if (!raw) return DEFAULT_API_BASE
	try {
		const url = new URL(raw)
		const loopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)
		if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return raw
	} catch {}
	console.error(
		`[overclock] refusing OVERCLOCK_API_BASE=${JSON.stringify(raw)} — must be https:// ` +
			`(http:// allowed only for localhost). Using ${DEFAULT_API_BASE}`,
	)
	return DEFAULT_API_BASE
}

export default function overclock(pi: ExtensionAPI) {
	// Cerebras catalog: qwen-3.8-27b is too new for pi's built-in list.
	pi.registerProvider("cerebras", {
		baseUrl: resolveApiBase(),
		// F2: the key never lives in the agent's process env (bash-tool spawns
		// inherit it). pi >= 0.74 apiKey forms: literal, "$VAR" interpolation,
		// or "!command" — exec'd per request, stdout = key. Env var first for
		// non-launcher usage; else the 0600 file the launcher maintains.
		apiKey: `!if [ -n "$CEREBRAS_API_KEY" ]; then printf %s "$CEREBRAS_API_KEY"; else cat "$HOME/.config/overclock/key" 2>/dev/null; fi`,
		api: "openai-completions",
		models: CEREBRAS_MODELS,
	})

	initMetrics()
	installContextBudget(pi)
	installProviderTuning(pi)
	registerSubAgentTools(pi)

	let activeTools = 0
	function showActivity(ctx: ExtensionContext, activity: Activity) {
		if (ctx.mode !== "tui") return
		ctx.ui.setWidget("overclock", (_tui, theme) => activityComponent(theme, activity))
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return
		ctx.ui.setHeader((_tui, theme) => logoComponent(theme))
		showActivity(ctx, { state: "Ready" })
		checkPiUpdate((m, t) => ctx.ui.notify(m, t))
	})

	// pi's built-in exit is /quit (or Ctrl-D); /exit is not a command and would
	// otherwise be submitted to the model as a literal prompt — the agent runs a
	// turn, then sits idle forever looking like a hung exit.
	// shutdown() sets shutdownRequested and exits immediately when idle; abort()
	// ends an in-flight turn so agent_end triggers the deferred shutdown.
	pi.registerCommand("exit", {
		description: "Exit overclock",
		handler: async (_args, ctx) => {
			ctx.shutdown()
			if (!ctx.isIdle()) ctx.abort()
		},
	})

	// OVERCLOCK_DEBUG=1 logs the outgoing request size each turn.
	pi.on("before_provider_request", (event, ctx) => {
		captureSession(ctx)
		if (!envVar("DEBUG")) return
		const p = event.payload as Record<string, unknown> & { messages?: { role?: string; reasoning?: string }[] }
		const reasoningChars = (p.messages ?? []).reduce(
			(sum, m) => sum + (typeof m.reasoning === "string" ? m.reasoning.length : 0),
			0,
		)
		console.error(
			`[overclock] request: ${p.messages?.length ?? "?"} messages, ~${Math.round(
				JSON.stringify(p).length / 4,
			)} tokens | max_completion_tokens=${p.max_completion_tokens ?? p.max_tokens ?? "unset"} reasoning_effort=${
				p.reasoning_effort ?? "unset"
			} clear_thinking=${p.clear_thinking ?? "unset"} history_reasoning~${Math.round(reasoningChars / 4)}tok`,
		)
	})

	// Provider response: status + Cerebras rate-limit headers → metrics log.
	pi.on("after_provider_response", (event) => {
		const headers = (event as { headers?: Headers | Record<string, string> }).headers
		const get = (name: string) =>
			headers instanceof Headers ? headers.get(name) : ((headers as Record<string, string> | undefined)?.[name] ?? null)
		logMetrics({
			kind: "response",
			status: (event as { status?: number }).status,
			rpmRemaining: get("x-ratelimit-remaining-requests"),
			tpmRemaining: get("x-ratelimit-remaining-tokens"),
			rpmReset: get("x-ratelimit-reset-requests"),
			tpmReset: get("x-ratelimit-reset-tokens"),
		})
	})

	// Finalized assistant messages carry server-reported usage — the ground
	// truth for wire size, cache hits, and output volume.
	pi.on("message_end", (event) => {
		const m = event.message as {
			role?: string
			model?: string
			usage?: Record<string, unknown>
			stopReason?: string
			content?: { type?: string }[]
		}
		if (m.role !== "assistant") return
		const u = m.usage as { input?: number; cacheRead?: number; output?: number; totalTokens?: number } | undefined
		// Per-turn latency: TTFT (start → first emitted token) + total (start →
		// end), output tokens, and derived throughput.
		if (activeTurnKey !== undefined) {
			const rec = turnEnd(activeTurnKey)
			activeTurnKey = undefined
			if (rec) {
				const outputTok = u?.output ?? rec.outputTok
				const toolCalls = (m.content ?? []).filter((p) => p?.type === "toolCall").length
				logMetrics({
					kind: "turn",
					model: m.model,
					firstTokenMs: rec.firstTokenMs,
					totalMs: rec.totalMs,
					outputTok,
					tokensPerSec: rec.totalMs > 0 ? Math.round(((outputTok ?? 0) / (rec.totalMs / 1000)) * 10) / 10 : 0,
					toolCalls,
					stopReason: m.stopReason,
					usage: u ?? undefined,
				})
				// run rollup
				if (run.t0) {
					run.turns++
					run.outputTok += outputTok ?? 0
					run.firstTokSum += rec.firstTokenMs
					run.firstTokMin = Math.min(run.firstTokMin, rec.firstTokenMs)
				}
			}
		}
		if (!u) return
		logMetrics({
			kind: "usage",
			input: u.input,
			cacheRead: u.cacheRead,
			output: u.output,
			totalTokens: u.totalTokens,
			stopReason: m.stopReason,
		})
	})

	// TTFT anchor: mark the first emitted content token of the in-flight turn.
	pi.on("message_start", (event) => {
		const m = event.message as { role?: string }
		if (m.role === "assistant") {
			activeTurnKey = `t${++turnSeq}`
			turnStart(activeTurnKey)
		}
	})
	pi.on("message_update", (event) => {
		const m = event.message as { role?: string }
		if (m.role === "assistant" && activeTurnKey !== undefined && HAS_OUTPUT(contentPartTypes(m))) {
			turnFirstToken(activeTurnKey)
		}
	})

	// Per-tool-call latency (main loop only).
	pi.on("tool_execution_start", (event, ctx) => {
		toolStart(event.toolCallId, event.toolName)
		if (run.t0) showActivity(ctx, { state: "Tools", active: ++activeTools })
	})
	pi.on("tool_execution_end", (event, ctx) => {
		const rec = toolEnd(event.toolCallId, event.isError)
		if (!rec) return
		logMetrics({ kind: "tool", name: rec.name, ms: rec.ms, isError: rec.isError })
		if (run.t0) {
			run.toolTotalMs += rec.ms
			run.nTools++
			if (rec.isError) run.toolErrs++
			activeTools = Math.max(0, activeTools - 1)
			showActivity(ctx, activeTools ? { state: "Tools", active: activeTools } : { state: "Running" })
		}
	})

	// Whole-run rollup: wall clock, turns, throughput, tool time.
	pi.on("agent_start", (_event, ctx) => {
		turnSeq = 0
		activeTurnKey = undefined
		activeTools = 0
		Object.assign(run, { t0: Date.now(), turns: 0, outputTok: 0, firstTokSum: 0, firstTokMin: Infinity, toolTotalMs: 0, nTools: 0, toolErrs: 0 })
		showActivity(ctx, { state: "Running" })
	})
	pi.on("agent_end", (event, ctx) => {
		if (!run.t0) return
		const wallMs = Date.now() - run.t0
		const tokensPerSec = wallMs > 0 ? Math.round((run.outputTok / (wallMs / 1000)) * 10) / 10 : 0
		logMetrics({
			kind: "run_end",
			wallMs,
			turns: run.turns,
			outputTok: run.outputTok,
			avgFirstTokenMs: run.turns ? Math.round(run.firstTokSum / run.turns) : 0,
			bestFirstTokenMs: run.firstTokMin === Infinity ? 0 : run.firstTokMin,
			tokensPerSec,
			toolTotalMs: run.toolTotalMs,
			nTools: run.nTools,
			toolErrs: run.toolErrs,
		})
		run.t0 = 0
		if (ctx.mode !== "tui") return
		const last = event.messages.findLast((m) => m.role === "assistant")
		if (ctx.signal?.aborted || last?.stopReason === "aborted") showActivity(ctx, { state: "Stopped" })
		else if (!last || last.stopReason === "error") showActivity(ctx, { state: "Error" })
		else showActivity(ctx, { state: "Last run", wallMs, tokensPerSec, tools: run.nTools, errors: run.toolErrs })
	})
	pi.on("agent_settled", (event, ctx) => {
		if ("aborted" in event && event.aborted) showActivity(ctx, { state: "Stopped" })
	})

	pi.on("before_agent_start", (event) => ({
		// pi's stock preamble identifies the harness as "pi" — rebrand to
		// overclock (the replace no-ops if upstream rewords the preamble).
		systemPrompt: `${event.systemPrompt.replace("operating inside pi,", "operating inside overclock,")}\n\n${OVERCLOCK_GUIDANCE}`,
	}))
}
