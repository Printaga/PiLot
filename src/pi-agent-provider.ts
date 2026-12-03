import * as vscode from "vscode";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	SessionManager,
	ModelRegistry,
	ModelRuntime,
	SettingsManager,
	ProjectTrustStore,
	getAgentDir,
	AgentSession,
	AgentSessionEvent,
	DefaultResourceLoader,
	type ResourceLoader,
	type ExtensionFactory,
	type Skill,
	type Extension,
	type PromptTemplate,
} from "@earendil-works/pi-coding-agent";
import { MessageHandler } from "./message-handler.js";
import {
	type CodemodeSettings,
	type CodemodeSettingsPatch,
	type ConfigFileKey,
} from "./protocol/types.js";
import { VoiceManager } from "./voice-manager.js";
import {
	type ImageContent,
	type PiAgentConfig,
	type ThinkingLevel,
} from "./webview/types/index.js";

import {
	checkBetterSqlite3,
	describeABIStatus,
	ensureBetterSqlite3Compatible,
} from "./utils/native-addons.js";

import { BinaryService } from "./binary-service.js";
import { FooterManager } from "./footer-manager.js";
import { ExtensionUIContext } from "./extension-ui-context.js";
import { ModelRegistryHandler, type ModelItem, THINKING_LEVELS } from "./model-registry-handler.js";
import { PackageManager } from "./package-manager.js";
import { McpManager } from "./mcp-manager.js";
import {
	CODEMODE_DEFAULT_TOOL,
	globalDefaultToolsEnableCodemode,
	readEffectiveCodemodeSettings,
	writeCodemodeSettings,
	writeDefaultToolsCodemode,
} from "./pi-settings.js";
import {
	SessionListManager,
	type SessionItem,
	isAutoContextDerivedName,
} from "./session-manager.js";

import { type EnrichedPackage } from "./pi-binary.js";
import { SessionResources, areImagesValid } from "./session-resources.js";
import { serializeMessages } from "./message-serializer.js";
import { ProjectTrustManager } from "./project-trust.js";
import {
	AZURE_PROVIDER_ID,
	LEGACY_AZURE_PROVIDER_ID,
	migrateAzureAuthConfig,
	migrateAzureModelId,
	migrateAzureModelIds,
} from "./provider-migration.js";

// THINKING_LEVELS is imported from ./model-registry-handler.js so the host and
// webview share a single ordered source of truth for the thinking-level list.

// Key → filename → creation policy behind openConfigFile.
const CONFIG_FILES: Record<
	ConfigFileKey,
	{ fileName: string; initialContent: string; confirmCreate?: boolean }
> = {
	auth: { fileName: "auth.json", initialContent: "{}" },
	models: { fileName: "models.json", initialContent: "{}" },
	settings: { fileName: "settings.json", initialContent: "{}" },
	mcp: { fileName: "mcp.json", initialContent: '{\n  "mcpServers": {}\n}\n' },
	// Creating it empty replaces pi's built-in system prompt, so confirm.
	"system-prompt": { fileName: "SYSTEM.md", initialContent: "", confirmCreate: true },
	"append-system-prompt": { fileName: "APPEND_SYSTEM.md", initialContent: "" },
};

// ── OAuth login interaction shapes ───────────────────────────────────────────
// Structural mirrors of @earendil-works/pi-ai's AuthPrompt/AuthEvent (the SDK
// entry point does not re-export them). Keep in sync with pi-ai 0.84.

export type LoginPromptKind = "text" | "secret" | "select" | "manual_code";

export interface LoginPrompt {
	type: LoginPromptKind;
	message: string;
	placeholder?: string;
	options?: ReadonlyArray<{
		id: string;
		label: string;
		description?: string;
	}>;
}

export type LoginEvent =
	| { type: "info"; message: string; links?: ReadonlyArray<{ url: string; label?: string }> }
	| { type: "auth_url"; url: string; instructions?: string }
	| {
			type: "device_code";
			userCode: string;
			verificationUri: string;
			intervalSeconds?: number;
			expiresInSeconds?: number;
	  }
	| { type: "progress"; message: string };

export interface LoginInteraction {
	signal: AbortSignal;
	prompt(prompt: LoginPrompt & { signal?: AbortSignal }): Promise<string>;
	notify(event: LoginEvent): void;
}

/**
 * Runtime shape of SettingsManager across PI 1.4+ and PI 1.6.1+.
 * PI 1.6.1 replaced `getShowCacheMissNotices()` / `setShowCacheMissNotices()`
 * with `getNotices()` (`{ cacheMisses, ... }`) / `setNotice("cacheMisses", shown)`.
 */
interface CompatNoticesSettingsManager {
	getNotices?: () => { cacheMisses?: boolean } | undefined;
	setNotice?: (key: "cacheMisses", shown: boolean) => void;
	getShowCacheMissNotices?: () => boolean;
	setShowCacheMissNotices?: (shown: boolean) => void;
}

function readCacheMissNoticesSetting(settingsManager: SettingsManager): boolean {
	const compat = settingsManager as unknown as CompatNoticesSettingsManager;
	if (typeof compat.getNotices === "function") {
		return Boolean(compat.getNotices()?.cacheMisses);
	}
	if (typeof compat.getShowCacheMissNotices === "function") {
		return Boolean(compat.getShowCacheMissNotices());
	}
	return false;
}

function writeCacheMissNoticesSetting(settingsManager: SettingsManager, value: boolean): void {
	const compat = settingsManager as unknown as CompatNoticesSettingsManager;
	if (typeof compat.setNotice === "function") {
		compat.setNotice("cacheMisses", value);
	} else if (typeof compat.setShowCacheMissNotices === "function") {
		compat.setShowCacheMissNotices(value);
	}
}

export const piAgentProviderInternals = {
	createAgentSession,
	getAgentDir,
	unlinkFile: (path: string) => fs.unlink(path),
	// Tests stub filesystem access through this seam; ESM namespaces are frozen.
	existsFile: (path: string) => existsSync(path),
	readFile: (path: string) => fs.readFile(path, "utf-8"),
	renameFile: (from: string, to: string) => fs.rename(from, to),
	mkdir: (dir: string, options?: { recursive?: boolean }) => fs.mkdir(dir, options),
	writeFile: (path: string, data: string, options?: { flag?: string; mode?: number } | string) =>
		fs.writeFile(path, data, options as any),
	listSessions: (cwd: string, sessionDir?: string) => SessionManager.list(cwd, sessionDir),
	// Construct the canonical model/auth runtime from SDK 0.80.x. Replaces the
	// previous AuthStorage.create() + ModelRegistry.create(authStorage) split,
	// which was removed when AuthStorage was un-exported from the package entry.
	createModelRuntime: () => ModelRuntime.create(),
	createModelRegistry: (runtime: ModelRuntime) => new ModelRegistry(runtime),
	createSettingsManager: (cwd: string) => SettingsManager.create(cwd),
	createSessionManager: (cwd: string) => SessionManager.create(cwd),
};

export function validateThinkingLevel(value: unknown): ThinkingLevel {
	if (typeof value === "string" && THINKING_LEVELS.includes(value as any)) {
		return value as ThinkingLevel;
	}
	return "medium";
}

interface SessionSettings {
	extraExtensions: string[];
	extraSkills: string[];
	extraPromptTemplates: string[];
	disableExtensions: boolean;
	disableSkills: boolean;
	disablePromptTemplates: boolean;
	disableContextFiles: boolean;
	lightMode: boolean;
	systemPrompt: string | null;
	appendSystemPrompts: string[];
	toolPreset: string;
	customTools: string[];
}

function readSessionSettings(): SessionSettings {
	const config = vscode.workspace.getConfiguration("pi-agent");
	return {
		extraExtensions: config.get<string[]>("extraExtensions", []),
		extraSkills: config.get<string[]>("extraSkills", []),
		extraPromptTemplates: config.get<string[]>("extraPromptTemplates", []),
		disableExtensions: config.get<boolean>("disableExtensionDiscovery", false),
		disableSkills: config.get<boolean>("disableSkillDiscovery", false),
		disablePromptTemplates: config.get<boolean>("disablePromptTemplateDiscovery", false),
		disableContextFiles: config.get<boolean>("disableContextFiles", false),
		lightMode: config.get<boolean>("lightMode", false),
		systemPrompt: config.get<string | null>("systemPrompt", null),
		appendSystemPrompts: config.get<string[]>("appendSystemPrompts", []),
		toolPreset: config.get<string>("toolPreset", "default"),
		customTools: config.get<string[]>("customTools", []),
	};
}

function resolveToolOptions(settings: SessionSettings): {
	tools?: string[];
	noTools?: "all" | "builtin";
} {
	switch (settings.toolPreset) {
		case "none":
			return { noTools: "all" };
		case "review":
			return { tools: ["read", "grep", "find", "ls"] };
		case "custom":
			return settings.customTools.length > 0 ? { tools: settings.customTools } : {};
		case "default":
			// Default: no restrictions, use built-in tools — unless light mode
			// restricts to the core tools (matches `--tools read,bash,edit,write`).
			return settings.lightMode ? { tools: ["read", "bash", "edit", "write"] } : {};
		default:
			return {};
	}
}

function optionalPaths(paths: string[]): string[] | undefined {
	return paths.length > 0 ? paths : undefined;
}

function builtinExtensionFactories(settings: SessionSettings): ExtensionFactory[] {
	if (settings.lightMode || settings.disableExtensions) return [];
	// PI 1.4 ships MCP, codemode and tool_search as built-in extension
	// factories; the SDK does not register them for SDK consumers. Loading them
	// here is what makes `defaultTools: ["+codemode"]`, tool_search and mcp.json
	// servers work in PiLot the way they do in the CLI. Their tools stay inactive
	// until selected (or, for MCP, until a codemode/deferred server connects).
	return [createCodemodeExtension(), createToolSearchExtension(), createMcpExtension()];
}

function resourceLoaderOptions(
	cwd: string,
	settings: SessionSettings,
	settingsManager?: SettingsManager,
) {
	return {
		cwd,
		agentDir: piAgentProviderInternals.getAgentDir(),
		settingsManager,
		additionalExtensionPaths: optionalPaths(settings.extraExtensions),
		additionalSkillPaths: optionalPaths(settings.extraSkills),
		additionalPromptTemplatePaths: optionalPaths(settings.extraPromptTemplates),
		extensionFactories: builtinExtensionFactories(settings),
		noExtensions: settings.disableExtensions || settings.lightMode,
		noSkills: settings.disableSkills || settings.lightMode,
		noPromptTemplates: settings.disablePromptTemplates || settings.lightMode,
		noContextFiles: settings.disableContextFiles || settings.lightMode,
		noThemes: settings.lightMode,
		systemPrompt: settings.systemPrompt || undefined,
		appendSystemPrompt: optionalPaths(settings.appendSystemPrompts),
	};
}

// PiAgentConfig is imported from ./webview/types/index.js so host and webview
// share one definition (the duplicated host-side copy drifted from the
// webview's). Re-exported for existing consumers.
export type { PiAgentConfig };

// RegistryModel type moved to model-registry-handler.ts

export class PiAgentProvider implements vscode.WebviewViewProvider, vscode.Disposable {
	private _webview?: vscode.Webview;
	private view?: vscode.WebviewView;
	/** Editor-panel chat webviews (piChatEditor). Retained so commands can
	 *  reach the active editor chat the same way notifyWebview reaches the
	 *  sidebar — VS Code keybindings (e.g. Ctrl+F) fire per focused webview. */
	private editorChatPanels = new Set<vscode.WebviewPanel>();
	private session?: AgentSession;
	// Cached update info for re-sending to webview on visibility change
	private lastPiVersion: string | null = null;
	private lastPackageCount = 0;
	private config: PiAgentConfig;
	private messageHandler: MessageHandler;
	private isInitialized = false;
	private modelRuntime?: ModelRuntime;
	private modelRegistry?: ModelRegistry;
	private sessionManager?: SessionManager;
	private settingsManager?: SettingsManager;
	private binaryService!: BinaryService;
	private footerManager!: FooterManager;
	private extensionUIContext!: ExtensionUIContext;
	private modelRegistryHandler!: ModelRegistryHandler;
	private packageManager!: PackageManager;
	private mcpManager!: McpManager;
	private sessionListManager!: SessionListManager;
	private modelRefreshTimer?: ReturnType<typeof setInterval>;
	private configFileWatcher?: FSWatcher;
	private configFileWatcherTimer?: ReturnType<typeof setTimeout>;
	private configRefreshPromise?: Promise<void>;
	private configRefreshResolve?: () => void;
	private availableModels: ModelItem[] = [];
	private favoriteModels: string[] = [];
	private currentModelId: string | null = null;
	// In-flight OAuth logins (one per provider) and their unanswered webview
	// prompts, keyed by prompt id.
	private activeLogins = new Map<string, AbortController>();
	private pendingLoginPrompts = new Map<
		string,
		{ provider: string; resolve: (value: string) => void; reject: (error: Error) => void }
	>();
	private loginPromptSeq = 0;
	private _onDidChangeTreeData = new vscode.EventEmitter<void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	/** Extension activity statuses forwarded from packages via ctx.ui.setStatus(). Cleared only when the extension explicitly clears them. */
	private extensionStatuses = new Map<string, string>();

	get hasSession(): boolean {
		return this.session !== undefined;
	}

	getSession(): { sessionName: string | undefined } | undefined {
		return this.session;
	}

	private voiceManager: VoiceManager;
	private sessionResources: SessionResources;
	private logChannel: vscode.OutputChannel;

	constructor(
		private context: vscode.ExtensionContext,
		config: PiAgentConfig,
	) {
		this.config = config;
		this.logChannel = vscode.window.createOutputChannel("PiLot Studio");
		this.binaryService = new BinaryService({
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
		});
		this.messageHandler = new MessageHandler(this);
		this.footerManager = new FooterManager(this.binaryService, (msg) =>
			this.notifyWebview(msg),
		);
		this.extensionUIContext = new ExtensionUIContext({
			getSession: () => this.session,
			extensionStatuses: this.extensionStatuses,
			notifyWebview: (msg) => this.notifyWebview(msg),
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
		});
		this.modelRegistryHandler = new ModelRegistryHandler({
			getModelRegistry: () => this.modelRegistry,
			getModelRuntime: () => this.modelRuntime,
			getSettingsManager: () => this.settingsManager,
			binaryService: this.binaryService,
			availableModels: this.availableModels,
			favoriteModels: this.favoriteModels,
			currentModelId: this.currentModelId,
			globalState: this.context.globalState,
			notifyWebview: (msg) => this.notifyWebview(msg),
			logError: this.logError.bind(this),
			logDebug: this.logDebug.bind(this),
		});
		this.packageManager = new PackageManager({
			getResourceLoader: () => this.session?.resourceLoader,
			getConfiguredPackages: () => this.sessionResources.getConfiguredPackages(),
			binaryService: this.binaryService,
			notifyWebview: (msg) => this.notifyWebview(msg),
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
		});
		this.mcpManager = new McpManager({
			agentDir: piAgentProviderInternals.getAgentDir(),
			getCwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(),
			isProjectTrusted: () => this.isProjectTrustedForResources(),
			binaryService: this.binaryService,
			notifyWebview: (msg) => this.notifyWebview(msg),
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
		});
		this.sessionListManager = new SessionListManager({
			config: this.config,
			getSession: () => this.session,
			setSession: (session) => {
				this.session = session;
			},
			getSessionManager: () => this.sessionManager,
			setSessionManager: (manager) => {
				this.sessionManager = manager;
			},
			getModelRegistry: () => this.modelRegistry,
			getModelRuntime: () => this.modelRuntime,
			getSettingsManager: () => this.settingsManager,
			notifyWebview: (msg) => this.notifyWebview(msg),
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
			onSessionDeleted: async () => {
				await this.newSession();
			},
		});
		this.voiceManager = new VoiceManager({
			extensionUri: this.context.extensionUri,
			agentDir: piAgentProviderInternals.getAgentDir(),
			logDebug: this.logDebug.bind(this),
			logError: this.logError.bind(this),
			notifyWebview: this.notifyWebview.bind(this),
		});
		this.sessionResources = new SessionResources({
			logError: this.logError.bind(this),
			logDebug: this.logDebug.bind(this),
			settingsManager: undefined,
		});
	}

	/** Update the webview view container title/description with current version info. */
	private async updateViewTitle(): Promise<void> {
		const view = this.view;
		if (!view) return;

		const extVersion = this.context.extension.packageJSON.version || "0.0.0";
		view.title = `PiLot Studio v${extVersion}`;

		const piVer = await this.binaryService.getCliVersion();
		if (piVer) {
			view.description = `Connected to PI v${piVer}`;
		} else {
			view.description = undefined;
		}
	}

	/** Write to the PiLot Studio output channel (always shown). */
	log(msg: string): void {
		this.logChannel.appendLine(msg);
	}

	/**
	 * Debug-level log — only written when pi-agent.diagnostics.enabled is true.
	 * Pass an optional object to include details after the message.
	 */
	logDebug(msg: string, ...details: unknown[]): void {
		const diagEnabled = vscode.workspace
			.getConfiguration("pi-agent")
			.get<boolean>("diagnostics.enabled", false);
		if (!diagEnabled) return;
		this.logChannel.appendLine(msg);
		for (const d of details) {
			this.logChannel.appendLine(String(d));
		}
	}

	/** Log an error to the output channel and to console.error. */
	logError(msg: string, error?: unknown): void {
		this.logChannel.appendLine(`[ERROR] ${msg}`);
		if (error) {
			this.logChannel.appendLine(String(error));
		}
		console.error(msg, error);
	}

	async initialize() {
		if (this.isInitialized) return;

		// Resolve pi binary once at startup
		this.binaryService.resolveAtStartup();

		// Prepend resolved binary directory to PATH for SDK internals (only for absolute paths)
		const originalPath = process.env.PATH;
		this.binaryService.prependToPath();

		try {
			this.settingsManager = piAgentProviderInternals.createSettingsManager(
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(),
			);
			// Migrate before constructing the runtime: it reads auth.json/models.json
			// at creation time, so a renamed provider must already be on disk.
			await this.migrateAzureProviderState();
			this.modelRuntime = await piAgentProviderInternals.createModelRuntime();
			this.modelRegistry = piAgentProviderInternals.createModelRegistry(this.modelRuntime);
			this.sessionManager = piAgentProviderInternals.createSessionManager(
				vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(),
			);

			// Refresh the registry first so the model list is complete. Without
			// this the handler's `deps.availableModels` stayed empty at startup,
			// which made `toggleFavorite`'s guard silently reject new favorites
			// and `syncFromCliModels` a no-op — favorites then appeared to be
			// forgotten after reopening the app.
			await this.modelRegistryHandler.refreshAvailableModels();
			this.availableModels = this.modelRegistryHandler.getAvailableModels();

			const savedFavorites = this.context.globalState.get<string[]>("favoriteModels", []);
			// Keep every saved favorite verbatim. Previously favorites were
			// filtered against the (possibly still-incomplete) registry at
			// startup, dropping valid favorites and losing them on next open.
			// The handler validates against the registry when a favorite is
			// toggled, so we no longer need to prune here.
			this.favoriteModels = [...savedFavorites];
			this.modelRegistryHandler.setFavorites(this.favoriteModels);

			// Merge with PI CLI scoped models (bidirectional sync)
			this.modelRegistryHandler.syncFromCliModels().catch(() => {});

			// Restore persisted model — settings.json first, then globalState
			const settingsDefaultModel = this.settingsManager?.getDefaultModel();
			if (settingsDefaultModel) {
				const provider = this.settingsManager?.getDefaultProvider() || "";
				this.currentModelId = provider + "/" + settingsDefaultModel;
			} else {
				this.currentModelId = this.context.globalState.get<string | null>(
					"currentModelId",
					null,
				);
			}

			// Keep the handler's view of the current model in sync with the host.
			this.modelRegistryHandler.setCurrentModelId(this.currentModelId);

			this.isInitialized = true;

			// Update SessionResources with the now-initialized settingsManager
			if (this.settingsManager) {
				this.sessionResources.setSettingsManager(this.settingsManager);
			}

			// Check native addon ABI compatibility (non-blocking, logs only)
			// Dispose any prior timer/watcher so repeated initialize() calls don't leak.
			if (this.modelRefreshTimer) {
				clearInterval(this.modelRefreshTimer);
				this.modelRefreshTimer = undefined;
			}
			if (this.configFileWatcher) {
				this.configFileWatcher.close();
				this.configFileWatcher = undefined;
			}
			if (this.configFileWatcherTimer) {
				clearTimeout(this.configFileWatcherTimer);
				this.configFileWatcherTimer = undefined;
			}

			// Set up directory watcher covering auth.json + models.json so external
			// edits (the "Open auth.json" workflow, package managers updating keys,
			// external CLIs) propagate without waiting for the 5-min timer.
			// A directory-level watcher is required because most editors save with
			// atomic rename — file-level fs.watch misses those events.
			this.setupConfigFileWatcher();

			// Periodic model refresh (every 5 min) to pick up new/changed built-in models
			// from PI SDK or providers added by packages/extensions
			this.modelRefreshTimer = setInterval(
				() => this.refreshModels().catch(() => {}),
				5 * 60 * 1000,
			);

			// Async: the rebuild can take minutes — never block activation on it.
			void this.checkNativeAddons().catch(() => {});
		} catch (error) {
			// Restore PATH on failure
			if (originalPath !== undefined && this.binaryService.isBinaryAvailable()) {
				process.env.PATH = originalPath;
			}
			this.logError("Failed to initialize PiLot Studio:", error);
			vscode.window.showErrorMessage(`Failed to initialize PiLot Studio: ${error}`);
		}
	}

	// Model methods delegated to modelRegistryHandler

	async toggleFavorite(modelId: string, isFavorite: boolean): Promise<string[]> {
		return this.modelRegistryHandler.toggleFavorite(modelId, isFavorite);
	}

	updateConfig(config: PiAgentConfig) {
		this.config = config;
	}

	/** Reload session resources (extensions, skills, prompts) when discovery settings change. */
	async reloadSessionResources(): Promise<void> {
		if (!this.session) return;

		try {
			// Call reload on the session's resource loader to pick up setting changes
			const rl = this.session.resourceLoader;
			if (rl && typeof rl.reload === "function") {
				await rl.reload();
				this.logDebug("[PI] Resource loader reloaded");
			}
			// Refresh the webview with updated resources
			await this.sendSessionResources();
		} catch (e) {
			this.logError("[PI] Failed to reload session resources:", e);
		}
	}

	get webview(): vscode.Webview | undefined {
		return this._webview;
	}

	resolveWebviewView(view: vscode.WebviewView) {
		this.logDebug("[PiLot Studio] resolveWebviewView called");
		this.view = view;
		this._webview = view.webview;
		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [
				vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview"),
				vscode.Uri.joinPath(this.context.extensionUri, "media"),
			],
		};

		this.initialize()
			.then(async () => {
				this.logDebug("[PiLot Studio] Initialization complete, loading webview content");
				view.webview.html = await this.getWebviewContent(view.webview);
				if (!this.session) {
					this.logDebug("[PiLot Studio] Creating new session");
					await this.newSession();
				}
				this.updateViewTitle().catch((e) =>
					this.logError("[PiLot Studio] Failed to update view title:", e),
				);
			})
			.catch((error) => {
				this.logError("[PiLot Studio] Initialization error:", error);
			});

		view.webview.onDidReceiveMessage(this.messageHandler.handle.bind(this.messageHandler));

		view.onDidChangeVisibility(() => {
			if (!view.visible) return;
			if (this.session) {
				this.notifyWebview({
					type: "session-updated",
					data: { sessionId: this.session.sessionId },
				});
				const level = this.getThinkingLevel();
				this.notifyWebview({ type: "thinking-level-changed", data: { level } });
				this.refreshInstalledPackagesInWebview();
			}
			this.sendUpdatesToWebview(this.lastPiVersion, this.lastPackageCount);
		});
	}

	/**
	 * Check native addon (better-sqlite3) ABI compatibility.
	 * Auto-rebuilds if mismatched. Logs result.
	 */
	private async checkNativeAddons(): Promise<void> {
		try {
			// No network prebuilds on the startup path: a repair that downloads
			// and unpacks a native binary requires an explicit user action.
			const result = await ensureBetterSqlite3Compatible({ allowNetworkPrebuilds: false });
			if (result.ok) {
				if (result.rebuilt) {
					this.log(
						"[PI] Native addon ABI mismatch detected — auto-rebuilt better-sqlite3 successfully",
					);
				} else {
					this.logDebug("[PI] Native addon ABI check: OK");
				}
			} else {
				const status = checkBetterSqlite3();
				const abiInfo = describeABIStatus(status.runtimeABI, status.moduleABI);
				const runtime = status.electronVersion ? `Electron ${status.electronVersion} ` : "";
				this.log(
					`[PI] Native addon ABI mismatch: ${runtime}${abiInfo}. Auto-rebuild failed: ${result.output}`,
				);
				this.log(
					"[PI] Code intelligence won't work until better-sqlite3 is rebuilt. Run 'PiLot: Rebuild Native Addons' command.",
				);
				// Log all mismatched copies
				for (const copy of status.copies) {
					if (!copy.compatible) {
						this.log(`[PI]   Mismatched copy: ${copy.dir} (ABI ${copy.moduleABI})`);
					}
				}
			}
		} catch (error) {
			// Don't let this block anything
			this.logDebug(
				"[PI] Native addon check failed:",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	/** Watch models.json for changes and auto-refresh models/providers. */
	private setupConfigFileWatcher(): void {
		try {
			const agentDir = piAgentProviderInternals.getAgentDir();
			if (!existsSync(agentDir)) {
				this.logDebug("[PI] Agent dir not found, skipping config file watcher setup");
				return;
			}
			this.configFileWatcher = watch(
				agentDir,
				{ persistent: false },
				(_eventType: string, filename: string | null) => {
					if (!filename) return;
					if (filename !== "models.json" && filename !== "auth.json") {
						return;
					}
					this.handleExternalConfigChange(filename).catch((e) =>
						this.logError(`[PI] Failed to refresh models after ${filename} change:`, e),
					);
				},
			);
			this.logDebug("[PI] Config file watcher set up on agent dir");
		} catch (e) {
			this.logDebug("[PI] Failed to set up config file watcher:", e);
		}
	}

	/**
	 * Handle a `models.json` or `auth.json` change detected by the directory
	 * watcher. Coalesces rapid bursts (atomic-rename saves fire 2+ events)
	 * with a short debounce, ensures the in-memory `ModelRuntime` matches
	 * disk before refreshing the model registry, then propagates the new list
	 * to the webview via `refreshModels()`.
	 */
	private handleExternalConfigChange(filename: string): Promise<void> {
		// Coalesce rapid bursts: every caller inside the debounce window shares
		// the same promise, so all of them resolve after the single refresh.
		if (!this.configRefreshPromise) {
			this.configRefreshPromise = new Promise<void>((resolve) => {
				this.configRefreshResolve = resolve;
			});
		}
		if (this.configFileWatcherTimer) {
			clearTimeout(this.configFileWatcherTimer);
		}
		this.configFileWatcherTimer = setTimeout(async () => {
			this.configFileWatcherTimer = undefined;
			const resolve = this.configRefreshResolve;
			this.configRefreshPromise = undefined;
			this.configRefreshResolve = undefined;
			this.logDebug(`[PI] ${filename} changed on disk, reloading and refreshing models`);
			try {
				// ModelRuntime keeps models and credentials fresh in memory;
				// refresh() is the SDK 0.80+ equivalent of the legacy
				// AuthStorage.reload() + ModelRegistry.refresh() pair.
				if (filename === "auth.json" && this.modelRuntime) {
					await this.modelRuntime.refresh();
				}
				await this.refreshModels(false);
			} finally {
				// Resolve in finally: a rejected refresh would otherwise leave the
				// shared promise pending forever, hanging every future caller.
				resolve?.();
			}
		}, 300);
		return this.configRefreshPromise;
	}

	/** Manually trigger better-sqlite3 rebuild. Called from command palette. */
	async rebuildNativeAddons(): Promise<void> {
		try {
			await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: "Rebuilding native addons (better-sqlite3)...",
					cancellable: false,
				},
				async () => {
					// Explicit user command: network prebuild downloads are allowed here.
					const result = await ensureBetterSqlite3Compatible({
						allowNetworkPrebuilds: true,
					});
					if (result.ok) {
						vscode.window.showInformationMessage(
							result.rebuilt
								? "Native addon rebuilt successfully. Code intelligence should work now."
								: "Native addon already compatible.",
						);
					} else {
						vscode.window.showErrorMessage(
							`Native addon rebuild failed: ${result.output}`,
						);
					}
				},
			);
		} catch (error) {
			this.logError("[PI] Manual native addon rebuild failed:", error);
			vscode.window.showErrorMessage(
				`Native addon rebuild failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	private async refreshInstalledPackagesInWebview() {
		if (!this.view) return;

		const packages = await this.packageManager.listPackages();
		// Wrapped in `{ installed: [...] }` to match PiPackagesPanel: the webview's
		// parseHostMessage normalizes non-object payloads to {}, so a bare array
		// would silently render as "No packages installed".
		this.notifyWebview({ type: "installed", data: { installed: packages } });
	}

	private async getWebviewContent(webview: vscode.Webview): Promise<string> {
		this.logDebug("[PiLot Studio] Getting webview content");
		// Read the Vite-built index.html directly — it has the correct hashed asset names
		const builtHtmlUri = vscode.Uri.joinPath(
			this.context.extensionUri,
			"dist",
			"webview",
			"index.html",
		);
		this.logDebug("[PiLot Studio] Reading HTML from:", builtHtmlUri.fsPath);
		const builtHtmlBytes = await vscode.workspace.fs.readFile(builtHtmlUri);
		const builtHtml = builtHtmlBytes.toString();
		this.logDebug("[PiLot Studio] HTML content loaded, length:", builtHtml.length);

		// Replace relative asset paths (e.g. ./assets/index-xxx.js) with webview URIs
		// NOTE: Vite's base: './' produces paths like src="./assets/index-xxx.js"
		const webviewRoot = vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview");
		let html = builtHtml.replace(
			/(src|href)="(?:\.\/)?(assets\/[^"\s]+)"/g,
			(_, attr, assetPath) => {
				const uri = webview.asWebviewUri(vscode.Uri.joinPath(webviewRoot, assetPath));
				return `${attr}="${uri}"`;
			},
		);

		// Strip `crossorigin` attributes — Vite adds them for production builds but VS Code
		// webview resource URIs don't return CORS headers, causing scripts/styles to silently fail.
		html = html.replace(/crossorigin/gi, "");

		// Make the CSP from src/webview/index.html authoritative instead of stripping it:
		// VS Code's auto-injected default policy permits `img-src ... https:` (rendered
		// message content could pull tracking pixels from arbitrary hosts) and has no
		// connect-src allowance, so the npm registry fetch in PiPackagesPanel would be
		// blocked. Here 'self' is substituted with the webview resource origin and the
		// script nonce covers the single inline media-globals <script> injected below.
		const nonce = crypto.randomBytes(16).toString("hex");
		html = html.replace(
			/(<meta[^>]*http-equiv="Content-Security-Policy"[^>]*content=")([^"]*)("[^>]*>)/i,
			(_, prefix: string, policy: string, suffix: string) =>
				prefix + policy.replaceAll("'self'", `'self' ${webview.cspSource}`) + suffix,
		);
		// CSP ignores duplicate directives, so the nonce is added to the existing
		// script-src directive rather than appended as a second one.
		html = html.replace(
			/http-equiv="Content-Security-Policy"([^>]*)content="([^"]*)"/i,
			(_, attrs: string, policy: string) =>
				`http-equiv="Content-Security-Policy"${attrs}content="${policy.replace(
					/script-src([^;]*);/,
					`script-src$1 'nonce-${nonce}';`,
				)}"`,
		);

		// Compute webview URIs for media assets and inject them as globals
		const mediaIconUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.context.extensionUri, "media", "icon.png"),
		);
		const mediaKofiUri = webview.asWebviewUri(
			vscode.Uri.joinPath(this.context.extensionUri, "media", "kofi.png"),
		);
		const mediaScript = `<script nonce="${nonce}">
window.__MEDIA_ICON__ = "${mediaIconUri}";
window.__MEDIA_KOFI__ = "${mediaKofiUri}";
</script>`;
		html = html.replace("</head>", `${mediaScript}</head>`);

		return html;
	}

	async createSession() {
		if (!this.isInitialized) {
			await this.initialize();
		}

		const sessionManager = this.sessionManager;
		const modelRuntime = this.modelRuntime;
		const modelRegistry = this.modelRegistry;

		if (!sessionManager || !modelRuntime || !modelRegistry) {
			throw new Error(
				"PiLot Studio dependencies not initialized. Check your API key configuration.",
			);
		}

		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();

		// Build createAgentSession options from VS Code settings to match PI CLI behavior
		const sessionOpts = await this.buildSessionOptions(cwd);

		const { session, modelFallbackMessage } = await piAgentProviderInternals.createAgentSession(
			{
				...sessionOpts,
				sessionManager,
				modelRuntime,
			},
		);
		this.noteModelFallback(modelFallbackMessage);

		this.session = session;
		this.session.subscribe(this.handleSessionEvent.bind(this));

		// Bind extension UI context so package setStatus() calls reach the webview.
		// This also emits session_start to initialize extensions (LSP, indexing, etc.)
		await this.extensionUIContext.bindExtensionUI();
		this.startFooterForSession(this.session);

		return this.session;
	}

	// Auto-naming methods delegated to sessionListManager

	async deleteSessions(sessionIds: string[]) {
		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		try {
			const allSessions = await piAgentProviderInternals.listSessions(
				cwd,
				this.config.sessionDir,
			);
			const failedSessionIds: string[] = [];
			for (const sessionId of sessionIds) {
				const targetSessionInfo = allSessions.find((s) => s.id === sessionId);
				if (!targetSessionInfo) continue;
				try {
					await piAgentProviderInternals.unlinkFile(targetSessionInfo.path);
				} catch (error) {
					this.logError(`[PI] Failed to delete session ${sessionId}:`, error);
					failedSessionIds.push(sessionId);
				}
			}

			if (failedSessionIds.length > 0) {
				await this.sessionListManager.refreshSessionList(true);
				throw new Error(`Failed to delete sessions: ${failedSessionIds.join(", ")}`);
			}

			if (this.session && sessionIds.includes(this.session.sessionId)) {
				// Emit session_shutdown so extensions (pi-lean-ctx MCP bridge, etc.)
				// can kill their child processes before the runner is invalidated.
				await this.session.extensionRunner
					.emit({
						type: "session_shutdown",
						reason: "new",
					})
					.catch((e) => {
						this.logDebug("[PI] session_shutdown emit failed (non-fatal):", e);
					});
				this.session.dispose();
				this.session = undefined;
				await this.newSession();
			}

			await this.sessionListManager.refreshSessionList(true);
		} catch (error) {
			this.logError("[PI] Failed to delete sessions:", error);
			vscode.window.showErrorMessage(`Failed to delete sessions: ${String(error)}`);
			throw error;
		}
	}

	private getDisabledResourceKeys(): { disabledSkills: string[]; disabledPackages: string[] } {
		const config = vscode.workspace.getConfiguration("pi-agent");
		const disabledSkills = config.get<unknown>("disabledSkills", []);
		const disabledPackages = config.get<unknown>("disabledPackages", []);
		return {
			disabledSkills: Array.isArray(disabledSkills)
				? disabledSkills.filter((key): key is string => typeof key === "string")
				: [],
			disabledPackages: Array.isArray(disabledPackages)
				? disabledPackages.filter((key): key is string => typeof key === "string")
				: [],
		};
	}

	private skillToggleKey(skill: any): string {
		const source = skill.sourceInfo?.source || "";
		const path = skill.filePath || skill.path || "";
		return path || `${source}::${skill.name || ""}`;
	}

	private isDisabledPackage(sourceInfo: any, disabledPackages: Set<string>): boolean {
		const source = sourceInfo?.source;
		if (source && disabledPackages.has(source)) return true;
		const scope = sourceInfo?.scope;
		return scope ? disabledPackages.has(`local:${scope}`) : false;
	}

	private filterPackageResources(resources: any[], disabledPackages: Set<string>): any[] {
		return resources.filter(
			(resource: any) => !this.isDisabledPackage(resource.sourceInfo, disabledPackages),
		);
	}

	/**
	 * Keep the SDK's loader behavior intact while filtering resource collections
	 * before the session consumes them. This makes package/skill toggles apply
	 * to extensions and prompts as well as to the lists shown in the UI.
	 */
	private applyResourceToggles(resourceLoader: ResourceLoader): ResourceLoader {
		const { disabledSkills, disabledPackages } = this.getDisabledResourceKeys();
		const disabledSkillSet = new Set(disabledSkills);
		const disabledPackageSet = new Set(disabledPackages);
		const loader = resourceLoader as ResourceLoader & Record<string, any>;
		return new Proxy(loader, {
			get: (target, property, receiver) => {
				if (property === "getAllSkills") {
					return () => target.getSkills().skills || [];
				}
				if (property === "getSkills") {
					return () => {
						const result = target.getSkills();
						return {
							...result,
							skills: (result.skills || []).filter(
								(skill: any) =>
									!disabledSkillSet.has(this.skillToggleKey(skill)) &&
									!this.isDisabledPackage(skill.sourceInfo, disabledPackageSet),
							),
						};
					};
				}
				if (
					property === "getExtensions" ||
					property === "getPrompts" ||
					property === "getThemes"
				) {
					return () => {
						const result = target[property]();
						const key =
							property === "getExtensions"
								? "extensions"
								: property === "getPrompts"
									? "prompts"
									: "themes";
						return {
							...result,
							[key]: this.filterPackageResources(
								(result as any)?.[key] || [],
								disabledPackageSet,
							),
						};
					};
				}
				const value = Reflect.get(target, property, receiver);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	}

	/** Build session options from VS Code configuration to match PI CLI behavior. */
	private async buildSessionOptions(cwd: string): Promise<{
		cwd: string;
		agentDir: string;
		resourceLoader: ResourceLoader;
		settingsManager?: SettingsManager;
		tools?: string[];
		noTools?: "all" | "builtin";
	}> {
		const settings = readSessionSettings();
		const { tools, noTools } = resolveToolOptions(settings);
		const resourceLoader = new DefaultResourceLoader(
			resourceLoaderOptions(cwd, settings, this.settingsManager),
		);

		// Resolve project trust before resources load: reload() runs a pre-trust
		// pass, asks this callback, then reloads settings for the decision. The
		// decision is shared with the PI CLI through ~/.pi/agent/trust.json.
		const projectTrust = new ProjectTrustManager({
			store: new ProjectTrustStore(piAgentProviderInternals.getAgentDir()),
			getDefaultProjectTrust: () => this.settingsManager?.getDefaultProjectTrust() ?? "ask",
			prompt: (workspaceCwd, options) => this.promptForProjectTrust(workspaceCwd, options),
			logError: (message, error) => this.logError(message, error),
		});

		// Load skills, extensions, prompts, and context files from settings
		await resourceLoader.reload({
			resolveProjectTrust: () => projectTrust.resolve(cwd),
		});
		const filteredResourceLoader = this.applyResourceToggles(resourceLoader);
		this.logResourceDiagnostics(resourceLoader);

		return {
			cwd,
			agentDir: piAgentProviderInternals.getAgentDir(),
			resourceLoader: filteredResourceLoader,
			// Share the trust-adjusted settings manager with the session so
			// `ctx.isProjectTrusted()` agrees with what the loader loaded.
			...(this.settingsManager ? { settingsManager: this.settingsManager } : {}),
			tools,
			noTools,
		};
	}

	/** DIAGNOSTIC: log what the resource loader discovered after reload. */
	private logResourceDiagnostics(resourceLoader: DefaultResourceLoader): void {
		const extResult = resourceLoader.getExtensions();
		this.logDebug(
			`[PiLot DIAGNOSTIC] After resourceLoader.reload(): ${extResult.extensions.length} extensions loaded`,
		);
		if (extResult.extensions.length > 0) {
			this.logDebug(
				"[PiLot DIAGNOSTIC] First 3 extensions:",
				extResult.extensions.slice(0, 3).map((e: any) => e.path),
			);
		}
		if (extResult.errors.length > 0) {
			this.logDebug("[PiLot DIAGNOSTIC] Extension loading errors:");
			extResult.errors.forEach((err: any, i: number) => {
				this.logDebug(`  [${i}] ${err.path}: ${err.error}`);
			});
		}
	}

	/** Ask the user whether a workspace may load project-local PI resources. */
	private async promptForProjectTrust(
		cwd: string,
		options: readonly string[],
	): Promise<string | undefined> {
		return vscode.window.showInformationMessage(
			"PiLot Studio: trust this workspace?",
			{
				modal: true,
				detail: `${cwd}\n\nTrusting allows project .pi settings, MCP servers, packages, and extensions to load.`,
			},
			...options,
		);
	}

	/**
	 * PI 1.4 renamed the Azure provider id. Move provider-keyed state (credentials,
	 * default provider/model, scoped models, PiLot favorites/current model) so an
	 * existing setup keeps working after the upgrade. Idempotent; failures are
	 * logged and never block startup.
	 */
	private async migrateAzureProviderState(): Promise<void> {
		try {
			if (piAgentProviderInternals.existsFile(this.getAuthJsonPath())) {
				const config = await this.readAuthJsonConfig();
				const migrated = migrateAzureAuthConfig(config);
				if (migrated.changed) {
					await this.writeAuthJsonConfig(migrated.config);
					this.logDebug(
						`[PI] Migrated ${LEGACY_AZURE_PROVIDER_ID} credentials to ${AZURE_PROVIDER_ID}`,
					);
				}
			}
		} catch (error) {
			this.logError("[PI] Failed to migrate Azure credentials in auth.json", error);
		}

		try {
			if (this.settingsManager) {
				let changed = false;
				const model = this.settingsManager.getDefaultModel();
				if (
					this.settingsManager.getDefaultProvider() === LEGACY_AZURE_PROVIDER_ID &&
					model
				) {
					this.settingsManager.setDefaultModelAndProvider(AZURE_PROVIDER_ID, model);
					changed = true;
				}
				const enabled = this.settingsManager.getEnabledModels();
				if (enabled) {
					const migrated = migrateAzureModelIds(enabled);
					if (migrated.changed) {
						this.settingsManager.setEnabledModels(migrated.values);
						changed = true;
					}
				}
				if (changed) {
					await this.settingsManager.flush();
					this.logDebug("[PI] Migrated Azure provider settings");
				}
			}
		} catch (error) {
			this.logError("[PI] Failed to migrate Azure provider settings", error);
		}

		try {
			const savedFavorites = this.context.globalState.get<string[]>("favoriteModels", []);
			const migratedFavorites = migrateAzureModelIds(savedFavorites);
			if (migratedFavorites.changed) {
				await this.context.globalState.update("favoriteModels", migratedFavorites.values);
			}
			const currentModelId = this.context.globalState.get<string | null>(
				"currentModelId",
				null,
			);
			if (currentModelId) {
				const migratedId = migrateAzureModelId(currentModelId);
				if (migratedId !== currentModelId) {
					await this.context.globalState.update("currentModelId", migratedId);
				}
			}
		} catch (error) {
			this.logError("[PI] Failed to migrate Azure favorites/current model", error);
		}
	}

	async newSession() {
		this.sessionListManager.autoNamingTriggered = false;
		this.sessionListManager.pendingUserText = undefined;
		await this.tearDownCurrentSession();
		// Create a new session file on disk — resets the SessionManager state
		// so createAgentSession starts fresh instead of continuing.
		if (this.sessionManager) {
			this.sessionManager.newSession();
		}
		await this.createSession();
		this.sessionListManager.invalidateSessionListCache(); // New session created, invalidate cache
		this._onDidChangeTreeData.fire();
		this.notifyWebview({
			type: "session-updated",
			data: { sessionId: this.session?.sessionId },
		});
		// Push initial context usage
		const usage = this.getContextUsage();
		this.notifyWebview({
			type: "context-usage",
			data: usage ?? { tokens: null, contextWindow: 0, percent: null },
		});
		// Push initial token stats
		this.sendSessionStats();
		// Send loaded resources: contexts, skills, extensions, and packages
		await this.sendSessionResources();
	}

	private async tearDownCurrentSession(
		reason: "reload" | "new" | "quit" | "resume" | "fork" = "new",
	): Promise<void> {
		this.extensionUIContext.stopStatusPoller();
		this.footerManager.stop();
		this.extensionStatuses.clear();
		this.notifyWebview({ type: "extension-statuses-clear" });
		if (this.session) {
			// Detach before tearing down: teardown is single-shot, so a
			// concurrent restart (restart → createSession also tears down)
			// sees no session instead of re-disposing the same one across
			// the emit() await.
			const session = this.session;
			this.session = undefined as any;
			await session.extensionRunner.emit({ type: "session_shutdown", reason }).catch((e) => {
				this.logDebug("[PI] session_shutdown emit failed (non-fatal):", e);
			});
			session.dispose();
		}
	}

	async sendSessionResources() {
		if (!this.session) return;
		try {
			const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
			const agentDir = piAgentProviderInternals.getAgentDir();

			// Use the session resource loader so the webview matches the TUI exactly.
			let contextFiles: Array<{ path: string }> = [];
			let skills: Skill[] = [];
			let extensions: Extension[] = [];
			let prompts: PromptTemplate[] = [];
			try {
				const rl = this.session.resourceLoader;
				this.logDebug(
					"[PiLot DIAGNOSTIC] sendSessionResources - resourceLoader exists:",
					!!rl,
				);
				if (rl) {
					const agentsFilesResult = rl.getAgentsFiles?.();
					contextFiles = agentsFilesResult?.agentsFiles || [];
					const sr = rl.getSkills();
					skills = sr.skills || [];
					const er = rl.getExtensions();
					this.logDebug(
						"[PiLot DIAGNOSTIC] sendSessionResources - extensions array length:",
						er.extensions?.length,
					);
					this.logDebug(
						"[PiLot DIAGNOSTIC] sendSessionResources - first 3 extensions:",
						er.extensions?.slice(0, 3).map((e: any) => e.path),
					);
					extensions = er.extensions || [];
					const pr = rl.getPrompts?.();
					prompts = pr?.prompts || [];
				}
			} catch (e) {
				this.logError("[PiLot DIAGNOSTIC] sendSessionResources error:", e);
				contextFiles = [];
				skills = [];
				extensions = [];
				prompts = [];
			}

			// Light mode unloads every discovered resource: installed packages
			// stay on disk (the Packages tab still lists them) but none of their
			// skills, extensions or prompts load into the session. Report the
			// EFFECTIVE state so the chat context row doesn't show them as active.
			const lightMode = this.getLightMode();
			if (lightMode) {
				contextFiles = [];
				skills = [];
				extensions = [];
				prompts = [];
			}
			const webviewSkills = await this.getWebviewSkillList(lightMode);

			// Collect VS Code active extensions
			const vscodeExtensions = vscode.extensions.all
				.filter((ext) => ext.isActive)
				.map((ext) => ({
					id: ext.id,
					name: ext.packageJSON?.displayName || ext.packageJSON?.name || ext.id,
					version: ext.packageJSON?.version || "",
				}));

			// Collect currently installed PI packages (with timeout to prevent blocking)
			let installedPkgs: any[] = [];
			try {
				installedPkgs = await Promise.race([
					this.packageManager.listPackages(),
					new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 15_000)),
				]);
			} catch {
				this.logError("[PI] sendSessionResources listPackages failed, using empty list");
			}

			this.logDebug("[PI] sendSessionResources cwd:", cwd, "agentDir:", agentDir);
			this.logDebug(
				"[PI] contextFiles:",
				JSON.stringify(contextFiles.map((f: any) => f.path)),
			);
			this.logDebug(
				"[PI] skills:",
				skills.length,
				"extensions:",
				extensions.length,
				"vscodeExtensions:",
				vscodeExtensions.length,
				"packages:",
				installedPkgs.length,
			);

			// Log skill details with source info
			if (skills.length > 0) {
				this.logDebug(
					"[PI] Skills detail:",
					skills.map(
						(s: any) =>
							`${s.name} (source=${s.sourceInfo?.source || "?"}, scope=${s.sourceInfo?.scope || "?"}, origin=${s.sourceInfo?.origin || "?"}, path=${s.filePath || s.path})`,
					),
				);
			} else {
				this.logDebug("[PI] No skills loaded via resource loader");
			}

			this.notifyWebview({
				type: "session-resources",
				data: {
					skills: webviewSkills,
					skillCount: skills.length,
					extensions: extensions.map((e: any) => ({
						path: e.path,
						sourceInfo: e.sourceInfo ? { name: e.sourceInfo.name } : null,
					})),
					extensionCount: extensions.length,
					prompts: prompts.map((p: any) => ({
						name: p.name,
						description: p.description,
					})),
					promptCount: prompts.length,
					vscodeExtensions,
					vscodeExtensionCount: vscodeExtensions.length,
					contextFiles: contextFiles.map((f: any) => ({ path: f.path })),
					contextFileCount: contextFiles.length,
					packages: lightMode
						? []
						: installedPkgs.map((p) => ({
								source: p.source,
								path: p.path,
								local: p.local ?? false,
								types: p.types ?? [],
								skills: (p.skills ?? []).map((s: any) => ({ name: s.name })),
								extensions: (p.extensions ?? []).map((e: any) => ({
									path: e.path,
								})),
								prompts: (p.prompts ?? []).map((pr: any) => ({ name: pr.name })),
							})),
					packageCount: lightMode ? 0 : installedPkgs.length,
				},
			});
		} catch (e) {
			this.logError("[PI] sendSessionResources failed:", e);
		}
	}

	async switchSession(sessionId: string) {
		this.sessionListManager.autoNamingTriggered = false;
		this.sessionListManager.pendingUserText = undefined;
		// Invalidate cache to get fresh session list
		this.sessionListManager.invalidateSessionListCache();
		// Find the session info from the list (use full cache for path)
		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		await this.sessionListManager.listSessions(true); // force refresh (populates _sessionListFullCache)
		const info = this.sessionListManager.sessionListFullCache.find((s) => s.id === sessionId);
		if (!info) {
			this.logError(`[PI] Session not found: ${sessionId}`);
			this.notifyWebview({
				type: "error",
				data: {
					message: `Session not found: ${sessionId}`,
					timestamp: Date.now(),
				},
			});
			return;
		}

		// Dispose old session
		await this.tearDownCurrentSession("new");

		// Open the session file and create a new agent session from it
		const sessionManager = SessionManager.open(info.path, this.config.sessionDir, cwd);

		// Build session options from VS Code configuration to match PI CLI behavior
		const sessionOpts = await this.buildSessionOptions(cwd);

		const { session, modelFallbackMessage } = await piAgentProviderInternals.createAgentSession(
			{
				...sessionOpts,
				sessionManager,
				modelRuntime: this.modelRuntime,
			},
		);
		this.noteModelFallback(modelFallbackMessage);

		this.sessionManager = sessionManager;
		this.session = session;
		this.session.subscribe(this.handleSessionEvent.bind(this));

		// Bind extension UI context so setStatus calls reach the webview.
		// This also emits session_start to initialize extensions for this session.
		await this.extensionUIContext.bindExtensionUI();
		this.startFooterForSession(this.session);

		this._onDidChangeTreeData.fire();

		// Send session ID + message history to webview
		const messages = this.getSerializedSessionMessages(session);
		this.notifyWebview({
			type: "session-history",
			data: { sessionId: this.session.sessionId, messages },
		});
		await this.sendSessionResources();
	}

	async forkSession(entryId?: string) {
		if (!this.session) return;
		this.sessionListManager.pendingUserText = undefined;

		const sm = this.session.sessionManager;
		const currentSessionFile = sm.getSessionFile();
		if (!currentSessionFile) {
			this.logError("[PI] Cannot fork: session has no file (in-memory only)");
			return;
		}

		const cwd = sm.getCwd();
		const sessionDir = sm.getSessionDir();
		let selectedPrompt: { text: string; images?: ImageContent[] } | undefined;
		let forkedManager: SessionManager | undefined;

		try {
			if (entryId) {
				const targetEntry = this.getSessionEntry(sm, entryId);
				if (
					!targetEntry ||
					targetEntry.type !== "message" ||
					targetEntry.message?.role !== "user"
				) {
					this.notifyWebview({
						type: "error",
						data: {
							message: "Forking is only available from a user message.",
							timestamp: Date.now(),
						},
					});
					return;
				}

				selectedPrompt = {
					text: this.extractUserMessageText(targetEntry.message),
					images: this.extractUserMessageImages(targetEntry.message),
				};
				if (targetEntry.parentId) {
					const tempManager = SessionManager.open(currentSessionFile, sessionDir, cwd);
					const newSessionFile = tempManager.createBranchedSession(targetEntry.parentId);
					if (!newSessionFile) {
						this.logError("[PI] Fork failed: session not persisted");
						return;
					}
					forkedManager = SessionManager.open(newSessionFile, sessionDir, cwd);
				} else {
					// Forking before the first user message creates a blank session with
					// the selected prompt restored into the editor, matching CLI behavior.
					forkedManager = SessionManager.create(cwd, sessionDir, {
						parentSession: currentSessionFile,
					});
				}
			} else {
				const tempManager = SessionManager.open(currentSessionFile, sessionDir, cwd);
				const leafId = tempManager.getLeafId();
				if (!leafId) {
					this.logError("[PI] Fork failed: source session has no entries");
					return;
				}
				const newSessionFile = tempManager.createBranchedSession(leafId);
				if (!newSessionFile) {
					this.logError("[PI] Fork failed: session not persisted");
					return;
				}
				forkedManager = SessionManager.open(newSessionFile, sessionDir, cwd);
			}
		} catch (error) {
			this.logError("[PI] Fork failed:", error);
			this.notifyWebview({
				type: "error",
				data: {
					message: `Failed to fork session: ${error instanceof Error ? error.message : String(error)}`,
					timestamp: Date.now(),
				},
			});
			return;
		}
		if (!forkedManager) {
			this.logError("[PI] Fork failed: session not persisted");
			return;
		}

		// Shut down old session
		await this.tearDownCurrentSession("new");

		// Build session options from VS Code configuration
		const sessionOpts = await this.buildSessionOptions(cwd);

		const { session, modelFallbackMessage } = await piAgentProviderInternals.createAgentSession(
			{
				...sessionOpts,
				sessionManager: forkedManager,
				modelRuntime: this.modelRuntime,
			},
		);
		this.noteModelFallback(modelFallbackMessage);

		this.sessionManager = forkedManager;
		this.session = session;
		this.session.subscribe(this.handleSessionEvent.bind(this));

		// Bind extension UI so setStatus calls reach the webview
		await this.extensionUIContext.bindExtensionUI();
		this.startFooterForSession(this.session);

		this._onDidChangeTreeData.fire();

		// Send session ID + message history to webview
		const messages = this.getSerializedSessionMessages(session);
		this.notifyWebview({
			type: "session-history",
			data: { sessionId: session.sessionId, messages },
		});
		if (selectedPrompt !== undefined) {
			this.notifyWebview({
				type: "fork-input-restored",
				data: {
					text: selectedPrompt.text,
					images: selectedPrompt.images,
				},
			});
		}
		await this.sendSessionResources();
	}

	async getSettings(): Promise<{ toolPreset: string; customTools: string[] }> {
		const config = vscode.workspace.getConfiguration("pi-agent");
		return {
			toolPreset: config.get<string>("toolPreset", "default"),
			customTools: config.get<string[]>("customTools", []),
		};
	}

	async setToolConfig(config: { toolPreset: string; customTools?: string[] }): Promise<void> {
		const targetConfig = vscode.workspace.getConfiguration("pi-agent");
		await targetConfig.update(
			"toolPreset",
			config.toolPreset,
			vscode.ConfigurationTarget.Global,
		);
		if (config.customTools !== undefined) {
			await targetConfig.update(
				"customTools",
				config.customTools,
				vscode.ConfigurationTarget.Global,
			);
		}
	}

	/**
	 * Read PI settings surfaced in the GUI (synchronized with the PI CLI/TUI).
	 */
	async getPiUISettings(): Promise<{ showCacheMissNotices: boolean }> {
		if (!this.isInitialized || !this.settingsManager) {
			await this.initialize();
		}
		if (!this.settingsManager) {
			return { showCacheMissNotices: false };
		}
		return {
			showCacheMissNotices: readCacheMissNoticesSetting(this.settingsManager),
		};
	}

	/**
	 * Persist a PI setting from the GUI through the SDK SettingsManager, keeping
	 * the value synchronized with the PI CLI/TUI.
	 */
	async setPiUISetting(key: "showCacheMissNotices", value: boolean): Promise<void> {
		if (!this.isInitialized || !this.settingsManager) {
			await this.initialize();
		}
		if (!this.settingsManager) {
			throw new Error("Settings manager not initialized");
		}
		if (key === "showCacheMissNotices") {
			writeCacheMissNoticesSetting(this.settingsManager, value);
		}
		await this.settingsManager.flush();
		this.notifyWebview({
			type: "pi-settings-changed",
			data: { [key]: value },
		});
	}

	/** Prompt cache-warming mode (`off` | `streaming` | `idle`). */
	async getCacheWarmingMode(): Promise<"off" | "streaming" | "idle"> {
		if (!this.isInitialized) await this.initialize();
		try {
			return this.settingsManager?.getCacheWarmingMode() ?? "streaming";
		} catch (error) {
			this.logError("[PI] Could not read cache warming mode", error);
			return "streaming";
		}
	}

	async setCacheWarmingMode(mode: "off" | "streaming" | "idle"): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		if (!this.settingsManager) throw new Error("Settings manager not initialized");
		this.settingsManager.setCacheWarmingMode(mode);
		await this.settingsManager.flush();
		try {
			this.session?.setCacheWarmingMode(mode);
		} catch (error) {
			this.logDebug("[PI] Live session cache-warming update skipped:", error);
		}
		this.notifyWebview({ type: "cache-warming-changed", data: { mode } });
	}

	/** Whether the global `defaultTools` opts into codemode (`+codemode`). */
	async getDefaultToolsCodemodeEnabled(): Promise<{
		enabled: boolean;
		globalEnabled: boolean;
		tools?: string[];
	}> {
		if (!this.isInitialized) await this.initialize();
		const globalEnabled = globalDefaultToolsEnableCodemode(
			piAgentProviderInternals.getAgentDir(),
		);
		let tools: string[] | undefined;
		try {
			tools = this.settingsManager?.getDefaultTools() ?? undefined;
		} catch (error) {
			this.logError("[PI] Could not read defaultTools", error);
		}
		return {
			enabled: tools?.includes(CODEMODE_DEFAULT_TOOL) ?? globalEnabled,
			globalEnabled,
			...(tools ? { tools } : {}),
		};
	}

	/** Toggle the global `+codemode` defaultTools entry (applies to new sessions). */
	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async setDefaultToolsCodemodeEnabled(enabled: boolean): Promise<{
		enabled: boolean;
		globalEnabled: boolean;
		tools?: string[];
	}> {
		if (!this.isInitialized) await this.initialize();
		writeDefaultToolsCodemode(piAgentProviderInternals.getAgentDir(), enabled);
		await this.settingsManager?.reload();
		return this.getDefaultToolsCodemodeEnabled();
	}

	/** Image/classifier catalog summary so the GUI can label non-chat models. */
	async getMediaModels(): Promise<{
		image: Array<{ provider: string; id: string; name: string; available: boolean }>;
		classifier: Array<{ provider: string; id: string; name: string; available: boolean }>;
	}> {
		if (!this.isInitialized) await this.initialize();
		const registry = this.modelRegistry;
		if (!registry) return { image: [], classifier: [] };
		const summarize = (
			type: "image" | "classifier",
		): Array<{ provider: string; id: string; name: string; available: boolean }> => {
			try {
				const all = (
					registry as unknown as {
						getModelsOfType?: (
							t: string,
						) => Array<{ provider: string; id: string; name?: string }>;
					}
				).getModelsOfType?.(type) as
					Array<{ provider: string; id: string; name?: string }> | undefined;
				if (!Array.isArray(all)) return [];
				const available = new Set<string>();
				try {
					const reg = registry as unknown as {
						getAvailableSnapshot?: () => Array<{ provider: string; id: string }>;
						getAvailable?: () => Array<{ provider: string; id: string }>;
					};
					const snapshot = reg.getAvailableSnapshot?.() ?? reg.getAvailable?.() ?? [];
					for (const m of snapshot) available.add(`${m.provider}/${m.id}`);
				} catch {
					/* availability is best-effort; the catalog list is authoritative */
				}
				return all.map((m) => ({
					provider: m.provider,
					id: m.id,
					name: m.name || m.id,
					available: available.has(`${m.provider}/${m.id}`),
				}));
			} catch (error) {
				this.logDebug(`[PI] Could not list ${type} models:`, error);
				return [];
			}
		};
		return { image: summarize("image"), classifier: summarize("classifier") };
	}

	/** Surface a resumed-session model fallback instead of silently switching. */
	private noteModelFallback(message: string | undefined): void {
		if (!message) return;
		this.logDebug(`[PI] ${message}`);
		this.notifyWebview({ type: "system-message", data: { message } });
	}

	/**
	 * Effective codemode settings: global + trusted project settings.json, with
	 * mcp.json's auto-enable flag and the source of each value.
	 */
	async getCodemodeSettings(): Promise<CodemodeSettings> {
		if (!this.isInitialized) await this.initialize();
		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		const { sources, ...fileSettings } = readEffectiveCodemodeSettings(
			piAgentProviderInternals.getAgentDir(),
			cwd,
			this.isProjectTrustedForResources(),
		);
		const autoEnable = this.mcpManager.getAutoEnableCodemodeInfo();
		return {
			...fileSettings,
			autoEnableCodemode: autoEnable.value,
			sources: { ...sources, autoEnableCodemode: autoEnable.source },
		};
	}

	/** Persist codemode changes; they apply to new sessions, like PI's own settings. */
	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async setCodemodeSettings(patch: CodemodeSettingsPatch): Promise<CodemodeSettings> {
		if (!this.isInitialized) await this.initialize();
		if (patch.mode !== undefined || patch.inlineBudget !== undefined) {
			writeCodemodeSettings(piAgentProviderInternals.getAgentDir(), patch);
			await this.settingsManager?.reload();
		}
		if (patch.autoEnableCodemode !== undefined) {
			this.mcpManager.setAutoEnableCodemode(patch.autoEnableCodemode);
		}
		// Re-resolve instead of echoing the patch: a trusted project file may
		// still override the global value that was just written.
		return this.getCodemodeSettings();
	}

	async navigateTree(nodeId: string) {
		if (this.session) {
			await this.session.navigateTree(nodeId);
			this._onDidChangeTreeData.fire();
		}
	}

	async setSessionName(name: string) {
		if (this.session) {
			this.session.setSessionName(name);
		}
	}

	private async resolveFileMentions(text: string): Promise<string> {
		return this.sessionResources.resolveFileMentions(text);
	}

	private areImagesValid(
		images: unknown[],
	): images is Array<{ type: "image"; data: string; mimeType: string }> {
		return areImagesValid(images);
	}

	async prompt(text: string, images?: any[]) {
		const isNewSession = !this.session;
		if (!this.session) {
			await this.createSession();
		}

		if (isNewSession) {
			await this.sendSessionResources();
		}

		if (!this.session) {
			throw new Error("Failed to create session");
		}

		// Validate and convert images to ImageContent[]
		const validImages =
			images && this.areImagesValid(images)
				? (images as Array<{ type: "image"; data: string; mimeType: string }>)
				: undefined;

		// Build prompt options: include images when provided, handle streaming
		const promptOpts = this.session.isStreaming
			? { streamingBehavior: "steer" as const, images: validImages }
			: validImages
				? { images: validImages }
				: undefined;

		// Resolve @file mentions to actual file content
		const textWithFiles = await this.resolveFileMentions(text);

		// Stash the raw user text for session auto-naming. The persisted
		// message gets the auto-context preamble prepended below, which
		// must not leak into the session title.
		this.sessionListManager.pendingUserText = textWithFiles;

		// Slash commands must arrive at session.prompt() starting with "/".
		// PI SDK guards on text.startsWith("/") for skill/template/extension
		// command expansion. Prepending auto-context would break that.
		// Built-in slash commands are intercepted first by tryHandleBuiltinCommand.
		if (textWithFiles.startsWith("/")) {
			// Slash commands never produce a user chat message — drop the
			// stashed naming text so it can't leak into the next title.
			this.sessionListManager.pendingUserText = undefined;
			const handled = await this.tryHandleBuiltinCommand(textWithFiles);
			if (!handled) {
				try {
					await this.session.prompt(textWithFiles, promptOpts);
				} catch (error) {
					this.notifyErrorToWebview(error);
					throw error;
				}
			}
			return;
		}

		// Light mode forces auto-context off: every attached token eats
		// RAM/VRAM a local LLM needs for weights and KV cache.
		const context =
			this.config.autoContext && !this.getLightMode() ? await this.getProjectContext() : "";
		const fullPrompt = context ? `${context}\n\n${textWithFiles}` : textWithFiles;

		try {
			await this.session.prompt(fullPrompt, promptOpts);
		} catch (error) {
			this.notifyErrorToWebview(error);
			throw error;
		}
	}

	/**
	 * Handle built-in slash commands locally before they reach the SDK.
	 * Returns true when handled, false when caller should pass the text through
	 * to session.prompt() (skill commands, template commands, extension commands).
	 */
	async tryHandleBuiltinCommand(text: string): Promise<boolean> {
		if (!this.session) return false;
		const spaceIndex = text.indexOf(" ");
		const command = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		switch (command) {
			case "compact": {
				try {
					await this.session.compact(args || undefined);
					const usage = this.getContextUsage();
					this.notifyWebview({ type: "context-usage", data: usage });
					this.notifyWebview({
						type: "system-message",
						data: { message: `✓ Context compacted` },
					});
					return true;
				} catch (error) {
					this.notifyErrorToWebview(error);
					return true;
				}
			}
			case "export": {
				try {
					const format = args || ".html";
					const folders = vscode.workspace.workspaceFolders;
					const cwd =
						folders && folders.length > 0 ? folders[0].uri.fsPath : process.cwd();
					const sessionId = this.session.sessionId?.slice(0, 8) ?? "session";
					let outputPath: string;
					if (format.startsWith(".") || format === "") {
						const ext = format.startsWith(".") ? format : ".html";
						outputPath = path.join(cwd, `pi-session-${sessionId}${ext}`);
					} else {
						outputPath = format;
					}
					const ext = path.extname(outputPath).toLowerCase();
					// exportToJsonl is currently sync in PI SDK 0.78.x, but we
					// `await` defensively so the message-handler sees a string
					// path even if a future SDK version turns it into Promise<string>.
					const resultPath =
						ext === ".jsonl"
							? await this.session.exportToJsonl(outputPath)
							: await this.session.exportToHtml(outputPath);
					this.notifyWebview({
						type: "system-message",
						data: { message: `✓ Session exported to: ${resultPath}` },
					});
					this.notifyWebview({
						type: "exportResult",
						data: { success: true, path: resultPath },
					});
					return true;
				} catch (error) {
					this.notifyErrorToWebview(error);
					this.notifyWebview({
						type: "exportResult",
						data: {
							success: false,
							error: error instanceof Error ? error.message : String(error),
						},
					});
					return true;
				}
			}
			case "name": {
				if (args) {
					this.session.setSessionName(args);
				}
				return true;
			}
			case "tree": {
				this.notifyWebview({
					type: "switchTab",
					data: { tab: "sessions" },
				});
				return true;
			}
			case "model": {
				this.notifyWebview({
					type: "switchTab",
					data: { tab: "models" },
				});
				return true;
			}
			case "settings": {
				this.notifyWebview({
					type: "switchTab",
					data: { tab: "settings" },
				});
				return true;
			}
			case "login":
			case "logout": {
				this.notifyWebview({
					type: "switchTab",
					data: { tab: "providers" },
				});
				return true;
			}
			case "skills":
			case "packages":
			case "providers": {
				this.notifyWebview({
					type: "switchTab",
					data: {
						tab:
							command === "skills"
								? "skills"
								: command === "packages"
									? "packages"
									: "providers",
					},
				});
				return true;
			}
			case "tools": {
				this.notifyWebview({
					type: "switchTab",
					data: { tab: "tools" },
				});
				return true;
			}
			case "new": {
				try {
					await this.newSession();
					// Tell the webview to clear its local message list so the
					// slash command visibly opens the new session instead of
					// leaving the previous transcript on screen.
					this.notifyWebview({ type: "new-session" });
					return true;
				} catch (error) {
					this.notifyErrorToWebview(error);
					return true;
				}
			}
			case "reload": {
				try {
					await this.session.reload();
					await this.sendSessionResources();
					return true;
				} catch (error) {
					this.notifyErrorToWebview(error);
					return true;
				}
			}
			default:
				return false;
		}
	}

	/** Send an error to the webview (shared by prompt/tryHandleBuiltinCommand). */
	private notifyErrorToWebview(error: unknown): void {
		this.notifyWebview({
			type: "error",
			data: {
				message: error instanceof Error ? error.message : String(error),
				timestamp: Date.now(),
			},
		});
	}

	async steer(text: string, images?: any[]) {
		if (this.session) {
			try {
				const validImages =
					images && this.areImagesValid(images)
						? (images as Array<{
								type: "image";
								data: string;
								mimeType: string;
							}>)
						: undefined;
				await this.session.steer(text, validImages);
			} catch (error) {
				// Send error to webview
				this.notifyWebview({
					type: "error",
					data: {
						message: error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
				throw error;
			}
		}
	}

	async followUp(text: string, images?: any[]) {
		if (this.session) {
			try {
				const validImages =
					images && this.areImagesValid(images)
						? (images as Array<{
								type: "image";
								data: string;
								mimeType: string;
							}>)
						: undefined;
				await this.session.followUp(text, validImages);
			} catch (error) {
				// Send error to webview
				this.notifyWebview({
					type: "error",
					data: {
						message: error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
				throw error;
			}
		}
	}

	async setModel(modelId: string) {
		if (!this.session || !this.modelRegistry) return;

		// modelId is formatted as "provider/id", e.g. "anthropic/claude-sonnet-4-5"
		const parts = modelId.split("/");
		if (parts.length < 2) return;
		const provider = parts[0];
		const id = parts.slice(1).join("/");

		const model = this.modelRegistry.find(provider, id);
		if (model) {
			await this.session.setModel(model);
		}

		// Persist selection — sync with TUI settings.json
		this.currentModelId = modelId;
		await this.context.globalState.update("currentModelId", modelId);

		// Write to settings.json so PI TUI picks it up
		if (this.settingsManager) {
			this.settingsManager.setDefaultModelAndProvider(provider, id);
			await this.settingsManager.flush();
		}

		// The newly selected model may not support the previously active thinking
		// level. Re-validate and clamp so the UI/session never hold an unsupported
		// level for the current model.
		const level = this.getThinkingLevel();
		const available = this.getAvailableThinkingLevels(modelId);
		if (!available.includes(level)) {
			const clamped = this.clampThinkingLevel(level, available);
			if (this.settingsManager) {
				this.settingsManager.setDefaultThinkingLevel(clamped as any);
				await this.settingsManager.flush();
			}
			this.notifyWebview({
				type: "thinking-level-changed",
				data: { level: clamped },
			});
		}

		// Broadcast to webview
		this.notifyWebview({ type: "model-changed", data: { modelId } });
	}

	async setThinkingLevel(level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") {
		// Clamp to a level the currently selected model actually supports so we
		// never send an unsupported level to the session or persist it.
		const available = this.getAvailableThinkingLevels(this.currentModelId);
		const clamped = this.clampThinkingLevel(level, available);
		if (this.session) {
			this.session.setThinkingLevel(clamped as any);
		}
		// Persist to settings.json so PI TUI reads same value
		if (this.settingsManager) {
			this.settingsManager.setDefaultThinkingLevel(clamped as any);
			await this.settingsManager.flush();
		}
		if (clamped !== level) {
			// Inform the UI when we had to adjust the requested level.
			this.notifyWebview({
				type: "thinking-level-changed",
				data: { level: clamped },
			});
		}
	}

	async abort() {
		if (this.session) {
			try {
				await this.session.abort();
			} catch (error) {
				// Send error to webview
				this.notifyWebview({
					type: "error",
					data: {
						message: error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
				throw error;
			}
		}
	}

	async editMessage(index: number, text: string): Promise<void> {
		if (!this.session) return;

		const messages = this.session.messages;
		if (index < 0 || index >= messages.length) return;

		const target = messages[index];
		if (target.role !== "user") return;

		// Create replacement with updated content and new timestamp
		const replacement = {
			...target,
			content: text,
			timestamp: Date.now(),
		};

		try {
			// Mutate the message in-place in agent state (private API)
			(this.session as any)._replaceMessageInPlace(target, replacement);

			// Rewrite the session file so the edit persists
			const sm = this.session.sessionManager;
			if (sm) {
				(sm as any)._rewriteFile();
			}

			// Broadcast updated messages to the webview
			const serialized = this.getSerializedSessionMessages(this.session);
			this.notifyWebview({
				type: "session-history",
				data: { sessionId: this.session.sessionId, messages: serialized },
			});
		} catch (error) {
			this.notifyWebview({
				type: "error",
				data: {
					message: error instanceof Error ? error.message : String(error),
					timestamp: Date.now(),
				},
			});
			throw error;
		}
	}

	async compact() {
		if (this.session) {
			try {
				const result = await this.session.compact();
				// Refresh context usage after compaction
				const usage = this.getContextUsage();
				this.notifyWebview({ type: "context-usage", data: usage });
				return result;
			} catch (error) {
				// Send error to webview
				this.notifyWebview({
					type: "error",
					data: {
						message: error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
				throw error;
			}
		}
	}

	getContextUsage() {
		if (!this.session) return null;
		const usage = this.session.getContextUsage();
		// Also get auto-compaction status
		return usage
			? { ...usage, autoCompactionEnabled: this.session.autoCompactionEnabled }
			: null;
	}

	getSessionStats() {
		if (!this.session) return null;
		return this.session.getSessionStats();
	}

	getAutoCompactionEnabled(): boolean {
		return this.session?.autoCompactionEnabled ?? true;
	}

	setAutoCompactionEnabled(enabled: boolean) {
		if (this.session) {
			this.session.setAutoCompactionEnabled(enabled);
			this.notifyWebview({
				type: "auto-compaction-changed",
				data: { enabled },
			});
		}
	}

	/**
	 * Effective auto-context: the user's preference, forced off while light
	 * mode is on. The preference itself is kept untouched so it comes back
	 * automatically when light mode is switched off.
	 */
	getAutoContext(): boolean {
		return this.config.autoContext && !this.getLightMode();
	}

	setAutoContext(enabled: boolean) {
		this.config.autoContext = enabled;
		// Echo the EFFECTIVE state: while light mode is on the toggle must
		// snap back off instead of showing an unapplied preference.
		this.notifyWebview({
			type: "auto-context-changed",
			data: { enabled: this.getAutoContext() },
		});
	}

	async getAvailableModels() {
		if (!this.isInitialized) {
			await this.initialize();
		}
		return this.modelRegistryHandler.getAvailableModels();
	}

	/** @internal Exposed for the update checker and other extension internals. */
	getSettingsManager(): SettingsManager | undefined {
		return this.settingsManager;
	}

	/**
	 * Send update availability info (or clear signal) to the webview.
	 * Called by the update checker when new updates are discovered or cleared.
	 */
	sendUpdatesToWebview(piVersion: string | null, packageCount: number): void {
		this.lastPiVersion = piVersion;
		this.lastPackageCount = packageCount;

		if (piVersion || packageCount > 0) {
			this.notifyWebview({
				type: "updates-available",
				data: { piVersion, packageCount },
			});
		} else {
			this.notifyWebview({ type: "updates-cleared" });
		}
	}

	getCurrentModelId(): string | null {
		return this.currentModelId;
	}

	getExtensionVersion(): string {
		return this.context.extension.packageJSON.version || "0.0.0";
	}

	getPiCliVersion(): Promise<string | null> {
		return this.binaryService.getCliVersion();
	}

	/**
	 * Re-resolve when startup found nothing (e.g. pi installed after activation
	 * or VS Code's PATH missed Homebrew/nvm/volta/mise). Returns the absolute
	 * path or null; updates BinaryService cache on success.
	 */
	refreshBinaryIfMissing(): string | null {
		return this.binaryService.refreshIfMissing();
	}

	/** Whether a usable pi binary was resolved (not just the fallback 'pi' name). */
	isBinaryAvailable(): boolean {
		return this.binaryService.isBinaryAvailable();
	}

	getThinkingLevel(): ThinkingLevel {
		if (this.settingsManager) {
			const level = this.settingsManager.getDefaultThinkingLevel();
			if (level) return level;
		}
		return this.config.thinkingLevel;
	}

	/**
	 * Return the thinking levels the given model supports, falling back to the
	 * full set when the model is unknown or carries no capability metadata.
	 */
	getAvailableThinkingLevels(modelId: string | null): ThinkingLevel[] {
		if (!modelId) return [...THINKING_LEVELS];
		const model = this.availableModels.find((m) => m.id === modelId);
		const available = model?.availableThinkingLevels;
		if (available && available.length > 0) return available;
		return [...THINKING_LEVELS];
	}

	/** Clamp a requested level to the nearest level the model supports. */
	private clampThinkingLevel(level: ThinkingLevel, available: ThinkingLevel[]): ThinkingLevel {
		if (available.includes(level)) return level;
		const idx = THINKING_LEVELS.indexOf(level);
		if (idx === -1 || available.length === 0) return available[0] ?? "off";
		let best = available[0] ?? "off";
		let bestDist = Infinity;
		for (const a of available) {
			const ai = THINKING_LEVELS.indexOf(a);
			const dist = Math.abs(ai - idx);
			if (dist < bestDist) {
				bestDist = dist;
				best = a;
			}
		}
		return best;
	}

	getFavorites(): string[] {
		return this.modelRegistryHandler.getFavorites();
	}

	// Model methods delegated to modelRegistryHandler

	async getProviderAuthData(): Promise<
		Array<{
			provider: string;
			name: string;
			configured: boolean;
			status: string;
			custom: boolean;
			credentialType: "oauth" | "api_key" | null;
			oauthLogin: boolean;
			baseUrl?: string;
			api?: string;
			models?: Array<{ id: string; name?: string }>;
		}>
	> {
		if (!this.isInitialized || !this.modelRegistry) {
			await this.initialize();
		}
		if (!this.modelRegistry) return [];
		// Capture the registry before any await: a concurrent initialize() may
		// otherwise swap this.modelRegistry mid-flight and yield an empty list.
		const modelRegistry = this.modelRegistry;
		const modelRuntime = this.modelRuntime;

		// Read models.json once so custom providers can expose their stored
		// baseUrl/api/models for re-editing in the GUI.
		let configProviders: Record<string, Record<string, unknown>> = {};
		try {
			const cfg = await this.readModelsJsonConfig();
			if (cfg.providers)
				configProviders = cfg.providers as Record<string, Record<string, unknown>>;
		} catch {
			// Ignore unreadable models.json; fall back to runtime-derived data only.
		}

		const seen = new Set<string>();
		const result: Array<{
			provider: string;
			name: string;
			configured: boolean;
			status: string;
			custom: boolean;
			credentialType: "oauth" | "api_key" | null;
			oauthLogin: boolean;
			baseUrl?: string;
			api?: string;
			models?: Array<{ id: string; name?: string }>;
		}> = [];

		// Seed from any model's provider (builtins/config/extension that expose models).
		const models = modelRegistry.getAll();
		for (const model of models) seen.add(model.provider);

		// Also include every composed provider — builtins, models.json config
		// providers, and extension-registered providers — even when they expose no
		// models. This is how the PI TUI lists custom providers such as Kilo Code,
		// which otherwise never appear in the GUI provider list.
		const oauthProviders = new Set<string>();
		if (modelRuntime) {
			for (const provider of modelRuntime.getProviders()) {
				seen.add(provider.id);
				// Providers offering an OAuth login flow (the PI CLI lists these for
				// its /login provider selector).
				if ((provider as { auth?: { oauth?: unknown } }).auth?.oauth) {
					oauthProviders.add(provider.id);
				}
			}
		}

		// A provider is "custom" when it is not a built-in PI provider: either it
		// was registered by an extension or it is defined in models.json.
		const customIds = this.getCustomProviderIds();

		for (const providerId of seen) {
			const authStatus = modelRegistry.getProviderAuthStatus(providerId);
			const displayName = modelRegistry.getProviderDisplayName(providerId);
			const isOAuth =
				typeof modelRuntime?.isUsingOAuth === "function"
					? modelRuntime.isUsingOAuth(providerId)
					: false;
			const cfg = customIds.has(providerId) ? configProviders[providerId] : undefined;
			const entry: {
				provider: string;
				name: string;
				configured: boolean;
				status: string;
				custom: boolean;
				credentialType: "oauth" | "api_key" | null;
				oauthLogin: boolean;
				baseUrl?: string;
				api?: string;
				models?: Array<{ id: string; name?: string }>;
			} = {
				provider: providerId,
				name: displayName || providerId,
				configured: authStatus.configured,
				status:
					authStatus.source || (authStatus.configured ? "configured" : "not_configured"),
				custom: customIds.has(providerId),
				credentialType: isOAuth ? "oauth" : authStatus.configured ? "api_key" : null,
				oauthLogin: oauthProviders.has(providerId),
			};
			if (cfg) {
				if (typeof cfg.baseUrl === "string") entry.baseUrl = cfg.baseUrl;
				if (typeof cfg.api === "string") entry.api = cfg.api;
				if (Array.isArray(cfg.models)) {
					entry.models = (cfg.models as Array<Record<string, unknown>>)
						.filter((m) => m && typeof m.id === "string")
						.map((m) => ({
							id: String(m.id),
							name: typeof m.name === "string" ? m.name : undefined,
						}));
				}
			}
			result.push(entry);
		}

		return result.sort((a, b) => a.provider.localeCompare(b.provider));
	}

	/**
	 * Run a live credential check for a single provider via the SDK's
	 * ModelRuntime.checkAuth(). Returns the resolved auth method and whether
	 * credentials are configured. Never returns credential material.
	 */
	async checkProviderAuth(providerId: string): Promise<{
		provider: string;
		configured: boolean;
		credentialType: "oauth" | "api_key" | null;
	}> {
		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) {
			throw new Error("Model runtime not initialized");
		}
		const authCheck = await this.modelRuntime.checkAuth(providerId);
		return {
			provider: providerId,
			configured: authCheck !== undefined,
			credentialType: authCheck?.type ?? null,
		};
	}

	/**
	 * Compute the set of non-built-in provider IDs. Built-ins are never present
	 * in models.json or registered as extension providers, so a provider defined
	 * in either source is custom (e.g. Kilo Code added via the PI TUI).
	 */
	private getCustomProviderIds(): Set<string> {
		const custom = new Set<string>();
		if (this.modelRuntime) {
			for (const id of this.modelRuntime.getRegisteredProviderIds()) {
				custom.add(id);
			}
		}
		try {
			const config = this.readModelsJsonConfigSync();
			if (config.providers) {
				for (const id of Object.keys(config.providers)) custom.add(id);
			}
		} catch {
			// Ignore malformed/unreadable models.json; built-in detection still works.
		}
		return custom;
	}

	private readModelsJsonConfigSync(): {
		providers?: Record<string, unknown>;
		[key: string]: unknown;
	} {
		const filePath = this.getModelsJsonPath();
		if (!existsSync(filePath)) return {};
		try {
			return JSON.parse(readFileSync(filePath, "utf-8")) as Record<string, unknown>;
		} catch {
			return {};
		}
	}

	async refreshModels(
		refreshCredentials: boolean = true,
		options: { allowNetwork?: boolean } = {},
	): Promise<void> {
		// Re-read auth.json + models.json from disk so external edits (the
		// "Open auth.json" workflow, package providers, parallel CLI use)
		// propagate even when the directory watcher hasn't fired (e.g. the
		// user hit the manual refresh button or the 5-min periodic timer
		// ticked). In SDK 0.80 the `ModelRuntime` is the single source of
		// truth for both auth.json and models.json. `allowNetwork` performs
		// the PI 1.2+ personalized catalog refresh (OpenRouter key scoping,
		// remote model lists) and is only used for explicit user refreshes —
		// startup and timers stay offline.
		if (refreshCredentials && this.modelRuntime) {
			await this.modelRuntime.refresh(
				options.allowNetwork ? { allowNetwork: true } : undefined,
			);
		}
		this.modelRegistryHandler.invalidateCliModelIdsCache();
		await this.modelRegistryHandler.refreshAvailableModels(options);
		// Keep the provider's local copy in sync so internal callers
		// (getAvailableThinkingLevels, cycleModel) see the refreshed list.
		this.availableModels = this.modelRegistryHandler.getAvailableModels();
		// Send the refreshed model list so the webview UI can reflect changes
		this.notifyWebview({
			type: "models-updated",
			data: { models: await this.getAvailableModels() },
		});
		// Also refresh provider auth data so new providers show up
		this.notifyWebview({
			type: "provider-auth",
			data: await this.getProviderAuthData(),
		});
	}

	async setApiKey(provider: string, apiKey: string) {
		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) throw new Error("Model runtime not initialized");

		// Persist first: `setRuntimeApiKey()` is an in-memory override that the
		// SDK drops on reload, so a key saved only there disappears when the
		// window (or the extension host) restarts.
		await this.persistApiKeyCredential(provider, apiKey);
		await this.modelRuntime.setRuntimeApiKey(provider, apiKey);
		await this.refreshModels();
		this.notifyWebview({
			type: "provider-auth",
			data: await this.getProviderAuthData(),
		});
	}

	/** Path to the SDK credential store (PI's auth.json). */
	private getAuthJsonPath(): string {
		return path.join(piAgentProviderInternals.getAgentDir(), "auth.json");
	}

	/**
	 * Read auth.json, returning an empty object when it does not exist yet.
	 * Throws on unreadable/malformed content so a credential write never
	 * clobbers a file we could not understand (that file holds OAuth tokens).
	 */
	private async readAuthJsonConfig(): Promise<Record<string, unknown>> {
		const filePath = this.getAuthJsonPath();
		if (!piAgentProviderInternals.existsFile(filePath)) return {};
		let raw: string;
		try {
			raw = await piAgentProviderInternals.readFile(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return {};
			throw error;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			this.logError("[PI] Failed to parse auth.json; cannot save credentials", error);
			throw new Error(
				`Cannot update ${filePath}: it is not valid JSON. Fix or remove the file, then try again.`,
				{ cause: error },
			);
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as Record<string, unknown>;
	}

	/** Write auth.json atomically, keeping the file mode user-only (0600). */
	private async writeAuthJsonConfig(config: Record<string, unknown>): Promise<void> {
		const filePath = this.getAuthJsonPath();
		await piAgentProviderInternals.mkdir(path.dirname(filePath), { recursive: true });
		// Sibling temp file + rename: readers (the SDK watcher, the PI CLI) never
		// observe a half-written credential store.
		const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
		try {
			await piAgentProviderInternals.writeFile(tempPath, JSON.stringify(config, null, 2), {
				mode: 0o600,
			});
			await piAgentProviderInternals.renameFile(tempPath, filePath);
		} catch (error) {
			await piAgentProviderInternals.unlinkFile(tempPath).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Store an API key in auth.json — the credential store shared by the SDK and
	 * the PI CLI, so the key survives reloads exactly like a CLI `/login`.
	 * Fields already on the provider's entry (e.g. provider-scoped `env` values
	 * for Cloudflare) are preserved.
	 */
	private async persistApiKeyCredential(provider: string, apiKey: string): Promise<void> {
		const config = await this.readAuthJsonConfig();
		const existing = config[provider];
		const entry =
			existing && typeof existing === "object" && !Array.isArray(existing)
				? { ...(existing as Record<string, unknown>) }
				: {};
		entry.type = "api_key";
		entry.key = apiKey;
		config[provider] = entry;
		await this.writeAuthJsonConfig(config);
	}

	/**
	 * Drop a stored API-key credential for `provider` (the "remove auth" path).
	 * OAuth entries are left alone: only `logout()` may remove those.
	 */
	private async clearStoredApiKeyCredential(provider: string): Promise<void> {
		const config = await this.readAuthJsonConfig();
		const existing = config[provider];
		if (!existing || typeof existing !== "object" || Array.isArray(existing)) return;
		if ((existing as { type?: unknown }).type !== "api_key") return;
		delete config[provider];
		await this.writeAuthJsonConfig(config);
	}

	/** Path to the user's models.json (PI's provider/model config store). */
	private getModelsJsonPath(): string {
		return path.join(getAgentDir(), "models.json");
	}

	/** Read models.json, returning an empty object if it does not exist. */
	private async readModelsJsonConfig(): Promise<{
		providers?: Record<string, Record<string, unknown>>;
		[key: string]: unknown;
	}> {
		const filePath = this.getModelsJsonPath();
		if (!existsSync(filePath)) return {};
		try {
			const raw = await fs.readFile(filePath, "utf-8");
			return JSON.parse(raw) as Record<string, unknown>;
		} catch (error) {
			this.logError("[PI] Failed to parse models.json; cannot read provider config", error);
			throw error;
		}
	}

	/** Write models.json, preserving all other top-level keys. */
	private async writeModelsJsonConfig(config: Record<string, unknown>): Promise<void> {
		const filePath = this.getModelsJsonPath();
		await piAgentProviderInternals.mkdir(path.dirname(filePath), { recursive: true });
		await piAgentProviderInternals.writeFile(
			filePath,
			JSON.stringify(config, null, 2),
			"utf-8",
		);
	}

	/**
	 * Re-read models.json so the composed provider set (config + builtins +
	 * extensions) matches disk after add/removeProvider.
	 *
	 * SDK 0.84 removed `ModelRuntime.reloadConfig()`; `refresh()` now reloads
	 * models.json itself. Feature-detect so we keep working against both the
	 * 0.80.x and 0.84.x runtimes resolved by the loader.
	 */
	private async reloadRuntimeConfig(): Promise<void> {
		const runtime = this.modelRuntime as
			| (ModelRuntime & {
					reloadConfig?: () => Promise<void>;
			  })
			| undefined;
		if (!runtime) return;
		if (typeof runtime.reloadConfig === "function") {
			await runtime.reloadConfig();
		} else {
			await runtime.refresh();
		}
	}

	/**
	 * Add (or replace) a custom provider, persisting it to models.json so it
	 * survives restarts and is visible in both this GUI and the PI TUI.
	 */
	async addProvider(input: {
		provider: string;
		name?: string;
		baseUrl?: string;
		apiKey?: string;
		api?: string;
		models?: Array<{ id: string; name?: string }>;
		headers?: Record<string, string>;
	}): Promise<void> {
		const providerId = input.provider?.trim();
		if (!providerId) throw new Error("Provider ID is required");

		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) throw new Error("Model runtime not initialized");

		// Reject IDs that collide with built-in providers (same detection used by
		// getCustomProviderIds): a composed provider that is not custom/extension.
		const customIds = this.getCustomProviderIds();
		const isBuiltin =
			this.modelRuntime.getProviders().some((p) => p.id === providerId) &&
			!customIds.has(providerId);
		if (isBuiltin) {
			throw new Error(
				`"${providerId}" is a built-in provider and cannot be overridden. Choose a different provider ID.`,
			);
		}

		const config = await this.readModelsJsonConfig();
		config.providers = config.providers ?? {};
		const existing = (config.providers[providerId] ?? {}) as Record<string, unknown>;
		const providerConfig: Record<string, unknown> = { ...existing };
		if (input.name?.trim()) providerConfig.name = input.name.trim();
		if (input.baseUrl?.trim()) providerConfig.baseUrl = input.baseUrl.trim();
		// Default to openai-completions so a custom provider has a known wire
		// protocol even when the UI leaves the API field at its default.
		providerConfig.api = input.api?.trim() || "openai-completions";
		// Models are replaced whenever the caller provides a list (including an
		// empty one, so editing can clear the list). name/baseUrl/apiKey remain
		// set-if-nonempty: they cannot be cleared via this path.
		// Per-model 1.4 fields the GUI does not edit (api, baseUrl, reasoning,
		// thinkingLevelMap, input, cost, contextWindow, samplingParams,
		// headers, compat, ...) are preserved for entries with the same id so
		// saving from the GUI never strips CLI-authored metadata.
		if (Array.isArray(input.models)) {
			const existingModels = new Map<string, Record<string, unknown>>();
			for (const entry of Array.isArray(existing.models) ? existing.models : []) {
				if (
					entry &&
					typeof entry === "object" &&
					typeof (entry as { id?: unknown }).id === "string"
				) {
					existingModels.set((entry as { id: string }).id, {
						...(entry as Record<string, unknown>),
					});
				}
			}
			providerConfig.models = input.models
				.filter((m) => m && typeof m.id === "string" && m.id.trim())
				.map((m) => {
					const id = m.id.trim();
					const entry: Record<string, unknown> = { ...(existingModels.get(id) ?? {}) };
					entry.id = id;
					if (m.name?.trim()) entry.name = m.name.trim();
					else delete entry.name;
					return entry;
				});
		}
		if (input.apiKey?.trim()) providerConfig.apiKey = input.apiKey.trim();
		if (input.headers && Object.keys(input.headers).length > 0) {
			providerConfig.headers = {
				...(providerConfig.headers as Record<string, string> | undefined),
				...input.headers,
			};
		}
		config.providers[providerId] = providerConfig;

		await this.writeModelsJsonConfig(config);

		// Re-read disk so the composed set (config + builtins + extensions) is
		// authoritative. reloadConfig also composes config providers from models.json.
		await this.reloadRuntimeConfig();

		// Best-effort: keep an in-memory registration so the provider is usable
		// this session even if the models.json write did not take effect.
		try {
			this.modelRuntime.registerProvider(providerId, {
				name: providerConfig.name as string | undefined,
				baseUrl: providerConfig.baseUrl as string | undefined,
				apiKey: providerConfig.apiKey as string | undefined,
				headers: providerConfig.headers as Record<string, string> | undefined,
				models: (providerConfig.models as any) ?? undefined,
			});
		} catch (error) {
			this.logDebug(
				`[PI] registerProvider skipped for "${providerId}" (reloadConfig is authoritative):`,
				error,
			);
		}

		await this.refreshModels();
		this.notifyWebview({
			type: "provider-auth",
			data: await this.getProviderAuthData(),
		});
	}

	/**
	 * Fetch the models advertised by a custom (OpenAI-compatible) provider.
	 * Queries `GET {baseUrl}/models` with an optional Bearer API key and maps
	 * the response's `data[].id` entries to `{ id, name }` model descriptors.
	 * This lets the GUI offer a model picker when adding a custom provider.
	 */
	async fetchProviderModels(input: {
		baseUrl: string;
		api?: string;
		apiKey?: string;
	}): Promise<Array<{ id: string; name?: string }>> {
		const baseUrl = input.baseUrl?.trim();
		if (!baseUrl) {
			throw new Error("Base URL is required to list provider models");
		}
		// The API key is sent as a Bearer token — require an http(s) URL so a
		// typo'd or malicious base (file:, ftp:, arbitrary scheme) can't receive
		// the credential.
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(baseUrl);
		} catch {
			throw new Error(`Invalid base URL: ${baseUrl}`);
		}
		if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
			throw new Error(`Base URL must use http or https: ${baseUrl}`);
		}
		// OpenAI-compatible providers expose a `/models` listing.
		const modelsUrl = baseUrl.replace(/\/+$/, "") + "/models";
		const headers: Record<string, string> = { Accept: "application/json" };
		if (input.apiKey?.trim()) {
			headers["Authorization"] = `Bearer ${input.apiKey.trim()}`;
		}

		let res: Response;
		try {
			res = await fetch(modelsUrl, { method: "GET", headers });
		} catch (error) {
			throw new Error(
				`Failed to reach ${modelsUrl}: ${
					error instanceof Error ? error.message : String(error)
				}`,
				{ cause: error },
			);
		}
		if (!res.ok) {
			throw new Error(
				`Provider returned ${res.status} ${res.statusText} when listing models`,
			);
		}

		const json = (await res.json().catch(() => null)) as { data?: unknown } | unknown[] | null;
		const rawItems = Array.isArray(json)
			? json
			: json && typeof json === "object" && Array.isArray((json as { data?: unknown }).data)
				? (json as { data?: unknown[] }).data
				: null;
		if (!rawItems) {
			throw new Error(
				"Unexpected response format from provider /models endpoint (expected { data: [...] })",
			);
		}

		const models: Array<{ id: string; name?: string }> = [];
		const seen = new Set<string>();
		for (const item of rawItems) {
			const id =
				item &&
				typeof item === "object" &&
				typeof (item as { id?: unknown }).id === "string"
					? (item as { id: string }).id
					: typeof item === "string"
						? item
						: null;
			if (!id || seen.has(id)) continue;
			seen.add(id);
			const name =
				item &&
				typeof item === "object" &&
				typeof (item as { name?: unknown }).name === "string"
					? (item as { name: string }).name
					: undefined;
			models.push(name ? { id, name } : { id });
		}
		return models;
	}

	/**
	 * Remove a custom provider entirely: drop its models.json entry, unregister
	 * any extension provider, clear in-memory credentials, and refresh the list.
	 */
	async removeProvider(providerId: string): Promise<void> {
		const id = providerId?.trim();
		if (!id) throw new Error("Provider ID is required");

		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) throw new Error("Model runtime not initialized");

		// Only custom (extension-registered or models.json-configured) providers
		// can be deleted. Built-in providers cannot be fully removed and deleting
		// them would break core functionality.
		if (!this.getCustomProviderIds().has(id)) {
			throw new Error(`Cannot delete built-in provider "${id}"`);
		}

		// Drop any in-memory runtime API key and stored credential for this
		// provider, so removing it cannot be undone by a leftover auth.json entry.
		await this.modelRuntime.removeRuntimeApiKey(id);
		await this.clearStoredApiKeyCredential(id);

		// Remove from models.json if present (custom providers persist here).
		const config = await this.readModelsJsonConfig();
		if (config.providers && id in config.providers) {
			delete config.providers[id];
			await this.writeModelsJsonConfig(config);
		}

		// Unregister if it was added as an extension provider.
		this.modelRuntime.unregisterProvider(id);

		// Re-read disk so the composed provider set is authoritative.
		await this.reloadRuntimeConfig();

		await this.refreshModels();
		this.notifyWebview({
			type: "provider-auth",
			data: await this.getProviderAuthData(),
		});
	}

	async removeAuth(provider: string) {
		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) throw new Error("Model runtime not initialized");

		// OAuth credentials live in the SDK credential store (auth.json); only
		// logout() removes them — parity with the PI CLI's /logout. API-key
		// providers drop both the runtime override and the stored credential so
		// the removal survives a reload.
		const runtime = this.modelRuntime as ModelRuntime & {
			logout?: (providerId: string) => Promise<void>;
		};
		const isOAuth =
			typeof this.modelRuntime.isUsingOAuth === "function" &&
			this.modelRuntime.isUsingOAuth(provider);
		if (isOAuth && typeof runtime.logout === "function") {
			await runtime.logout(provider);
		} else {
			await this.modelRuntime.removeRuntimeApiKey(provider);
			await this.clearStoredApiKeyCredential(provider);
		}
		await this.refreshModels();
		this.modelRegistryHandler.invalidateCliModelIdsCache();
		this.notifyWebview({
			type: "provider-auth",
			data: await this.getProviderAuthData(),
		});
	}

	/**
	 * Open a URL in the system browser (OAuth login links).
	 */
	async openExternalUrl(url: string): Promise<void> {
		try {
			const uri = vscode.Uri.parse(url);
			if (uri.scheme !== "http" && uri.scheme !== "https") {
				this.logDebug("[PI] Refusing to open non-http(s) external URL:", url);
				return;
			}
			await vscode.env.openExternal(uri);
		} catch (error) {
			this.logDebug("[PI] Failed to open external URL:", url, error);
		}
	}

	/**
	 * Start an interactive OAuth login for a provider, mirroring the PI CLI's
	 * /login flow: ModelRuntime.login() drives the provider's OAuth method
	 * while we surface its events/prompts in the webview. Completion is
	 * reported via `provider-login-result` messages; flow errors do not
	 * reject (validation problems do).
	 */
	async loginProvider(providerId: string): Promise<void> {
		const id = providerId?.trim();
		if (!id) throw new Error("Provider ID is required");

		if (!this.isInitialized || !this.modelRuntime) {
			await this.initialize();
		}
		if (!this.modelRuntime) throw new Error("Model runtime not initialized");

		const runtime = this.modelRuntime as ModelRuntime & {
			login?: (
				providerId: string,
				type: "oauth",
				interaction: LoginInteraction,
			) => Promise<unknown>;
		};
		if (typeof runtime.login !== "function") {
			throw new Error(
				"OAuth login requires PI CLI 0.84 or newer. Update the PI CLI, then reload the window.",
			);
		}

		const providerInfo = runtime.getProviders().find((p) => p.id === id) as
			{ id: string; auth?: { oauth?: unknown } } | undefined;
		if (!providerInfo?.auth?.oauth) {
			throw new Error(`"${id}" does not offer OAuth login.`);
		}

		if (this.activeLogins.has(id)) {
			throw new Error(`A login for "${id}" is already in progress.`);
		}

		const controller = new AbortController();
		this.activeLogins.set(id, controller);
		controller.signal.addEventListener(
			"abort",
			() => this.rejectPendingLoginPrompts(id, "Login cancelled"),
			{ once: true },
		);

		const sendResult = (data: {
			provider: string;
			success: boolean;
			message?: string;
			error?: string;
			cancelled?: boolean;
		}) => this.notifyWebview({ type: "provider-login-result", data });

		const cleanup = () => {
			this.activeLogins.delete(id);
			this.rejectPendingLoginPrompts(id, "Login cancelled");
		};

		try {
			await runtime.login(id, "oauth", {
				signal: controller.signal,
				notify: (event) => {
					// The CLI opens the browser automatically on auth/device-code
					// events; do the same via the system browser.
					if (event.type === "auth_url") {
						void this.openExternalUrl(event.url);
					} else if (event.type === "device_code") {
						void this.openExternalUrl(event.verificationUri);
					}
					this.notifyWebview({
						type: "provider-login-event",
						data: { provider: id, event },
					});
				},
				prompt: (prompt) => this.requestLoginPrompt(id, prompt),
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			cleanup();
			if (error instanceof Error && error.name === "CredentialSynchronizationError") {
				// Login itself succeeded; only local model state failed to sync —
				// the CLI reports this the same way after /login.
				sendResult({
					provider: id,
					success: true,
					message: `Logged in, but local model state could not be synchronized: ${message}`,
				});
			} else {
				sendResult({
					provider: id,
					success: false,
					error: message,
					cancelled: message === "Login cancelled",
				});
			}
			return;
		}

		cleanup();

		// Credentials are now on disk; refresh model/provider lists so the new
		// auth state shows up everywhere (mirrors the CLI's post-login refresh).
		try {
			await this.refreshModels();
		} catch (error) {
			this.logError("[PI] Post-login model refresh failed:", error);
		}
		sendResult({ provider: id, success: true });
	}

	/** Abort an in-flight OAuth login and reject its pending prompts. */
	cancelProviderLogin(providerId: string): void {
		const controller = this.activeLogins.get(providerId);
		if (controller) {
			controller.abort();
		} else {
			this.rejectPendingLoginPrompts(providerId, "Login cancelled");
		}
	}

	/** Answer a login prompt previously sent to the webview. */
	resolveLoginPrompt(
		providerId: string,
		promptId: string,
		value: string | undefined,
		cancelled: boolean,
	): void {
		const entry = this.pendingLoginPrompts.get(promptId);
		if (!entry || entry.provider !== providerId) return;
		this.pendingLoginPrompts.delete(promptId);
		if (cancelled || typeof value !== "string") {
			entry.reject(new Error("Login cancelled"));
		} else {
			entry.resolve(value);
		}
	}

	/**
	 * Send a login prompt to the webview and await the user's answer.
	 * Cancellation is handled by the login's AbortController, which rejects
	 * all pending prompts for the provider (same race the CLI dialog runs).
	 */
	private requestLoginPrompt(
		providerId: string,
		prompt: LoginPrompt & { signal?: AbortSignal },
	): Promise<string> {
		const promptId = `login-prompt-${++this.loginPromptSeq}`;
		const { signal: _signal, ...serializable } = prompt;
		return new Promise<string>((resolve, reject) => {
			// Register the pending entry BEFORE notifying the webview: if the
			// answer arrives synchronously (or the provider aborts mid-flight),
			// resolveLoginPrompt must find the entry instead of silently dropping it.
			this.pendingLoginPrompts.set(promptId, {
				provider: providerId,
				resolve,
				reject,
			});
			this.notifyWebview({
				type: "provider-login-prompt",
				data: { provider: providerId, promptId, prompt: serializable },
			});
		});
	}

	/** Reject every unanswered login prompt for a provider. */
	private rejectPendingLoginPrompts(providerId: string, message: string): void {
		for (const [promptId, entry] of this.pendingLoginPrompts) {
			if (entry.provider !== providerId) continue;
			this.pendingLoginPrompts.delete(promptId);
			entry.reject(new Error(message));
		}
	}

	/** Whether this workspace may load project-local PI resources (including .pi/mcp.json). */
	private isProjectTrustedForResources(): boolean {
		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		// SettingsManager starts trusted until a ResourceLoader reload resolves the
		// decision. Only rely on it once a session has run that reload; before
		// then, use the stored decision (a missing decision means untrusted).
		if (this.session && this.settingsManager) {
			try {
				return this.settingsManager.isProjectTrusted();
			} catch (error) {
				this.logError("[PI] Could not read project trust from settings", error);
			}
		}
		try {
			return new ProjectTrustStore(piAgentProviderInternals.getAgentDir()).get(cwd) === true;
		} catch (error) {
			this.logError("[PI] Could not read project trust store", error);
			return false;
		}
	}

	/** Open the global or project MCP config in an editor tab, creating it if missing. */
	async openMcpConfig(scope: "global" | "project"): Promise<void> {
		if (!this.isInitialized) {
			await this.initialize();
		}
		const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		const filePath =
			scope === "project"
				? path.join(cwd, ".pi", "mcp.json")
				: path.join(piAgentProviderInternals.getAgentDir(), "mcp.json");
		await this.openOrCreateConfigPath(filePath, '{\n  "mcpServers": {}\n}\n');
	}

	private async openOrCreateConfigPath(filePath: string, initialContent: string): Promise<void> {
		await piAgentProviderInternals.mkdir(path.dirname(filePath), { recursive: true });
		if (!piAgentProviderInternals.existsFile(filePath)) {
			try {
				await piAgentProviderInternals.writeFile(filePath, initialContent, { flag: "wx" });
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
			}
		}
		const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
		await vscode.window.showTextDocument(doc);
	}

	// The MCP methods are called through ProviderApi by MessageHandler. Fallow
	// cannot follow that interface dispatch, so they are marked here.
	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async listMcpServers() {
		if (!this.isInitialized) await this.initialize();
		return this.mcpManager.list();
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async checkMcpServers() {
		if (!this.isInitialized) await this.initialize();
		return this.mcpManager.check();
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async addMcpServer(input: Parameters<McpManager["add"]>[0]): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		await this.mcpManager.add(input);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async removeMcpServer(name: string, scope: "global" | "project"): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		await this.mcpManager.remove(name, scope);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async updateMcpServerConfig(
		name: string,
		patch: Parameters<McpManager["updateConfig"]>[1],
		scope?: "global" | "project",
	): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		await this.mcpManager.updateConfig(name, patch, scope);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async loginMcpServer(name: string): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		await this.mcpManager.login(name);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	async logoutMcpServer(name: string): Promise<void> {
		if (!this.isInitialized) await this.initialize();
		await this.mcpManager.logout(name);
	}

	/** Open a PI config/prompt file in an editor tab, creating it if missing. */
	async openConfigFile(file: ConfigFileKey): Promise<void> {
		if (!this.isInitialized) {
			await this.initialize();
		}
		const spec = CONFIG_FILES[file];
		const agentDir = piAgentProviderInternals.getAgentDir();
		const filePath = path.join(agentDir, spec.fileName);

		await piAgentProviderInternals.mkdir(agentDir, { recursive: true });

		if (!piAgentProviderInternals.existsFile(filePath)) {
			if (spec.confirmCreate) {
				const choice = await vscode.window.showInformationMessage(
					`Creating ${spec.fileName} will replace pi's default system prompt for new sessions. Continue?`,
					{ modal: false },
					"Create",
				);
				if (choice !== "Create") {
					return;
				}
			}
			// Write only if the file does not already exist.
			try {
				await piAgentProviderInternals.writeFile(filePath, spec.initialContent, {
					flag: "wx",
				});
			} catch (error: unknown) {
				if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") {
					throw error;
				}
			}
		}

		const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
		await vscode.window.showTextDocument(doc);
	}

	// Session list methods delegated to sessionListManager

	async listSessions(forceRefresh = false): Promise<SessionItem[]> {
		return this.sessionListManager.listSessions(forceRefresh);
	}

	invalidateSessionListCache(): void {
		this.sessionListManager.invalidateSessionListCache();
	}

	private handleSessionEvent(event: AgentSessionEvent) {
		this.notifyWebview({ type: "pi-event", data: event });

		// The system prompt can change per run (extensions mutate it); re-push it
		// when a run starts so the prompt panel stays live.
		if (event.type === "agent_start") {
			this.sendSystemPrompt();
		}

		// Refresh the session list when messages change (use cache to avoid disk I/O)
		if (event.type === "message_end" || event.type === "agent_end") {
			this.sessionListManager.refreshSessionList(false);
		}

		// Push token stats on message/agent end
		if (event.type === "message_end" || event.type === "agent_end") {
			this.sendSessionStats();
		}

		// Push context usage on session events that change context
		if (
			event.type === "compaction_end" ||
			event.type === "session_info_changed" ||
			event.type === "thinking_level_changed"
		) {
			const usage = this.getContextUsage();
			this.notifyWebview({
				type: "context-usage",
				data: usage ?? { tokens: null, contextWindow: 0, percent: null },
			});
		}

		if (event.type === "session_info_changed") {
			this.sessionListManager
				.refreshSessionList(true)
				.catch((e) => this.logError("[PI] refreshSessionList in event handler failed:", e));
			this.notifyWebview({
				type: "session-name-changed",
				data: { name: event.name },
			});
			this.sendSessionResources().catch((e) =>
				this.logError("[PI] sendSessionResources in event handler failed:", e),
			);
			// Immediately push updated footer data (includes session name)
			this.footerManager.sendFooterData(
				this.session
					? {
							getCwd: () => this.session!.sessionManager.getCwd(),
							sessionName: this.session!.sessionName,
						}
					: null,
			);
		}

		// ── Session auto-naming flow ──────────────────
		// Title the session on first user message (matching PI CLI behavior:
		// first user message becomes the session display name immediately).
		// A name derived from the auto-context preamble counts as unnamed
		// so it can be replaced with the real request text.
		if (
			event.type === "message_start" &&
			event.message?.role === "user" &&
			!this.sessionListManager.autoNamingTriggered &&
			this.session &&
			(!this.session.sessionName || isAutoContextDerivedName(this.session.sessionName))
		) {
			this.logDebug(
				"[PI] Auto-naming: first user message received, attempting to name session",
			);
			this.sessionListManager.autoNamingTriggered =
				this.sessionListManager.tryAutoSessionNameFromUserMessage(event.message);
			if (this.sessionListManager.autoNamingTriggered) {
				this.logDebug("[PI] Auto-naming: session named from user message");
				this.sessionListManager.invalidateSessionListCache(); // Force session list refresh
				this.sessionListManager.refreshSessionList(true);
			}
		}

		// Also try to improve the name after the first assistant response,
		// but only if we didn't already set a real name from the user message.
		// A junk auto-context name is always eligible for replacement.
		if (
			event.type === "agent_end" &&
			!event.willRetry &&
			this.session &&
			(!this.session.sessionName || isAutoContextDerivedName(this.session.sessionName)) &&
			(!this.sessionListManager.autoNamingTriggered ||
				(this.session.sessionName !== undefined &&
					isAutoContextDerivedName(this.session.sessionName)))
		) {
			this.logDebug(
				"[PI] Auto-naming: agent response complete, attempting to improve session name",
			);
			this.sessionListManager.autoNamingTriggered =
				this.sessionListManager.tryAutoSessionName();
			if (this.sessionListManager.autoNamingTriggered) {
				this.logDebug("[PI] Auto-naming: session name improved from assistant response");
				this.sessionListManager.invalidateSessionListCache(); // Force session list refresh
				this.sessionListManager.refreshSessionList(true);
			}
		}

		// Re-send session-history after agent completes so messages get entryId
		// for fork support. Live pi-event messages lack entryId because SDK's
		// AgentMessage type doesn't carry it — it only exists in session path entries.
		if (event.type === "agent_end" && !event.willRetry && this.session) {
			try {
				const serialized = this.getSerializedSessionMessages(this.session);
				this.notifyWebview({
					type: "session-history",
					data: { sessionId: this.session.sessionId, messages: serialized },
				});
			} catch (e) {
				this.logError("[PI] Failed to re-send session history after agent end:", e);
			}
		}

		// Derive activity statuses from session events
		if (event.type === "tool_execution_start") {
			const toolName = event.toolName || "tool";
			// Build a brief description from args for common tools
			let description = toolName;
			const args = event.args;
			if (args && typeof args === "object") {
				if (args.file_path || args.filePath || args.path) {
					description = `${toolName}: ${args.file_path || args.filePath || args.path}`;
				} else if (args.command) {
					description = `${toolName}: ${String(args.command).slice(0, 60)}`;
				} else if (args.pattern) {
					description = `${toolName}: ${String(args.pattern).slice(0, 60)}`;
				} else if (args.glob) {
					description = `${toolName}: ${args.glob}`;
				}
			}
			this.notifyWebview({
				type: "activity-start",
				data: {
					key: `tool:${event.toolCallId}`,
					text: description,
					activityType: "tool",
				},
			});
		} else if (event.type === "tool_execution_end") {
			this.notifyWebview({
				type: "activity-end",
				data: { key: `tool:${event.toolCallId}` },
			});
		} else if (event.type === "compaction_start") {
			let compactText = "Compacting context";
			if (event.reason === "threshold") {
				compactText = "Auto-compacting (threshold reached)";
			} else if (event.reason === "overflow") {
				compactText = "Auto-compacting (context overflow)";
			} else if (event.reason === "manual") {
				compactText = "Compacting context";
			}
			this.notifyWebview({
				type: "activity-start",
				data: { key: "compaction", text: compactText, activityType: "system" },
			});
		} else if (event.type === "compaction_end") {
			// Show compaction result — clear after 3s to show briefly
			if (event.errorMessage) {
				this.notifyWebview({
					type: "activity-start",
					data: {
						key: "compaction",
						text: `Compaction error: ${event.errorMessage}`,
						activityType: "system",
					},
				});
			} else if (event.aborted) {
				this.notifyWebview({
					type: "activity-start",
					data: {
						key: "compaction",
						text: "Compaction aborted",
						activityType: "system",
					},
				});
			} else {
				this.notifyWebview({
					type: "activity-start",
					data: {
						key: "compaction",
						text: "Context compacted ✓",
						activityType: "system",
					},
				});
			}
			setTimeout(() => {
				this.notifyWebview({
					type: "activity-end",
					data: { key: "compaction" },
				});
			}, 3000);
		} else if (event.type === "auto_retry_start") {
			const attempt = event.attempt || 1;
			this.notifyWebview({
				type: "activity-start",
				data: {
					key: "retry",
					text: `Retry ${attempt}/${event.maxAttempts || "?"}`,
					activityType: "system",
				},
			});
		} else if (event.type === "auto_retry_end") {
			this.notifyWebview({
				type: "activity-end",
				data: { key: "retry" },
			});
		}
	}

	/** Serialize AgentSession messages to webview-friendly format */
	private serializeMessages(messages: any[]) {
		return serializeMessages(messages);
	}

	private getSerializedSessionMessages(session: AgentSession) {
		const sessionManager = session.sessionManager as any;
		// ponytail: prefer path entries (root→leaf) so messages carry entryId for fork support.
		// session.messages only carries raw AgentMessage without entryId.
		const pathEntries =
			typeof sessionManager?.getBranch === "function"
				? sessionManager.getBranch()
				: sessionManager?.getPath?.();
		if (Array.isArray(pathEntries) && pathEntries.length > 0) {
			return this.serializeMessages(pathEntries);
		}
		return this.serializeMessages(session.messages);
	}

	private getSessionEntry(sessionManager: any, entryId: string): any | undefined {
		if (typeof sessionManager?.getEntry === "function") {
			return sessionManager.getEntry(entryId);
		}
		const pathEntries =
			typeof sessionManager?.getBranch === "function"
				? sessionManager.getBranch()
				: sessionManager?.getPath?.();
		if (Array.isArray(pathEntries)) {
			return pathEntries.find((entry: any) => entry?.id === entryId);
		}
		return undefined;
	}

	private extractUserMessageText(message: any): string {
		if (typeof message?.content === "string") {
			return message.content;
		}
		if (Array.isArray(message?.content)) {
			return message.content
				.filter((part: any) => part?.type === "text")
				.map((part: any) => part?.text || "")
				.join("\n");
		}
		return "";
	}

	private extractUserMessageImages(message: any): ImageContent[] | undefined {
		if (!Array.isArray(message?.content)) {
			return undefined;
		}
		const images = message.content
			.filter(
				(part: any) =>
					part?.type === "image" &&
					typeof part?.data === "string" &&
					typeof part?.mimeType === "string",
			)
			.map((part: any) => ({
				type: "image" as const,
				data: part.data,
				mimeType: part.mimeType,
				name: typeof part.name === "string" ? part.name : undefined,
			}));
		return images.length > 0 ? images : undefined;
	}

	private startFooterForSession(session?: AgentSession): void {
		if (!session) return;
		this.footerManager.start({
			getCwd: () => session.sessionManager.getCwd(),
			sessionName: session.sessionName,
		});
	}

	private sendSessionStats() {
		const stats = this.getSessionStats();
		if (stats) {
			this.notifyWebview({
				type: "session-stats",
				data: { tokens: stats.tokens },
			});
		}
	}

	private notifyWebview(message: { type: string; data?: unknown }) {
		if (this.view) {
			this.view.webview.postMessage(message);
		}
	}

	private async getProjectContext(): Promise<string> {
		return this.sessionResources.getProjectContext();
	}

	// Package methods delegated to packageManager

	async listPackages(): Promise<EnrichedPackage[]> {
		return this.packageManager.listPackages();
	}

	async installPackage(source: string): Promise<void> {
		await this.packageManager.installPackage(source);
		// Package may register new providers/models, refresh after install
		await this.refreshModels();
	}

	async uninstallPackage(source: string): Promise<void> {
		await this.packageManager.uninstallPackage(source);
		// Package may have registered providers, refresh after uninstall
		await this.refreshModels();
	}

	async updatePackages(): Promise<void> {
		await this.packageManager.updatePackages();
		await this.refreshModels();
	}

	// Skill methods

	private toWebviewSkill(s: any): {
		name: string;
		description: string;
		sourceName: string | null;
		packageSource: string | null;
		key: string;
		path: string;
		sourceType: string;
	} {
		return {
			name: s.name,
			description: s.description || "",
			sourceName:
				s.sourceInfo?.origin === "package"
					? s.sourceInfo?.source?.replace(/^npm:/, "")?.replace(/^git:/, "") || null
					: null,
			packageSource: s.sourceInfo?.origin === "package" ? s.sourceInfo?.source || null : null,
			key: this.skillToggleKey(s),
			path: s.filePath || s.path || "",
			sourceType:
				s.sourceInfo?.origin === "package"
					? "package"
					: s.sourceInfo?.scope === "user" || s.sourceInfo?.scope === "project"
						? "local"
						: "built-in",
		};
	}

	async getAllSkills(): Promise<
		Array<{
			name: string;
			description: string;
			sourceName: string | null;
			packageSource: string | null;
			key: string;
			path: string;
			sourceType: string;
		}>
	> {
		if (!this.session) return [];
		try {
			const rl = this.session.resourceLoader as any;
			if (!rl) return [];
			const skills = rl.getAllSkills?.() || rl.getSkills().skills || [];
			return skills.map((s: any) => this.toWebviewSkill(s));
		} catch {
			return [];
		}
	}

	private getWebviewSkillList(
		lightMode: boolean,
	): Promise<Awaited<ReturnType<PiAgentProvider["getAllSkills"]>>> {
		return lightMode ? Promise.resolve([]) : this.getAllSkills();
	}

	sendSkillsList(): Promise<void> {
		return this.getAllSkills().then((skills) => {
			this.notifyWebview({
				type: "skills-list",
				data: { skills },
			});
		});
	}

	/**
	 * Push the session's live system prompt to the webview. The prompt is read
	 * from the active AgentSession (the SDK resolves SYSTEM.md, settings
	 * overrides, and extension modifications), so the panel always shows what
	 * the model actually receives. Unavailable before a session exists.
	 */
	sendSystemPrompt(): void {
		// Answer even without a live session. The panel gates its request on
		// session resources (which can exist before a session starts), and the
		// old silent `return` left it waiting on a reply that never came — it
		// only recovered via its backstop timer. An empty prompt makes the empty
		// state immediate and explicit instead.
		if (!this.session) {
			this.notifyWebview({ type: "system-prompt", data: { prompt: "" } });
			return;
		}
		try {
			this.notifyWebview({
				type: "system-prompt",
				data: { prompt: this.session.systemPrompt },
			});
		} catch (e) {
			this.logError("[PI] Failed to read the system prompt:", e);
		}
	}

	getSkillDiscovery(): boolean {
		const config = vscode.workspace.getConfiguration("pi-agent");
		return !config.get<boolean>("disableSkillDiscovery", false);
	}

	/**
	 * Which pi-agent.* settings override PI's SYSTEM.md / APPEND_SYSTEM.md
	 * discovery: when set, the resource loader never consults the files.
	 */
	getSystemPromptOverrides(): { systemPrompt: boolean; appendSystemPrompts: boolean } {
		const config = vscode.workspace.getConfiguration("pi-agent");
		const systemPrompt = config.get<string | null>("systemPrompt", null);
		const appendSystemPrompts = config.get<string[]>("appendSystemPrompts", []);
		return {
			systemPrompt: !!systemPrompt,
			appendSystemPrompts: appendSystemPrompts.length > 0,
		};
	}

	setSkillDiscovery(enabled: boolean): void {
		const config = vscode.workspace.getConfiguration("pi-agent");
		config
			.update("disableSkillDiscovery", !enabled, vscode.ConfigurationTarget.Global)
			.then(() => {
				this.reloadSessionResources();
			});
	}

	/** Whether pi runs in light mode (all discovery off, core tools only). */
	getLightMode(): boolean {
		const config = vscode.workspace.getConfiguration("pi-agent");
		return config.get<boolean>("lightMode", false);
	}

	/**
	 * Enable/disable pi light mode. The config change listener in extension.ts
	 * restarts the live session so the new flags apply without a window reload.
	 */
	async setLightMode(enabled: boolean): Promise<void> {
		const config = vscode.workspace.getConfiguration("pi-agent");
		await config.update("lightMode", enabled, vscode.ConfigurationTarget.Global);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	getResourceToggles(): { disabledSkills: string[]; disabledPackages: string[] } {
		return this.getDisabledResourceKeys();
	}

	private async updateDisabledResourceList(
		setting: "disabledSkills" | "disabledPackages",
		key: string,
		enabled: boolean,
	): Promise<void> {
		const config = vscode.workspace.getConfiguration("pi-agent");
		const configured = config.get<unknown>(setting, []);
		const current = Array.isArray(configured)
			? configured.filter((item): item is string => typeof item === "string")
			: [];
		const next = enabled
			? current.filter((item) => item !== key)
			: current.includes(key)
				? current
				: [...current, key];
		await config.update(setting, next, vscode.ConfigurationTarget.Global);
		this.notifyWebview({
			type: "resource-toggles-changed",
			data: this.getDisabledResourceKeys(),
		});
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	setSkillEnabled(key: string, enabled: boolean): Promise<void> {
		return this.updateDisabledResourceList("disabledSkills", key, enabled);
	}

	// fallow-ignore-next-line unused-class-member -- invoked through ProviderApi by MessageHandler
	setPackageEnabled(source: string, enabled: boolean): Promise<void> {
		return this.updateDisabledResourceList("disabledPackages", source, enabled);
	}

	/** Whether a usable pi binary was resolved (not just the fallback 'pi' name). */
	getPiBinaryPath(): string {
		return this.binaryService.getResolvedPath() ?? this.binaryService.getBinaryPath();
	}

	/** Working directory of the live session, or null when no session exists. */
	getSessionCwd(): string | null {
		return this.session?.sessionManager.getCwd() ?? null;
	}

	/**
	 * Model pinned for commit-message drafting (`provider/id`). An empty value
	 * means the standard PI model is used.
	 */
	getCommitMessageModel(): string {
		const config = vscode.workspace.getConfiguration("pi-agent");
		return config.get<string>("git.commitMessageModel", "").trim();
	}

	async setCommitMessageModel(modelId: string): Promise<void> {
		const config = vscode.workspace.getConfiguration("pi-agent");
		await config.update("git.commitMessageModel", modelId, vscode.ConfigurationTarget.Global);
	}

	/**
	 * Rebuild the agent session so newly-set resource flags (e.g. light mode's
	 * `no*` options, which are fixed at resource-loader construction) take
	 * effect, while keeping the current conversation.
	 */
	async restartSessionPreservingHistory(): Promise<void> {
		if (!this.session) return;

		try {
			await this.tearDownCurrentSession("reload");
			await this.createSession();

			// Re-send the transcript and resources so the webview stays in sync
			// after the session object was replaced.
			const messages = this.session ? this.getSerializedSessionMessages(this.session) : [];
			this.notifyWebview({
				type: "session-history",
				data: {
					sessionId: this.session?.sessionId,
					messages,
					// The live session was rebuilt, not replaced: keep the webview
					// on its current tab instead of yanking it back to chat.
					restored: true,
				},
			});
			await this.sendSessionResources();
			// Re-sync the runtime state the webview reflects: light mode itself
			// plus the auto-context toggle it forces off (and restores on exit).
			this.notifyWebview({
				type: "light-mode-changed",
				data: { enabled: this.getLightMode() },
			});
			this.notifyWebview({
				type: "auto-context-changed",
				data: { enabled: this.getAutoContext() },
			});
			this._onDidChangeTreeData.fire();
		} catch (e) {
			this.logError("[PI] Failed to restart session after setting change:", e);
			vscode.window.showErrorMessage(
				`Failed to apply setting change to the current session: ${String(e)}`,
			);
		}
	}

	async setExtraSkillPaths(paths: string[]): Promise<void> {
		const config = vscode.workspace.getConfiguration("pi-agent");
		await config.update("extraSkills", paths, vscode.ConfigurationTarget.Global);
		await this.reloadSessionResources();
	}

	getExtraSkillPaths(): string[] {
		const config = vscode.workspace.getConfiguration("pi-agent");
		return config.get<string[]>("extraSkills", []);
	}

	async cycleModel() {
		if (!this.isInitialized) {
			await this.initialize();
		}

		const models = this.availableModels;
		if (models.length === 0) return;

		const currentIndex = models.findIndex((m) => m.id === this.currentModelId);
		const nextModel = models[(currentIndex + 1) % models.length];
		if (nextModel) {
			await this.setModel(nextModel.id);
		}
	}

	async cycleThinkingLevel() {
		if (!this.isInitialized) {
			await this.initialize();
		}

		const available = this.getAvailableThinkingLevels(this.currentModelId);
		const current = this.getThinkingLevel();
		const currentIndex = available.indexOf(current);
		const nextLevel = available[(currentIndex + 1) % available.length] || available[0] || "off";

		await this.setThinkingLevel(nextLevel);
		this.notifyWebview({
			type: "thinking-level-changed",
			data: { level: nextLevel },
		});
	}

	private setupEditorWebview(panel: vscode.WebviewPanel) {
		panel.webview.onDidReceiveMessage(this.messageHandler.handle.bind(this.messageHandler));
		this.editorChatPanels.add(panel);
		panel.onDidDispose(() => {
			this.editorChatPanels.delete(panel);
		});
	}

	async openCurrentSessionInEditor() {
		if (!this.session) {
			vscode.window.showInformationMessage("No active session to open");
			return;
		}

		const panel = vscode.window.createWebviewPanel(
			"piChatEditor",
			`PI: ${this.session.sessionId}`,
			vscode.ViewColumn.One,
			{
				enableScripts: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview"),
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
				retainContextWhenHidden: true,
			},
		);
		this.setupEditorWebview(panel);
		panel.webview.html = await this.getWebviewContent(panel.webview);

		// Show session history in the editor
		const messages = this.getSerializedSessionMessages(this.session);
		panel.webview.postMessage({
			type: "session-history",
			data: { sessionId: this.session.sessionId, messages },
		});
	}

	async newChatInEditor() {
		await vscode.commands.executeCommand("pi-agent.newSession");

		const panel = vscode.window.createWebviewPanel(
			"piChatEditor",
			"PI: New Chat",
			vscode.ViewColumn.One,
			{
				enableScripts: true,
				localResourceRoots: [
					vscode.Uri.joinPath(this.context.extensionUri, "dist", "webview"),
					vscode.Uri.joinPath(this.context.extensionUri, "media"),
				],
				retainContextWhenHidden: true,
			},
		);
		this.setupEditorWebview(panel);
		panel.webview.html = await this.getWebviewContent(panel.webview);
	}

	// Public method for commands to notify webview
	notifyWebviewFromCommand(type: string, data?: unknown) {
		this.notifyWebview({ type, data });
	}

	/** Post a command message to the focused editor chat panel, if any.
	 *  Returns true when handled so callers can skip the sidebar fallback
	 *  (which would yank focus out of the editor panel). */
	postToActiveEditorChatPanel(type: string, data?: unknown): boolean {
		for (const panel of this.editorChatPanels) {
			if (panel.active) {
				void panel.webview.postMessage({ type, data });
				return true;
			}
		}
		return false;
	}

	// Voice Capture Methods — delegated to VoiceManager

	async toggleVoiceCapture() {
		await this.voiceManager.toggleVoiceCapture();
	}

	dispose() {
		this.extensionUIContext.stopStatusPoller();
		this.footerManager.stop();
		this.extensionStatuses.clear();
		this._onDidChangeTreeData.dispose();

		// Clean up model auto-refresh
		if (this.modelRefreshTimer) {
			clearInterval(this.modelRefreshTimer);
			this.modelRefreshTimer = undefined;
		}
		if (this.configFileWatcher) {
			this.configFileWatcher.close();
			this.configFileWatcher = undefined;
		}
		if (this.configFileWatcherTimer) {
			clearTimeout(this.configFileWatcherTimer);
			this.configFileWatcherTimer = undefined;
		}
		if (this.session) {
			// Emit session_shutdown so extensions (pi-lean-ctx MCP bridge, etc.)
			// can kill their child processes before the runner is invalidated.
			// Fire-and-forget via IIFE: vscode.Disposable requires synchronous dispose().
			void (async () => {
				try {
					await this.session!.extensionRunner.emit({
						type: "session_shutdown",
						reason: "quit",
					});
				} catch (e) {
					this.logDebug("[PI] session_shutdown emit failed (non-fatal):", e);
				}
				this.session!.dispose();
			})();
		}
		this.voiceManager.dispose();
	}
}

// Auto-naming helpers are now in session-manager.ts
