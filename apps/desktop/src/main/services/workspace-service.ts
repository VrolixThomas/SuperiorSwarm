import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { and, asc, desc, eq, gt, inArray, isNull, max, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { AGENT_PROVIDERS, type AgentProvider } from "../../shared/agent-session";
import type {
	AgentMessageDto,
	CreateWorkspaceRequest,
	CreateWorkspaceResponse,
	DispatchAgentRequest,
	DispatchAgentResponse,
	GetWorkspaceRequest,
	GetWorkspaceResponse,
	ListWorkspacesRequest,
	ListWorkspacesResponse,
	ReadMessagesRequest,
	ReadMessagesResponse,
	RemoveWorkspaceRequest,
	RemoveWorkspaceResponse,
	ResumeAgentRequest,
	ResumeAgentResponse,
	SendMessageRequest,
	SendMessageResponse,
	SetStatusRequest,
	SetStatusResponse,
	WorkspaceDto,
	WorkspacePhase,
} from "../../shared/control-plane";
import { ForbiddenError, NotFoundError, ResumeNotSupportedError } from "../../shared/control-plane";
import { defaultQueueLaunch } from "../../shared/queue-resume";
import type { ProjectWorkspaceTree, VisibleWorkspaceTreeRow } from "../../shared/types";
import {
	type WorkspaceReporter,
	reconcileAgentSources,
	resolveReporterAttention,
	sessionSourceId,
	workspaceReporter,
	workspaceSourceId,
} from "../activity-queue/agent-source";
import { getActivityQueueService } from "../activity-queue/service";
import { setPermissionBackgroundDispatchHidden } from "../agent-hooks/permission-visibility";
import { CLI_PRESETS } from "../ai-review/cli-presets";
import type { EventBus } from "../control-plane/event-bus";
import {
	crossRepoEventsFilePath,
	invalidateOrchestratorPresenceCache,
	removeProjectEventsFile,
} from "../control-plane/orchestrator-event-sink";
import { getDb } from "../db";
import {
	agentMessages,
	agentSessions,
	crossRepoOrchestrators,
	orchestratorMembers,
	projects,
	sharedFiles,
	terminalSessions,
	workspaces,
	worktreeCleanupJobs,
	worktrees,
} from "../db/schema";
import { activityQueueSources } from "../db/schema-activity-queue";
import { reviewDrafts } from "../db/schema-ai-review";
import {
	addWorktreeForExistingBranch,
	createWorktree,
	removeWorktree as gitRemoveWorktree,
	hasUncommittedChanges,
	refExists,
} from "../git/operations";
import { symlinkSharedFiles } from "../shared-files";
import { getDaemonClient } from "../terminal/daemon-instance";
import { getAgentSessionManager } from "./agent-session-manager-handle";
import { crossRepoProjectIds } from "./cross-repo-project-scope";
import type { attachToOrchestrator } from "./orchestrator-membership";
import { resolveWorkspaceCwd } from "./workspace-cwd";
import { assertWorktreePathAvailable } from "./worktree-cleanup-job-store";
import {
	prepareWorktreeDeletion,
	resumeWorktreeServices,
	startWorktreeDeletion,
} from "./worktree-deletion-coordinator";
import { deleteWorkspaceRecords } from "./worktree-deletion-service";
function worktreeBasePath(repoPath: string): string {
	const parent = dirname(repoPath);
	const name = repoPath.split("/").pop() ?? "repo";
	return join(parent, `${name}-worktrees`);
}

let eventBus: EventBus | null = null;
export function setEventBus(bus: EventBus | null): void {
	eventBus = bus;
}

export interface CreateWorkspaceDeps {
	/** Test-only hook: called inside the DB transaction after the first insert. Throw to exercise transaction rollback. */
	_afterFirstInsert?: () => void;
	/** Test-only hook for exercising durable cleanup after rollback removal fails. */
	_removeWorktree?: typeof gitRemoveWorktree;
}

export async function createWorkspace(
	input: CreateWorkspaceRequest,
	deps: CreateWorkspaceDeps = {}
): Promise<CreateWorkspaceResponse> {
	const db = getDb();
	const project = db.select().from(projects).where(eq(projects.id, input.projectId)).get();
	if (!project) {
		throw new Error(`Project not found: ${input.projectId}`);
	}

	if (project.kind === "folder") {
		throw new Error(
			"This project is a plain folder. Worktrees require a git repository. Use Convert to Repository first."
		);
	}

	let baseBranch = input.baseBranch ?? project.defaultBranch;
	const path = join(worktreeBasePath(project.repoPath), input.branch);
	assertWorktreePathAvailable(path);

	// Reuse an existing branch (local, or already-fetched remote) instead of
	// failing on `worktree add -b`. Mirrors the UI's checkoutExisting flow:
	// the branch is its own base. Only never-fetched remote branches fall
	// through to fresh-branch creation.
	const reusedExistingBranch =
		(await refExists(project.repoPath, `refs/heads/${input.branch}`)) ||
		(await refExists(project.repoPath, `refs/remotes/origin/${input.branch}`));

	if (reusedExistingBranch) {
		await addWorktreeForExistingBranch(project.repoPath, path, input.branch);
		baseBranch = input.branch;
	} else {
		await createWorktree(project.repoPath, path, input.branch, baseBranch);
	}

	const now = new Date();
	const worktreeId = nanoid();
	const workspaceId = nanoid();

	try {
		db.transaction((tx) => {
			tx.insert(worktrees)
				.values({
					id: worktreeId,
					projectId: input.projectId,
					path,
					branch: input.branch,
					baseBranch,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			// Test-only hook fires inside the transaction after first insert — exercises transaction rollback.
			deps._afterFirstInsert?.();
			tx.insert(workspaces)
				.values({
					id: workspaceId,
					projectId: input.projectId,
					type: "worktree",
					name: input.branch,
					worktreeId,
					terminalId: null,
					createdAt: now,
					updatedAt: now,
				})
				.run();
		});
	} catch (err) {
		// Roll back the on-disk worktree so a retry can succeed without manual cleanup.
		try {
			await (deps._removeWorktree ?? gitRemoveWorktree)(project.repoPath, path);
		} catch (rollbackErr) {
			console.warn("[workspace-service] createWorkspace rollback failed:", rollbackErr);
			const cleanupJob = await prepareWorktreeDeletion({
				repoPath: project.repoPath,
				originalPath: path,
			});
			try {
				db.insert(worktreeCleanupJobs).values(cleanupJob).run();
				startWorktreeDeletion(cleanupJob);
			} catch (queueError) {
				console.warn("[workspace-service] failed to queue rollback cleanup:", queueError);
			}
		}
		throw err;
	}
	resumeWorktreeServices(path);

	const sharedEntries = db
		.select()
		.from(sharedFiles)
		.where(eq(sharedFiles.projectId, input.projectId))
		.all();

	if (sharedEntries.length > 0) {
		await symlinkSharedFiles(
			project.repoPath,
			path,
			sharedEntries.map((e) => ({ relativePath: e.relativePath, type: e.type }))
		);
	}
	return {
		workspaceId,
		projectId: input.projectId,
		worktreeId,
		path,
		branch: input.branch,
		baseBranch,
		reusedExistingBranch,
		createdAt: now,
		updatedAt: now,
		artifact: {
			kind: "superiorswarm.workspace.created",
			workspaceId,
			projectId: input.projectId,
			branch: input.branch,
			worktreePath: path,
		},
	};
}

type WorkspaceRow = {
	id: string;
	projectId: string;
	type: "branch" | "worktree" | "review" | "folder";
	name: string;
	branch: string | null;
	worktreePath: string | null;
	folderPath: string | null;
	repoPath: string;
	baseBranch: string | null;
	prProvider: string | null;
	prIdentifier: string | null;
	draftStatus: string | null;
	currentPhase: WorkspacePhase;
	statusText: string | null;
	needs: string | null;
	statusUpdatedAt: Date | null;
	isOrchestrator: boolean;
	cliPreset: string | null;
};

function rowToDto(row: WorkspaceRow): WorkspaceDto {
	return {
		id: row.id,
		projectId: row.projectId,
		type: row.type,
		name: row.name,
		branch: row.branch,
		worktreePath: row.worktreePath,
		path: resolveWorkspaceCwd({
			worktreePath: row.worktreePath,
			folderPath: row.folderPath,
			repoPath: row.repoPath,
		}),
		baseBranch: row.baseBranch,
		prProvider: row.prProvider,
		prIdentifier: row.prIdentifier,
		draftStatus: row.draftStatus,
		currentPhase: row.currentPhase,
		statusText: row.statusText,
		needs: row.needs,
		statusUpdatedAt: row.statusUpdatedAt ? row.statusUpdatedAt.toISOString() : null,
		isOrchestrator: row.isOrchestrator,
		cliPreset: row.cliPreset,
	};
}

const WORKSPACE_SELECT = {
	id: workspaces.id,
	projectId: workspaces.projectId,
	type: workspaces.type,
	name: workspaces.name,
	branch: worktrees.branch,
	worktreePath: worktrees.path,
	folderPath: workspaces.folderPath,
	repoPath: projects.repoPath,
	baseBranch: worktrees.baseBranch,
	prProvider: workspaces.prProvider,
	prIdentifier: workspaces.prIdentifier,
	draftStatus: reviewDrafts.status,
	currentPhase: workspaces.currentPhase,
	statusText: workspaces.statusText,
	needs: workspaces.needs,
	statusUpdatedAt: workspaces.statusUpdatedAt,
	isOrchestrator: workspaces.isOrchestrator,
	cliPreset: workspaces.cliPreset,
} as const;

export async function listWorkspaces(
	input: ListWorkspacesRequest
): Promise<ListWorkspacesResponse> {
	const db = getDb();
	const rows = db
		.select(WORKSPACE_SELECT)
		.from(workspaces)
		.innerJoin(projects, eq(workspaces.projectId, projects.id))
		.leftJoin(worktrees, eq(workspaces.worktreeId, worktrees.id))
		.leftJoin(reviewDrafts, eq(workspaces.reviewDraftId, reviewDrafts.id))
		.where(eq(workspaces.projectId, input.projectId))
		.all();

	return { workspaces: rows.map(rowToDto) };
}

export async function listWorkspacesForProjects(input: {
	projectIds: string[];
}): Promise<ListWorkspacesResponse> {
	if (input.projectIds.length === 0) return { workspaces: [] };
	const db = getDb();
	const rows = db
		.select(WORKSPACE_SELECT)
		.from(workspaces)
		.innerJoin(projects, eq(workspaces.projectId, projects.id))
		.leftJoin(worktrees, eq(workspaces.worktreeId, worktrees.id))
		.leftJoin(reviewDrafts, eq(workspaces.reviewDraftId, reviewDrafts.id))
		.where(inArray(workspaces.projectId, input.projectIds))
		.all();

	return { workspaces: rows.map(rowToDto) };
}

const TREE_WORKSPACE_SELECT = {
	id: workspaces.id,
	projectId: workspaces.projectId,
	type: workspaces.type,
	name: workspaces.name,
	worktreeId: workspaces.worktreeId,
	terminalId: workspaces.terminalId,
	prProvider: workspaces.prProvider,
	prIdentifier: workspaces.prIdentifier,
	reviewDraftId: workspaces.reviewDraftId,
	createdAt: workspaces.createdAt,
	updatedAt: workspaces.updatedAt,
	worktreePath: worktrees.path,
	folderPath: workspaces.folderPath,
	draftStatus: reviewDrafts.status,
	draftCommitSha: reviewDrafts.commitSha,
	currentPhase: workspaces.currentPhase,
	statusText: workspaces.statusText,
	needs: workspaces.needs,
	isOrchestrator: workspaces.isOrchestrator,
	cliPreset: workspaces.cliPreset,
	sortOrder: workspaces.sortOrder,
} as const;

export async function listByProjectTree(input: {
	projectId: string;
}): Promise<ProjectWorkspaceTree> {
	const db = getDb();

	const rows = db
		.select(TREE_WORKSPACE_SELECT)
		.from(workspaces)
		.leftJoin(worktrees, eq(workspaces.worktreeId, worktrees.id))
		.leftJoin(reviewDrafts, eq(workspaces.reviewDraftId, reviewDrafts.id))
		.where(eq(workspaces.projectId, input.projectId))
		.all()
		.filter((r) => r.type !== "review") as VisibleWorkspaceTreeRow[];

	const memberRows = db
		.select({
			orchestratorId: orchestratorMembers.orchestratorId,
			workspaceId: orchestratorMembers.workspaceId,
			sortOrder: orchestratorMembers.sortOrder,
			parentKind: orchestratorMembers.parentKind,
		})
		.from(orchestratorMembers)
		.innerJoin(workspaces, eq(workspaces.id, orchestratorMembers.workspaceId))
		.where(eq(workspaces.projectId, input.projectId))
		.all();

	const allOrchestratorIds = new Set(rows.filter((r) => r.isOrchestrator).map((r) => r.id));

	// Classify by parentKind, not by set-difference. An orphaned per-repo row
	// (orchestratorId references a deleted workspace, parentKind="workspace") is
	// indistinguishable from a cross-repo row under set-difference logic.
	const memberOf = new Map<string, { orchestratorId: string; sortOrder: number }>();
	for (const m of memberRows) {
		if (m.parentKind !== "workspace") continue;
		if (!allOrchestratorIds.has(m.orchestratorId)) continue; // defensive: orphaned row
		memberOf.set(m.workspaceId, m);
	}

	// Cross-repo memberships are rows explicitly tagged parentKind="cross_repo".
	const crossRepoIds = [
		...new Set(
			memberRows.filter((m) => m.parentKind === "cross_repo").map((m) => m.orchestratorId)
		),
	];
	const xroNameById = new Map<string, string>();
	if (crossRepoIds.length > 0) {
		const xroRows = db
			.select({ id: crossRepoOrchestrators.id, name: crossRepoOrchestrators.name })
			.from(crossRepoOrchestrators)
			.where(inArray(crossRepoOrchestrators.id, crossRepoIds))
			.all();
		for (const x of xroRows) xroNameById.set(x.id, x.name);
	}
	const crossRepoMemberOf = new Map<string, { id: string; name: string }>();
	for (const m of memberRows) {
		if (m.parentKind !== "cross_repo") continue;
		const name = xroNameById.get(m.orchestratorId);
		if (name) crossRepoMemberOf.set(m.workspaceId, { id: m.orchestratorId, name });
	}

	const childrenByOrch = new Map<
		string,
		Array<{ row: VisibleWorkspaceTreeRow; sortOrder: number }>
	>();
	for (const ws of rows) {
		const mem = memberOf.get(ws.id);
		if (!mem) continue;
		const arr = childrenByOrch.get(mem.orchestratorId) ?? [];
		arr.push({ row: ws, sortOrder: mem.sortOrder });
		childrenByOrch.set(mem.orchestratorId, arr);
	}
	for (const arr of childrenByOrch.values()) {
		arr.sort((a, b) => a.sortOrder - b.sortOrder);
	}

	const orchestrators = rows
		.filter((r) => r.isOrchestrator)
		.sort((a, b) => a.sortOrder - b.sortOrder)
		.map((workspace) => ({
			workspace,
			children: (childrenByOrch.get(workspace.id) ?? []).map((c) => ({
				...c.row,
				crossRepoOrchestrator: crossRepoMemberOf.get(c.row.id) ?? null,
			})),
		}));

	const loose = rows
		.filter((r) => !r.isOrchestrator && !memberOf.has(r.id))
		.sort((a, b) => a.sortOrder - b.sortOrder)
		.map((row) => ({
			...row,
			crossRepoOrchestrator: crossRepoMemberOf.get(row.id) ?? null,
		}));

	return { orchestrators, loose };
}

export async function getWorkspace(input: GetWorkspaceRequest): Promise<GetWorkspaceResponse> {
	const db = getDb();
	const row = db
		.select(WORKSPACE_SELECT)
		.from(workspaces)
		.innerJoin(projects, eq(workspaces.projectId, projects.id))
		.leftJoin(worktrees, eq(workspaces.worktreeId, worktrees.id))
		.leftJoin(reviewDrafts, eq(workspaces.reviewDraftId, reviewDrafts.id))
		.where(eq(workspaces.id, input.workspaceId))
		.get();

	if (!row) {
		throw new NotFoundError(input.workspaceId);
	}
	// When projectId is provided, enforce cross-project guard.
	// When absent (cross-repo orchestrator callers), skip the check — the row is already
	// scoped to the workspaceId so there is no foreign-project risk.
	if (input.projectId !== undefined && row.projectId !== input.projectId) {
		throw new ForbiddenError("workspace belongs to a different project");
	}

	const dirty =
		row.worktreePath && existsSync(row.worktreePath)
			? await hasUncommittedChanges(row.worktreePath)
			: false;
	return { ...rowToDto(row), hasUncommittedChanges: dirty };
}

export async function removeWorkspace(
	input: RemoveWorkspaceRequest
): Promise<RemoveWorkspaceResponse> {
	const db = getDb();
	const ws = db.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).get();
	if (!ws) throw new NotFoundError(input.workspaceId);
	// When projectId is provided, enforce cross-project guard.
	if (input.projectId !== undefined && ws.projectId !== input.projectId) throw new ForbiddenError();
	if (ws.type === "branch") throw new Error("Cannot delete the main branch workspace");

	const wt = ws.worktreeId
		? db.select().from(worktrees).where(eq(worktrees.id, ws.worktreeId)).get()
		: null;
	const project = db.select().from(projects).where(eq(projects.id, ws.projectId)).get();
	if (!project) throw new Error("Project not found");

	const pathExists = wt ? existsSync(wt.path) : false;
	if (pathExists && wt && !input.force) {
		const dirty = await hasUncommittedChanges(wt.path);
		if (dirty) return { status: "blocked_uncommitted" };
	}
	await deleteWorkspaceRecords({
		workspaceIds: [ws.id],
		worktreeId: wt?.id,
		cleanup: wt ? { repoPath: project.repoPath, originalPath: wt.path } : undefined,
	});

	if (ws.isOrchestrator) {
		invalidateOrchestratorPresenceCache(ws.projectId);
		removeProjectEventsFile(ws.projectId);
	}

	return { status: "removed" };
}

export interface SpawnArgs {
	/** False prepares an app-owned launch for an explicit create-then-write renderer flow. */
	openInRenderer?: boolean;
	title?: string;
	cwd: string;
	launchScriptContent: string;
	workspaceId: string;
	agent?: {
		managed?: boolean;
		initialPrompt?: boolean;
		queueLaunchId?: string;
		provider: AgentProvider;
		providerSessionId: string | null;
		skipPermissions: boolean;
	};
}
export interface SpawnResult {
	sessionId: string;
	terminalId: string;
	launch?: { scriptPath: string; cwd: string; title: string };
}
export type SpawnFn = (args: SpawnArgs) => Promise<SpawnResult>;

export interface DispatchAgentDeps {
	/** Authenticated remote caller; omitted only by trusted local app entry points. */
	caller?: CallerContext;
	spawnFn?: SpawnFn;
}

function escapeShellSingleQuote(s: string): string {
	return s.replace(/'/g, "'\\''");
}

// Orchestrator coordination instructions are delivered via the superiorswarm
// MCP server (`instructions` field at initialize + per-tool reminders), not via
// prompt prepending — that keeps the rules visible across compaction and
// session restarts. See apps/desktop/mcp-standalone/server.mjs.

export function buildLaunchScript(opts: {
	queueLaunchId?: string;
	cwd: string;
	cliPreset: "claude" | "codex" | "gemini" | "opencode";
	prompt?: string;
	skipPermissions: boolean;
	cliSessionId: string | null;
}): string {
	const presetFlag = opts.skipPermissions ? CLI_PRESETS[opts.cliPreset]?.permissionFlag : undefined;
	const flag = presetFlag ? `${presetFlag} ` : "";
	const sessionFlag =
		opts.cliPreset === "claude" && opts.cliSessionId
			? `--session-id '${escapeShellSingleQuote(opts.cliSessionId)}' `
			: "";
	// Per-preset invocation shape. Most CLIs accept a positional prompt; opencode
	// reserves the positional slot for `[project]` (a directory) and requires the
	// `run` subcommand to deliver a prompt as a message.
	const invocation =
		opts.cliPreset === "opencode"
			? "opencode run"
			: opts.cliPreset === "codex"
				? "codex --no-daemon"
				: opts.cliPreset;
	if (
		opts.queueLaunchId &&
		!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(opts.queueLaunchId)
	)
		throw Error("Invalid app launch identity");
	const launchEnv = opts.queueLaunchId
		? `AGENT_NOTIFY_LAUNCH_ID='${opts.queueLaunchId.toLowerCase()}' `
		: "";
	const prompt = opts.prompt === undefined ? "" : `'${escapeShellSingleQuote(opts.prompt)}'`;
	const cmd = `${launchEnv}exec ${invocation} ${sessionFlag}${flag}${prompt}`.trimEnd();

	return ["#!/bin/bash", `cd '${escapeShellSingleQuote(opts.cwd)}'`, "", cmd, ""].join("\n");
}

/** A coordinator can exercise every linked project, including future all-project scope. */
export function authorizeCoordinatorDispatch(
	target: typeof crossRepoOrchestrators.$inferSelect,
	projectId?: string,
	caller?: CallerContext
): void {
	if (target.kind !== "workspace")
		throw new ForbiddenError("External managers are not terminal dispatch targets");
	if (projectId !== undefined || caller?.kind === "workspace")
		throw new ForbiddenError(
			"Project-scoped callers cannot dispatch cross-repository coordinators"
		);
	if (!caller) return; // Trusted local app request.
	const current = getDb()
		.select()
		.from(crossRepoOrchestrators)
		.where(eq(crossRepoOrchestrators.id, caller.xroId))
		.get();
	if (!current) throw new ForbiddenError("Coordinator caller no longer exists");
	if (current.accessScope === "all" || current.id === target.id) return;
	if (target.accessScope === "all")
		throw new ForbiddenError("All-project coordinator requires all-project authority");
	const allowed = new Set(crossRepoProjectIds(current.id, current.accessScope));
	if (crossRepoProjectIds(target.id, target.accessScope).some((id) => !allowed.has(id)))
		throw new ForbiddenError("Coordinator projects exceed caller scope");
}

async function dispatchCoordinator(
	input: DispatchAgentRequest,
	target: typeof crossRepoOrchestrators.$inferSelect,
	deps: DispatchAgentDeps
): Promise<DispatchAgentResponse> {
	authorizeCoordinatorDispatch(target, input.projectId, deps.caller);
	if (!existsSync(target.workDir))
		throw new Error(`Coordinator folder no longer exists: ${target.workDir}`);
	const configured = AGENT_PROVIDERS.find((provider) => provider === target.agentKind);
	const provider = input.cliPreset ?? configured;
	if (!provider) throw new Error(`Unsupported coordinator provider: ${target.agentKind}`);
	const providerSessionId = provider === "claude" ? randomUUID() : null;
	const skipPermissions = input.skipPermissions ?? false;
	const queueLaunchId = randomUUID();
	const result = await (deps.spawnFn ?? defaultSpawnFn)({
		workspaceId: target.id,
		cwd: target.workDir,
		launchScriptContent: buildLaunchScript({
			queueLaunchId,
			cwd: target.workDir,
			cliPreset: provider,
			prompt: input.prompt,
			skipPermissions,
			cliSessionId: providerSessionId,
		}),
		agent: { provider, providerSessionId, skipPermissions, queueLaunchId },
	});
	// defaultSpawnFn persists the real terminal/managed session. Dispatch alone does not
	// clear another conversation's pending report or invent a workspace/session surrogate.
	return { ...result, status: "started" };
}

export async function dispatchAgent(
	input: DispatchAgentRequest,
	deps: DispatchAgentDeps = {}
): Promise<DispatchAgentResponse> {
	const db = getDb();
	const ws = db.select().from(workspaces).where(eq(workspaces.id, input.workspaceId)).get();
	const coordinator = db
		.select()
		.from(crossRepoOrchestrators)
		.where(eq(crossRepoOrchestrators.id, input.workspaceId))
		.get();
	if (coordinator) {
		if (ws) throw new ForbiddenError("Ambiguous dispatch entity");
		return dispatchCoordinator(input, coordinator, deps);
	}
	if (!ws) throw new NotFoundError(input.workspaceId);
	// When projectId is provided, enforce cross-project guard.
	if (input.projectId !== undefined && ws.projectId !== input.projectId) throw new ForbiddenError();
	if (deps.caller) {
		const caller = deps.caller;
		if (caller.kind === "workspace") {
			const current = db
				.select()
				.from(workspaces)
				.where(eq(workspaces.id, caller.workspaceId))
				.get();
			if (current?.projectId !== ws.projectId)
				throw new ForbiddenError("Dispatch target exceeds caller project");
		} else {
			const current = db
				.select()
				.from(crossRepoOrchestrators)
				.where(eq(crossRepoOrchestrators.id, caller.xroId))
				.get();
			if (!current || !crossRepoProjectIds(current.id, current.accessScope).includes(ws.projectId))
				throw new ForbiddenError("Dispatch target exceeds caller project scope");
		}
	}
	const wt = ws.worktreeId
		? db.select().from(worktrees).where(eq(worktrees.id, ws.worktreeId)).get()
		: null;
	if (ws.worktreeId && !wt) throw new Error("Worktree row missing");
	const project = db.select().from(projects).where(eq(projects.id, ws.projectId)).get();
	if (!project) throw new Error(`Project not found: ${ws.projectId}`);
	const cwd = resolveWorkspaceCwd({
		worktreePath: wt?.path ?? null,
		folderPath: ws.folderPath,
		repoPath: project.repoPath,
	});
	if (!existsSync(cwd)) throw new Error(`Workspace folder no longer exists: ${cwd}`);

	const cliPreset = input.cliPreset ?? "claude";

	// Mint a candidate session id but do NOT persist until spawn succeeds.
	// Persisting up-front poisons future resumeAgent calls if the spawn throws.
	const cliSessionId = cliPreset === "claude" ? (ws.cliSessionId ?? randomUUID()) : null;

	const queueLaunchId = randomUUID();
	const launchScriptContent = buildLaunchScript({
		queueLaunchId,
		cwd,
		cliPreset,
		prompt: input.prompt,
		// Always skip permissions for dispatched agents — they run in their own
		// worktree and the user explicitly opted in by dispatching.
		skipPermissions: input.skipPermissions ?? true,
		cliSessionId,
	});

	const spawnFn = deps.spawnFn ?? defaultSpawnFn;
	const { sessionId, terminalId } = await spawnFn({
		cwd,
		launchScriptContent,
		workspaceId: input.workspaceId,
		agent: {
			queueLaunchId,
			provider: cliPreset,
			providerSessionId: cliSessionId,
			skipPermissions: input.skipPermissions ?? true,
		},
	});

	// Spawn succeeded — only now persist the session id so resumeAgent has a
	// target that actually exists.
	if (cliPreset === "claude" && cliSessionId) {
		db.update(workspaces)
			.set({ cliSessionId, cliPreset: "claude", updatedAt: new Date() })
			.where(eq(workspaces.id, input.workspaceId))
			.run();
	}

	return { sessionId, terminalId, status: "started" };
}

export interface AgentDispatchBroadcast {
	workspaceId: string;
	cwd: string;
	scriptPath: string;
	title: string;
	terminalId?: string;
	provider?: AgentProvider;
	providerSessionId?: string | null;
	skipPermissions?: boolean;
}

let dispatchBroadcaster: (payload: AgentDispatchBroadcast) => void = () => {
	throw new Error(
		"Agent dispatch broadcaster not registered — main process must call setDispatchBroadcaster at boot"
	);
};

export function setDispatchBroadcaster(fn: (payload: AgentDispatchBroadcast) => void): void {
	dispatchBroadcaster = fn;
}

export async function defaultSpawnFn(args: SpawnArgs): Promise<SpawnResult> {
	const dir = mkdtempSync(join(tmpdir(), "ss-dispatch-"));
	const scriptPath = join(dir, "launch.sh");
	writeFileSync(scriptPath, args.launchScriptContent, "utf-8");
	chmodSync(scriptPath, 0o755);

	const sessionId = nanoid();
	const terminalId = sessionId;
	const title = args.title ?? "Agent session";

	const db = getDb();
	const nextSortOrder =
		(db
			.select({ value: max(terminalSessions.sortOrder) })
			.from(terminalSessions)
			.get()?.value ?? -1) + 1;
	const manager = getAgentSessionManager();
	try {
		if (args.agent?.managed === false && !manager)
			throw Error("Agent session manager is unavailable");
		db.insert(terminalSessions)
			.values({
				id: terminalId,
				workspaceId: args.workspaceId,
				title,
				cwd: args.cwd,
				scrollback: null,
				sortOrder: nextSortOrder,
				updatedAt: new Date(),
			})
			.onConflictDoNothing()
			.run();
		if (args.agent) {
			const descriptor = defaultQueueLaunch(args.agent.provider, args.agent.skipPermissions);
			manager?.registerManagedSession({
				terminalId,
				workspaceId: args.workspaceId,
				provider: args.agent.provider,
				providerSessionId: args.agent.providerSessionId,
				skipPermissions: args.agent.skipPermissions,
				managed: args.agent.managed,
				queueLaunch: descriptor
					? { ...descriptor, initialPrompt: args.agent.initialPrompt }
					: undefined,
				queueLaunchId: args.agent.queueLaunchId,
			});
		}
		// Freshly allocated dispatch terminal has no renderer view yet; bind to this exact managed generation.
		setPermissionBackgroundDispatchHidden(terminalId);
		if (args.openInRenderer !== false)
			dispatchBroadcaster({
				workspaceId: args.workspaceId,
				cwd: args.cwd,
				scriptPath,
				title,
				terminalId,
				provider: args.agent?.provider,
				providerSessionId: args.agent?.providerSessionId,
				skipPermissions: args.agent?.skipPermissions,
			});
	} catch (error) {
		manager?.removeSession(terminalId);
		db.delete(terminalSessions).where(eq(terminalSessions.id, terminalId)).run();
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}

	return {
		sessionId,
		terminalId,
		...(args.openInRenderer === false ? { launch: { scriptPath, cwd: args.cwd, title } } : {}),
	};
}

export type CallerContext =
	| {
			kind: "workspace";
			workspaceId: string;
			projectId: string;
			terminalId?: string;
			queueIdentityVerified?: boolean;
			deferQueueRetrieval?: boolean;
	  }
	| {
			kind: "xro";
			queueIdentityVerified?: boolean;
			deferQueueRetrieval?: boolean;
			terminalId?: string;
			xroId: string;
			linkedProjectIds: string[];
			/** True when the xro row is an external manager (kind="external"). */
			external?: boolean;
			/** External managers only: whether dispatch_agent skips the confirm modal. */
			dispatchPolicy?: "confirm" | "auto";
			/** Project authorization is either explicit links or the live app inventory. */
			accessScope?: "selected" | "all";
	  };

export async function setStatus(
	ctx: CallerContext,
	input: SetStatusRequest
): Promise<SetStatusResponse> {
	const db = getDb();
	const now = new Date();

	if (ctx.kind === "xro") {
		// Update the cross-repo orchestrator's own status column.
		db.transaction(
			() => {
				const xro = db
					.select({ id: crossRepoOrchestrators.id })
					.from(crossRepoOrchestrators)
					.where(eq(crossRepoOrchestrators.id, ctx.xroId))
					.get();
				if (!xro) throw new NotFoundError(ctx.xroId);

				db.update(crossRepoOrchestrators)
					.set({
						status: input.phase,
						statusText: input.statusText ?? null,
						needs: input.needs ?? null,
						statusUpdatedAt: now,
						updatedAt: now,
					})
					.where(eq(crossRepoOrchestrators.id, ctx.xroId))
					.run();

				const reporter = workspaceReporter(ctx.xroId, ctx.terminalId);
				reconcileAgentSources({ workspaceId: ctx.xroId, reportedAt: now.getTime(), reporter });
				if (reporter && input.phase === "working" && !input.needs?.trim())
					resolveReporterAttention(reporter, now.getTime());
			},
			{ behavior: "immediate" }
		);

		// Write the status event directly to the xro's events file.
		// Emitting on per-project buses would produce one duplicate line per linked
		// project; the xro has its own events file so we write there once instead.
		appendFileSync(
			crossRepoEventsFilePath(ctx.xroId),
			`${JSON.stringify({
				event: "status",
				workspaceId: ctx.xroId,
				phase: input.phase,
				statusText: input.statusText ?? null,
				needs: input.needs ?? null,
				ts: now.toISOString(),
			})}\n`,
			"utf-8"
		);
		return { ok: true };
	}

	const ws = db
		.select({ projectId: workspaces.projectId })
		.from(workspaces)
		.where(eq(workspaces.id, ctx.workspaceId))
		.get();
	if (!ws) throw new NotFoundError(ctx.workspaceId);
	if (ws.projectId !== ctx.projectId) throw new ForbiddenError();

	db.transaction(() => {
		db.update(workspaces)
			.set({
				currentPhase: input.phase,
				statusText: input.statusText ?? null,
				needs: input.needs ?? null,
				statusUpdatedAt: now,
				updatedAt: now,
			})
			.where(eq(workspaces.id, ctx.workspaceId))
			.run();

		const reporter = workspaceReporter(ctx.workspaceId, ctx.terminalId);
		reconcileAgentSources({ workspaceId: ctx.workspaceId, reportedAt: now.getTime(), reporter });
		if (reporter && input.phase === "working" && !input.needs?.trim())
			resolveReporterAttention(reporter, now.getTime());
	});

	eventBus?.emit(ctx.projectId, {
		event: "status",
		workspaceId: ctx.workspaceId,
		phase: input.phase,
		statusText: input.statusText ?? null,
		needs: input.needs ?? null,
		ts: now.toISOString(),
	});

	return { ok: true };
}

/** Legacy workspace-only completions can be superseded by a prompt in a sole,
 * pre-existing chat. This evidence is only for retiring the old status. It never
 * binds the report, grants reply capability, or answers an outstanding question.
 */
function soleContinuingChat(reporter: WorkspaceReporter, reportedAt: number): boolean {
	const db = getDb();
	const { workspaceId, terminalId, provider, providerSessionId } = reporter;
	if (!providerSessionId) return false;
	const terminals = db
		.select({ id: terminalSessions.id })
		.from(terminalSessions)
		.where(eq(terminalSessions.workspaceId, workspaceId))
		.limit(2)
		.all();
	if (terminals.length !== 1 || terminals[0]?.id !== terminalId) return false;
	const sessions = db
		.select()
		.from(agentSessions)
		.where(eq(agentSessions.workspaceId, workspaceId))
		.limit(2)
		.all();
	const chat = sessions[0];
	if (
		sessions.length !== 1 ||
		!chat ||
		chat.terminalId !== terminalId ||
		chat.provider !== provider ||
		chat.providerSessionId !== providerSessionId ||
		chat.createdAt.getTime() >= reportedAt
	)
		return false;
	// Terminal and session rows may be replaced or removed. The Queue retains
	// generation baselines after closure, including a tombstone for a replaced chat.
	const sourceId = sessionSourceId(workspaceId, terminalId, provider, providerSessionId);
	const prefix = `${JSON.stringify(["agent-session", workspaceId]).slice(0, -1)},`;
	return !db
		.select({ id: activityQueueSources.sourceId })
		.from(activityQueueSources)
		.where(
			and(
				eq(activityQueueSources.sourceType, "agent-session"),
				ne(activityQueueSources.sourceId, sourceId),
				sql`substr(${activityQueueSources.sourceId}, 1, length(${prefix})) = ${prefix}`
			)
		)
		.limit(1)
		.get();
}

/** Called only after a new prompt from the reporting session was validated.
 * Reading/opening a workspace and ordinary tool activity never enter this path.
 * Questions remain independent: continuing work is not a correlated answer.
 */
export function continueWorkspaceAfterPrompt(
	workspaceId: string,
	producedAt: number,
	reporter: WorkspaceReporter
): void {
	const db = getDb();
	const now = new Date();
	const projectId = db.transaction(
		() => {
			const coordinator = db
				.select()
				.from(crossRepoOrchestrators)
				.where(eq(crossRepoOrchestrators.id, workspaceId))
				.get();
			const workspace =
				db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).get() ??
				(coordinator
					? { ...coordinator, currentPhase: coordinator.status, projectId: null }
					: undefined);
			const snapshot = getActivityQueueService().read(workspaceSourceId(workspaceId))?.snapshot as
				| { reportedAt?: number; reporter?: WorkspaceReporter | null }
				| undefined;
			const owner = snapshot?.reporter;
			const ownsReport = owner
				? owner.terminalId === reporter.terminalId &&
					owner.provider === reporter.provider &&
					owner.providerSessionId === reporter.providerSessionId &&
					owner.workspaceId === workspaceId
				: false;
			if (
				!workspace ||
				!Number.isFinite(producedAt) ||
				(workspace.currentPhase !== "done" &&
					workspace.currentPhase !== "blocked" &&
					!workspace.needs) ||
				(workspace.statusUpdatedAt && workspace.statusUpdatedAt.getTime() > producedAt) ||
				(typeof snapshot?.reportedAt === "number" && snapshot.reportedAt >= producedAt)
			)
				return;
			if (
				!ownsReport &&
				(owner ||
					workspace.currentPhase !== "done" ||
					workspace.needs?.trim() ||
					typeof snapshot?.reportedAt !== "number" ||
					!soleContinuingChat(reporter, snapshot.reportedAt))
			)
				return;
			const fields = { statusText: null, needs: null, statusUpdatedAt: now, updatedAt: now };
			if (coordinator) {
				db.update(crossRepoOrchestrators)
					.set({ ...fields, status: "working" })
					.where(eq(crossRepoOrchestrators.id, workspaceId))
					.run();
			} else {
				db.update(workspaces)
					.set({ ...fields, currentPhase: "working" })
					.where(eq(workspaces.id, workspaceId))
					.run();
			}
			reconcileAgentSources();
			return workspace.projectId;
		},
		{ behavior: "immediate" }
	);
	if (projectId)
		eventBus?.emit(projectId, {
			event: "status",
			workspaceId,
			phase: "working",
			statusText: null,
			needs: null,
			ts: now.toISOString(),
		});
}

export async function setOrchestrator(
	ctx: CallerContext,
	input: { workspaceId: string }
): Promise<{ ok: true }> {
	if (ctx.kind !== "workspace") throw new ForbiddenError("xro cannot set orchestrator");
	const db = getDb();
	const ws = db
		.select({ projectId: workspaces.projectId })
		.from(workspaces)
		.where(eq(workspaces.id, input.workspaceId))
		.get();
	if (!ws) throw new NotFoundError(input.workspaceId);
	if (ws.projectId !== ctx.projectId) {
		throw new ForbiddenError("cross-project setOrchestrator");
	}

	const now = new Date();
	db.update(workspaces)
		.set({ isOrchestrator: true, updatedAt: now })
		.where(eq(workspaces.id, input.workspaceId))
		.run();

	invalidateOrchestratorPresenceCache(ws.projectId);

	return { ok: true };
}

export async function unsetOrchestrator(
	ctx: CallerContext,
	input: { workspaceId: string }
): Promise<{ ok: true }> {
	if (ctx.kind !== "workspace") throw new ForbiddenError("xro cannot unset orchestrator");
	const db = getDb();
	const ws = db
		.select({ projectId: workspaces.projectId })
		.from(workspaces)
		.where(eq(workspaces.id, input.workspaceId))
		.get();
	if (!ws) throw new NotFoundError(input.workspaceId);
	if (ws.projectId !== ctx.projectId) {
		throw new ForbiddenError("cross-project unsetOrchestrator");
	}

	const now = new Date();
	db.transaction((tx) => {
		tx.delete(orchestratorMembers)
			.where(eq(orchestratorMembers.orchestratorId, input.workspaceId))
			.run();
		tx.update(workspaces)
			.set({ isOrchestrator: false, updatedAt: now })
			.where(eq(workspaces.id, input.workspaceId))
			.run();
	});

	invalidateOrchestratorPresenceCache(ws.projectId);

	// Start the new orchestrator with a clean events log. Any prior log was
	// written for a previous orchestrator session and would confuse Monitor on
	// fresh boot.
	removeProjectEventsFile(ws.projectId);

	return { ok: true };
}

function messageRowToDto(row: typeof agentMessages.$inferSelect): AgentMessageDto {
	return {
		id: row.id,
		fromWorkspaceId: row.fromWorkspaceId,
		toWorkspaceId: row.toWorkspaceId,
		kind: row.kind,
		content: row.content,
		inReplyTo: row.inReplyTo,
		createdAt: row.createdAt.toISOString(),
	};
}

export async function sendMessage(
	ctx: CallerContext,
	input: SendMessageRequest
): Promise<SendMessageResponse> {
	const db = getDb();
	const reporter =
		ctx.queueIdentityVerified === false
			? null
			: workspaceReporter(ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId, ctx.terminalId);

	function insertAndEmitDm(opts: {
		projectId: string;
		fromId: string;
		toWorkspaceId: string | null;
	}): { messageId: string } {
		const messageId = nanoid();
		const now = new Date();
		const question =
			input.kind === "answer" && input.inReplyTo
				? db
						.select()
						.from(agentMessages)
						.where(
							and(
								eq(agentMessages.id, input.inReplyTo),
								eq(agentMessages.projectId, opts.projectId),
								eq(agentMessages.kind, "question")
							)
						)
						.get()
				: undefined;
		const recipient =
			question?.reporter?.type === "terminal" &&
			(!opts.toWorkspaceId || opts.toWorkspaceId === question.fromWorkspaceId)
				? question.reporter
				: null;
		const toWorkspaceId = recipient?.workspaceId ?? opts.toWorkspaceId;
		db.insert(agentMessages)
			.values({
				id: messageId,
				projectId: opts.projectId,
				fromWorkspaceId: opts.fromId,
				toWorkspaceId,
				recipient,
				kind: input.kind,
				content: input.content,
				inReplyTo: input.inReplyTo ?? null,
				reporter,
				createdAt: now,
			})
			.run();
		eventBus?.emit(opts.projectId, {
			event: "message",
			messageId,
			from: opts.fromId,
			to: toWorkspaceId,
			kind: input.kind,
			content: input.content,
			ts: now.toISOString(),
		});
		return { messageId };
	}

	// A correlated reply to a coordinator or workspace derives the exact recipient from the question.
	if (input.kind === "answer" && input.inReplyTo) {
		const question = db
			.select()
			.from(agentMessages)
			.where(eq(agentMessages.id, input.inReplyTo))
			.get();
		if (
			question?.kind === "question" &&
			question.reporter?.type === "terminal" &&
			(!input.toWorkspaceId || input.toWorkspaceId === question.fromWorkspaceId)
		) {
			const allowed =
				ctx.kind === "xro"
					? ctx.linkedProjectIds.includes(question.projectId)
					: ctx.projectId === question.projectId;
			if (!allowed) throw new ForbiddenError("cross-project answer");
			return insertAndEmitDm({
				projectId: question.projectId,
				fromId: ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId,
				toWorkspaceId: question.fromWorkspaceId,
			});
		}
	}

	if (ctx.kind === "xro") {
		// Derive the project id from the target workspace (for DMs) or fan out
		// across all linked projects (for broadcasts).
		if (input.toWorkspaceId) {
			const target = db
				.select({ projectId: workspaces.projectId })
				.from(workspaces)
				.where(eq(workspaces.id, input.toWorkspaceId))
				.get();
			if (!target) throw new NotFoundError(input.toWorkspaceId);
			if (!ctx.linkedProjectIds.includes(target.projectId)) {
				throw new ForbiddenError(
					"target workspace's project is not linked to this cross-repo orchestrator"
				);
			}
			return insertAndEmitDm({
				projectId: target.projectId,
				fromId: ctx.xroId,
				toWorkspaceId: input.toWorkspaceId,
			});
		}

		// Broadcast: fan out one row per linked project.
		const messageId = nanoid();
		const now = new Date();
		for (const projectId of ctx.linkedProjectIds) {
			const rowId = `${messageId}-${projectId}`;
			db.insert(agentMessages)
				.values({
					id: rowId,
					projectId,
					fromWorkspaceId: ctx.xroId,
					toWorkspaceId: null,
					kind: input.kind,
					content: input.content,
					inReplyTo: input.inReplyTo ?? null,
					reporter,
					createdAt: now,
				})
				.run();
			eventBus?.emit(projectId, {
				event: "message",
				messageId: rowId,
				from: ctx.xroId,
				to: null,
				kind: input.kind,
				content: input.content,
				ts: now.toISOString(),
			});
		}
		return { messageId };
	}

	if (input.toWorkspaceId) {
		const target = db
			.select({ projectId: workspaces.projectId })
			.from(workspaces)
			.where(eq(workspaces.id, input.toWorkspaceId))
			.get();
		if (!target) throw new NotFoundError(input.toWorkspaceId);
		if (target.projectId !== ctx.projectId) {
			throw new ForbiddenError("cross-project message");
		}
	}

	return insertAndEmitDm({
		projectId: ctx.projectId,
		fromId: ctx.workspaceId,
		toWorkspaceId: input.toWorkspaceId ?? null,
	});
}

export async function readMessages(
	ctx: CallerContext,
	input: ReadMessagesRequest
): Promise<ReadMessagesResponse> {
	const db = getDb();
	const caller =
		ctx.queueIdentityVerified === false
			? null
			: workspaceReporter(ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId, ctx.terminalId);
	// Admission happens in SQLite before LIMIT; a sibling's inbox cannot consume this page.
	// Guard malformed legacy JSON without widening its visibility to an ownerless message.
	const recipient = sql`CASE WHEN json_valid(${agentMessages.recipient}) THEN ${agentMessages.recipient} ELSE NULL END`;
	const exactRecipient = caller
		? and(
				eq(agentMessages.toWorkspaceId, caller.workspaceId),
				sql`json_extract(${recipient}, '$.type') = 'terminal'`,
				sql`json_extract(${recipient}, '$.workspaceId') = ${caller.workspaceId}`,
				sql`json_extract(${recipient}, '$.terminalId') = ${caller.terminalId}`,
				sql`json_extract(${recipient}, '$.provider') = ${caller.provider}`,
				sql`json_extract(${recipient}, '$.providerSessionId') = ${caller.providerSessionId}`,
				sql`coalesce(json_extract(${recipient}, '$.entity.kind'), 'workspace') = ${caller.entity?.kind ?? "workspace"}`,
				sql`coalesce(json_extract(${recipient}, '$.entity.id'), json_extract(${recipient}, '$.workspaceId')) = ${caller.entity?.id ?? caller.workspaceId}`
			)
		: sql`0`;
	const unreadAnswer = and(
		exactRecipient,
		eq(agentMessages.kind, "answer"),
		isNull(agentMessages.retrievedAt)
	);
	const ownerId = ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId;
	const targetFilter =
		input.includeBroadcasts !== false
			? or(eq(agentMessages.toWorkspaceId, ownerId), isNull(agentMessages.toWorkspaceId))
			: eq(agentMessages.toWorkspaceId, ownerId);
	const scope =
		ctx.kind === "xro"
			? inArray(agentMessages.projectId, ctx.linkedProjectIds)
			: eq(agentMessages.projectId, ctx.projectId);
	const sinceDate = input.since ? new Date(input.since) : new Date(0);
	const rows = db
		.select()
		.from(agentMessages)
		.where(
			and(
				scope,
				targetFilter,
				or(isNull(agentMessages.recipient), exactRecipient),
				// Since filters history, but must not skip an older undelivered answer after a poll advances.
				or(unreadAnswer, gt(agentMessages.createdAt, sinceDate))
			)
		)
		.orderBy(
			sql`CASE WHEN ${unreadAnswer} THEN 0 ELSE 1 END`,
			sql`CASE WHEN ${unreadAnswer} THEN ${agentMessages.createdAt} END`,
			desc(agentMessages.createdAt),
			asc(agentMessages.id)
		)
		.limit(200)
		.all();
	// Oldest unread answers progress once returned rows are acknowledged; deferred HTTP reads
	// repeat the same deterministic page until transport confirms it. Never mark unreturned rows.
	if (!ctx.deferQueueRetrieval) {
		for (const row of rows) {
			if (row.recipient && !row.retrievedAt)
				db.update(agentMessages)
					.set({ retrievedAt: new Date() })
					.where(eq(agentMessages.id, row.id))
					.run();
		}
	}
	return { messages: rows.map(messageRowToDto) };
}

/** HTTP callers confirm only after receiving the inbox payload; an aborted read is not delivery. */
export function acknowledgeQuestionAnswers(
	ctx: CallerContext,
	messageIds: string[]
): { retrieved: string[] } {
	const owner =
		ctx.queueIdentityVerified === false
			? null
			: workspaceReporter(ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId, ctx.terminalId);
	if (!owner) return { retrieved: [] };
	const db = getDb();
	return db.transaction(() => {
		const retrieved: string[] = [];
		for (const id of new Set(messageIds)) {
			const answer = db.select().from(agentMessages).where(eq(agentMessages.id, id)).get();
			const recipient = answer?.recipient;
			if (
				!answer ||
				answer.kind !== "answer" ||
				recipient?.type !== "terminal" ||
				recipient.workspaceId !== owner.workspaceId ||
				recipient.terminalId !== owner.terminalId ||
				recipient.provider !== owner.provider ||
				recipient.providerSessionId !== owner.providerSessionId
			)
				continue;
			if (
				ctx.kind === "xro"
					? !ctx.linkedProjectIds.includes(answer.projectId)
					: answer.projectId !== ctx.projectId
			)
				continue;
			db.update(agentMessages)
				.set({ retrievedAt: answer.retrievedAt ?? new Date() })
				.where(eq(agentMessages.id, id))
				.run();
			retrieved.push(id);
		}
		return { retrieved };
	});
}

export interface RespawnAgentArgs {
	workspaceId: string;
	command: string;
	cwd: string;
}
export type RespawnAgentFn = (args: RespawnAgentArgs) => Promise<void>;

export interface ResumeAgentDeps {
	respawnAgent?: RespawnAgentFn;
}

async function resumeCoordinator(
	ctx: CallerContext,
	input: ResumeAgentRequest,
	target: typeof crossRepoOrchestrators.$inferSelect
): Promise<ResumeAgentResponse> {
	authorizeCoordinatorDispatch(target, undefined, ctx);
	const db = getDb();
	const sessions = db
		.select()
		.from(agentSessions)
		.where(and(eq(agentSessions.workspaceId, target.id), eq(agentSessions.managed, true)))
		.all();
	const owner = sessions.length === 1 ? sessions[0] : undefined;
	if (
		!owner ||
		owner.entityKind !== "coordinator" ||
		!owner.providerSessionId ||
		!workspaceReporter(target.id, owner.terminalId)
	)
		throw new ResumeNotSupportedError("Coordinator has no unique exact managed conversation");
	const auditPath = crossRepoEventsFilePath(target.id);
	const canContinue = () => {
		try {
			const current = db
				.select()
				.from(crossRepoOrchestrators)
				.where(eq(crossRepoOrchestrators.id, target.id))
				.get();
			if (!current) return false;
			authorizeCoordinatorDispatch(current, undefined, ctx);
			const reporter = workspaceReporter(target.id, owner.terminalId);
			const managed = db
				.select()
				.from(agentSessions)
				.where(and(eq(agentSessions.workspaceId, target.id), eq(agentSessions.managed, true)))
				.all();
			return (
				managed.length === 1 &&
				managed[0]?.terminalId === owner.terminalId &&
				reporter?.provider === owner.provider &&
				reporter.providerSessionId === owner.providerSessionId
			);
		} catch {
			return false;
		}
	};
	const result = await getAgentSessionManager()?.wakeWorkspace(
		target.id,
		input.message,
		canContinue
	);
	if (result?.status !== "woke" || result.terminalId !== owner.terminalId)
		throw new ResumeNotSupportedError(
			"Exact managed coordinator conversation is unavailable or changed; no fallback was attempted"
		);
	const messageId = nanoid();
	// Coordinator-wide activity has its own durable journal, not an invented linked project.
	appendFileSync(
		auditPath,
		`${JSON.stringify({
			event: "message",
			messageId,
			from: ctx.kind === "xro" ? ctx.xroId : ctx.workspaceId,
			to: target.id,
			kind: "resume",
			content: input.message,
			terminalId: owner.terminalId,
			provider: owner.provider,
			providerSessionId: owner.providerSessionId,
			ts: new Date().toISOString(),
		})}\n`,
		"utf-8"
	);
	return { ok: true, messageId };
}

export async function resumeAgent(
	ctx: CallerContext,
	input: ResumeAgentRequest,
	deps: ResumeAgentDeps = {}
): Promise<ResumeAgentResponse> {
	const db = getDb();

	// 1. Look up target (no throw yet — the workspace branch authorizes the
	//    caller BEFORE surfacing a missing-target NotFound, preserving the
	//    historical Forbidden-before-NotFound ordering for that path).
	const target = db
		.select({
			projectId: workspaces.projectId,
			worktreeId: workspaces.worktreeId,
			folderPath: workspaces.folderPath,
			cliSessionId: workspaces.cliSessionId,
			cliPreset: workspaces.cliPreset,
		})
		.from(workspaces)
		.where(eq(workspaces.id, input.workspaceId))
		.get();

	const coordinator = db
		.select()
		.from(crossRepoOrchestrators)
		.where(eq(crossRepoOrchestrators.id, input.workspaceId))
		.get();
	if (coordinator) {
		if (target) throw new ForbiddenError("Ambiguous resume entity");
		return resumeCoordinator(ctx, input, coordinator);
	}

	let fromId: string;
	let auditProjectId: string;
	if (ctx.kind === "xro") {
		// Cross-repo orchestrators are always authorized to resume agents in any
		// of their linked projects — no per-workspace isOrchestrator check.
		if (!target) throw new NotFoundError(input.workspaceId);
		if (!ctx.linkedProjectIds.includes(target.projectId)) {
			throw new ForbiddenError(
				"target workspace's project is not linked to this cross-repo orchestrator"
			);
		}
		fromId = ctx.xroId;
		auditProjectId = target.projectId;
	} else {
		// Authorize: caller must be the project orchestrator.
		const callerWs = db
			.select({
				projectId: workspaces.projectId,
				isOrchestrator: workspaces.isOrchestrator,
			})
			.from(workspaces)
			.where(eq(workspaces.id, ctx.workspaceId))
			.get();
		if (!callerWs) throw new NotFoundError(ctx.workspaceId);
		if (callerWs.projectId !== ctx.projectId) throw new ForbiddenError();
		if (!callerWs.isOrchestrator) {
			throw new ForbiddenError("caller is not the project orchestrator");
		}
		if (!target) throw new NotFoundError(input.workspaceId);
		if (target.projectId !== ctx.projectId) throw new ForbiddenError();
		fromId = ctx.workspaceId;
		auditProjectId = ctx.projectId;
	}

	const wakeResult = await getAgentSessionManager()?.wakeWorkspace(
		input.workspaceId,
		input.message
	);
	if (wakeResult?.status === "ambiguous") {
		throw new ResumeNotSupportedError(
			`workspace has multiple managed agent targets: ${wakeResult.terminalIds.join(", ")}`
		);
	}
	if (wakeResult?.status === "failed") {
		throw new Error(`Failed to wake managed agent ${wakeResult.terminalId}: ${wakeResult.error}`);
	}
	const wokeSleepingAgent = wakeResult?.status === "woke";

	if (!wokeSleepingAgent) {
		if (target.cliPreset !== "claude" || !target.cliSessionId) {
			throw new ResumeNotSupportedError("workspace has no resumable agent session");
		}

		// Resolve the working directory (worktree > folderPath > project path).
		const wt = target.worktreeId
			? db
					.select({ path: worktrees.path })
					.from(worktrees)
					.where(eq(worktrees.id, target.worktreeId))
					.get()
			: null;
		if (target.worktreeId && !wt) throw new NotFoundError(`worktree row for ${input.workspaceId}`);
		const targetProject = db
			.select({ repoPath: projects.repoPath })
			.from(projects)
			.where(eq(projects.id, target.projectId))
			.get();
		if (!targetProject) throw new NotFoundError(`project for ${input.workspaceId}`);
		const cwd = resolveWorkspaceCwd({
			worktreePath: wt?.path ?? null,
			folderPath: target.folderPath,
			repoPath: targetProject.repoPath,
		});
		if (!existsSync(cwd)) throw new NotFoundError(`workspace folder for ${input.workspaceId}`);

		// Compose the legacy Claude resume command. This remains the fallback for
		// sessions created before per-terminal agent state was introduced.
		const escSession = escapeShellSingleQuote(target.cliSessionId);
		const escMsg = escapeShellSingleQuote(input.message);
		const command = `claude --resume '${escSession}' --dangerously-skip-permissions '${escMsg}'`;

		const respawnFn = deps.respawnAgent ?? defaultRespawnAgent;
		await respawnFn({
			workspaceId: input.workspaceId,
			command,
			cwd,
		});
	}

	// 5. Insert agent_messages row (audit log)
	const messageId = nanoid();
	const now = new Date();
	db.insert(agentMessages)
		.values({
			id: messageId,
			projectId: auditProjectId,
			fromWorkspaceId: fromId,
			toWorkspaceId: input.workspaceId,
			kind: "resume",
			content: input.message,
			inReplyTo: null,
			createdAt: now,
		})
		.run();

	// 6. Emit on bus
	eventBus?.emit(auditProjectId, {
		event: "message",
		messageId,
		from: fromId,
		to: input.workspaceId,
		kind: "resume",
		content: input.message,
		ts: now.toISOString(),
	});

	return { ok: true, messageId };
}

export async function defaultRespawnAgent(args: RespawnAgentArgs): Promise<void> {
	const daemon = getDaemonClient();
	const db = getDb();

	// 1. Kill all existing terminal sessions for this workspace so the previous
	//    claude (or shell) exits cleanly. Writing into a live claude would land
	//    inside its input box as a typed message, not a new process.
	const sessions = db
		.select({ id: terminalSessions.id })
		.from(terminalSessions)
		.where(eq(terminalSessions.workspaceId, args.workspaceId))
		.all();
	for (const s of sessions) {
		daemon?.dispose(s.id);
		getAgentSessionManager()?.removeSession(s.id);
	}
	if (sessions.length > 0) {
		db.delete(terminalSessions).where(eq(terminalSessions.workspaceId, args.workspaceId)).run();
	}

	// 2. Broadcast a fresh dispatch — renderer opens a new agent session tab
	//    whose first action is the resume command.
	const dir = mkdtempSync(join(tmpdir(), "ss-resume-"));
	const scriptPath = join(dir, "resume.sh");
	writeFileSync(
		scriptPath,
		["#!/bin/bash", `cd '${escapeShellSingleQuote(args.cwd)}'`, "", args.command, ""].join("\n"),
		"utf-8"
	);
	chmodSync(scriptPath, 0o755);
	dispatchBroadcaster({
		workspaceId: args.workspaceId,
		cwd: args.cwd,
		scriptPath,
		title: "Agent session",
	});
}

export interface CreateOrchestratorDeps {
	/** Override the inner createWorkspace call. Default: the module's real createWorkspace. */
	createWorkspaceFn?: (input: {
		projectId: string;
		branch: string;
		baseBranch?: string;
	}) => Promise<{ workspaceId: string; worktreeId: string | null }>;
	/** Test seam: override the per-id attach call. Default: the module's real attachToOrchestrator. */
	attachFn?: typeof attachToOrchestrator;
}

export async function createOrchestrator(
	input: {
		projectId: string;
		name: string;
		baseBranch: string;
		attachWorkspaceIds: string[];
	},
	deps: CreateOrchestratorDeps = {}
): Promise<{
	id: string;
	projectId: string;
	name: string;
	worktreeId: string | null;
	isOrchestrator: true;
}> {
	if (input.attachWorkspaceIds.length > 0) {
		const db = getDb();
		const rows = db
			.select({
				id: workspaces.id,
				projectId: workspaces.projectId,
				isOrchestrator: workspaces.isOrchestrator,
			})
			.from(workspaces)
			.where(inArray(workspaces.id, input.attachWorkspaceIds))
			.all();

		const found = new Set(rows.map((r) => r.id));
		for (const id of input.attachWorkspaceIds) {
			if (!found.has(id)) {
				throw new Error(`workspace ${id} not found`);
			}
		}
		for (const r of rows) {
			if (r.projectId !== input.projectId) {
				throw new Error(`workspace ${r.id} belongs to a different project`);
			}
			if (r.isOrchestrator) {
				throw new Error(`workspace ${r.id} is itself an orchestrator and cannot be attached`);
			}
		}
	}

	// Dedupe attach ids (preserve first-seen order) after the pre-check so the
	// downstream tx-loop never inserts duplicates.
	const attachIds = Array.from(new Set(input.attachWorkspaceIds));

	const db = getDb();
	const projectRow = db
		.select({ kind: projects.kind })
		.from(projects)
		.where(eq(projects.id, input.projectId))
		.get();
	if (!projectRow) throw new Error(`Project not found: ${input.projectId}`);

	let created: { workspaceId: string; worktreeId: string | null };
	if (projectRow.kind === "folder") {
		// Folder projects have no worktrees; the orchestrator is a plain folder workspace.
		const id = nanoid();
		const now = new Date();
		db.insert(workspaces)
			.values({
				id,
				projectId: input.projectId,
				type: "folder",
				name: input.name,
				folderPath: null,
				worktreeId: null,
				terminalId: null,
				createdAt: now,
				updatedAt: now,
			})
			.run();
		created = { workspaceId: id, worktreeId: null };
	} else {
		const create = deps.createWorkspaceFn ?? createWorkspace;
		created = await create({
			projectId: input.projectId,
			branch: input.name,
			baseBranch: input.baseBranch,
		});
	}

	const doAttach = deps.attachFn;

	if (doAttach) {
		// Test seam: caller supplied a custom attach. Atomicity is enforced
		// manually: promote first, run attaches, and on any failure delete any
		// inserted member rows + revert the promotion. This mirrors the
		// production tx's all-or-nothing semantics for the test path.
		const now = new Date();
		db.update(workspaces)
			.set({ isOrchestrator: true, updatedAt: now })
			.where(eq(workspaces.id, created.workspaceId))
			.run();
		try {
			for (const wsId of attachIds) {
				await doAttach({ orchestratorId: created.workspaceId, workspaceId: wsId });
			}
		} catch (e) {
			db.delete(orchestratorMembers)
				.where(eq(orchestratorMembers.orchestratorId, created.workspaceId))
				.run();
			db.update(workspaces)
				.set({ isOrchestrator: false, updatedAt: new Date() })
				.where(eq(workspaces.id, created.workspaceId))
				.run();
			throw e;
		}
	} else {
		// Production path: a single db.transaction wraps the promote + the entire
		// attach loop, so a mid-loop failure rolls back the promote AND every
		// previously-inserted member row in one shot.
		db.transaction((tx) => {
			const now = new Date();
			tx.update(workspaces)
				.set({ isOrchestrator: true, updatedAt: now })
				.where(eq(workspaces.id, created.workspaceId))
				.run();

			for (const wsId of attachIds) {
				// Inlined equivalent of attachToOrchestrator's tx body so the
				// whole promote+attach sequence shares one transaction.
				tx.delete(orchestratorMembers).where(eq(orchestratorMembers.workspaceId, wsId)).run();
				const maxRow = tx
					.select({ m: max(orchestratorMembers.sortOrder) })
					.from(orchestratorMembers)
					.where(eq(orchestratorMembers.orchestratorId, created.workspaceId))
					.get();
				const nextSort = (maxRow?.m ?? -1) + 1;
				tx.insert(orchestratorMembers)
					.values({
						orchestratorId: created.workspaceId,
						workspaceId: wsId,
						sortOrder: nextSort,
						createdAt: new Date(),
					})
					.run();
			}
		});
	}

	invalidateOrchestratorPresenceCache(input.projectId);

	return {
		id: created.workspaceId,
		projectId: input.projectId,
		name: input.name,
		worktreeId: created.worktreeId,
		isOrchestrator: true,
	};
}

export async function renameWorkspace(
	ctx: CallerContext,
	input: {
		workspaceId: string;
		name: string;
	}
): Promise<{ ok: true }> {
	if (ctx.kind !== "workspace") throw new ForbiddenError("xro cannot rename workspace");
	const trimmed = input.name.trim();
	if (trimmed.length === 0) {
		throw new Error("name cannot be empty");
	}
	const db = getDb();
	const ws = db
		.select({ projectId: workspaces.projectId })
		.from(workspaces)
		.where(eq(workspaces.id, input.workspaceId))
		.get();
	if (!ws) throw new NotFoundError(input.workspaceId);
	if (ws.projectId !== ctx.projectId) {
		throw new ForbiddenError("cross-project renameWorkspace");
	}

	const dup = db
		.select({ id: workspaces.id })
		.from(workspaces)
		.where(
			and(
				eq(workspaces.projectId, ws.projectId),
				eq(workspaces.name, trimmed),
				ne(workspaces.id, input.workspaceId)
			)
		)
		.get();
	if (dup) throw new Error(`name "${trimmed}" already in use in this project`);

	db.update(workspaces)
		.set({ name: trimmed, updatedAt: new Date() })
		.where(eq(workspaces.id, input.workspaceId))
		.run();
	return { ok: true };
}
