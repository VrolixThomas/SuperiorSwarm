import { getDb } from "../db";
import { projects } from "../db/schema";
import { parseRemoteUrl } from "../git/operations";
import {
	type BitbucketCompactPR,
	type PRActivityFacts,
	bitbucketActivity,
} from "../providers/pr-activity";
import { atlassianFetch, getAuth } from "./auth";
import { BITBUCKET_API_BASE } from "./constants";

export interface BitbucketPullRequest {
	activity?: PRActivityFacts;
	id: number;
	title: string;
	state: string;
	author: string;
	repoSlug: string;
	workspace: string;
	webUrl: string;
	createdOn: string;
	updatedOn: string;
	source?: { branch?: { name: string } };
	destination?: { branch?: { name: string } };
	/** Head commit SHA from `source.commit.hash` in the listing response. */
	headCommitSha: string;
}

interface BitbucketApiPR extends BitbucketCompactPR {
	id: number;
	title: string;
	state: string;
	author: { display_name: string; account_id?: string };
	source: {
		repository: { full_name: string };
		branch?: { name?: string };
		commit?: { hash?: string };
	};
	destination?: { branch?: { name?: string } };
	links: { html: { href: string } };
	created_on: string;
	updated_on: string;
}

function mapPR(
	pr: BitbucketApiPR,
	workspace: string,
	repoSlug: string,
	accountId: string
): BitbucketPullRequest {
	return {
		id: pr.id,
		title: pr.title,
		state: pr.state,
		author: pr.author.display_name,
		repoSlug,
		workspace,
		webUrl: pr.links.html.href,
		createdOn: pr.created_on,
		updatedOn: pr.updated_on,
		source: pr.source.branch ? { branch: { name: pr.source.branch.name ?? "" } } : undefined,
		destination: pr.destination?.branch
			? { branch: { name: pr.destination.branch.name ?? "" } }
			: undefined,
		headCommitSha: pr.source.commit?.hash ?? "",
		activity: bitbucketActivity(pr, accountId),
	};
}

/**
 * Walk a Bitbucket paginated listing endpoint until the `next` link is gone.
 *
 * The fetcher callback is the only impure part — pass it the URL of a page
 * and it returns the parsed body. The helper drives the loop, accumulates
 * `values`, and propagates errors up: if any page throws, the whole call
 * throws (Option X strict failure from the spec). The caller's per-provider
 * try/catch in `pr-poller.fetchAllPRs` then preserves all cached entries for
 * Bitbucket via the diffTrackedPrs partial-failure logic.
 */
export async function paginateBitbucket<T>(
	initialUrl: string,
	fetchPage: (url: string) => Promise<{ values: T[]; next?: string }>
): Promise<T[]> {
	const all: T[] = [];
	let url: string | null = initialUrl;
	while (url) {
		const page = await fetchPage(url);
		for (const v of page.values) all.push(v);
		url = page.next ?? null;
	}
	return all;
}

async function getBitbucketRepos(): Promise<Array<{ workspace: string; repoSlug: string }>> {
	const db = getDb();
	const allProjects = db.select().from(projects).all();
	const repos: Array<{ workspace: string; repoSlug: string }> = [];

	for (const project of allProjects) {
		const remote = await parseRemoteUrl(project.repoPath);
		if (remote?.host.includes("bitbucket")) {
			repos.push({ workspace: remote.owner, repoSlug: remote.repo });
		}
	}

	return repos;
}

type RepoListingFailure = (owner: string, repo: string, error: unknown) => void;

async function listMyBitbucketPRs(
	role: "author" | "reviewers",
	onFailure?: RepoListingFailure
): Promise<BitbucketPullRequest[]> {
	const auth = getAuth("bitbucket");
	if (!auth) return [];
	const repos = await getBitbucketRepos();
	const allPRs: BitbucketPullRequest[] = [];
	// Collection responses omit reviewers and participants unless explicitly requested.
	const fields = "+values.reviewers,+values.participants,+values.author.account_id,+values.draft";
	const params = new URLSearchParams({
		pagelen: "50",
		q: `state="OPEN" AND ${role}.account_id=${JSON.stringify(auth.accountId)}`,
		fields,
	});
	for (const { workspace, repoSlug } of repos) {
		const url = `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests?${params}`;
		try {
			const prs = await paginateBitbucket<BitbucketApiPR>(url, async (page) => {
				const res = await atlassianFetch("bitbucket", page);
				if (!res.ok) throw new Error(`Bitbucket PR listing failed (HTTP ${res.status})`);
				return (await res.json()) as { values: BitbucketApiPR[]; next?: string };
			});
			allPRs.push(...prs.map((pr) => mapPR(pr, workspace, repoSlug, auth.accountId)));
		} catch (error) {
			if (!onFailure) throw error;
			onFailure(workspace, repoSlug, error);
		}
	}
	return allPRs;
}

export function getMyPullRequests(onFailure?: RepoListingFailure) {
	return listMyBitbucketPRs("author", onFailure);
}

export function getReviewRequests(onFailure?: RepoListingFailure) {
	return listMyBitbucketPRs("reviewers", onFailure);
}

interface BitbucketRevisionSide {
	branch?: { name?: string };
	commit?: { hash?: string };
	repository?: { full_name?: string } | null;
}

const FULL_COMMIT_OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/** Expand the captured commit hash, never a branch that could have advanced. */
async function resolveCommitOid(
	workspace: string,
	repoSlug: string,
	side: BitbucketRevisionSide | undefined
): Promise<string | undefined> {
	const hash = side?.commit?.hash;
	if (typeof hash !== "string") return undefined;
	if (FULL_COMMIT_OID.test(hash)) return hash.toLowerCase();
	if (!/^[a-f0-9]{4,63}$/i.test(hash)) return undefined;
	// Fork heads belong to the source repository. Do not follow provider-supplied URLs.
	const fullName = side?.repository?.full_name;
	if (side?.repository && typeof fullName !== "string") return undefined;
	const parts = fullName === undefined ? [workspace, repoSlug] : fullName.split("/");
	if (parts.length !== 2 || parts.some((part) => !part || part === "." || part === ".."))
		return undefined;
	const repository = parts.map(encodeURIComponent).join("/");
	// https://developer.atlassian.com/cloud/bitbucket/rest/api-group-commits/#api-repositories-workspace-repo-slug-commit-commit-get
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${repository}/commit/${hash}`
	);
	if (!res.ok) return undefined;
	const data = (await res.json()) as { hash?: unknown };
	const resolved = data.hash;
	return typeof resolved === "string" &&
		FULL_COMMIT_OID.test(resolved) &&
		resolved.toLowerCase().startsWith(hash.toLowerCase())
		? resolved.toLowerCase()
		: undefined;
}

/** Resolve a listing's captured revision in its verified source repository, including forks. */
export async function resolveCapturedPRHeadOid(
	workspace: string,
	repoSlug: string,
	prId: number,
	capturedHash: string
): Promise<string | undefined> {
	if (FULL_COMMIT_OID.test(capturedHash)) return capturedHash.toLowerCase();
	if (!/^[a-f0-9]{4,63}$/i.test(capturedHash) || !Number.isSafeInteger(prId) || prId < 1)
		return undefined;
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests/${prId}`
	);
	if (!res.ok) return undefined;
	const data = (await res.json()) as { source?: BitbucketRevisionSide; state?: string };
	const observedHash = data.source?.commit?.hash;
	if (
		data.state !== "OPEN" ||
		typeof observedHash !== "string" ||
		!/^[a-f0-9]{4,64}$/i.test(observedHash)
	)
		return undefined;
	const captured = capturedHash.toLowerCase();
	const observed = observedHash.toLowerCase();
	if (!observed.startsWith(captured) && !captured.startsWith(observed)) return undefined;
	const resolved = await resolveCommitOid(workspace, repoSlug, {
		...data.source,
		commit: { hash: captured },
	});
	return resolved?.startsWith(observed) ? resolved : undefined;
}

/** Get the current state and exact head SHA of a Bitbucket pull request. */
export async function getPRState(
	workspace: string,
	repoSlug: string,
	prId: number
): Promise<{ headSha: string; state: string; activity: PRActivityFacts }> {
	const accountId = getAuth("bitbucket")?.accountId;
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}`
	);
	if (!res.ok) throw new Error(`Bitbucket get PR failed: ${res.status}`);
	const data = (await res.json()) as BitbucketCompactPR & { source?: BitbucketRevisionSide };
	const activity = bitbucketActivity(data, accountId);
	if (!activity.state) throw new Error("Bitbucket PR state missing");
	// Confirmed closure resolves queue attention even after a fork/commit disappears.
	// Open review operations still require the verified full source OID below.
	if (activity.state !== "open") {
		const rawHead = activity.headSha ?? "";
		const headSha = FULL_COMMIT_OID.test(rawHead) ? rawHead.toLowerCase() : "";
		return { headSha, state: activity.state.toUpperCase(), activity: { ...activity, headSha } };
	}
	const headSha = await resolveCommitOid(workspace, repoSlug, data.source);
	if (!headSha) throw new Error("Bitbucket PR revision unavailable");
	return { headSha, state: activity.state.toUpperCase(), activity: { ...activity, headSha } };
}

/** Post a comment on a Bitbucket pull request */
export async function createPRComment(
	workspace: string,
	repoSlug: string,
	prId: number,
	body: string,
	filePath?: string,
	line?: number,
	side: "LEFT" | "RIGHT" = "RIGHT"
): Promise<{ id: number }> {
	const payload: Record<string, unknown> = {
		content: { raw: body },
	};

	if (filePath) {
		const inline: Record<string, unknown> = { path: filePath };
		if (line) {
			inline[side === "LEFT" ? "from" : "to"] = line;
		}
		payload["inline"] = inline;
	}

	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/comments`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		}
	);
	if (!res.ok) throw new Error(`Bitbucket create comment failed: ${res.status}`);
	const data = (await res.json()) as { id: number };
	return { id: data.id };
}

/** Reply to an existing comment on a Bitbucket pull request */
export async function replyToPRComment(
	workspace: string,
	repoSlug: string,
	prId: number,
	parentCommentId: number,
	body: string
): Promise<{ id: number }> {
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/comments`,
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				content: { raw: body },
				parent: { id: parentCommentId },
			}),
		}
	);
	if (!res.ok) throw new Error(`Bitbucket reply comment failed: ${res.status}`);
	const data = (await res.json()) as { id: number };
	return { id: data.id };
}

/** Resolve or unresolve a comment on a Bitbucket pull request */
export async function resolvePRComment(
	workspace: string,
	repoSlug: string,
	prId: number,
	commentId: number,
	resolved: boolean
): Promise<void> {
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/comments/${commentId}`,
		{
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ resolved }),
		}
	);
	if (!res.ok) throw new Error(`Bitbucket resolve comment failed: ${res.status}`);
}

export interface BitbucketComment {
	parentId?: number | null;
	diffSide?: "LEFT" | "RIGHT" | null;
	isOutdated?: boolean;
	originalLine?: number | null;
	/** Absent when the provider did not supply a resolution object or explicit null. */
	isResolved?: boolean;
	authorId?: string | null;
	authorAccountId?: string;
	deleted?: boolean;
	pending?: boolean;
	id: number;
	body: string;
	author: string;
	filePath: string | null;
	lineNumber: number | null;
	createdAt: string;
}

/** Resolve reply chains after collecting every page, including replies listed before their root. */
export function bitbucketCommentRoot(
	comment: BitbucketComment,
	comments: Map<number, BitbucketComment>
) {
	let root: BitbucketComment | undefined = comment;
	const visited = new Set<number>();
	while (root?.parentId != null) {
		if (visited.has(root.id)) return undefined;
		visited.add(root.id);
		root = comments.get(root.parentId);
	}
	return root;
}

/**
 * Remove known Atlassian editor annotations outside Markdown code. Keep the
 * original text/whitespace elsewhere, including examples of these annotations.
 */
export function normalizeBitbucketDescription(description: string): string {
	const marker =
		/^\{[ \t]*:[ \t]*(?:data-layout[ \t]*=[ \t]*(?:"(?:center|wide|full-width)"|'(?:center|wide|full-width)')|data-inline-card[ \t]*=[ \t]*(?:""|''))[ \t]*\}/i;
	const legacyLine =
		/^[ \t]*\{[ \t]*data-layout[ \t]*=[ \t]*(['"])(?:center|wide|full-width)\1[ \t]*\}[ \t]*$/i;
	let fence: { character: string; length: number } | undefined;
	let inlineTicks = 0;
	const lines: string[] = [];
	for (const line of description.split("\n")) {
		// Container prefixes do not make quoted/list-nested code examples into prose.
		const containerLine = line.replace(/^(?: {0,3}>[ \t]?)+/, "");
		const fencedLine = containerLine.replace(/^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/, "");
		const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(fencedLine);
		if (fence) {
			if (
				delimiter?.[1]?.[0] === fence.character &&
				delimiter[1].length >= fence.length &&
				!delimiter[2]?.trim()
			)
				fence = undefined;
			lines.push(line);
			continue;
		}
		if (
			!inlineTicks &&
			delimiter?.[1] &&
			!(delimiter[1][0] === "`" && delimiter[2]?.includes("`"))
		) {
			fence = { character: delimiter[1][0] ?? "`", length: delimiter[1].length };
			lines.push(line);
			continue;
		}
		if (!inlineTicks && /^(?: {4}|\t)/.test(containerLine)) {
			lines.push(line);
			continue;
		}
		if (!inlineTicks && legacyLine.test(line)) continue;
		let output = "";
		let removed = false;
		for (let index = 0; index < line.length; ) {
			if (!inlineTicks && line[index] === "\\") {
				output += line.slice(index, index + 2);
				index += 2;
				continue;
			}
			if (line[index] === "`") {
				const start = index;
				while (line[index] === "`") index++;
				const length = index - start;
				if (!inlineTicks) inlineTicks = length;
				else if (inlineTicks === length) inlineTicks = 0;
				output += line.slice(start, index);
				continue;
			}
			const annotation =
				!inlineTicks && line[index] === "{" ? marker.exec(line.slice(index))?.[0] : undefined;
			if (annotation) {
				removed = true;
				index += annotation.length;
				if (/^[ \t]*$/.test(line.slice(index))) {
					output = output.replace(/[ \t]+$/, "");
					break;
				}
				if (!output || /[ \t]$/.test(output)) while (/[ \t]/.test(line[index] ?? "")) index++;
				continue;
			}
			output += line[index++];
		}
		if (!line.trim()) inlineTicks = 0;
		if (!removed || output.trim()) lines.push(output);
	}
	return lines.join("\n");
}

/** Fetch all comments on a Bitbucket pull request (follows pagination) */
export async function getBitbucketPRComments(
	workspace: string,
	repoSlug: string,
	prId: number,
	maxPages = Number.POSITIVE_INFINITY
): Promise<BitbucketComment[]> {
	const comments: BitbucketComment[] = [];
	const pages = new Set<string>();
	const ids = new Set<number>();
	const endpoint = new URL(
		`${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/pullrequests/${prId}/comments`
	);
	let url: string | null = `${endpoint}?pagelen=100`;

	while (url) {
		const parsed = new URL(url);
		if (
			parsed.origin !== endpoint.origin ||
			parsed.pathname !== endpoint.pathname ||
			parsed.username ||
			parsed.password ||
			pages.has(parsed.href) ||
			pages.size >= maxPages
		) {
			throw new Error("Unexpected Bitbucket comment pagination.");
		}
		pages.add(parsed.href);
		const res = await atlassianFetch("bitbucket", url);
		if (!res.ok) throw new Error(`Bitbucket get PR comments failed: ${res.status}`);
		const data = (await res.json()) as {
			values: Array<{
				id: number;
				content?: { raw?: string } | null;
				deleted?: boolean;
				pending?: boolean;
				parent?: { id: number } | null;
				resolution?: object | null;
				user?: {
					display_name?: string;
					nickname?: string;
					uuid?: string;
					account_id?: string;
				} | null;
				created_on: string;
				inline?: {
					path?: string;
					to?: number | null;
					from?: number | null;
					outdated?: boolean;
				} | null;
			}>;
			next?: string;
		};
		if (
			!data ||
			!Array.isArray(data.values) ||
			(data.next != null && (typeof data.next !== "string" || !data.next)) ||
			(data.next && data.values.length === 0)
		)
			throw new Error("Bitbucket comment page is incomplete");
		for (const c of data.values) {
			if (!c || !Number.isSafeInteger(c.id) || ids.has(c.id)) {
				throw new Error("Bitbucket comment page contains an invalid or duplicate ID");
			}
			ids.add(c.id);
			const to =
				Number.isSafeInteger(c.inline?.to) && (c.inline?.to ?? 0) > 0 ? c.inline?.to : null;
			const from =
				Number.isSafeInteger(c.inline?.from) && (c.inline?.from ?? 0) > 0 ? c.inline?.from : null;
			const anchor = to ?? from ?? null;
			const isOutdated = typeof c.inline?.outdated === "boolean" ? c.inline.outdated : undefined;
			const isResolved =
				c.resolution === null
					? false
					: c.resolution && typeof c.resolution === "object" && !Array.isArray(c.resolution)
						? true
						: undefined;
			comments.push({
				id: c.id,
				body: c.deleted ? "[Deleted comment]" : (c.content?.raw ?? ""),
				author: c.user?.display_name ?? c.user?.nickname ?? "Unknown",
				authorId: c.user?.uuid || null,
				authorAccountId: c.user?.account_id,
				deleted: c.deleted,
				pending: c.pending,
				filePath: c.inline?.path ?? null,
				lineNumber: isOutdated ? null : anchor,
				diffSide: to != null ? "RIGHT" : from != null ? "LEFT" : null,
				isOutdated,
				originalLine: isOutdated ? anchor : undefined,
				isResolved,
				parentId: c.parent?.id ?? null,
				createdAt: c.created_on,
			});
		}
		url = data.next ?? null;
	}

	return comments;
}

export async function getBitbucketPRDetails(
	workspace: string,
	repoSlug: string,
	prId: number
): Promise<{
	title: string;
	description: string;
	state: string;
	author: string;
	authorAvatarUrl: string;
	sourceBranch: string;
	targetBranch: string;
	headCommitOid: string;
	baseCommitOid?: string;
	sourceRepoFullName?: string;
	targetRepoFullName?: string;
	participants: Array<{
		user?: { display_name?: string } | null;
		role: string;
		state?: string | null;
	}>;
}> {
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}`
	);
	if (!res.ok) throw new Error(`Bitbucket PR fetch failed: ${res.status}`);
	const data = (await res.json()) as {
		title?: string;
		description?: string;
		state?: string;
		author?: { display_name?: string; links?: { avatar?: { href?: string } } } | null;
		source?: BitbucketRevisionSide;
		destination?: BitbucketRevisionSide;
		participants?: Array<{
			user?: { display_name?: string } | null;
			role: string;
			state?: string | null;
		}>;
	};
	// Both selectors came from this metadata response. The adapter rechecks the
	// expanded pair after loading mutable PR files before certifying its manifest.
	const [headCommitOid, baseCommitOid] = await Promise.all([
		resolveCommitOid(workspace, repoSlug, data.source),
		resolveCommitOid(workspace, repoSlug, data.destination),
	]);
	return {
		title: data.title ?? "",
		description: normalizeBitbucketDescription(data.description ?? ""),
		state: data.state ?? "OPEN",
		author: data.author?.display_name ?? "Unknown",
		authorAvatarUrl: data.author?.links?.avatar?.href ?? "",
		sourceBranch: data.source?.branch?.name ?? "",
		targetBranch: data.destination?.branch?.name ?? "",
		headCommitOid: headCommitOid ?? "",
		baseCommitOid,
		sourceRepoFullName: data.source?.repository?.full_name,
		targetRepoFullName: data.destination?.repository?.full_name,
		participants: data.participants ?? [],
	};
}

export async function getBitbucketPRStatuses(
	workspace: string,
	repoSlug: string,
	prId: number
): Promise<Array<{ state: string }>> {
	const res = await atlassianFetch(
		"bitbucket",
		`${BITBUCKET_API_BASE}/repositories/${workspace}/${repoSlug}/pullrequests/${prId}/statuses?pagelen=100`
	);
	if (!res.ok) return [];
	const data = (await res.json()) as { values?: Array<{ state: string }> };
	return data.values ?? [];
}
