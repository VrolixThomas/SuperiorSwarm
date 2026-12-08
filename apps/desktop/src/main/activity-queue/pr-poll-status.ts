import type { CachedPR } from "../../shared/review-types";
import { currentPRScope } from "./pr-scope";
import { getActivityQueueService } from "./service";

type Provider = CachedPR["provider"];
export interface PRPollStatus {
	accountId: string;
	listingError?: string;
	failedRepositories?: Set<string>;
	projectionErrors: Set<string>;
}

const sourceId = (provider: Provider, accountId: string) =>
	`pr-provider:${JSON.stringify([provider, accountId])}`;

export function recordPRPollStatus(provider: Provider, status: PRPollStatus) {
	if (currentPRScope(provider)?.accountId !== status.accountId) return;
	const queue = getActivityQueueService();
	const id = sourceId(provider, status.accountId);
	const previous = queue.read(id)?.snapshot as { lastListingAt?: number } | undefined;
	const now = Date.now();
	const priorTime = previous?.lastListingAt;
	const validPriorTime =
		typeof priorTime === "number" && Number.isFinite(new Date(priorTime).getTime())
			? priorTime
			: undefined;
	const lastListingAt = status.listingError ? validPriorTime : now;
	queue.observe({
		sourceId: id,
		sourceType: "pr-provider",
		candidate: null,
		snapshot: { lastListingAt },
		fingerprint: "poll",
		observedAt: now,
	});
	const errors = status.listingError ? [status.listingError] : [...status.projectionErrors];
	if (errors.length) {
		const label = provider === "github" ? "GitHub" : "Bitbucket";
		const lastSuccess =
			status.listingError && lastListingAt
				? ` Last successful listing: ${new Date(lastListingAt).toISOString()}.`
				: "";
		queue.markUnavailable(id, `${label}: ${errors.join(" ")}${lastSuccess}`);
	}
}

export function getPRPollErrors() {
	const queue = getActivityQueueService();
	return (["github", "bitbucket"] as const).flatMap((provider) => {
		const scope = currentPRScope(provider);
		const source = scope && queue.read(sourceId(provider, scope.accountId));
		return source?.error
			? [{ sourceId: source.sourceId, error: source.error, observedAt: source.observedAt }]
			: [];
	});
}
