# Change Log

All notable changes to the PiLot Studio for VS Code extension will be documented in this file.

## [Unreleased]

### Fixed

- Startup SDK discovery (`src/loader.cjs`) now detects Homebrew formula installs (`/opt/homebrew`, `/usr/local`, Linuxbrew `libexec/lib/node_modules`), POSIX global `npm` prefixes (`<prefix>/lib/node_modules`, `~/.npm-global`), `nvm` and `fnm` versioned Node installs, symlinked POSIX `bin/pi` binaries, and Homebrew `exec` wrapper scripts via `pi-agent.binaryPath`, while `src/pi-binary.ts` resolves the matching `bin/pi` launcher for those layouts and non-Windows platforms show `Open Terminal` instead of `Open PowerShell or Command Prompt`.
- Compatible with PI 1.6.1+ / 1.7.0+: `getPiUISettings()` and `setPiUISetting()` use `SettingsManager.getNotices()` / `setNotice("cacheMisses", ...)` when `getShowCacheMissNotices()` / `setShowCacheMissNotices()` are removed, while preserving backward compatibility with PI 1.4.0–1.6.0.

## [3.0.1] - 2026-10-26

### Fixed

- The Generate Commit Message function did not detect all possible PI installations and could not always locate the PI binary.

## [3.0.0] - 2026-10-24

### Added

- **Prompt cache warming control**: Settings → Agent Behavior now offers the PI `cacheWarming` mode (`Streaming`/`Idle`/`Off`) with live updates to the current session; the previous cache-miss notice toggle remains alongside it.
- **Codemode by default**: Settings → MCP & Codemode can add `+codemode` to the global `defaultTools` so new sessions start with the codemode tool (project-level `defaultTools` still layers on top).
- **Media models visibility**: the Providers panel lists PI's image and classifier catalog entries (counts, availability, classifier-only labeling for providers like `typesafe`); chat pickers remain chat-models only.
- **Online model refresh**: the Providers header gains a Refresh (online) action that performs PI 1.2+'s personalized network catalog refresh; the default refresh stays offline.
- **Session diagnostics**: a resumed session that fell back to a different model now surfaces PI's fallback notice in chat instead of switching silently; the webview also handles `agent_settled`, streaming `bash_execution_update`, summarization-retention retry, and `entry_appended` session events.
- **MCP management panel** (new sidebar button, keyboard shortcut 0): lists the servers from PI's global `mcp.json` and a trusted project's `.pi/mcp.json`, including live connection state and tools from `pi mcp list --json`, user/project scope and project overrides. Servers can be added or removed, enabled/disabled, assigned a `codemode`/`deferred`/`direct`/`hidden` exposure, and signed in or out through the PI CLI. The add form also covers `pi mcp add` stdio `--cwd`, HTTP `--bearer-token-env-var`, and `--oauth-client-id`/`--oauth-client-secret` options. Config errors and the untrusted-project note are shown in the panel.
- **MCP & Codemode settings**: Settings now edits codemode's mode (`on`/`only`), inline tool budget and `autoEnableCodemode`, and explains the per-server `codemode`/`deferred`/`direct`/`hidden` exposure choices. The section shows each effective value with its source — **Project**, **Global** or **Default** — and calls out values overridden by a trusted project's `.pi/settings.json` or `.pi/mcp.json`, plus untrusted or unreadable project settings. Codemode values are merged into PI's global `settings.json`; auto-enable lives beside `mcpServers` in the main `mcp.json`. Changes apply to new sessions.
- **Open mcp.json**: the MCP panel opens the main (global user) or project MCP config, creating it when missing, and Settings → Configuration Files gains an **Open mcp.json** button for the main file.

### Changed

- Upgraded the PI SDK to 1.4 and raised the runtime floor to VS Code 1.105 / Node 22.19.0, matching the SDK's `engines` requirement. Activation now fails with an actionable message on older VS Code instead of a module-load error, and the loader blocks a globally installed PI SDK older than 1.4.0 with an update prompt.
- PiLot now loads PI 1.4's built-in MCP, codemode and tool_search extension factories (except in light mode), so `mcp.json` servers, `defaultTools` additions and `tool_search` work as they do in the CLI.
- Project-local `.pi` settings, MCP servers, packages and extensions now require project trust. The prompt is shown only when the workspace actually contains gated resources, and decisions are shared with the PI CLI through `trust.json`; cancellations resolve untrusted.
- Migrated provider-keyed state for the PI 1.4 `azure-openai-responses` → `azure` rename: `auth.json` credentials, default provider/model, scoped models, favorites and the current model id.

### Fixed

- Cleared all open Dependabot advisories and the daily Audit failures they caused: vite 8.3.5, fallow 3.35.0, and refreshed pnpm override pins (undici 7.30.1/8.12.2, fast-uri 3.1.9, devalue 5.9.3, markdown-it 14.3.3, dompurify 3.4.17, serialize-javascript 7.1.3, postcss-selector-parser 7.1.6, source-map-js 1.2.2, katex 0.18.2, zod 4.6.6, @azure/msal-node 7.1.0). `pnpm audit` and `osv-scanner` both pass.
- Editing a custom provider in the GUI no longer strips PI 1.4 per-model metadata (`contextWindow`, `cost`, `reasoning`, `thinkingLevelMap`, `input`, `headers`, etc.): entries with the same model id keep fields the form does not edit.
- API keys saved from the Providers panel (e.g. OpenCode Go) no longer disappear after a window reload: the key is now also written to PI's credential store (`auth.json`), preserving other providers and provider-scoped fields, writing atomically with `0600` permissions, and leaving an unparseable file untouched. **Remove auth** and **Remove provider** delete the stored credential too.

## [2.7.0] - 2026-09-30

### Added

- **System Prompt tab** (new sidebar button, keyboard shortcut 8): shows the full, live system prompt the model receives for the active session — including SYSTEM.md, settings overrides, and per-run extension modifications — with copy-to-clipboard, word wrap, and automatic updates when a new run starts.
- Real-host integration test that boots the shipped `dist/webview` build in a live VS Code panel and proves the enforced CSP end-to-end.

### Security

- Hardened the webview CSP: the policy stays authoritative at load time (cspSource substitution, per-load nonce), with `base-uri 'self'`, `form-action 'self'`, `object-src 'none'`, and no scheme wildcards; `connect-src` allows only self and the npm registry.
- Closed shell-command-injection vectors in the postinstall/build scripts, `native-addons.ts`, and `pi-binary.ts` (argv-array calls, direct `PATH` scan, quoting seams).
- Closed the `MessageBubble` attribute-injection XSS vector (escaped quotes, no inline `onclick`) and removed the remote Google Fonts `@import`.
- Constrained `@mention` file resolution, `MOCHA_TEST_FILE` resolution, and `loader.cjs` imports against escaping their intended roots; webview message handlers and `message-serializer.ts` now validate payload shapes.
- Bumped `fast-uri` to 3.1.7 (GHSA-58mr-gqgx-xq4g); the CSP test asserts every `webview.cspSource` source as an exact source-list token (VS Code can report cspSource as a multi-source string), closing the last open CodeQL alert (`js/incomplete-url-substring-sanitization`).

### Fixed

- CI: the REALHOST commit-message E2E suite no longer hangs on GitHub Actions runners. The suite's runtime `updateWorkspaceFolders` call raced workbench startup and was silently lost on some runs, leaving the built-in git extension with no repositories for the whole host lifetime. The test runner now `git init`s the per-run workspace before the window opens and passes its path by contract (`PILOT_TEST_WORKSPACE`); on failure the runner's VS Code logs are preserved and uploaded for post-mortem.
- `pi-binary.ts`: bare-name `pi` lookup resolves again; PATH resolution runs without a shell.
- `loader.cjs`: package-name typo, probe timeouts, double-hook guard, and bare imports resolved via the package `exports` map.
- Test/CI scaffolding (`verify.mjs`, `run-node-tests.mjs`, `runTest.ts`, `dl-tmp.mjs`, `run-clean.mjs`): failed or misconfigured runs exit non-zero; VS Code discovery and paths are cross-platform and machine-independent.
- Host services (`message-handler`, `session-manager`, `binary-service`, `model-registry-handler`, `package-manager`, `pi-agent-provider`, `update-checker`, `footer-manager`, `git-extension`, `commands/`): payload validation, per-item session-delete failures, toast error reporting, capped logs and output, correct Windows quoting, and semver prerelease comparison.
- Generate Commit Message no longer reports a caveat draft as a clean success: untracked files or a truncated patch now surface as a warning, and a failed write to the SCM input box is reported instead of silently dropped.
- Model favorites sync no longer removes favorites the PI CLI added, and a stale CLI model snapshot can no longer overwrite the merged model list.
- Webview components: fixed stale or looping renders and panel deadlocks (`MessageBubble`, `MermaidDiagram`, `PiPackagesPanel`, `ExportDialog`, `App.svelte`), timer/value guards (`Toast`, `ContextIndicator`, `SkeletonLoader`), input and keyboard handling (`ChatPanel`, `OnboardingTour`, `ToolsPanel`), provider error attribution (`ProviderSettings`), favorites and session-list behavior (`ModelSelector`, `SessionTree`), and sanitized status text (`StatusLine`, `HelpTooltip`, `PromptTemplates`).
- Accessibility: real outline-based focus indicators, keyboard-operable tooltips and dialogs, `prefers-reduced-motion` respected, and `VoiceCapture` icon/state fixes.
- Resource limits: 10MB file-read guard and byte-accurate truncation in `session-resources`; image attachments capped at 10MB per file / 6 files; diagnostics log capped at 2000 lines.
- Repo hygiene: `.vscodeignore` no longer ships nested `.env`/secret files; deduplicated shared types and helpers; CI gained a concurrency group, pinned pnpm, and xvfb for integration tests.
- Multiple minor robustness and cleanup fixes across components and services.

## [2.6.1] - 2026-09-19

### Fixed

- Restricted the CI workflow's `GITHUB_TOKEN` to read-only, resolving a CodeQL `missing-workflow-permissions` alert.

### Changed

- Updated README and package.json with official homepage URLs.

## [2.6.0] - 2026-09-18

### Added

- **Generate Commit Message** (`pi-agent.generateCommitMessage`, also a sparkle button in the Source Control title bar of a git repo): drafts a commit message for the currently staged changes with a PI model and places it in the VS Code commit box.
- **`pi-agent.git.commitMessageModel`** setting (Settings → Git in the VS Code Settings UI, or the "Commit Messages" section of the PiLot Settings tab) to pin the model used for commit-message drafting. Leave it empty to use the standard PI model.
- **Disable packages and skills** Added support for disabling and re-enabling individual packages and skills.

## [2.5.0] - 2026-09-13

### Added

- **System prompt file editing from the GUI** (Settings → Configuration Files): "Open SYSTEM.md" and "Open APPEND_SYSTEM.md" buttons create the file in PI's agent directory (default `~/.pi/agent`, configurable via `pi-agent.agentDir`) if missing and open it in a VS Code editor tab. SYSTEM.md replaces PI's default system prompt for new sessions (with a confirmation before first creation); APPEND_SYSTEM.md appends to it. A warning is shown in Settings when `pi-agent.systemPrompt` / `pi-agent.appendSystemPrompts` override these files.
- **PI Light Mode** toggle (Settings → Agent Behavior, or the `pi-agent.lightMode` setting) for running pi in a reduced mode ideal for local LLMs via llama.cpp — equivalent to `pi --no-skills --no-extensions --no-context-files --no-prompt-templates --no-themes --tools read,bash,edit,write`. Overrides the individual discovery toggles and restricts tools to `read`, `bash`, `edit`, `write` when the tool preset is `default`; toggling restarts the current session with its history preserved. Toggle Light Mode command (`pi-agent.toggleLightMode`) in the command palette, plus a `PI Light` status-bar indicator while active. Light Mode is reflected across the UI: a `Light` header badge, banners in the Skills and Packages panels, and Auto Context is forced off (toggle disabled) while active — the user's preference is restored when Light Mode is switched off.

### Changed

- Improved testing suite for development

### Fixed

- Standalone .ts files in the PI extension folder were not detected as installed extensions
- GitHub reported 7 Dependabot vulnerabilities on main (6 high, 1 moderate)
- Search the current session chat (ctrl+F) was not working properly
- Auto naming of new sessions did not work reliably
- Multiple minor issues

## [2.4.1] - 2026-09-08

### Fixed

- PI installed via MISE and other non-standard methods was not properly detected.

## [2.4.0] - 2026-08-21

### Added

- Support for adding custom OpenAI-compatible providers via the GUI.
- OAuth provider login support.
- Mermaid diagram support.

### Changed

- The thinking level setting now actually considers the available thinking levels for the selected model.
- Several minor adjustments to keep pace with the past 30 days of PI CLI changes.
- Migrated PiLot to the SDK 0.84.x API surface.

### Fixed

- Fixed a bug where deleting a provider from the GUI did not actually remove the provider from PI.
- Fixed favorite models not persisting between app restarts.
- Fixed issues with running the test suite for development.
- Fixed several dependabot security vulnerabilities.
- Fixed 3 minor code quality issues found by Fallow.

## [2.3.1] - 2026-07-19

### Changed

- Migrated PiLot to the SDK 0.80.x API surface. Replaces the legacy `AuthStorage.create()` + `ModelRegistry.create(authStorage)` boot path (removed upstream) with `ModelRuntime.create()` + `new ModelRegistry(runtime)`. `auth.json` writes now go through `ModelRuntime.setRuntimeApiKey` / `removeRuntimeApiKey`, and disk re-reads use `ModelRuntime.refresh()`. Bumps dev-dep pin to `^0.80.0`.

### Fixed

- Restored extension startup. The previously bundled extension was failing to initialize against the upgraded global PI SDK with `TypeError: Cannot read properties of undefined (reading 'create')`.

## [2.3.0] - 2026-07-10

### Added

- Support for the new max thinking level in Pi 0.80.6.
- Support for slash commands for invoking PI CLI built-in commands and available skills.
- Add a button in the **Settings** tab to open the global Pi settings file (`settings.json`), a button in the **Models** tab to open `models.json`, and a button in the **Providers** tab to open `auth.json` for manual editing. This is needed because some providers, such as Cloudflare, require additional manual configuration beyond entering an API key in the GUI.

### Changed

- Improved session auto naming
- Improved test coverage
- Revised TODO.md

### Fixed

- List of available models did not automatically update after the initial provider configuration.
- The current session name was not displayed in the 'Rename Session' dialog.
- Some provider error messages was not exposed to the user.

## [2.2.1] - 2026-07-04

### Changed

- Improved landing page design
- Improved file picker @ search function

### Fixed

- Fixed some files not available in file picker. Increaced limit on files available in file picker from 2000 to 10000
- Package @catdaemon/pi-code-intelligence sqllite3 node compability with VsCode
- Removed redundant extra versions of the landing page.

## [2.2.0] - 2026-07-03

### Added

- "Apply to Editor" button on code blocks — inserts or replaces selection in active editor
- "Preview Diff" button on code blocks — opens VS Code diff editor with proposed changes
- "Open in Editor" button for code blocks
- Code block copy button with clipboard feedback
- Message-level copy button for assistant responses
- Add support for forking sessions from existing ones
- Chat search (Ctrl+F) to highlight matching text in messages
- Markdown table rendering
- Timestamp toggle (relative ↔ absolute)
- Markdown header anchors for linking
- Expanded empty state quick actions (Debug Issue, Write Tests)

### Changed

- Message actions (copy, timestamp toggle, fork) appear on hover
- Refactor to minimize code bloat.
- Significantly improved test coverage

### Fixed

- Added missing ordered list rendering support
- Fixed duplicate CSS for message actions
- Fixed missing default skill paths

## [2.1.0] - 2026-06-23

### Added

- Add dedicated Skills tab in the PiLot Studio sidebar for viewing PI CLI skills and defining skill directories
- Add scroll to bottom button in the chat window for quick access

### Changed

- Refactored PiAgentProvider (2719 → 1779 lines) by extracting 6 modules: BinaryService, FooterManager, ExtensionUIContext, ModelRegistryHandler, PackageManager, SessionListManager
- Created `binary-service.ts` consolidating binary resolution, PATH management, and git branch detection
- Created `footer-manager.ts` for git branch polling and footer data synchronization
- Created `extension-ui-context.ts` for extension UI binding, status polling, and loading error forwarding
- Created `model-registry-handler.ts` for model registry merging, favorites sync, and CLI model caching
- Created `package-manager.ts` for package CLI operations, enrichment, and CRUD
- Created `session-manager.ts` for session list caching, auto-naming, and deletion

### Fixed

- Fixed BinaryService using console.log/console.error instead of proper logging infrastructure; now accepts logDebug/logError callbacks like all other services
- Fixed non-functional types filter for available packages
- Fixed missing ARIA listbox pattern implementation
- Clean up child processes on session shutdown
- Fixed truncated skill tooltip in context section.
- Added missing `getSettings` and `setToolConfig` message handlers in MessageHandler
- Added missing `getSettings()` and `setToolConfig()` methods to PiAgentProvider for VS Code configuration integration
- Fixed forkSession message to pass `fromNodeId` instead of `sessionId` parameter
- Fixed ToolsPanel to receive and sync `toolPreset` prop from App.svelte state
- Fixed ToolsPanel to send correct data format (`toolPreset`, `customTools`) in setToolConfig messages
- Removed redundant activation events from package.json

## [2.0.2] - 2026-06-11

### Fixed

- Fixed edge issues with manually set PI binary resolution on Windows. findGlobalPiInstallation() now checks setting first → PATH → hardcoded paths
- Fixed extractNodeModulesPath() to handle Windows \ path separators

## [2.0.1] - 2026-06-11

### Added

- New tooltip for the top left icon showing the current version of the extension and PI binary
- More detailed information about installed PI packages

### Changed

- "Show more (x older messages)" option moved from the bottom of the chat window to the top of the GUI for easier access
- Cleaned up Settings & Help tab

### Fixed

- Fixed an edge case where the app uses the wrong PI binary path
- Removed hardcoded Home Directory fallback path in Native Addons
- Removed duplicate package/extension display in the GUI context view
- Fixed missing error handling for critical paths in the PI binary resolution logic
- Fixed StatusLine uses non-existent events
- Fixed incorrect keyboard shortcut hints
- Fixed auto context toggle in settings
- Fixed debug logging bypasses Diagnostics setting
- Removed unused CSS selectors
- Multiple minor issues fixed

## [2.0.0] - 2026-06-09

### Added

- Activity Bar component status messages and information
- Toast notifications and improved error messages
- Session select and delete
- Session export feature
- Resizable chat window for an improved user experience
- Onboarding tour for new users, including new tooltips
- Prompt templates feature with editable starter text
- ResourceBadge component with change-indicator animations
- TODO.md file for future development and improvements

### Changed

- Removed the bundled PI binary from the extension package; the extension now relies on the user's local PI binary installation
- Major GUI and design overhaul
- Major codebase refactoring
- Documentation update

### Fixed

- Fixed a major issue preventing PI packages from working in the VS Code extension
- Fixed numerous minor issues

## [1.2.0] - 2026-06-07

### Added

- Full integration of PI CLI resource settings (extensions, skills, prompts, system prompts)

### Changed

- Updated and simplified README.md documentation

### Fixed

- Fixed PI binary resolution with multiple installations, custom paths, and relative workspace paths
- Made CLI commands respect the `pi-agent.binaryPath` setting instead of hardcoding "pi"
- Added executable permission checks and improved binary validation via PATH
- Added proper error messages when the PI binary is not found
- Removed leftover mock data from the capabilities tab
- Minor fixes to the GUI layout and labels

## [1.1.0] - 2026-06-06

### Added

- Added version check for PI and PI packages in the GUI showing available updates

### Fixed

- Fixed mismatch between PI CLI scoped models and the extension favorite models causing warnings
- Fixed icon display issues

## [1.0.1] - 2026-06-05

### Fixed

- Corrected GitHub URL

## [1.0.0] - 2026-06-05

### Added

- Initial release
