import type { GitHubPRDetails } from "../../shared/github-types";
import type { PRActivityFacts } from "./pr-activity";

// ── Normalized types ────────────────────────────────────────────────────────

export interface NormalizedPR {
	activity?: PRActivityFacts;
	id: number;
	title: string;
	state: "open" | "closed" | "merged" | "declined";
	author: string;
	webUrl: string;
	sourceBranch: string;
	targetBranch: string;
	role: "author" | "reviewer";
	repoOwner: string;
	repoName: string;
	headCommitSha: string;
}

export interface PRState {
	activity?: PRActivityFacts;
	headSha: string;
	state: "open" | "closed" | "merged" | "declined";
}

export interface NormalizedComment {
	id: string;
	body: string;
	author: string;
	filePath: string | null;
	lineNumber: number | null;
	side: "LEFT" | "RIGHT" | null;
	createdAt: string;
}

export interface NormalizedIssue {
	id: string;
	identifier: string;
	title: string;
	url: string;
	status: string;
	statusCategory: string;
	statusColor: string;
}

export interface NormalizedIssueDetail {
	description: string;
	comments: Array<{
		id: string;
		author: string;
		avatarUrl?: string;
		body: string;
		createdAt: string;
	}>;
}

export interface NormalizedState {
	id: string;
	name: string;
}

// ── Parameter types ─────────────────────────────────────────────────────────

export interface CreateCommentParams {
	owner: string;
	repo: string;
	prNumber: number;
	body: string;
	commitId?: string;
	filePath?: string;
	line?: number;
	side?: "LEFT" | "RIGHT";
}

export interface ReplyParams {
	/** Internal local receipt; adapters must not forward this to the provider. */
	queueReplyId?: string;
	owner: string;
	repo: string;
	prNumber: number;
	commentId: string;
	body: string;
}

export interface ResolveParams {
	/** Internal local receipt for guarded solver publication. */
	queueCommentId?: string;
	owner: string;
	repo: string;
	prNumber: number;
	commentId: string;
}

export interface NormalizedPRFile {
	path: string;
	status: "added" | "modified" | "removed" | "renamed";
	previousPath?: string;
	additions?: number;
	deletions?: number;
}

export interface NormalizedReviewThread {
	nodeId: string;
	isResolved: boolean;
}

export interface SubmitReviewParams {
	owner: string;
	repo: string;
	prNumber: number;
	verdict: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
	body: string;
}

// ── Provider interfaces ─────────────────────────────────────────────────────

export interface GitProvider {
	readonly name: string;
	/** False when the provider cannot atomically anchor file comments to commitId. */
	readonly supportsPinnedInlineComments?: boolean;

	isConnected(): boolean;

	getMyPRs(
		onRepositoryFailure?: (owner: string, repo: string, error: unknown) => void
	): Promise<NormalizedPR[]>;
	getPRState(owner: string, repo: string, prNumber: number): Promise<PRState>;

	getPRComments(owner: string, repo: string, prNumber: number): Promise<NormalizedComment[]>;
	/**
	 * Fetch PR comments only if they have changed since the last fetch.
	 * Pass the `cacheKey` returned by a previous call to skip the fetch if nothing changed.
	 * For GitHub this is an ETag; for Bitbucket it is the PR's `updated_on` ISO timestamp.
	 */
	getPRCommentsIfChanged(
		owner: string,
		repo: string,
		prNumber: number,
		cacheKey?: string
	): Promise<
		{ changed: true; comments: NormalizedComment[]; cacheKey: string } | { changed: false }
	>;
	createInlineComment(params: CreateCommentParams): Promise<{ id: string; nodeId?: string }>;
	replyToComment(params: ReplyParams): Promise<{ id: string }>;
	resolveComment(params: ResolveParams): Promise<void>;
	unresolveComment(params: ResolveParams): Promise<void>;

	submitReview(params: SubmitReviewParams): Promise<void>;
	getPRFiles(owner: string, repo: string, prNumber: number): Promise<NormalizedPRFile[]>;
	getReviewThreads(
		owner: string,
		repo: string,
		prNumber: number
	): Promise<NormalizedReviewThread[]>;
	getPRDetails(owner: string, repo: string, prNumber: number): Promise<GitHubPRDetails>;
}

export interface IssueTracker {
	readonly name: string;

	isConnected(): boolean;

	getAssignedIssues(options?: {
		includeDone?: boolean;
		teamId?: string;
	}): Promise<NormalizedIssue[]>;
	getIssueDetail(issueId: string): Promise<NormalizedIssueDetail>;
	getAvailableStates(context: {
		issueId?: string;
		teamId?: string;
	}): Promise<NormalizedState[]>;
	updateIssueState(issueId: string, stateId: string): Promise<void>;
}
