import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui"

type Palette = Pick<ExtensionContext["ui"]["theme"], "fg" | "bold">

export function logoComponent(theme: Palette) {
	return {
		render(width: number) {
			const title = theme.bold(theme.fg("accent", "ALIAS") + " OVERCLOCK")
			if (width < 32) return [truncateToWidth(title, width, "")]
			const commands = theme.fg("muted", "/model   /settings   /exit")
			if (width < 56) return [title, commands]

			const mark = ["     /\\    ", "    /  \\   ", "   / /\\ \\  ", "  /_/  \\_\\ "]
			const details = [
				title,
				theme.fg("muted", "Fast inference coding agent"),
				theme.fg("dim", "Not affiliated with Cerebras"),
				commands,
			]
			return mark.map((row, i) => truncateToWidth(theme.fg("accent", row) + "  " + details[i], width))
		},
		invalidate: () => {},
	}
}

export type Activity =
	| { state: "Ready" | "Running" | "Stopped" | "Error" }
	| { state: "Tools"; active: number }
	| { state: "Last run"; wallMs: number; tokensPerSec: number; tools: number; errors: number }

/** Keep the native footer for model, context, branch and other extensions. */
export function activityComponent(theme: Palette, activity: Activity) {
	return {
		render(width: number) {
			const color = activity.state === "Error" ? "error" : activity.state === "Stopped" ? "warning" : "accent"
			const label = activity.state === "Tools" ? `Tools × ${activity.active}` : activity.state
			let line = theme.fg(color, label)
			if (width >= 24) line = theme.fg("dim", "ALIAS / ") + line
			if (activity.state === "Last run") {
				const { errors, tools, wallMs, tokensPerSec } = activity
				const parts = [
					...(errors ? [theme.fg("warning", `${errors} tool error${errors === 1 ? "" : "s"}`)] : []),
					`${Math.round(tokensPerSec)} tok/s`,
					wallMs < 1000 ? `${wallMs} ms` : `${(wallMs / 1000).toFixed(1)} s`,
					`${tools} tool${tools === 1 ? "" : "s"}`,
				]
				for (const part of parts) {
					const next = line + theme.fg("dim", "  ·  ") + part
					if (visibleWidth(next) > width) break
					line = next
				}
			}
			return [truncateToWidth(line, width, "")]
		},
		invalidate: () => {},
	}
}
