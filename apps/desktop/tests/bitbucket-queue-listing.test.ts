import { expect, mock, test } from "bun:test";
import { inIsolatedFileBrowserTest } from "./helpers/isolated-file-browser-test";

if (inIsolatedFileBrowserTest(import.meta.path, "Bitbucket Queue listing")) {
	const { setupTestDb, seedProject } = await import("./helpers/db");
	setupTestDb();
	await seedProject();
	await seedProject();
	const { projects } = await import("../src/main/db/schema");
	const { getDb } = await import("../src/main/db");
	const healthy = getDb().select({ path: projects.repoPath }).from(projects).get()?.path;
	mock.module("../src/main/git/operations", () => ({
		parseRemoteUrl: async (path: string) => ({
			host: "bitbucket.org",
			owner: "org",
			repo: path === healthy ? "healthy" : "denied",
		}),
	}));
	const requests: URL[] = [];
	mock.module("../src/main/atlassian/auth", () => ({
		getAuth: () => ({ accountId: "me" }),
		atlassianFetch: async (_provider: string, url: string) => {
			const u = new URL(url);
			requests.push(u);
			if (u.pathname.includes("/denied/")) return new Response(null, { status: 403 });
			if (u.searchParams.get("q")?.includes("author.account_id"))
				return Response.json({ values: [] });
			return Response.json({
				values: [
					{
						id: 42,
						title: "Pending review",
						state: "OPEN",
						draft: false,
						author: { display_name: "Other", account_id: "other" },
						source: { branch: { name: "feature" }, commit: { hash: "abc" } },
						links: { html: { href: "https://example.invalid/pr" } },
						...(u.searchParams.get("fields")?.includes("+values.reviewers")
							? { reviewers: [{ account_id: "me" }] }
							: {}),
						...(u.searchParams.get("fields")?.includes("+values.participants")
							? { participants: [{ user: { account_id: "me" }, approved: false }] }
							: {}),
					},
				],
			});
		},
	}));
	const { BitbucketAdapter } = await import("../src/main/providers/bitbucket-adapter");
	test("fetches omitted reviewer evidence inside each listing and isolates inaccessible repositories", async () => {
		const failures = new Set<string>();
		const found = await new BitbucketAdapter().getMyPRs((owner, repo) =>
			failures.add(`${owner}/${repo}`)
		);
		expect(found).toHaveLength(1);
		expect(found[0]?.activity).toMatchObject({
			accountId: "me",
			authorAccountId: "other",
			reviewRequested: true,
			isDraft: false,
		});
		expect(requests.every((u) => u.searchParams.get("q")?.startsWith('state="OPEN" AND '))).toBe(
			true
		);
		expect(failures).toEqual(new Set(["org/denied"]));
	});
}
