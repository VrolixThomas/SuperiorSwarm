import "./preload-electron-mock";
import { beforeAll, expect, test } from "bun:test";
import { listQueueView } from "../src/main/activity-queue/queue-view";
import { ActivityQueueService } from "../src/main/activity-queue/service";
import { onNewPRDetected, onPRCommitChanged, refreshNow } from "../src/main/ai-review/pr-poller";
import { getDb } from "../src/main/db";
import { atlassianAuth, trackedPrs } from "../src/main/db/schema";
import { activityQueueSources } from "../src/main/db/schema-activity-queue";
import { registerGitProvider } from "../src/main/providers/git-provider";
import type { GitProvider, NormalizedPR } from "../src/main/providers/types";
import { setupTestDb } from "./helpers/db";

beforeAll(setupTestDb);

test("failed first listing is visible, enrichment survives compact polls, and a new head is reconfirmed", async () => {
	const db = getDb();
	db.delete(activityQueueSources).run();
	db.delete(trackedPrs).run();
	db.insert(atlassianAuth)
		.values({
			service: "bitbucket",
			accountId: "me",
			accessToken: "test",
			refreshToken: "test",
			expiresAt: new Date(),
		})
		.run();
	let connected = true;
	let offline = true;
	let head = "first";
	let checks = 0;
	let switchDuringDetail = false;
	const list = (): NormalizedPR => ({
		id: 42,
		repoOwner: "org",
		repoName: "repo",
		title: "PR",
		state: "open",
		author: "Reviewer",
		webUrl: "",
		sourceBranch: "feature",
		targetBranch: "main",
		role: "reviewer",
		headCommitSha: head,
		activity: {
			accountId: "me",
			headSha: head,
			state: "open",
			isDraft: false,
			reviewRequested: true,
		},
	});
	registerGitProvider({
		name: "bitbucket",
		isConnected: () => connected,
		getMyPRs: async () => {
			if (offline) throw Error("HTTP 403");
			return [list()];
		},
		getPRState: async () => {
			checks++;
			if (switchDuringDetail) db.update(atlassianAuth).set({ accountId: "other" }).run();
			return {
				state: "open",
				headSha: head,
				activity: { ...list().activity, authorAccountId: "author" },
			};
		},
	} as unknown as GitProvider);
	const queue = new ActivityQueueService();
	try {
		await refreshNow();
		expect((await listQueueView()).sourceErrors.some((e) => e.error.includes("Bitbucket"))).toBe(
			true
		);
		offline = false;
		await refreshNow();
		expect(checks).toBe(1);
		expect(queue.list().items[0]).toMatchObject({ kind: "pr-review", stale: false });
		expect((await listQueueView()).sourceErrors).toEqual([]);
		await refreshNow();
		expect(checks).toBe(1);
		expect(queue.list().items[0]).toMatchObject({ kind: "pr-review", stale: false });
		head = "second";
		await refreshNow();
		expect(checks).toBe(2);
		expect(queue.list().items[0]).toMatchObject({ kind: "pr-review", stale: false });

		connected = false;
		await refreshNow();
		expect(queue.list().items[0]?.stale).toBe(true);
		expect(
			(await listQueueView()).sourceErrors.some((e) => e.error.includes("connection unavailable"))
		).toBe(true);
		connected = true;

		switchDuringDetail = true;
		head = "switched";
		await refreshNow();
		expect(checks).toBe(3);
		expect(db.select().from(trackedPrs).get()?.headCommitSha).toBe("second");
		expect((await listQueueView()).sourceErrors).toEqual([]);
	} finally {
		connected = false;
		db.delete(atlassianAuth).run();
	}
});

test("partial bootstrap stays silent through recovery and compact Bitbucket heads retain confirmed identity", async () => {
	const db = getDb();
	db.delete(trackedPrs).run();
	db.delete(activityQueueSources).run();
	db.insert(atlassianAuth)
		.values({
			service: "bitbucket",
			accountId: "bootstrap",
			accessToken: "test",
			refreshToken: "test",
			expiresAt: new Date(),
		})
		.run();
	let phase = 0;
	let connected = true;
	const full = "a".repeat(40);
	const added: number[] = [];
	const headChanges: number[] = [];
	onNewPRDetected((pr) => added.push(pr.number));
	onPRCommitChanged((pr) => headChanges.push(pr.number));
	const provider = {
		name: "bitbucket",
		isConnected: () => connected,
		getMyPRs: async (failed?: (owner: string, repo: string, error: unknown) => void) => {
			if (!phase) failed?.("org", "repo2", new Error("HTTP 403"));
			return Array.from({ length: Math.min(3, phase + 1) }, (_, i) => {
				const sha = phase ? full.slice(0, 12) : full;
				return {
					id: i + 1,
					repoOwner: "org",
					repoName: `repo${i + 1}`,
					role: "reviewer",
					title: "PR",
					state: "open",
					author: "Reviewer",
					sourceBranch: "feat",
					targetBranch: "main",
					webUrl: "",
					headCommitSha: sha,
					activity: {
						state: "open",
						accountId: "bootstrap",
						authorAccountId: "other",
						headSha: sha,
						isDraft: false,
						reviewRequested: true,
					},
				};
			});
		},
	};
	registerGitProvider(provider as unknown as GitProvider);
	try {
		await refreshNow();
		expect(db.select().from(trackedPrs).all()).toHaveLength(1);
		expect(new ActivityQueueService().list().items).toHaveLength(1);
		phase++;
		await refreshNow();
		expect(db.select().from(trackedPrs).all()).toHaveLength(2);
		expect(added).toEqual([]);
		expect(
			db
				.select()
				.from(trackedPrs)
				.all()
				.find((p) => p.number === 1)?.headCommitSha
		).toBe(full);
		expect(headChanges).toEqual([]);
		phase++;
		await refreshNow();
		expect(added).toEqual([3]);
		expect(headChanges).toEqual([]);
	} finally {
		connected = false;
		onNewPRDetected(() => {});
		onPRCommitChanged(() => {});
		db.delete(atlassianAuth).run();
	}
});
