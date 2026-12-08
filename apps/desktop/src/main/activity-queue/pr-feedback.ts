/** Complete provider feedback snapshots only. Unknown pages never mean resolved. */
export interface PRFeedbackEvent {
	id: string;
	authorId: string;
	author: string;
	body: string;
	at: number;
	resolved?: boolean;
	filePath?: string;
	lineNumber?: number | null;
	threadId?: string;
	side?: "LEFT" | "RIGHT" | null;
}
export interface PRFeedbackSnapshot {
	version: 1 | 2;
	seen: string[];
	resolved?: string[];
	pending: PRFeedbackEvent[];
}
export function classifyPRFeedback(
	previous: PRFeedbackSnapshot | undefined,
	events: PRFeedbackEvent[],
	viewerId: string,
	handled: boolean,
	hasAcknowledgment = handled
) {
	const relevant = events.filter((e) => e.authorId !== viewerId && e.body.trim() && !e.resolved);
	// v1 silently recorded the first complete observation as seen. A prior Done receipt can
	// cover any of those IDs, so only rebuild that baseline when none was dismissed.
	const seen = new Set(previous?.version === 1 && !hasAcknowledgment ? [] : previous?.seen);
	const previouslyResolved = new Set(previous?.resolved);
	const pendingIds = new Set(handled ? [] : previous?.pending.map((e) => e.id));
	const pending = relevant.filter(
		(e) => pendingIds.has(e.id) || !seen.has(e.id) || previouslyResolved.has(e.id)
	);
	return {
		version: 2 as const,
		seen: [...new Set(events.map((e) => e.id))],
		resolved: events.filter((e) => e.resolved).map((e) => e.id),
		pending: [...new Map(pending.map((e) => [e.id, e])).values()],
	};
}
