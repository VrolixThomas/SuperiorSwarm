import { atlassianFetch } from "../atlassian/auth";
import {
	type BitbucketComment,
	bitbucketCommentRoot,
	getBitbucketPRComments,
} from "../atlassian/bitbucket";
import { BITBUCKET_API_BASE } from "../atlassian/constants";
import { githubFetch, githubGraphQL } from "../github/auth";
import type { PRFeedbackEvent } from "./pr-feedback";
export async function githubPages<T>(path: string): Promise<T[]> {
	const rows: T[] = [];
	for (let page = 1; page <= 100; page++) {
		const response = await githubFetch(
			`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`
		);
		if (!response.ok) throw new Error("GitHub activity is unavailable.");
		const data = await response.json();
		if (!Array.isArray(data)) throw new Error("GitHub activity is incomplete.");
		rows.push(...data);
		if (!response.headers.get("link")?.includes('rel="next"')) return rows;
	}
	throw new Error("GitHub activity exceeded the complete-page limit.");
}
export async function fetchPRFeedback(
	provider: "github" | "bitbucket",
	owner: string,
	repo: string,
	number: number
): Promise<PRFeedbackEvent[]> {
	const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
	if (provider === "github") {
		type Comment = {
			id: number;
			body: string;
			user: { id: number; login: string };
			created_at?: string;
			submitted_at?: string;
			state?: string;
		};
		const [comments, reviews] = await Promise.all([
			githubPages<Comment>(`${base}/issues/${number}/comments`),
			githubPages<Comment>(`${base}/pulls/${number}/reviews`),
		]);
		const latestReviews = new Map<number, Comment>();
		for (const review of reviews)
			if (review.submitted_at && review.state !== "PENDING") {
				const old = latestReviews.get(review.user.id);
				if (!old || Date.parse(review.submitted_at) > Date.parse(old.submitted_at ?? ""))
					latestReviews.set(review.user.id, review);
			}
		const result: PRFeedbackEvent[] = [
			...comments.map((e) => ({ ...e, id: `comment:${e.id}` })),
			...[...latestReviews.values()]
				.filter(
					(e) => e.state === "CHANGES_REQUESTED" || (e.state === "COMMENTED" && e.body?.trim())
				)
				.map((e) => ({ ...e, id: `review:${e.id}` })),
		].map((e) => ({
			id: e.id,
			authorId: String(e.user.id),
			author: e.user.login,
			body: e.body || (e.state === "CHANGES_REQUESTED" ? "Requested changes on your PR." : ""),
			at: Date.parse(e.created_at ?? e.submitted_at ?? "") || 0,
		}));
		let cursor: string | null = null;
		for (let page = 0; page < 100; page++) {
			const data: {
				repository: {
					pullRequest: {
						reviewThreads: {
							nodes: {
								id: string;
								isResolved: boolean;
								path?: string;
								line?: number | null;
								diffSide?: "LEFT" | "RIGHT";
								comments: {
									nodes: {
										id: string;
										body: string;
										createdAt: string;
										author: { login: string; databaseId?: number } | null;
									}[];
									pageInfo: { hasNextPage: boolean };
								};
							}[];
							pageInfo: { hasNextPage: boolean; endCursor: string | null };
						};
					};
				};
			} = await githubGraphQL(
				"query($owner:String!,$repo:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{id isResolved path line diffSide comments(first:100){pageInfo{hasNextPage} nodes{id body createdAt author{login ... on User{databaseId} ... on Bot{databaseId}}}}}}}}}",
				{ owner, repo, number, cursor }
			);
			const threads = data.repository?.pullRequest?.reviewThreads;
			if (!threads) throw new Error("Review threads unavailable.");
			for (const thread of threads.nodes) {
				if (thread.comments.pageInfo.hasNextPage)
					throw new Error("A feedback thread is incomplete.");
				for (const comment of thread.comments.nodes) {
					if (!comment.author?.databaseId) continue;
					result.push({
						id: `thread:${comment.id}`,
						authorId: String(comment.author.databaseId),
						author: comment.author.login,
						body: comment.body,
						at: Date.parse(comment.createdAt) || 0,
						resolved: thread.isResolved,
						filePath: thread.path,
						lineNumber: thread.line,
						threadId: thread.id,
						side: thread.diffSide,
					});
				}
			}
			if (!threads.pageInfo.hasNextPage) return result;
			if (!threads.pageInfo.endCursor || threads.pageInfo.endCursor === cursor)
				throw new Error("Review thread pagination incomplete.");
			cursor = threads.pageInfo.endCursor;
		}
		throw new Error("Review thread limit exceeded.");
	}
	const result: PRFeedbackEvent[] = [];
	const prUrl = `${BITBUCKET_API_BASE}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pullrequests/${number}`;
	const stateResponse = await atlassianFetch("bitbucket", prUrl);
	if (!stateResponse.ok) throw new Error("Bitbucket review state unavailable.");
	const state = (await stateResponse.json()) as {
		task_count?: number;
		participants?: {
			user?: { account_id?: string; display_name?: string };
			state?: string;
			participated_on?: string;
		}[];
	};
	if (!Array.isArray(state.participants))
		throw new Error("Bitbucket review participants incomplete.");
	for (const participant of state.participants)
		if (participant.state === "changes_requested" && participant.user?.account_id)
			result.push({
				id: `review:${participant.user.account_id}:${participant.participated_on ?? "current"}`,
				authorId: participant.user.account_id,
				author: participant.user.display_name ?? participant.user.account_id,
				body: "Requested changes on your PR.",
				at: Date.parse(participant.participated_on ?? "") || 0,
			});
	const [comments, tasks] = await Promise.all([
		getBitbucketPRComments(owner, repo, number, 100),
		state.task_count === 0 ? [] : fetchBitbucketTasks(prUrl),
	]);
	const byId = new Map(comments.map((comment) => [comment.id, comment]));
	for (const comment of comments) {
		if (!comment.authorAccountId || comment.pending) continue;
		const root = bitbucketCommentRoot(comment, byId);
		result.push({
			id: `comment:${comment.id}`,
			authorId: comment.authorAccountId,
			author: comment.author,
			body: comment.body,
			at: Date.parse(comment.createdAt) || 0,
			resolved: comment.deleted || root?.isResolved,
			threadId: root && String(root.id),
			...feedbackLocation(root),
		});
	}
	for (const task of tasks) {
		if (!task.creator?.account_id || task.pending) continue;
		const comment = task.comment && byId.get(task.comment.id);
		const root = comment && bitbucketCommentRoot(comment, byId);
		result.push({
			id: `task:${task.id}`,
			authorId: task.creator.account_id,
			author: task.creator.display_name ?? task.creator.account_id,
			body: task.content?.raw?.trim() || "Review task on your PR.",
			at: Date.parse(task.created_on) || 0,
			resolved: task.state === "RESOLVED",
			// A linked comment provides context. Resolving its thread cannot complete a task.
			...feedbackLocation(root),
		});
	}
	return result;
}

function feedbackLocation(root: BitbucketComment | undefined) {
	return {
		filePath: root?.filePath ?? undefined,
		lineNumber: root?.lineNumber,
		side: root?.diffSide,
	};
}

interface BitbucketTask {
	id: number;
	creator?: { account_id?: string; display_name?: string };
	content?: { raw?: string };
	state: "RESOLVED" | "UNRESOLVED";
	pending?: boolean;
	created_on: string;
	comment?: { id: number };
}

async function fetchBitbucketTasks(prUrl: string) {
	const endpoint = new URL(`${prUrl}/tasks`);
	let next: string | undefined = `${endpoint}?pagelen=100`;
	const tasks: BitbucketTask[] = [];
	const pages = new Set<string>();
	while (next) {
		const url = new URL(next);
		if (
			url.origin !== endpoint.origin ||
			url.pathname !== endpoint.pathname ||
			url.username ||
			url.password ||
			pages.has(url.href) ||
			pages.size >= 100
		)
			throw new Error("Unexpected Bitbucket task pagination.");
		pages.add(url.href);
		const response = await atlassianFetch("bitbucket", url.href);
		if (!response.ok) throw new Error("Bitbucket tasks unavailable.");
		const page = (await response.json()) as { values: BitbucketTask[]; next?: string };
		if (
			!Array.isArray(page.values) ||
			(page.next != null && (typeof page.next !== "string" || !page.next)) ||
			page.values.some(
				(task) =>
					!task ||
					!Number.isSafeInteger(task.id) ||
					!["RESOLVED", "UNRESOLVED"].includes(task.state)
			)
		)
			throw new Error("Bitbucket task page is incomplete.");
		tasks.push(...page.values);
		next = page.next;
	}
	return tasks;
}
