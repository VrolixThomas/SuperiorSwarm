import { and, eq, sql } from "drizzle-orm";
import type { CachedPR } from "../../shared/review-types";
import { type PRPollStatus, recordPRPollStatus } from "../activity-queue/pr-poll-status";
import { currentPRScope } from "../activity-queue/pr-scope";
import { observeScopedPRPoll } from "../activity-queue/pr-source";
import { getDb } from "../db";
import { type TrackedPr, appSettings, projects, reviewDrafts, trackedPrs } from "../db/schema";
import { getConnectedGitProviders } from "../providers/git-provider";
import {
	type PRActivityFacts,
	hasPRQueueFacts,
	isExpandedPRHead,
	prIdentity,
} from "../providers/pr-activity";
import type { NormalizedPR, PRState } from "../providers/types";
import { PRConfirmationBudget, coalescePoll } from "./pr-poll-cycle";

const POLL_INTERVAL_MS = 60_000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let onNewPRHandler: ((pr: CachedPR) => void) | null = null;
let onPRClosedHandler: ((pr: CachedPR) => void) | null = null;
let onPRCommitChangedHandler: ((pr: CachedPR, previousSha: string) => void) | null = null;

// ── Public event registration ──────────────────────────────────────────────────

export function onNewPRDetected(handler: (pr: CachedPR) => void): void {
	onNewPRHandler = handler;
}

export function onPRClosedDetected(handler: (pr: CachedPR) => void): void {
	onPRClosedHandler = handler;
}

export function onPRCommitChanged(handler: (pr: CachedPR, previousSha: string) => void): void {
	onPRCommitChangedHandler = handler;
}

// ── Cache access ───────────────────────────────────────────────────────────────

export function getCachedPRs(projectId?: string): CachedPR[] {
	const db = getDb();
	const rows = projectId
		? db.select().from(trackedPrs).where(eq(trackedPrs.projectId, projectId)).all()
		: db.select().from(trackedPrs).all();
	return rows.map(rowToCachedPR);
}

// ── Project lookup helpers ─────────────────────────────────────────────────────

function getProjectIdByRepo(provider: string, owner: string, repoName: string): string {
	const db = getDb();
	const host = provider === "bitbucket" ? "bitbucket.org" : "github.com";

	// Fast indexed lookup first
	const exact = db
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(
				eq(projects.remoteOwner, owner),
				eq(projects.remoteRepo, repoName),
				eq(projects.remoteHost, host)
			)
		)
		.get();
	if (exact?.id) return exact.id;

	// Fallback: path-based matching
	const allProjects = db.select().from(projects).all();
	const needle = `${owner.toLowerCase()}/${repoName.toLowerCase()}`;
	const match = allProjects.find(
		(p) => p.remoteHost === host && p.repoPath.toLowerCase().includes(needle)
	);
	return match?.id ?? "";
}

// ── Mapping helpers ────────────────────────────────────────────────────────────

function toCachedPR(pr: NormalizedPR, provider: string): CachedPR {
	const identifier = `${pr.repoOwner}/${pr.repoName}#${pr.id}`;
	return {
		provider: provider as CachedPR["provider"],
		identifier,
		number: pr.id,
		title: pr.title,
		state: pr.state === "declined" ? "declined" : pr.state,
		sourceBranch: pr.sourceBranch,
		targetBranch: pr.targetBranch,
		author: { login: pr.author, avatarUrl: "" },
		reviewers: [],
		ciStatus: null,
		commentCount: 0,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		updatedAt: new Date().toISOString(),
		repoOwner: pr.repoOwner,
		repoName: pr.repoName,
		projectId: getProjectIdByRepo(provider, pr.repoOwner, pr.repoName),
		role: pr.role,
		headCommitSha: pr.headCommitSha,
	};
}

// ── Core poll logic ────────────────────────────────────────────────────────────

const confirmationBudget = new PRConfirmationBudget<PRState>();

export function deduplicatePRs(prs: NormalizedPR[]): NormalizedPR[] {
	return [...new Map(prs.map((pr) => [`${pr.repoOwner}/${pr.repoName}#${pr.id}`, pr])).values()];
}

async function fetchAllPRs(): Promise<{
	results: CachedPR[];
	successfulProviders: Set<string>;
	observations: Map<string, PRActivityFacts>;
	errors: Map<string, string>;
	statuses: Map<CachedPR["provider"], PRPollStatus>;
}> {
	const results: CachedPR[] = [];
	const successfulProviders = new Set<string>();
	const observations = new Map<string, PRActivityFacts>();
	const errors = new Map<string, string>();
	const providers = getConnectedGitProviders();
	const statuses = new Map<CachedPR["provider"], PRPollStatus>();
	for (const name of ["github", "bitbucket"] as const) {
		const scope = currentPRScope(name);
		if (scope)
			statuses.set(name, {
				accountId: scope.accountId,
				projectionErrors: new Set(),
				listingError: providers.some((p) => p.name === name)
					? undefined
					: "PR connection unavailable. Check your connection in Settings.",
			});
	}
	const existing = getCachedPRs();
	const existingHeads = new Map(
		existing
			.filter((pr) => pr.provider === "bitbucket")
			.map((pr) => [pr.identifier, pr.headCommitSha])
	);
	// A manually-created ready review can exist outside authored/requested listings.
	const localDraftPRs = getDb()
		.select()
		.from(reviewDrafts)
		.where(eq(reviewDrafts.status, "ready"))
		.all()
		.flatMap((draft) => {
			const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(draft.prIdentifier);
			if (!match || (draft.prProvider !== "github" && draft.prProvider !== "bitbucket")) return [];
			return [
				toCachedPR(
					{
						id: Number(match[3]),
						repoOwner: match[1] ?? "",
						repoName: match[2] ?? "",
						title: draft.prTitle,
						author: draft.prAuthor,
						sourceBranch: draft.sourceBranch,
						targetBranch: draft.targetBranch,
						headCommitSha: "",
						role: "reviewer",
						state: "open",
						webUrl: "",
					},
					draft.prProvider
				),
			];
		});
	await Promise.all(
		providers.map(async (provider) => {
			try {
				const name = provider.name as CachedPR["provider"];
				const failedRepos = new Set<string>();
				const prs = deduplicatePRs(
					await provider.getMyPRs((owner, repo, error) => {
						failedRepos.add(`${owner}/${repo}`);
						console.error(`[pr-poller] ${name} listing failed for ${owner}/${repo}:`, error);
					})
				);
				if (currentPRScope(name)?.accountId !== statuses.get(name)?.accountId) return;
				if (failedRepos.size) {
					const status = statuses.get(name);
					if (status) {
						status.failedRepositories = failedRepos;
						status.listingError = `PR listing failed for ${[...failedRepos].join(", ")}. Check the provider connection and repository access.`;
					}
					for (const pr of existing)
						if (pr.provider === name && failedRepos.has(`${pr.repoOwner}/${pr.repoName}`))
							errors.set(
								prIdentity(name, pr.repoOwner, pr.repoName, pr.number),
								"Repository PR listing failed."
							);
				}
				successfulProviders.add(provider.name);
				for (const pr of prs) {
					const cached = toCachedPR(pr, provider.name);
					const activity = { ...pr.activity };
					// Bitbucket can shorten a SHA in the listing after detail confirmation.
					// Keep the full known identity for cache/queue comparison on this PR.
					const previousHead =
						name === "bitbucket" ? existingHeads.get(cached.identifier) : undefined;
					if (
						previousHead &&
						isExpandedPRHead(previousHead, cached.headCommitSha) &&
						activity.headSha === cached.headCommitSha
					) {
						cached.headCommitSha = previousHead;
						activity.headSha = previousHead;
					}
					results.push(cached);
					errors.delete(prIdentity(provider.name, pr.repoOwner, pr.repoName, pr.id));
					observations.set(prIdentity(provider.name, pr.repoOwner, pr.repoName, pr.id), activity);
				}
			} catch (error) {
				console.error(`[pr-poller] ${provider.name} fetch failed:`, error);
				const status = statuses.get(provider.name as CachedPR["provider"]);
				if (status) {
					const code =
						error instanceof Error ? /\b([45]\d{2})\b/.exec(error.message)?.[1] : undefined;
					status.listingError = `PR listing failed${code ? ` (HTTP ${code})` : ""}. Check your provider connection and repository access.`;
				}
			}
		})
	);
	const key = (pr: CachedPR) => prIdentity(pr.provider, pr.repoOwner, pr.repoName, pr.number);
	// Failed and disconnected account listings invalidate current attention even
	// when no PR was eligible for an individual detail request in this cycle.
	for (const pr of existing) {
		if (
			pr.state === "open" &&
			statuses.get(pr.provider)?.listingError &&
			!successfulProviders.has(pr.provider)
		)
			errors.set(key(pr), "PR provider listing unavailable.");
	}
	const byKey = new Map(results.map((pr) => [key(pr), pr]));
	const checkable = new Map(
		[...localDraftPRs, ...existing.filter((pr) => pr.state === "open"), ...byKey.values()].map(
			(pr) => [key(pr), pr]
		)
	);
	const candidates = [...checkable.values()].flatMap((pr) => {
		const id = key(pr);
		const listing = observations.get(id);
		if (!successfulProviders.has(pr.provider) || errors.has(id) || hasPRQueueFacts(listing))
			return [];
		// Invalidate the cooldown when an account, head, role, or listing facts change.
		return [
			{
				pr,
				id,
				listed: byKey.has(id),
				key: JSON.stringify([id, statuses.get(pr.provider)?.accountId, pr.role, listing]),
			},
		];
	});
	const checked = new Set<string>();
	await confirmationBudget.run(candidates, async ({ id, pr }) => {
		try {
			const provider = providers.find((p) => p.name === pr.provider);
			if (!provider) throw new Error("PR provider disconnected");
			const detail = await provider.getPRState(pr.repoOwner, pr.repoName, pr.number);
			if (currentPRScope(pr.provider)?.accountId !== statuses.get(pr.provider)?.accountId)
				throw new Error("PR account changed");
			checked.add(id);
			return detail;
		} catch (error) {
			errors.set(id, "PR confirmation failed; previous state retained");
			throw error;
		}
	});
	for (const candidate of candidates) {
		const { id, pr } = candidate;
		const state = confirmationBudget.recent(candidate.key);
		// Compact listings can omit the same metadata on every poll. Reuse a
		// confirmation for its bounded lifetime, only while the listing agrees.
		if (!state || (!candidate.listed && !checked.has(id))) continue;
		const listing = observations.get(id);
		if (listing?.accountId && listing.accountId !== state.activity?.accountId) continue;
		if (!checked.has(id) && listing?.headSha && !state.headSha.startsWith(listing.headSha))
			continue;
		observations.set(id, {
			...listing,
			...state.activity,
			state: state.state,
			...(state.headSha ? { headSha: state.headSha } : {}),
		});
		const current = byKey.get(id);
		if (current) {
			current.state = state.state;
			if (state.headSha) current.headCommitSha = state.headSha;
		} else {
			results.push({ ...pr, state: state.state, headCommitSha: state.headSha || pr.headCommitSha });
		}
	}
	return { results, successfulProviders, observations, errors, statuses };
}

async function doPoll(): Promise<void> {
	let fetched: CachedPR[];
	let successfulProviders: Set<string>;
	let observations: Map<string, PRActivityFacts>;
	let errors: Map<string, string>;
	let statuses: Map<CachedPR["provider"], PRPollStatus>;
	try {
		const result = await fetchAllPRs();
		fetched = result.results;
		successfulProviders = result.successfulProviders;
		observations = result.observations;
		errors = result.errors;
		statuses = result.statuses;
	} catch (err) {
		console.error("[pr-poller] Poll failed:", err);
		return;
	}

	// Another provider's slower checks can outlive an account switch. Discard
	// that provider's rows before modifying the shared discovery cache or firing callbacks.
	const sameAccount = (pr: CachedPR) =>
		currentPRScope(pr.provider)?.accountId === statuses.get(pr.provider)?.accountId;
	fetched = fetched.filter(sameAccount);
	const db = getDb();

	// Collect events to fire AFTER the transaction commits, so handlers see a
	// consistent table and we never fire on a rolled-back state. Important
	// invariant: better-sqlite3's `db.transaction(callback)` does NOT retry the
	// callback on errors — a thrown exception propagates out of `db.transaction`
	// and unwinds `doPoll` entirely, skipping the firing loops below. The
	// `*ToEmit` arrays may therefore be partially populated when a rollback
	// occurs, but their contents are simply discarded with the stack frame.
	// If you ever wrap the transaction in a try/catch that recovers, you MUST
	// also clear these arrays before continuing or you will fire events for
	// rolled-back rows.
	const newPRsToEmit: CachedPR[] = [];
	const reviewRequestsToReconcile: CachedPR[] = [];
	const closedPRsToEmit: CachedPR[] = [];
	const commitChangedToEmit: { pr: CachedPR; previousSha: string }[] = [];

	db.transaction((tx) => {
		// Per-provider bootstrap-silent: the first time a provider's poll
		// succeeds while we have zero rows for it, insert all its fetched PRs
		// silently (no events). Handles both "new user connects providers one
		// at a time" and "existing user upgrades to the new schema" without
		// firing 200 spurious auto-trigger events.
		const bootstrapSilentProviders = new Set<string>();
		const recoveringRepos = new Map<string, Set<string>>();
		const bootstrappingRepo = (pr: CachedPR) =>
			recoveringRepos.get(pr.provider)?.has(`${pr.repoOwner}/${pr.repoName}`);
		for (const provider of successfulProviders) {
			const countRow = tx
				.select({ c: sql<number>`COUNT(*)` })
				.from(trackedPrs)
				.where(eq(trackedPrs.provider, provider))
				.get();
			const empty = !countRow?.c;
			if (empty) bootstrapSilentProviders.add(provider);
			const name = provider as CachedPR["provider"];
			const status = statuses.get(name);
			if (!status || currentPRScope(name)?.accountId !== status.accountId) continue;
			const key = `prPartialBootstrap:${JSON.stringify([provider, status.accountId])}`;
			const pending = tx.select().from(appSettings).where(eq(appSettings.key, key)).get();
			if (pending) {
				// Only previously unseen repositories are bootstrapping. Established
				// repositories keep delivering new requests even during a prolonged outage.
				let missing: string[];
				try {
					const parsed: unknown = JSON.parse(pending.value);
					missing = Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
				} catch {
					missing = [];
				}
				recoveringRepos.set(provider, new Set(missing));
				const remaining = missing.filter((repo) => status.failedRepositories?.has(repo));
				if (remaining.length)
					tx.update(appSettings)
						.set({ value: JSON.stringify(remaining) })
						.where(eq(appSettings.key, key))
						.run();
				else tx.delete(appSettings).where(eq(appSettings.key, key)).run();
			} else if (empty && status.failedRepositories?.size) {
				tx.insert(appSettings)
					.values({ key, value: JSON.stringify([...status.failedRepositories]) })
					.onConflictDoNothing()
					.run();
			}
		}

		// Load existing rows for diffing (only for providers in the normal path).
		const existingRows: TrackedPr[] = [];
		for (const provider of successfulProviders) {
			if (bootstrapSilentProviders.has(provider)) continue;
			const rows = tx.select().from(trackedPrs).where(eq(trackedPrs.provider, provider)).all();
			for (const r of rows) existingRows.push(r);
		}

		// Compute the diff for the non-bootstrap providers.
		const diffInputFetched = fetched.filter((pr) => !bootstrapSilentProviders.has(pr.provider));
		const diffInputSuccess = new Set(
			[...successfulProviders].filter((p) => !bootstrapSilentProviders.has(p))
		);
		reviewRequestsToReconcile.push(
			...diffInputFetched.filter(
				(pr) => !bootstrappingRepo(pr) && pr.state === "open" && pr.role === "reviewer"
			)
		);
		const diff = diffTrackedPrs({
			existingRows,
			fetched: diffInputFetched,
			successfulProviders: diffInputSuccess,
		});

		const now = new Date();

		// Apply bootstrap-silent inserts. Use onConflictDoNothing (not Update) so
		// that if a row somehow already exists for this (provider, identifier) —
		// e.g. from a concurrent process or a partially-applied prior poll — we
		// leave it alone rather than silently overwriting it without firing events.
		// The next poll cycle (when this provider is no longer in bootstrap mode)
		// will catch any genuine state changes via the normal diff path.
		for (const pr of fetched) {
			if (!bootstrapSilentProviders.has(pr.provider)) continue;
			tx.insert(trackedPrs).values(buildInsertRow(pr, now)).onConflictDoNothing().run();
		}

		// Track newPRs to emit AFTER commit.
		for (const pr of diff.newPRs) {
			if (!bootstrappingRepo(pr)) newPRsToEmit.push(pr);
		}

		// Apply normal-path upserts: every fetched PR for a non-bootstrap
		// provider gets its row updated (or inserted if missing — the
		// onConflictDoUpdate handles both new PRs and races).
		for (const pr of diffInputFetched) {
			tx.insert(trackedPrs)
				.values(buildInsertRow(pr, now))
				.onConflictDoUpdate({
					target: [trackedPrs.provider, trackedPrs.identifier],
					set: buildUpdateSet(pr, now),
				})
				.run();
		}

		// Update state_changed_at for closed PRs.
		for (const pr of diff.closedPRs) {
			tx.update(trackedPrs)
				.set({ stateChangedAt: now, updatedAt: now })
				.where(and(eq(trackedPrs.provider, pr.provider), eq(trackedPrs.identifier, pr.identifier)))
				.run();
			if (!bootstrappingRepo(pr)) closedPRsToEmit.push(pr);
		}

		for (const c of diff.commitChangedPRs) {
			if (!bootstrappingRepo(c.pr)) commitChangedToEmit.push(c);
		}
	});

	// Queue baselines are persisted only after tracked PR persistence succeeds.
	try {
		await observeScopedPRPoll(getCachedPRs(), observations, errors, statuses);
	} catch (error) {
		console.error("[pr-poller] Queue projection failed:", error);
		for (const status of statuses.values()) status.projectionErrors.add("PR queue refresh failed.");
	} finally {
		for (const [provider, status] of statuses) recordPRPollStatus(provider, status);
	}

	// Fire events AFTER the transaction commits.
	// Recurring mapping uses its durable claim, so restart/failure does not depend on a new-PR edge.
	const newKeys = new Set(newPRsToEmit.map((pr) => `${pr.provider}:${pr.identifier}`));
	for (const pr of reviewRequestsToReconcile) {
		if (!sameAccount(pr) || newKeys.has(`${pr.provider}:${pr.identifier}`)) continue;
		void import("./auto-trigger")
			.then((module) => {
				if (sameAccount(pr)) return module.maybeAutoMapReviewRequest(pr);
			})
			.catch((error) => console.error("[pr-poller] Reading-path auto-map failed", error));
	}
	for (const pr of newPRsToEmit) {
		if (!sameAccount(pr)) continue;
		console.log(`[pr-poller] New PR detected: ${pr.identifier}`);
		onNewPRHandler?.(pr);
	}
	for (const pr of closedPRsToEmit) {
		if (!sameAccount(pr)) continue;
		console.log(`[pr-poller] PR closed/merged: ${pr.identifier} (${pr.state})`);
		onPRClosedHandler?.(pr);
	}
	for (const c of commitChangedToEmit) {
		if (!sameAccount(c.pr)) continue;
		console.log(
			`[pr-poller] New commits on ${c.pr.identifier}: ${c.previousSha} → ${c.pr.headCommitSha}`
		);
		onPRCommitChangedHandler?.(c.pr, c.previousSha);
	}
}

function buildInsertRow(pr: CachedPR, now: Date): typeof trackedPrs.$inferInsert {
	return {
		provider: pr.provider,
		identifier: pr.identifier,
		repoOwner: pr.repoOwner,
		repoName: pr.repoName,
		number: pr.number,
		projectId: pr.projectId || null,
		title: pr.title,
		state: pr.state,
		sourceBranch: pr.sourceBranch,
		targetBranch: pr.targetBranch,
		role: pr.role,
		headCommitSha: pr.headCommitSha || null,
		authorLogin: pr.author.login,
		authorAvatarUrl: pr.author.avatarUrl || null,
		firstSeenAt: now,
		lastSeenAt: now,
		stateChangedAt: null,
		updatedAt: now,
		autoReviewFirstTriggeredAt: null,
		autoReviewLastTriggeredSha: null,
	};
}

/**
 * Drizzle conflict-resolution payload for an UPSERT against `tracked_prs`.
 *
 * IMPORTANT: this set deliberately OMITS `firstSeenAt` so that updating an
 * existing row preserves its original first-seen timestamp. The asymmetry
 * with `buildInsertRow` (which DOES set `firstSeenAt`) is load-bearing — do
 * NOT add `firstSeenAt` here without changing the semantics intentionally.
 */
export function buildUpdateSet(pr: CachedPR, now: Date): Partial<typeof trackedPrs.$inferInsert> {
	return {
		title: pr.title,
		state: pr.state,
		sourceBranch: pr.sourceBranch,
		targetBranch: pr.targetBranch,
		role: pr.role,
		...(pr.headCommitSha ? { headCommitSha: pr.headCommitSha } : {}),
		authorLogin: pr.author.login,
		authorAvatarUrl: pr.author.avatarUrl || null,
		projectId: pr.projectId || null,
		lastSeenAt: now,
		updatedAt: now,
	};
}

// ── Pure DB-row → CachedPR mapper (exported for testing) ──────────────────────

/**
 * Convert a `tracked_prs` row into the `CachedPR` shape the renderer and the
 * workspaces / comment-poller / create-and-queue-solve consumers already
 * expect. The placeholder fields (`reviewers`, `commentCount`, etc.) are
 * hardcoded to match the in-memory `toCachedPR` they're replacing — those
 * fields were never populated by the poller in the first place.
 */
export function rowToCachedPR(row: TrackedPr): CachedPR {
	return {
		provider: row.provider as CachedPR["provider"],
		identifier: row.identifier,
		number: row.number,
		title: row.title,
		state: row.state as CachedPR["state"],
		sourceBranch: row.sourceBranch,
		targetBranch: row.targetBranch,
		author: { login: row.authorLogin, avatarUrl: row.authorAvatarUrl ?? "" },
		reviewers: [],
		ciStatus: null,
		commentCount: 0,
		changedFiles: 0,
		additions: 0,
		deletions: 0,
		updatedAt: row.updatedAt.toISOString(),
		repoOwner: row.repoOwner,
		repoName: row.repoName,
		projectId: row.projectId ?? "",
		role: row.role as CachedPR["role"],
		headCommitSha: row.headCommitSha ?? "",
	};
}

// ── Pure tracked-prs diff helper (exported for testing) ──────────────────────

export interface DiffTrackedPrsArgs {
	existingRows: TrackedPr[];
	fetched: CachedPR[];
	successfulProviders: Set<string>;
}

export interface DiffTrackedPrsResult {
	newPRs: CachedPR[];
	closedPRs: CachedPR[];
	commitChangedPRs: { pr: CachedPR; previousSha: string }[];
}

/**
 * Compute new / closed / commit-changed lists for a poll cycle, given the
 * existing `tracked_prs` rows and the freshly fetched PRs. Pure function.
 *
 * Only fetched PRs whose provider is in `successfulProviders` participate in
 * the diff — this matches the per-provider partial-failure semantics from the
 * `diffPRCache` fix and prevents the new-PR flood when one provider's listing
 * call transiently fails.
 *
 * `newPRs`            — fetched PRs whose (provider, identifier) is not in existingRows
 * `closedPRs`         — fetched PRs whose row exists with state="open" but the fetch
 *                       returned a non-open state (state-flip detection)
 * `commitChangedPRs`  — fetched PRs whose row's headCommitSha differs from the
 *                       fetched headCommitSha (both must be non-null/non-empty)
 *
 * Rows whose provider succeeded but did NOT appear in the fetched set are
 * intentionally left untouched — see the spec for the "PR disappears from
 * listing" handling.
 */
export function diffTrackedPrs(args: DiffTrackedPrsArgs): DiffTrackedPrsResult {
	const { existingRows, fetched, successfulProviders } = args;

	const rowByKey = new Map<string, TrackedPr>();
	for (const row of existingRows) {
		rowByKey.set(`${row.provider}:${row.identifier}`, row);
	}

	const newPRs: CachedPR[] = [];
	const closedPRs: CachedPR[] = [];
	const commitChangedPRs: { pr: CachedPR; previousSha: string }[] = [];

	for (const pr of fetched) {
		if (!successfulProviders.has(pr.provider)) continue;
		const key = `${pr.provider}:${pr.identifier}`;
		const row = rowByKey.get(key);

		if (!row) {
			newPRs.push(pr);
			continue;
		}

		if (row.state === "open" && pr.state !== "open") {
			closedPRs.push(pr);
		}

		if (
			row.headCommitSha &&
			pr.headCommitSha &&
			row.headCommitSha !== pr.headCommitSha &&
			!(pr.provider === "bitbucket" && isExpandedPRHead(pr.headCommitSha, row.headCommitSha))
		) {
			commitChangedPRs.push({ pr, previousSha: row.headCommitSha });
		}
	}

	return { newPRs, closedPRs, commitChangedPRs };
}

const poll = coalescePoll(doPoll);

// ── Public control API ─────────────────────────────────────────────────────────

export function startPolling(): void {
	if (pollTimer) return;

	console.log("[pr-poller] Starting background PR polling");
	// Run an initial poll immediately, then on interval
	poll().catch((err) => console.error("[pr-poller] Initial poll error:", err));
	pollTimer = setInterval(() => {
		poll().catch((err) => console.error("[pr-poller] Poll cycle error:", err));
	}, POLL_INTERVAL_MS);
}

export function stopPolling(): void {
	if (pollTimer) {
		clearInterval(pollTimer);
		pollTimer = null;
		console.log("[pr-poller] Stopped");
	}
}

export async function refreshNow(): Promise<void> {
	await poll();
}
