import { expect, mock, test } from "bun:test";
mock.module("../src/main/github/auth", () => ({
	githubFetch: async () => Response.json([]),
	githubGraphQL: async () => ({
		repository: {
			pullRequest: {
				reviewThreads: {
					nodes: [
						{
							id: "thread",
							isResolved: false,
							path: "src/old.ts",
							line: 9,
							diffSide: "LEFT",
							comments: {
								nodes: [
									{
										id: "comment",
										author: { login: "reviewer", databaseId: 2 },
										body: "Deleted line",
										createdAt: "2026-11-22",
									},
								],
								pageInfo: { hasNextPage: false },
							},
						},
					],
					pageInfo: { hasNextPage: false, endCursor: null },
				},
			},
		},
	}),
}));
const base = "https://api.bitbucket.org/2.0/repositories/owner/repo/pullrequests/7";
const reviewer = { account_id: "reviewer", display_name: "Reviewer" };
let failTasks = false;
let changeRequested = false;
let commentsPage: ((url: string) => Response) | undefined;
mock.module("../src/main/atlassian/auth", () => ({
	getAuth: () => null,
	atlassianFetch: async (_service: string, url: string) => {
		if (commentsPage && url.includes("/comments?")) return commentsPage(url);
		if (url.startsWith(`${base}/comments?`))
			return Response.json({
				values: [
					{
						id: 7,
						content: { raw: "Please correct this expression" },
						user: reviewer,
						created_on: "2026-11-22",
						inline: { path: "src/api.ts", to: 42 },
					},
					{
						id: 8,
						content: { raw: "Already addressed" },
						user: reviewer,
						created_on: "2026-11-22",
						resolution: { type: "comment_resolution" },
					},
					{
						id: 9,
						content: { raw: "Reply" },
						user: reviewer,
						created_on: "2026-11-22",
						parent: { id: 8 },
					},
				],
			});
		if (url.startsWith(`${base}/tasks?`)) {
			if (url.endsWith("page=2"))
				return failTasks
					? new Response(null, { status: 503 })
					: Response.json({
							values: [
								{
									id: 20,
									content: { raw: "Finished task" },
									state: "RESOLVED",
									creator: reviewer,
									created_on: "2026-11-22",
								},
							],
						});
			return Response.json({
				values: [
					{
						id: 7,
						content: { raw: "Update the tests" },
						creator: reviewer,
						state: "UNRESOLVED",
						created_on: "2026-11-22",
						comment: { id: 7 },
					},
				],
				next: `${base}/tasks?page=2`,
			});
		}
		if (url === base)
			return Response.json({
				participants: changeRequested ? [{ state: "changes_requested", user: reviewer }] : [],
			});
		throw new Error(`Unexpected URL ${url}`);
	},
}));
const { fetchPRFeedback } = await import("../src/main/activity-queue/pr-feedback-fetch");
test("Bitbucket inline feedback retains source file and line for queue solver", async () => {
	const events = await fetchPRFeedback("bitbucket", "owner", "repo", 7);
	expect(events[0]).toMatchObject({
		id: "comment:7",
		authorId: "reviewer",
		threadId: "7",
		filePath: "src/api.ts",
		lineNumber: 42,
	});
});

test("GitHub left-side feedback retains thread, path and side", async () => {
	const events = await fetchPRFeedback("github", "owner", "repo", 7);
	expect(events[0]).toMatchObject({
		id: "thread:comment",
		threadId: "thread",
		filePath: "src/old.ts",
		lineNumber: 9,
		side: "LEFT",
	});
});

test("Bitbucket replies inherit root resolution, tasks retain independent actionable state", async () => {
	const events = await fetchPRFeedback("bitbucket", "owner", "repo", 7);
	expect(events.find((e) => e.id === "comment:9")).toMatchObject({ resolved: true, threadId: "8" });
	expect(events.find((e) => e.id === "task:7")).toMatchObject({
		resolved: false,
		body: "Update the tests",
		filePath: "src/api.ts",
		lineNumber: 42,
	});
	expect(events.find((e) => e.id === "task:7")?.threadId).toBeUndefined();
	expect(events.find((e) => e.id === "task:20")?.resolved).toBe(true);
});

test("Bitbucket incomplete task pagination cannot retire previous feedback", async () => {
	failTasks = true;
	try {
		await expect(fetchPRFeedback("bitbucket", "owner", "repo", 7)).rejects.toThrow();
	} finally {
		failTasks = false;
	}
});

test("current Bitbucket change requests are actionable even when their timestamp is omitted", async () => {
	changeRequested = true;
	try {
		const events = await fetchPRFeedback("bitbucket", "owner", "repo", 7);
		expect(events.find((e) => e.id.startsWith("review:"))?.authorId).toBe("reviewer");
	} finally {
		changeRequested = false;
	}
	expect(
		(await fetchPRFeedback("bitbucket", "owner", "repo", 7)).some((e) => e.id.startsWith("review:"))
	).toBe(false);
});

test.each(["another PR", "page limit"])(
	"Bitbucket feedback rejects %s before reading the next comments page",
	async (reason) => {
		let requests = 0;
		commentsPage = () => {
			requests++;
			if (requests > 100) throw new Error("Unbounded reads");
			return Response.json({
				values: [{ id: requests }],
				next:
					reason === "another PR"
						? `${base.replace("/7", "/8")}/comments?page=2`
						: `${base}/comments?page=${requests + 1}`,
			});
		};
		try {
			await expect(fetchPRFeedback("bitbucket", "owner", "repo", 7)).rejects.toThrow("pagination");
			expect(requests).toBe(reason === "another PR" ? 1 : 100);
		} finally {
			commentsPage = undefined;
		}
	}
);
