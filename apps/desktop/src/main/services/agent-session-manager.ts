import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { AgentEvent } from "../../shared/agent-events";
import {
	AGENT_PROVIDERS,
	type AgentProvider,
	type AgentSessionInfo,
	type AgentSessionState,
	type AgentSessionStatusEvent,
	type AgentSleepSettings,
} from "../../shared/agent-session";
import { type QueueLaunchDescriptor, validQueueLaunch } from "../../shared/queue-resume";
import { observeValidatedAgentEvent, workspaceReporter } from "../activity-queue/agent-source";
import { queueEntities } from "../activity-queue/entities";
import { queueReplyContinuationTime } from "../activity-queue/reply-continuation";
import { reporterAdmissions } from "../activity-queue/reporter-admission";
import { recordAcceptedHookEvent } from "../agent-hooks/diagnostics";
import { publishCurrentHookEndpoint } from "../agent-hooks/endpoint";
import { getDb } from "../db";
import { agentSessions, terminalSessions, workspaces } from "../db/schema";
import type { DaemonClient } from "../terminal/daemon-client";
import { terminalFileOwners } from "../terminal/terminal-files";
import type {
	AgentForegroundInspection,
	AgentProcessController,
	AgentTerminationResult,
} from "./agent-process-controller";
import { getAgentSleepSettings } from "./agent-sleep-settings";
import { continueWorkspaceAfterPrompt } from "./workspace-service";

const DEFAULT_MINUTE_MS = 60_000;
const DEFAULT_FOLLOW_UP_READY_TIMEOUT_MS = 5_000;
const DEFAULT_FOLLOW_UP_POLL_MS = 25;

export interface RegisterManagedAgentInput {
	terminalId: string;
	workspaceId: string;
	provider: AgentProvider;
	providerSessionId: string | null;
	skipPermissions: boolean;
	queueLaunch?: QueueLaunchDescriptor;
	queueLaunchId?: string;
	managed?: boolean;
}

interface AgentSessionManagerOptions {
	daemonClient: DaemonClient;
	processController: AgentProcessController;
	onStatus?: (event: AgentSessionStatusEvent) => void;
	getSettings?: () => AgentSleepSettings;
	minuteMs?: number;
	followUpReadyTimeoutMs?: number;
	followUpPollMs?: number;
}

export type WorkspaceWakeResult =
	| { status: "woke"; terminalId: string }
	| { status: "none" }
	| { status: "ambiguous"; terminalIds: string[] }
	| { status: "failed"; terminalId: string; error: string };

function isAgentProvider(value: string): value is AgentProvider {
	return (AGENT_PROVIDERS as readonly string[]).includes(value);
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildAgentResumeCommand(
	session: Pick<AgentSessionInfo, "provider" | "providerSessionId" | "skipPermissions">,
	prompt?: string
): string {
	if (!session.providerSessionId) throw new Error("Agent session has no provider session ID");
	const id = shellQuote(session.providerSessionId);
	const message = prompt ? ` ${shellQuote(prompt)}` : "";

	switch (session.provider) {
		case "claude":
			return `claude --resume ${id}${session.skipPermissions ? " --dangerously-skip-permissions" : ""}${message}`;
		case "codex":
			return `codex resume ${id}${session.skipPermissions ? " -c approval_policy=never -c sandbox_mode=danger-full-access" : ""}${message}`;
		case "gemini":
			return `gemini --resume ${id}${session.skipPermissions ? " --yolo" : ""}${message}`;
		case "opencode":
			return `opencode --session ${id}${prompt ? ` --prompt ${shellQuote(prompt)}` : ""}`;
	}
}

function rowToInfo(row: typeof agentSessions.$inferSelect): AgentSessionInfo {
	return {
		terminalId: row.terminalId,
		workspaceId: row.workspaceId,
		provider: row.provider,
		providerSessionId: row.providerSessionId,
		state: row.state,
		managed: row.managed,
		keepRunning: row.keepRunning,
		skipPermissions: row.skipPermissions,
		lastEventAt: row.lastEventAt,
		idleSince: row.idleSince,
		hibernatedAt: row.hibernatedAt,
		lastError: row.lastError,
	};
}

export class AgentSessionManager {
	private queueLaunches = new Map<
		string,
		{
			descriptor: QueueLaunchDescriptor;
			workspaceId: string;
			createdAt: number;
			launchId?: string;
			authorized: boolean;
			providerSessionId: string | null;
		}
	>();
	async registerQueueLaunch(
		terminalId: string,
		descriptor: QueueLaunchDescriptor,
		launchId?: string
	): Promise<boolean> {
		const session = this.getSession(terminalId);
		if (!session || session.provider !== descriptor.provider) return false;
		if (
			launchId !== undefined &&
			!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(launchId)
		)
			return false;
		getDb()
			.update(agentSessions)
			.set({ queueLaunchKnown: true })
			.where(eq(agentSessions.terminalId, terminalId))
			.run();
		if (!validQueueLaunch(descriptor)) return false;
		const persisted = getDb()
			.select()
			.from(agentSessions)
			.where(eq(agentSessions.terminalId, terminalId))
			.get();
		if (!persisted) return false;
		this.queueLaunches.set(terminalId, {
			descriptor: structuredClone(descriptor),
			launchId,
			authorized: !launchId,
			workspaceId: session.workspaceId,
			createdAt: persisted.createdAt.getTime(),
			providerSessionId: session.providerSessionId,
		});
		return this.syncQueueLaunch(terminalId);
	}
	private async syncQueueLaunch(terminalId: string, launchId?: string): Promise<boolean> {
		const launch = this.queueLaunches.get(terminalId);
		const current = this.getSession(terminalId);
		if (!launch || !current) return false;
		if (!launch.authorized) {
			if (!launchId || launchId !== launch.launchId) return false;
			launch.authorized = true;
		}
		if (
			current.workspaceId !== launch.workspaceId ||
			getDb()
				.select()
				.from(agentSessions)
				.where(eq(agentSessions.terminalId, terminalId))
				.get()
				?.createdAt.getTime() !== launch.createdAt ||
			current.provider !== launch.descriptor.provider ||
			(launch.providerSessionId && current.providerSessionId !== launch.providerSessionId)
		) {
			this.queueLaunches.delete(terminalId);
			return false;
		}
		if (!current.providerSessionId) return false;
		launch.providerSessionId = current.providerSessionId;
		const owner = workspaceReporter(current.workspaceId, terminalId);
		const registered =
			!!owner &&
			!!this.options.daemonClient.queueRegisterLaunch &&
			(await this.options.daemonClient.queueRegisterLaunch(terminalId, owner, launch.descriptor));
		if (registered && this.queueLaunches.get(terminalId) === launch)
			this.queueLaunches.delete(terminalId);
		return registered;
	}

	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly visibleTerminals = new Set<string>();
	private readonly transitions = new Set<string>();
	private readonly getSettings: () => AgentSleepSettings;
	private readonly minuteMs: number;
	private readonly followUpReadyTimeoutMs: number;
	private readonly followUpPollMs: number;
	private disposed = false;

	constructor(private readonly options: AgentSessionManagerOptions) {
		this.getSettings = options.getSettings ?? getAgentSleepSettings;
		this.minuteMs = options.minuteMs ?? DEFAULT_MINUTE_MS;
		this.followUpReadyTimeoutMs =
			options.followUpReadyTimeoutMs ?? DEFAULT_FOLLOW_UP_READY_TIMEOUT_MS;
		this.followUpPollMs = options.followUpPollMs ?? DEFAULT_FOLLOW_UP_POLL_MS;
	}

	registerOwnedSession(input: RegisterManagedAgentInput): AgentSessionInfo {
		return this.registerManagedSession({ ...input, managed: false });
	}
	registerManagedSession(input: RegisterManagedAgentInput): AgentSessionInfo {
		const managed = input.managed ?? true;
		const entity = queueEntities().get(input.workspaceId);
		if (!entity) throw new Error("Unknown or ambiguous agent entity");
		const db = getDb();
		const now = new Date();
		db.transaction((tx) => {
			const prior = tx
				.select()
				.from(agentSessions)
				.where(eq(agentSessions.terminalId, input.terminalId))
				.get();
			const sameConversation =
				input.providerSessionId &&
				prior &&
				prior.workspaceId === input.workspaceId &&
				prior.entityKind === entity.entity.kind &&
				prior.provider === input.provider &&
				prior.providerSessionId === input.providerSessionId;
			// `managed` identifies the one dispatch target that orchestrator
			// follow-ups may wake. Older app-owned terminals remain tracked but
			// are deliberately demoted so workspace wakeups never rely on recency.
			if (managed)
				tx.update(agentSessions)
					.set({ managed: false, updatedAt: now })
					.where(
						and(
							eq(agentSessions.workspaceId, input.workspaceId),
							eq(agentSessions.managed, true),
							ne(agentSessions.terminalId, input.terminalId)
						)
					)
					.run();
			tx.insert(agentSessions)
				.values({
					terminalId: input.terminalId,
					workspaceId: input.workspaceId,
					entityKind: entity.entity.kind,
					provider: input.provider,
					providerSessionId: input.providerSessionId,
					state: "running",
					managed,
					queueLaunchKnown: false,
					keepRunning: false,
					skipPermissions: input.skipPermissions,
					lastEventAt: now,
					idleSince: null,
					hibernatedAt: null,
					lastError: null,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: agentSessions.terminalId,
					set: {
						workspaceId: input.workspaceId,
						entityKind: entity.entity.kind,
						provider: input.provider,
						providerSessionId: input.providerSessionId,
						state: "running",
						managed,
						queueLaunchKnown: false,
						skipPermissions: input.skipPermissions,
						lastEventAt: now,
						idleSince: null,
						hibernatedAt: null,
						lastError: null,
						createdAt: sameConversation ? prior.createdAt : now,
						updatedAt: now,
					},
				})
				.run();
		});
		const session = this.getSession(input.terminalId);
		if (!session) throw new Error("Failed to persist managed agent session");
		const reporter = workspaceReporter(input.workspaceId, input.terminalId);
		if (reporter) reporterAdmissions.record(reporter);
		publishCurrentHookEndpoint(input.terminalId);
		this.emit(session);
		if (input.queueLaunch)
			void this.registerQueueLaunch(input.terminalId, input.queueLaunch, input.queueLaunchId);
		return session;
	}

	handleAgentEvent(event: AgentEvent): AgentEvent | null {
		return getDb().transaction(() => this.applyAgentEvent(event));
	}

	private applyAgentEvent(incoming: AgentEvent): AgentEvent | null {
		let event = incoming;
		if (!isAgentProvider(event.agent)) return null;
		let confirmedPrompt = false;
		let identifiedTurn: string | null = null;
		if (
			!observeValidatedAgentEvent(event, (normalized, snapshot) => {
				// These legacy hooks do not supply turn IDs. Queue uncertainty must not
				// replace their lifecycle alerts (also broadcast to renderer listeners).
				// Identified histories and Claude/Codex retain ordered normalization.
				const legacyLifecycle =
					(incoming.agent === "opencode" || incoming.agent === "gemini") &&
					!incoming.turnId &&
					!snapshot.turnId;
				event = legacyLifecycle ? { ...normalized, alert: incoming.alert } : normalized;
				identifiedTurn = snapshot.ordering === "identified" ? snapshot.turnId : null;
				confirmedPrompt = snapshot.ordering === "identified" && snapshot.continuation === "prompt";
			})
		)
			return null;
		const resolved = this.resolveEventTarget(event, event.agent);
		if (!resolved) return null;

		const existing = this.getSession(resolved.terminalId);
		const now = new Date(event.timestamp);
		let state: AgentSessionState;
		switch (event.alert) {
			case "active":
				state = "running";
				break;
			case "needs-input":
				state = "needs-input";
				break;
			case "task-complete":
				state =
					existing?.state === "hibernating" ||
					existing?.state === "hibernated" ||
					existing?.state === "resuming"
						? existing.state
						: "idle";
				break;
		}

		// Duplicate Stop delivery must not postpone sleep or wake a hibernated session.
		const idleSince =
			state === "idle"
				? existing?.state === "idle"
					? (existing.idleSince ?? now)
					: now
				: state === "hibernating" || state === "hibernated"
					? (existing?.idleSince ?? null)
					: null;

		const providerSessionId =
			event.providerSessionId || existing?.providerSessionId || resolved.providerSessionId || null;
		const generationChanged = Boolean(
			existing &&
				(existing.provider !== event.agent ||
					(existing.providerSessionId && providerSessionId !== existing.providerSessionId))
		);
		// A manual replacement in a managed terminal is not the orchestrator's dispatched child.
		const managed = !generationChanged && (existing?.managed ?? false);
		const skipPermissions = !generationChanged && (existing?.skipPermissions ?? false);
		const db = getDb();
		const queueLaunchKnown =
			!generationChanged &&
			(db
				.select()
				.from(agentSessions)
				.where(eq(agentSessions.terminalId, resolved.terminalId))
				.get()?.queueLaunchKnown ??
				false);
		db.insert(agentSessions)
			.values({
				terminalId: resolved.terminalId,
				workspaceId: resolved.workspaceId,
				entityKind: queueEntities().get(resolved.workspaceId)?.entity.kind ?? "workspace",
				provider: event.agent,
				providerSessionId,
				state,
				managed,
				queueLaunchKnown,
				keepRunning: existing?.keepRunning ?? false,
				skipPermissions,
				lastEventAt: now,
				idleSince,
				hibernatedAt: existing?.hibernatedAt ?? null,
				lastError: null,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: agentSessions.terminalId,
				set: {
					workspaceId: resolved.workspaceId,
					entityKind: queueEntities().get(resolved.workspaceId)?.entity.kind ?? "workspace",
					provider: event.agent,
					providerSessionId,
					managed,
					queueLaunchKnown,
					skipPermissions,
					state,
					lastEventAt: now,
					idleSince,
					lastError: null,
					updatedAt: now,
				},
			})
			.run();

		if (providerSessionId && identifiedTurn)
			this.options.daemonClient.queueProviderState?.(resolved.terminalId, {
				provider: event.agent,
				providerSessionId,
				turnId: identifiedTurn,
				promptHash: event.promptHash,
				phase:
					event.rawEvent === "UserPromptSubmit" && confirmedPrompt
						? "prompt"
						: ["Stop", "StopFailure"].includes(event.rawEvent ?? "")
							? "idle"
							: event.rawEvent === "SessionStart"
								? "reset"
								: "blocked",
			});
		// A validated follow-up can supersede an earlier workspace report.
		if (
			event.rawEvent === "UserPromptSubmit" &&
			confirmedPrompt &&
			event.turnId &&
			event.providerSessionId &&
			event.providerSessionId === existing?.providerSessionId
		) {
			continueWorkspaceAfterPrompt(
				resolved.workspaceId,
				queueReplyContinuationTime(
					{
						type: "terminal",
						entity: queueEntities().get(resolved.workspaceId)?.entity,
						workspaceId: resolved.workspaceId,
						terminalId: resolved.terminalId,
						provider: event.agent,
						providerSessionId: event.providerSessionId,
					},
					event.turnId,
					event.providerTimestamp ?? event.timestamp,
					event.promptHash
				),
				{
					type: "terminal",
					workspaceId: resolved.workspaceId,
					terminalId: resolved.terminalId,
					provider: event.agent,
					providerSessionId: event.providerSessionId,
				}
			);
		}

		const session = this.getSession(resolved.terminalId);
		const reporter = workspaceReporter(resolved.workspaceId, resolved.terminalId);
		if (reporter) reporterAdmissions.record(reporter);
		if (session) {
			if (state === "idle") this.scheduleIfEligible(session);
			else this.cancelTimer(session.terminalId);
			this.emit(session);
		}

		void this.syncQueueLaunch(resolved.terminalId, event.launchId);
		recordAcceptedHookEvent(event);
		publishCurrentHookEndpoint(resolved.terminalId);
		return {
			...event,
			sessionId: resolved.terminalId,
			terminalId: resolved.terminalId,
			providerSessionId: providerSessionId ?? "",
			workspaceId: resolved.workspaceId,
		};
	}

	listSessions(): AgentSessionInfo[] {
		return getDb()
			.select()
			.from(agentSessions)
			.orderBy(desc(agentSessions.updatedAt))
			.all()
			.map(rowToInfo);
	}

	getSession(terminalId: string): AgentSessionInfo | null {
		const row = getDb()
			.select()
			.from(agentSessions)
			.where(eq(agentSessions.terminalId, terminalId))
			.get();
		return row ? rowToInfo(row) : null;
	}

	async setVisible(terminalId: string, visible: boolean): Promise<void> {
		if (this.disposed) return;
		if (visible) {
			this.visibleTerminals.add(terminalId);
			this.cancelTimer(terminalId);
			await this.waitForTransition(terminalId);
			await this.wake(terminalId);
			return;
		}
		this.visibleTerminals.delete(terminalId);
		const session = this.getSession(terminalId);
		if (session?.state === "idle") this.scheduleIfEligible(session);
	}

	async beforeTerminalInput(terminalId: string): Promise<void> {
		if (this.disposed) return;
		this.cancelTimer(terminalId);
		await this.waitForTransition(terminalId);
		const session = this.getSession(terminalId);
		if (!session) return;
		if (session.state === "resuming" && session.lastError) throw Error(session.lastError);
		if (session.state === "hibernated") {
			const resumed = await this.wake(terminalId, undefined, undefined, true);
			if (!resumed || resumed.lastError || !["running", "resuming"].includes(resumed.state))
				throw Error(
					resumed?.lastError ?? "The sleeping chat could not be resumed; no input was sent"
				);
			return;
		}
		if (session.state === "idle" || session.state === "needs-input") {
			this.updateState(terminalId, "running", { idleSince: null, lastError: null });
		}
	}

	setKeepRunning(terminalId: string, keepRunning: boolean): AgentSessionInfo | null {
		const now = new Date();
		getDb()
			.update(agentSessions)
			.set({ keepRunning, updatedAt: now })
			.where(eq(agentSessions.terminalId, terminalId))
			.run();
		if (keepRunning) this.cancelTimer(terminalId);
		const session = this.getSession(terminalId);
		if (session && !keepRunning && session.state === "idle") this.scheduleIfEligible(session);
		if (session) this.emit(session);
		return session;
	}

	async sleepNow(terminalId: string): Promise<AgentSessionInfo> {
		const session = await this.sleep(terminalId, false);
		if (!session) throw new Error(`Unknown agent terminal: ${terminalId}`);
		return session;
	}

	async wake(
		terminalId: string,
		prompt?: string,
		canContinue?: () => boolean,
		allowPendingInput = false
	): Promise<AgentSessionInfo | null> {
		let session = this.getSession(terminalId);
		if (this.transitions.has(terminalId)) {
			await this.waitForTransition(terminalId);
			session = this.getSession(terminalId);
		}
		if (canContinue && !canContinue()) return null;
		if (!session || session.state !== "hibernated") return canContinue ? null : session;
		if (!this.options.daemonClient.isConnected) return session;
		this.transitions.add(terminalId);
		this.cancelTimer(terminalId);

		let structuredAttempt = false;
		try {
			const daemonSession = (await this.options.daemonClient.listSessions()).find(
				(candidate) => candidate.id === terminalId
			);
			if (canContinue && (!canContinue() || this.getSession(terminalId)?.state !== "hibernated"))
				return null;
			const current = this.getSession(terminalId);
			if (
				!current ||
				current.state !== "hibernated" ||
				current.provider !== session.provider ||
				current.providerSessionId !== session.providerSessionId
			)
				return current;
			if (!daemonSession) {
				return this.updateState(terminalId, "error", {
					lastError: "Terminal shell is no longer available",
				});
			}
			const knownLaunch = getDb()
				.select()
				.from(agentSessions)
				.where(eq(agentSessions.terminalId, terminalId))
				.get()?.queueLaunchKnown;
			if (knownLaunch && !this.options.daemonClient.supportsQueueResume) {
				structuredAttempt = true;
				throw Error(
					"This chat's original launch settings are unavailable. Reopen it from provider history."
				);
			}
			if (this.options.daemonClient.supportsQueueResume) {
				structuredAttempt = true;
				const lease = await this.options.daemonClient.queueResumeTarget(
					terminalId,
					session.provider,
					session.providerSessionId ?? "",
					true,
					allowPendingInput
				);
				const current = this.getSession(terminalId);
				if (
					!current ||
					current.state !== "hibernated" ||
					current.providerSessionId !== session.providerSessionId ||
					(canContinue && !canContinue())
				)
					return current;
				if (lease) {
					if (!lease.supported)
						throw Error("The sleeping terminal changed. Open it to inspect before resuming.");
					const owner = workspaceReporter(session.workspaceId, terminalId);
					if (!owner) throw Error("Conversation ownership unavailable");
					const delivery = await this.options.daemonClient.resumeQueueView(
						terminalId,
						lease.generation,
						owner,
						prompt
					);
					if (delivery !== "admitted")
						throw Error(
							delivery === "uncertain"
								? "Resume could not be confirmed. Inspect the conversation before retrying."
								: "The sleeping terminal changed before resume."
						);
					return this.getSession(terminalId);
				}
			}
			if (knownLaunch)
				throw Error(
					"This chat's original launch settings are unavailable. Reopen it from provider history."
				);
			structuredAttempt = false;
			const command = buildAgentResumeCommand(session, prompt);
			this.updateState(terminalId, "resuming", { lastError: null });
			this.options.daemonClient.write(terminalId, `${command}\r`);
			return this.updateState(terminalId, "running", {
				idleSince: null,
				hibernatedAt: null,
				lastError: null,
			});
		} catch (error) {
			if (canContinue && !canContinue()) return null;
			return this.updateState(
				terminalId,
				structuredAttempt
					? this.getSession(terminalId)?.state === "resuming"
						? "resuming"
						: "hibernated"
					: "error",
				{
					lastError: error instanceof Error ? error.message : "Failed to resume agent",
				}
			);
		} finally {
			this.transitions.delete(terminalId);
		}
	}

	async wakeWorkspace(
		workspaceId: string,
		prompt: string,
		canContinue?: () => boolean
	): Promise<WorkspaceWakeResult> {
		if (canContinue && !canContinue()) return { status: "none" };
		const targets = getDb()
			.select()
			.from(agentSessions)
			.where(and(eq(agentSessions.workspaceId, workspaceId), eq(agentSessions.managed, true)))
			.orderBy(desc(agentSessions.updatedAt))
			.all();
		if (targets.length === 0) return { status: "none" };
		if (targets.length > 1) {
			return {
				status: "ambiguous",
				terminalIds: targets.map((target) => target.terminalId),
			};
		}

		const target = targets[0];
		if (!target) return { status: "none" };
		const ready = await this.waitForFollowUpReady(target.terminalId);
		if (!ready || (canContinue && !canContinue())) return { status: "none" };
		let sleeping = ready;
		if (ready.state === "idle") {
			sleeping = (await this.sleep(ready.terminalId, false, canContinue)) ?? ready;
		}
		if (sleeping.state !== "hibernated" || (canContinue && !canContinue()))
			return { status: "none" };
		const result = await this.wake(sleeping.terminalId, prompt, canContinue);
		if (result?.state === "running" || result?.state === "resuming") {
			return { status: "woke", terminalId: sleeping.terminalId };
		}
		return {
			status: "failed",
			terminalId: sleeping.terminalId,
			error: result?.lastError ?? "Agent did not enter the running state",
		};
	}

	removeSession(terminalId: string): void {
		this.removeSessions([terminalId]);
	}

	removeSessions(terminalIds: readonly string[]): void {
		for (const id of terminalIds) {
			reporterAdmissions.invalidate(id);
			this.queueLaunches.delete(id);
		}
		const uniqueTerminalIds = [...new Set(terminalIds)];
		for (const terminalId of uniqueTerminalIds) {
			this.cancelTimer(terminalId);
			this.visibleTerminals.delete(terminalId);
			this.transitions.delete(terminalId);
		}
		if (uniqueTerminalIds.length === 0) return;
		getDb().delete(agentSessions).where(inArray(agentSessions.terminalId, uniqueTerminalIds)).run();
	}

	removeWorkspaceSessions(workspaceId: string): void {
		const terminalIds = getDb()
			.select({ terminalId: agentSessions.terminalId })
			.from(agentSessions)
			.where(eq(agentSessions.workspaceId, workspaceId))
			.all()
			.map((row) => row.terminalId);
		this.removeSessions(terminalIds);
	}

	applySettings(): void {
		if (this.disposed) return;
		for (const terminalId of this.timers.keys()) this.cancelTimer(terminalId);
		if (!this.getSettings().enabled) return;
		for (const session of this.listSessions()) {
			if (session.state === "idle") this.scheduleIfEligible(session);
		}
	}

	async reconcile(): Promise<void> {
		if (this.disposed) return;
		for (const session of this.listSessions()) {
			if (
				session.state !== "hibernating" &&
				session.state !== "resuming" &&
				session.state !== "hibernated"
			)
				continue;
			const inspection = await this.options.processController.inspectForeground(
				session.terminalId,
				session.provider
			);
			if (this.disposed) return;
			this.reconcileSession(session, inspection);
		}
		this.applySettings();
		for (const terminalId of this.visibleTerminals) {
			if (this.getSession(terminalId)?.state === "hibernated") {
				void this.wake(terminalId);
			}
		}
	}

	dispose(): void {
		this.disposed = true;
		for (const terminalId of this.timers.keys()) this.cancelTimer(terminalId);
		this.transitions.clear();
		this.queueLaunches.clear();
		this.visibleTerminals.clear();
	}

	private resolveEventTarget(
		event: AgentEvent,
		provider: AgentProvider
	): { terminalId: string; workspaceId: string; providerSessionId: string | null } | null {
		let terminalId = event.terminalId || event.sessionId;
		let workspaceId =
			event.workspaceId || (terminalId ? this.getSession(terminalId)?.workspaceId : "") || "";

		if (!terminalId && event.providerSessionId) {
			const known = getDb()
				.select()
				.from(agentSessions)
				.where(
					and(
						eq(agentSessions.provider, provider),
						eq(agentSessions.providerSessionId, event.providerSessionId)
					)
				)
				.get();
			if (known) {
				terminalId = known.terminalId;
				workspaceId ||= known.workspaceId;
			}
		}

		if (!terminalId && workspaceId) {
			const candidates = getDb()
				.select()
				.from(agentSessions)
				.where(
					and(eq(agentSessions.workspaceId, workspaceId), eq(agentSessions.provider, provider))
				)
				.orderBy(desc(agentSessions.updatedAt))
				.all();
			if (candidates.length === 1) {
				terminalId = candidates[0]?.terminalId ?? "";
			}
		}

		if (!terminalId && event.cwd) {
			const terminals = getDb()
				.select()
				.from(terminalSessions)
				.where(eq(terminalSessions.cwd, event.cwd))
				.orderBy(desc(terminalSessions.updatedAt))
				.all();
			const candidates = terminals.filter((terminal) => {
				const known = this.getSession(terminal.id);
				return !known || known.provider === provider;
			});
			if (candidates.length === 1) {
				terminalId = candidates[0]?.id ?? "";
				workspaceId ||= candidates[0]?.workspaceId ?? "";
			}
		}

		if (terminalId && !workspaceId) {
			const terminal = getDb()
				.select({ workspaceId: terminalSessions.workspaceId })
				.from(terminalSessions)
				.where(eq(terminalSessions.id, terminalId))
				.get();
			workspaceId = terminal?.workspaceId ?? "";
		}

		if (!terminalId || !workspaceId) return null;
		return {
			terminalId,
			workspaceId,
			providerSessionId: event.providerSessionId || null,
		};
	}

	private scheduleIfEligible(session: AgentSessionInfo): void {
		this.cancelTimer(session.terminalId);
		const settings = this.getSettings();
		if (
			!settings.enabled ||
			session.state !== "idle" ||
			!session.providerSessionId ||
			session.keepRunning ||
			this.visibleTerminals.has(session.terminalId)
		) {
			return;
		}
		if (settings.keepOrchestratorsAwake) {
			const workspace = getDb()
				.select({ isOrchestrator: workspaces.isOrchestrator })
				.from(workspaces)
				.where(eq(workspaces.id, session.workspaceId))
				.get();
			if (workspace?.isOrchestrator) return;
		}

		const idleElapsed = session.idleSince
			? Math.max(0, Date.now() - session.idleSince.getTime())
			: 0;
		const delay = Math.max(0, settings.idleMinutes * this.minuteMs - idleElapsed);
		const timer = setTimeout(() => {
			this.timers.delete(session.terminalId);
			void this.sleep(session.terminalId, true).catch((error) => {
				console.warn(`[agent-session] automatic sleep failed for ${session.terminalId}:`, error);
			});
		}, delay);
		this.timers.set(session.terminalId, timer);
	}

	private async sleep(
		terminalId: string,
		automatic: boolean,
		canContinue?: () => boolean
	): Promise<AgentSessionInfo | null> {
		if (canContinue && !canContinue()) return null;
		const session = this.getSession(terminalId);
		if (!session) {
			if (automatic) return null;
			throw new Error(`Unknown agent terminal: ${terminalId}`);
		}
		if (session.state === "hibernated") return session;
		if (canContinue && session.state !== "idle") return null;
		if (this.transitions.has(terminalId)) return session;

		if (automatic) {
			const settings = this.getSettings();
			if (
				!settings.enabled ||
				session.state !== "idle" ||
				session.keepRunning ||
				this.visibleTerminals.has(terminalId)
			) {
				return session;
			}
			if (settings.keepOrchestratorsAwake) {
				const workspace = getDb()
					.select({ isOrchestrator: workspaces.isOrchestrator })
					.from(workspaces)
					.where(eq(workspaces.id, session.workspaceId))
					.get();
				if (workspace?.isOrchestrator) return session;
			}
		}

		if (!session.providerSessionId) {
			throw new Error("Cannot sleep an agent before its provider session ID is known");
		}

		this.transitions.add(terminalId);
		this.cancelTimer(terminalId);
		try {
			const sleepGuard = await this.options.daemonClient.prepareQueueSleep?.(
				terminalId,
				session.provider,
				session.providerSessionId
			);
			if (
				getDb().select().from(agentSessions).where(eq(agentSessions.terminalId, terminalId)).get()
					?.queueLaunchKnown &&
				!sleepGuard
			) {
				if (automatic) return session;
				throw Error(
					"Finish the current turn and keep the composer empty before putting this chat to sleep."
				);
			}
			const fresh = this.getSession(terminalId);
			if (
				!fresh ||
				fresh.workspaceId !== session.workspaceId ||
				fresh.provider !== session.provider ||
				fresh.providerSessionId !== session.providerSessionId ||
				fresh.state !== session.state ||
				fresh.lastEventAt?.getTime() !== session.lastEventAt?.getTime()
			) {
				if (automatic) return fresh;
				throw Error("The chat changed before sleep; try again after its current turn finishes.");
			}
			if (
				automatic &&
				(fresh.keepRunning || this.visibleTerminals.has(terminalId) || !this.getSettings().enabled)
			)
				return fresh;
			if (canContinue && !canContinue()) return null;
			this.updateState(terminalId, "hibernating", { lastError: null });
			let result: AgentTerminationResult;
			try {
				result = await this.options.processController.terminateForeground(
					terminalId,
					session.provider
				);
			} catch (error) {
				result = {
					ok: false,
					error: error instanceof Error ? error.message : "Failed to terminate agent",
				};
			}
			if (this.disposed) return session;
			if (canContinue && (!canContinue() || this.getSession(terminalId)?.state !== "hibernating"))
				return null;
			if (
				!result.ok &&
				sleepGuard &&
				(await this.options.daemonClient.completeQueueSleep?.(terminalId, sleepGuard))
			)
				result = { ok: true };
			if (!result.ok) {
				const state: AgentSessionState = automatic ? "idle" : "error";
				return (
					this.updateState(terminalId, state, {
						lastError: result.error ?? "Agent sleep was cancelled",
					}) ?? session
				);
			}
			const sleeping =
				this.updateState(terminalId, "hibernated", {
					hibernatedAt: new Date(),
					idleSince: null,
					lastError: null,
				}) ?? session;
			if (sleepGuard) await this.options.daemonClient.completeQueueSleep?.(terminalId, sleepGuard);
			return sleeping;
		} finally {
			this.transitions.delete(terminalId);
		}
	}

	private updateState(
		terminalId: string,
		state: AgentSessionState,
		fields: {
			idleSince?: Date | null;
			hibernatedAt?: Date | null;
			lastError?: string | null;
		} = {}
	): AgentSessionInfo | null {
		getDb()
			.update(agentSessions)
			.set({ state, ...fields, updatedAt: new Date() })
			.where(eq(agentSessions.terminalId, terminalId))
			.run();
		const session = this.getSession(terminalId);
		if (session) this.emit(session);
		return session;
	}

	private reconcileSession(session: AgentSessionInfo, inspection: AgentForegroundInspection): void {
		let nextState: AgentSessionState;
		let lastError: string | null = null;

		switch (inspection.status) {
			case "agent":
				nextState = "running";
				break;
			case "shell":
				nextState = "hibernated";
				break;
			case "missing":
				nextState = "error";
				lastError = "Terminal shell is no longer available";
				break;
			case "other":
				nextState = "error";
				lastError = "Terminal has an unexpected foreground process";
				break;
			case "unknown":
				// A stable sleeping session remains recoverable when a transient
				// process inspection fails. Interrupted transitions fail closed.
				if (session.state === "hibernated") return;
				nextState = "error";
				lastError = inspection.error;
				break;
		}

		getDb()
			.update(agentSessions)
			.set({
				state: nextState,
				idleSince: nextState === "running" ? null : session.idleSince,
				hibernatedAt: nextState === "hibernated" ? (session.hibernatedAt ?? new Date()) : null,
				lastError,
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(agentSessions.terminalId, session.terminalId),
					eq(agentSessions.state, session.state)
				)
			)
			.run();
		const current = this.getSession(session.terminalId);
		if (current && current.state === nextState) this.emit(current);
	}

	private cancelTimer(terminalId: string): void {
		const timer = this.timers.get(terminalId);
		if (timer) clearTimeout(timer);
		this.timers.delete(terminalId);
	}

	private async waitForTransition(terminalId: string): Promise<void> {
		const deadline = Date.now() + 5_000;
		while (this.transitions.has(terminalId) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}

	private async waitForFollowUpReady(terminalId: string): Promise<AgentSessionInfo | null> {
		const deadline = Date.now() + Math.max(0, this.followUpReadyTimeoutMs);
		while (!this.disposed) {
			if (this.transitions.has(terminalId)) await this.waitForTransition(terminalId);
			const session = this.getSession(terminalId);
			if (!session) return null;
			if (session.state === "idle" || session.state === "hibernated") return session;
			if (Date.now() >= deadline) return session;
			await new Promise((resolve) => setTimeout(resolve, Math.max(1, this.followUpPollMs)));
		}
		return null;
	}

	private emit(session: AgentSessionInfo): void {
		if (["hibernating", "hibernated", "resuming", "error", "needs-input"].includes(session.state))
			terminalFileOwners.invalidate(session.terminalId, session.state);
		this.options.onStatus?.({
			terminalId: session.terminalId,
			state: session.state,
			provider: session.provider,
			keepRunning: session.keepRunning,
			lastError: session.lastError,
		});
	}
}
