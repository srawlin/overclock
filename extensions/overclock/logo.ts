import type { ExtensionContext } from "@earendil-works/pi-coding-agent"

type Palette = Pick<ExtensionContext["ui"]["theme"], "fg" | "bold">

// All labels are ASCII. Fit plain text before applying the theme's ANSI codes.
export function logoComponent(theme: Palette) {
	return {
		render(width: number) {
			const title = theme.bold(theme.fg("accent", "ALIAS".slice(0, width)) + " OVERCLOCK".slice(0, Math.max(0, width - 5)))
			if (width < 32) return [title]
			const commands = theme.fg("muted", "/model   /settings   /exit")
			if (width < 56) return [title, commands]

			const mark = ["     /\\    ", "    /  \\   ", "   / /\\ \\  ", "  /_/  \\_\\ "]
			const details = [
				title,
				theme.fg("muted", "Fast inference coding agent"),
				theme.fg("dim", "Not affiliated with Cerebras"),
				commands,
			]
			return mark.map((row, i) => theme.fg("accent", row) + "  " + details[i])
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
			const label = activity.state === "Tools" ? `Tools: ${activity.active}` : activity.state
			const prefix = width >= 24 ? "ALIAS / " : ""
			let line = theme.fg("dim", prefix) + theme.fg(color, label.slice(0, width - prefix.length))
			let remaining = width - prefix.length - label.length
			if (activity.state === "Last run") {
				const { errors, tools, wallMs, tokensPerSec } = activity
				const errorText = `${errors} tool error${errors === 1 ? "" : "s"}`
				const separator = "  |  "
				const parts = [
					...(errors ? [errorText] : []),
					`${Math.round(tokensPerSec)} tok/s`,
					wallMs < 1000 ? `${wallMs} ms` : `${(wallMs / 1000).toFixed(1)} s`,
					`${tools} tool${tools === 1 ? "" : "s"}`,
				]
				for (const part of parts) {
					remaining -= separator.length + part.length
					if (remaining < 0) break
					line += theme.fg("dim", separator) + (part === errorText ? theme.fg("warning", part) : part)
				}
			}
			return [line]
		},
		invalidate: () => {},
	}
}
