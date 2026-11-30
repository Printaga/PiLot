// ── Pi binary resolution and package output parsing ─────────────────────────

import * as vscode from "vscode";
import * as path from "node:path";
import * as fs from "node:fs";
import * as childProcess from "node:child_process";
import { stripAnsi } from "./utils/shell.js";

export type InstalledPackage = { source: string; path: string };

/** Enriched package info sent to the webview. */
export type EnrichedPackage = InstalledPackage & {
	description: string;
	version: string;
	types: string[];
	skills: Array<{ name: string; description: string }>;
	extensions: Array<{ path: string; sourceName: string | null }>;
	prompts: Array<{ name: string; description: string }>;
	/** True for synthetic local entries (e.g. local:user) that are not pi packages. */
	local?: boolean;
};
type PackageSettingEntry = string | { source?: string };

export const piBinaryInternals = {
	spawnSync: childProcess.spawnSync,
	// Tests stub filesystem access through this seam; ESM namespaces are frozen.
	accessSync: (p: string, mode?: number) => fs.accessSync(p, mode),
};

// ── Binary resolution ───────────────────────────────────────────────────

/**
 * Shell characters that would be interpreted rather than resolved as part of a
 * program name: command substitution, chaining, redirection, background, and the
 * newline that separates commands. `"`, `%`, and `^` are interpreted by cmd.exe and
 * are covered separately below, because they cannot be escaped by wrapping the
 * value in quotes the way the POSIX characters are avoided by not being present.
 *
 * `pi-agent.binaryPath` is read from settings, and settings can come from the
 * workspace — `.vscode/settings.json` is part of a clone. The resolved value is
 * handed to a `shell: true` child as the program name, so a value carrying any of
 * these would be executed as shell syntax instead of resolved as a program. A path
 * may legitimately contain many other symbols (spaces and parentheses appear in
 * real install locations), so this refuses the execution characters rather than
 * allowlisting a path alphabet.
 */
const SHELL_EXECUTION_METACHARACTERS = /[;&|$`<>\n\r]/;

/**
 * Characters cmd.exe acts on. A `"` would close the wrapping quote and expose the
 * `&` that followed it, `%` expands a variable, `^` escapes the next character,
 * and `!` expands under delayed expansion. No Windows path may contain `"`, so
 * refusing it costs nothing. These are the same characters `quoteShellArg()`
 * refuses on Windows, so the two boundaries agree.
 */
const CMD_EXECUTION_METACHARACTERS = /["%^!]/;

/** Upper bound on a configured binary path, so a pathological setting cannot be
 * echoed back into a dialog or a child argument list. */
const MAX_BINARY_PATH_LENGTH = 4096;

/**
 * Whether `value` may be used as the program name without being reinterpreted by
 * the shell that starts the pi process.
 */
export function isSafeBinaryPath(value: string, platform: string = process.platform): boolean {
	if (!value || value.length > MAX_BINARY_PATH_LENGTH) {
		return false;
	}
	if (SHELL_EXECUTION_METACHARACTERS.test(value)) {
		return false;
	}
	// `!` and `%` are only live for cmd.exe; on a POSIX shell they are inert, so a
	// path legitimately containing one is still accepted there.
	if (platform === "win32" && CMD_EXECUTION_METACHARACTERS.test(value)) {
		return false;
	}
	// A leading `(` or `{` opens a subshell or a command group when it sits in the
	// program position. The same characters later in a path are inert.
	return !value.startsWith("(") && !value.startsWith("{");
}

/** Check if the user-configured pi binary path is valid. Returns null to fall through to default resolution. */
export function resolvePiBinaryFromSetting(rawPath: string): string | null {
	const trimmed = rawPath.trim();
	if (!trimmed || trimmed === "pi") {
		return null; // Use default resolution
	}

	// A value carrying shell syntax is refused rather than resolved: accepting it
	// would let a workspace-supplied setting execute as shell syntax. An unusable
	// setting falls through to default resolution, as an unreadable path already did.
	if (!isSafeBinaryPath(trimmed)) {
		return null;
	}

	if (path.isAbsolute(trimmed)) {
		try {
			piBinaryInternals.accessSync(
				trimmed,
				process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
			);
			return trimmed;
		} catch {
			// On Windows, try common executable suffixes when the bare path doesn't exist
			if (process.platform === "win32") {
				for (const ext of [".exe", ".cmd"]) {
					try {
						piBinaryInternals.accessSync(trimmed + ext, fs.constants.F_OK);
						return trimmed + ext;
					} catch {
						/* suffix not found, try next */
					}
				}
			}
			return null;
		}
	}

	const hasPathSep =
		trimmed.includes("/") || (process.platform === "win32" && trimmed.includes("\\"));
	if (hasPathSep) {
		const workspaceFolders = vscode.workspace.workspaceFolders;
		const basePath = workspaceFolders?.[0]?.uri.fsPath || process.cwd();
		const resolvedPath = path.join(basePath, trimmed);
		try {
			piBinaryInternals.accessSync(
				resolvedPath,
				process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
			);
			// The joined path inherits the workspace folder name, which a repository also
			// controls, so the resolved value is checked rather than only the setting.
			return isSafeBinaryPath(resolvedPath) ? resolvedPath : null;
		} catch {
			return null;
		}
	}

	return trimmed;
}

/**
 * The install directory the CommonJS loader loaded the PI SDK from, or null.
 * loader.cjs publishes it on globalThis because it runs before the bundle and
 * discovers the SDK on its own (deliberately without consulting PATH).
 */
function sdkInstallNodeModules(): string | null {
	const value = (globalThis as { __pillotSdkNodeModules?: unknown }).__pillotSdkNodeModules;
	return typeof value === "string" && path.isAbsolute(value) ? value : null;
}

/**
 * The `pi` launcher shipped by the install whose SDK was loaded, or null when
 * that install has none.
 *
 * The loader picks the newest discovered install; probing well-known CLI paths
 * separately can land on a different (older) installation, which would leave the
 * in-process SDK and the spawned CLI on different PI versions. Preferring the
 * launcher from the SDK's own install keeps the two together, and returning null
 * when it is missing leaves the previous resolution untouched.
 */
function sdkInstallBinaryCandidates(nodeModules: string): string[] {
	// npm local, pnpm, bun and mise/aube installs expose `.bin/pi`.
	const suffixes = process.platform === "win32" ? [".cmd", ".exe", ""] : [""];
	const candidates = suffixes.map((suffix) => path.join(nodeModules, ".bin", "pi" + suffix));
	// POSIX global npm (`<prefix>/lib/node_modules`) and Homebrew Cellar
	// (`<cellar>/<ver>/libexec/lib/node_modules`) link `pi` under `bin/` instead of `.bin/`.
	if (process.platform !== "win32" && path.basename(nodeModules) === "node_modules") {
		const parent = path.dirname(nodeModules);
		if (path.basename(parent) === "lib") {
			const grandparent = path.dirname(parent);
			if (path.basename(grandparent) === "libexec") {
				candidates.push(path.resolve(grandparent, "..", "bin", "pi"));
			}
			candidates.push(path.resolve(parent, "..", "bin", "pi"));
		}
	}
	return candidates;
}

function findPiBinaryInSdkInstall(): string | null {
	const nodeModules = sdkInstallNodeModules();
	if (!nodeModules) return null;
	return firstUsableBinary(sdkInstallBinaryCandidates(nodeModules));
}

/**
 * Subdirectories of `dir`, bounded so a huge global root cannot stall startup.
 * Every filesystem probe here is best-effort: missing/unreadable dirs mean
 * "not installed that way", not an error.
 */
function listSubdirs(dir: string, max = 30): string[] {
	try {
		return fs
			.readdirSync(dir, { withFileTypes: true })
			.filter((entry) => {
				try {
					return entry.isDirectory();
				} catch {
					return false;
				}
			})
			.map((entry) => entry.name)
			.slice(0, max);
	} catch {
		return [];
	}
}

/** First candidate that exists (and is executable on POSIX). */
function firstUsableBinary(candidates: string[]): string | null {
	for (const candidate of candidates) {
		if (!candidate || !path.isAbsolute(candidate)) continue;
		if (!isSafeBinaryPath(candidate)) continue;
		try {
			piBinaryInternals.accessSync(
				candidate,
				process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
			);
			return candidate;
		} catch {
			continue;
		}
	}
	return null;
}

/** nvm: ~/.nvm/versions/node/<version>/bin/pi */
function collectNvmCandidates(home: string): string[] {
	const base = path.join(home, ".nvm", "versions", "node");
	return listSubdirs(base).map((version) => path.join(base, version, "bin", "pi"));
}

/** fnm: ~/.local/share/fnm/node-versions/<version>/installation/bin/pi */
function collectFnmCandidates(home: string): string[] {
	const base = path.join(home, ".local", "share", "fnm", "node-versions");
	return listSubdirs(base).map((version) =>
		path.join(base, version, "installation", "bin", "pi"),
	);
}

/** pnpm global versioned installs: ~/.local/share/pnpm/global/<v>/node_modules/.bin/pi */
function collectPnpmGlobalCandidates(home: string): string[] {
	const out: string[] = [];
	const bases =
		process.platform === "win32"
			? [
					path.join(home, "AppData", "Local", "pnpm", "global"),
					path.join(home, "AppData", "Roaming", "pnpm", "global"),
				]
			: [path.join(home, ".local", "share", "pnpm", "global")];
	for (const base of bases) {
		for (const version of listSubdirs(base)) {
			const suffix = process.platform === "win32" ? ".cmd" : "";
			out.push(path.join(base, version, "node_modules", ".bin", "pi" + suffix));
			if (process.platform === "win32") {
				out.push(path.join(base, version, "node_modules", ".bin", "pi.exe"));
			}
		}
	}
	return out;
}

/**
 * mise installs: ~/.local/share/mise/installs/npm-<pkg>/<version>/node_modules/.bin/pi.
 * Only the npm-backed categories can ship the pi launcher; the scan is bounded
 * (categories x versions) so a large tool store cannot stall startup.
 */
function collectMiseInstallCandidates(home: string): string[] {
	const out: string[] = [];
	if (process.platform === "win32") return out;
	const base = path.join(home, ".local", "share", "mise", "installs");
	for (const category of listSubdirs(base, 20)) {
		if (!category.startsWith("npm-")) continue;
		const categoryPath = path.join(base, category);
		for (const version of listSubdirs(categoryPath, 10)) {
			out.push(path.join(categoryPath, version, "node_modules", ".bin", "pi"));
		}
	}
	return out;
}

/**
 * npm's global bin derived from `npm root -g` (`<prefix>/lib/node_modules` ->
 * `<prefix>/bin/pi`). Uses the probing seam with a short timeout; any failure
 * means "npm not available", not an error. The result is still verified with
 * accessSync by the caller.
 */
function collectNpmGlobalPrefixCandidates(): string[] {
	try {
		const result = piBinaryInternals.spawnSync("npm", ["root", "-g"], {
			shell: false,
			timeout: 1000,
		});
		if (result.status === 0 && result.stdout) {
			const root = result.stdout.toString().split(/\r?\n/)[0]?.trim();
			if (root && path.isAbsolute(root)) {
				const prefixBin = path.resolve(root, "..", "..", "bin", "pi");
				if (path.isAbsolute(prefixBin) && isSafeBinaryPath(prefixBin)) {
					return [prefixBin];
				}
			}
		}
	} catch {
		// npm missing or probing failed — the static candidates still apply.
	}
	return [];
}

/**
 * PATH as seen by a login shell, merged after process.env.PATH. VS Code
 * launched from the Dock/Activities (not a terminal) inherits a minimal PATH
 * that misses Homebrew, nvm, volta, and mise shims even though the user's
 * shell has them. Fixed command, no shell parsing of user input.
 */
function getExtendedPathDirs(): string[] {
	const merged = (process.env.PATH || "").split(path.delimiter).filter((dir) => dir.length > 0);
	if (process.platform === "win32") return merged;
	try {
		const result = piBinaryInternals.spawnSync("/bin/sh", ["-lc", "echo $PATH"], {
			shell: false,
			timeout: 1000,
		});
		if (result.status === 0 && result.stdout) {
			// Profile scripts may print (motd, greetings) before the command runs;
			// `echo $PATH` is the last thing printed, so the PATH is the LAST
			// non-empty line — the first line may be shell noise instead.
			const lines = result.stdout.toString().split(/\r?\n/);
			const shellPath = lines.reverse().find((line) => line.trim().length > 0) ?? "";
			for (const dir of shellPath.split(path.delimiter)) {
				// Non-absolute entries would probe relative to the extension host's
				// CWD — the same rule the static candidates below follow.
				if (path.isAbsolute(dir) && !merged.includes(dir)) merged.push(dir);
			}
		}
	} catch {
		// A login shell may be unavailable — process PATH still applies.
	}
	return merged;
}

/** Find the pi binary using VS Code settings, workspace node_modules, and well-known paths. */
export function findPiBinary(): string {
	const settingPath = vscode.workspace
		.getConfiguration("pi-agent")
		.get<string>("binaryPath", "pi");
	const settingResult = resolvePiBinaryFromSetting(settingPath);
	if (settingResult) {
		return settingResult;
	}

	// Before the generic probes: the launcher from the install whose SDK was
	// loaded, so the spawned CLI cannot be a different PI version.
	const sdkInstallBinary = findPiBinaryInSdkInstall();
	if (sdkInstallBinary) {
		return sdkInstallBinary;
	}

	const home = process.env.HOME || process.env.USERPROFILE || "";

	// Check global well-known paths first — prefer the user's global PI install
	// over any workspace-local copy that may come from an SDK dependency.
	// NOTE: workspace node_modules/.bin/pi is intentionally excluded — it may
	// point to a devDependency copy, not the user's global PI install.
	const win32Candidates = [
		// pnpm global
		path.join(process.env.LOCALAPPDATA || "", "pnpm", "pi"),
		path.join(process.env.LOCALAPPDATA || "", "pnpm", "pi.exe"),
		path.join(process.env.LOCALAPPDATA || "", "pnpm", "pi.cmd"),
		// npm global (APPDATA/npm)
		path.join(process.env.APPDATA || "", "npm", "pi"),
		path.join(process.env.APPDATA || "", "npm", "pi.exe"),
		path.join(process.env.APPDATA || "", "npm", "pi.cmd"),
		// npm global (LOCALAPPDATA/npm)
		path.join(process.env.LOCALAPPDATA || "", "npm", "pi"),
		path.join(process.env.LOCALAPPDATA || "", "npm", "pi.exe"),
		path.join(process.env.LOCALAPPDATA || "", "npm", "pi.cmd"),
		// ProgramFiles/nodejs (nodejs installer global dir)
		path.join(process.env.ProgramFiles || "", "nodejs", "pi"),
		path.join(process.env.ProgramFiles || "", "nodejs", "pi.exe"),
		path.join(process.env.ProgramFiles || "", "nodejs", "pi.cmd"),
		// bun / other
		path.join(home, ".bun", "bin", "pi"),
		path.join(home, ".bun", "bin", "pi.exe"),
		path.join(home, ".bun", "bin", "pi.cmd"),
		path.join(home, ".npm-global", "pi"),
		path.join(home, ".npm-global", "pi.exe"),
		path.join(home, ".npm-global", "pi.cmd"),
		path.join(home, ".local", "bin", "pi"),
		path.join(home, ".local", "share", "pnpm", "bin", "pi"),
		// Volta / fnm / nvm-windows / Scoop / Chocolatey / pi agent dir
		path.join(home, "AppData", "Local", "Volta", "bin", "pi.exe"),
		path.join(home, "AppData", "Local", "Volta", "bin", "pi.cmd"),
		path.join(home, "scoop", "shims", "pi.exe"),
		path.join(home, "scoop", "shims", "pi.cmd"),
		path.join(home, ".pi", "agent", "npm", "node_modules", ".bin", "pi.cmd"),
		path.join(home, ".pi", "agent", "npm", "node_modules", ".bin", "pi.exe"),
	];
	const posixCandidates = [
		path.join(home, ".bun", "bin", "pi"),
		path.join(home, ".local", "bin", "pi"),
		path.join(home, ".npm-global", "bin", "pi"),
		path.join(home, ".local", "share", "pnpm", "bin", "pi"),
		// mise shims — covers installs where 'pi' is not on PATH seen by VS Code
		path.join(home, ".local", "share", "mise", "shims", "pi"),
		// Homebrew (Apple Silicon, Intel, Linuxbrew)
		"/opt/homebrew/bin/pi",
		"/usr/local/bin/pi",
		"/home/linuxbrew/.linuxbrew/bin/pi",
		// Volta / asdf shims
		path.join(home, ".volta", "bin", "pi"),
		path.join(home, ".asdf", "shims", "pi"),
		// bun global install layout
		path.join(home, ".bun", "install", "global", "node_modules", ".bin", "pi"),
		// pi's own agent dir
		path.join(home, ".pi", "agent", "npm", "node_modules", ".bin", "pi"),
	];
	// An unset base env var (HOME, LOCALAPPDATA, …) makes `path.join` produce a
	// CWD-relative path, which would probe files shipped inside the current
	// working directory. Only absolute candidates are safe to probe; the bare
	// "pi" fallthrough below remains the last resort.
	const candidates = (process.platform === "win32" ? win32Candidates : posixCandidates).filter(
		(c) => path.isAbsolute(c),
	);

	const usable = firstUsableBinary(candidates);
	if (usable) return usable;

	// Static well-known paths missed: discover installs the fixed list cannot
	// name (nvm, fnm, pnpm versioned globals, mise). Directory walks first —
	// bounded and cheap — so the `npm root -g` spawn runs only when a walk
	// missed too. Callers (model-registry timer, mcp/package managers) re-run
	// this on every op, so a found install must stay spawn-free.
	const discovered = [
		...collectNvmCandidates(home),
		...collectFnmCandidates(home),
		...collectPnpmGlobalCandidates(home),
		...collectMiseInstallCandidates(home),
	].filter((c) => path.isAbsolute(c));

	const walked = firstUsableBinary(discovered);
	if (walked) return walked;

	return firstUsableBinary(collectNpmGlobalPrefixCandidates()) ?? "pi";
}

/** Resolve pi binary to absolute path, returning null if not found. */
export function resolvePiBinary(): string | null {
	const binary = findPiBinary();
	if (path.isAbsolute(binary)) {
		try {
			piBinaryInternals.accessSync(
				binary,
				process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
			);
			return binary;
		} catch {
			return null;
		}
	}
	try {
		// `binary` can be the bare "pi" fallthrough or a relative candidate; every
		// value here ends up as a child-process program name, so apply the same
		// guard the settings path uses.
		if (!isSafeBinaryPath(binary)) {
			return null;
		}
		if (process.platform === "win32") {
			// `where` is an executable, not a shell builtin, so no shell is needed
			// (a shell would re-parse the program name).
			const result = piBinaryInternals.spawnSync("where", [binary], {
				shell: false,
				timeout: 1000,
			});
			if (result.status === 0 && result.stdout) {
				const resolved = result.stdout.toString().split(/\r?\n/)[0]?.trim();
				return resolved || null;
			}
			return null;
		} else {
			// `command -v` is a shell BUILTIN, not an executable: spawning it with
			// shell: false always failed with ENOENT, so the bare-name branch never
			// resolved. The previous fix ran it through /bin/sh, which CodeQL flags
			// (js/shell-command-injection-from-environment: a shell command built
			// from environment-controlled values). Resolve by scanning PATH
			// directly instead — same `command -v` semantics (first executable
			// match wins) with no shell in the loop. `binary` is validated by
			// resolvePiBinaryFromSetting() and re-checked by isSafeBinaryPath above.
			const pathDirs = getExtendedPathDirs();
			for (const dir of pathDirs) {
				try {
					const candidate = path.join(dir, binary);
					piBinaryInternals.accessSync(candidate, fs.constants.X_OK);
					return candidate;
				} catch {
					continue;
				}
			}
			return null;
		}
	} catch {
		return null;
	}
}

// ── Package parsing ─────────────────────────────────────────────────────

/** Parse the output of `pi list` into structured InstalledPackage entries. */
export function parseInstalledPackages(output: string): InstalledPackage[] {
	const packages: InstalledPackage[] = [];
	const lines = stripAnsi(output).split("\n");

	let currentSource: string | null = null;
	let sawPackageForSource = false;

	const flushEmptySource = () => {
		if (currentSource && !sawPackageForSource) {
			packages.push({ source: currentSource, path: "" });
		}
	};

	for (const rawLine of lines) {
		const line = rawLine.replace(/\r/g, "");
		const trimmed = line.trim();

		if (
			!trimmed ||
			trimmed === "No packages installed." ||
			/^(packages?|pkgs?):\s*$/i.test(trimmed)
		) {
			continue;
		}

		// Documented shape contract of `pi list`: source headers indent 2 spaces,
		// their package paths indent 4. Matching the two known levels explicitly
		// (rather than testing "4+" first with a blanket continue) keeps an oddly
		// indented line from being misclassified as the other kind; anything else
		// is ignored.
		const indent = line.length - line.trimStart().length;
		if (indent >= 4) {
			if (currentSource) {
				packages.push({ source: currentSource, path: trimmed });
				sawPackageForSource = true;
			}
			continue;
		}

		if (indent >= 2) {
			flushEmptySource();
			currentSource = trimmed.replace(/\s+\(filtered\)$/, "");
			sawPackageForSource = false;
		}
	}

	flushEmptySource();

	return packages;
}

/** Read package.json from an installed package path, returning description + version. */
export function readPackageManifest(installedPath: string): {
	description: string;
	version: string;
} {
	if (!installedPath) return { description: "", version: "" };
	try {
		// A single read; ENOENT (missing package.json) lands in the catch below,
		// so the extra existsSync stat (and its TOCTOU window) is not needed.
		const raw = fs.readFileSync(path.join(installedPath, "package.json"), "utf-8");
		const pkg = JSON.parse(raw);
		return {
			description: typeof pkg.description === "string" ? pkg.description : "",
			version: typeof pkg.version === "string" ? pkg.version : "",
		};
	} catch {
		return { description: "", version: "" };
	}
}

/** Read package source entries from a pi settings.json file. */
export function readPackageSourcesFromSettingsFile(
	filePath: string,
	logDebug?: (msg: string, ...details: unknown[]) => void,
): string[] {
	try {
		if (!fs.existsSync(filePath)) {
			return [];
		}

		const content = fs.readFileSync(filePath, "utf-8");
		const parsed = JSON.parse(content) as { packages?: PackageSettingEntry[] };
		if (!Array.isArray(parsed.packages)) {
			return [];
		}

		return parsed.packages
			.map((entry) => {
				if (typeof entry === "string") return entry.trim();
				// The JSON is untrusted input: one malformed entry (null, or a
				// non-string `source`) must not throw away every valid source.
				const source = (entry as { source?: unknown } | null)?.source;
				return typeof source === "string" ? source.trim() : undefined;
			})
			.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
	} catch (error) {
		logDebug?.("[PI] Failed to read package sources from settings file:", filePath, error);
		return [];
	}
}
