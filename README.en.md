# pi-model-manager

English · [简体中文](./README.md)

[![Pi](https://img.shields.io/badge/Pi-%3E%3D1.12.0%20%3C2-6f42c1)](https://github.com/earendil-works/pi)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](./LICENSE)
[![npm](https://img.shields.io/npm/v/pi-model-manager?color=2f81f7)](https://www.npmjs.com/package/pi-model-manager)

A TUI model and provider manager for [Pi](https://github.com/earendil-works/pi). It keeps Pi's native `models.json` as the single source of truth for model configuration while adding provider/model editing, client-header identities, proxy settings, and protocol compatibility controls.

> This extension requires Pi `>=1.12.0 <2` and Node.js `22.x >=22.21.0` or `>=24.5.0`. Configuration locking on Windows requires PowerShell 7 (`pwsh`). Proxy is not supported under Bun.

## Management window

`/model-manager` opens a centered overlay. Browsing, editing, selection, and confirmation stay in the same window.

| Area | Contents |
| --- | --- |
| Header | Current page path and unsaved indicator |
| Full-width list | Providers, models, or settings; only one interactive list at a time |
| Footer | Selected-item details or results, followed by this page's shortcuts |

The window is capped at 128 columns and 32 rows. Short provider lists shrink to fit; long lists scroll. The home table shows the provider ID, name, protocol, model count, authentication method, and proxy. A dash (`—`) means the name matches the ID. On wide screens, the table includes the Base URL and the footer shows the header profile and auth header. Narrow screens move the URL to the footer and hide secondary columns and shortcut hints. Press `?` for full details and all available shortcuts. Hidden shortcuts still work.

Short terminals reduce the detail area. Resizing preserves drafts and search without restarting discovery. Colors follow the Pi theme: a full-row highlight marks the selection, titles, selected rows, and shortcuts use bold text, and unsaved changes, success, and errors use semantic colors. Actual font size is controlled by the terminal.

Provider settings are grouped into Connection, Authentication & headers, and Proxy settings. OpenAI Chat places Protocol compatibility under Connection. Responses adds an Auto handoff group.

Left/right adjusts enums, switches, and numeric presets. Text uses native Input directly in the selected row; header JSON uses the native multiline Editor in the same window. Pressing `Enter` on Base URL starts with an empty input for a new provider and preserves the current address for a saved provider. Cancelling input leaves the draft unchanged. API keys are masked by default; use `←` / `→` on the API key row to show/hide the configured value. Leaving the editor hides it again. Environment variables and commands are shown as references, never evaluated. `Enter` accepts a replacement; empty input keeps the value. Clearing a credential is a separate field action. Proxy URL editing starts empty and preserves the stored URL when left blank; it never pre-fills saved proxy credentials.

Saving keeps the current field open. If persistence succeeds but registry or runtime refresh fails, a warning explicitly reports that the configuration was saved. The editor adopts the saved identity, allowing further edits or `/reload` to retry activation. Leaving an editor discards changes since the last save without a confirmation or an implicit save. Providers save independently without any models. Failed discovery, an empty result, or deleting the last model never deletes a saved provider.

## Features

- Create, edit, and delete providers and models from the `/model-manager` TUI.
- Start in Simplified Chinese and press `L` on the dashboard to switch to English; the language preference is saved.
- Supports `openai-completions`, `openai-responses`, `anthropic-messages`, and `google-generative-ai`.
- Choose Pi's standard default behavior or a `system`-role compatibility mode for OpenAI Chat providers.
- Fetch model IDs from compatible upstream APIs or enter them manually.
- Configure context window, maximum output, image input, and reasoning support.
- Choose Anthropic Adaptive Thinking or Legacy Thinking.
- All protocols expose `minimal / low / medium / high / xhigh / max` and send the user's selected level by the same name (adjusting case when the protocol requires it). Availability is not restricted by model ID or existing `thinkingLevelMap`; the upstream service decides what it supports.
- Select Standard, Fast (`priority`), or Ultrafast (`ultrafast`) service tiers per OpenAI Responses model.
- Hand off unfinished work to a new Pi session with the current model after a fixed or random number of OpenAI Responses requests.
- Route each provider directly or through its own HTTP(S) proxy.
- Use recommended, disabled, Claude Code, Codex, Antigravity CLI, or custom client-header profiles.
- Reference API keys as literals, `$ENV_VAR` / `${ENV_VAR}`, or Pi `!command` values.
- Persist configuration with a cross-process lock and recoverable two-file transactions, then re-register managed providers after saving.

## Installation

### Install from GitHub (recommended for now)

```bash
pi install git:github.com/Qihuanxishini/pi-model-manager
```

Try it for the current run without adding it to Pi's package settings:

```bash
pi -e git:github.com/Qihuanxishini/pi-model-manager
```

Update Git-installed extensions with:

```bash
pi update --extensions
```

### Install from npm

`pi-model-manager` is published as a public npm package:

```bash
pi install npm:pi-model-manager
```

## Quick start

1. Start the Pi TUI.
2. Run:

   ```text
   /model-manager
   ```

3. Navigate with arrows and page-specific shortcuts:

   | Key | Action |
   | --- | --- |
   | `↑` / `↓` | Select a provider, model, field, or option |
   | `←` / `→` | Adjust enums, switches, or numeric presets; show/hide the API key; move the cursor during input |
   | `Tab` | Switch search input/list, or header name/value while editing a header row |
   | `Enter` | Open or edit; apply input/selection to the draft without saving; when adding a header, advance from name to value, then apply the row |
   | `Ctrl+S` | Include the current input or selected option, validate and save the entire object, and stay in the editor |
   | `Ctrl+Enter` | Apply multiline JSON to the object draft |
   | `/` | Start searching the current list |
   | `PgUp` / `PgDn` | Page by visible rows, or scroll long confirmation details |
   | `?` | Read full field descriptions or result messages |
   | `Esc` | Cancel the current field/selection or clear search first; from an editor, discard unsaved changes and go back; from the provider list, exit |
   | `N` / `E` / `D` / `H` / `L` | Provider list: create / edit / delete provider / header library / choose language |
   | `A` / `E` / `D` | Model list: add model / edit provider / delete model |
   | `N` / `D` | Header list: create / delete custom profile; `Enter` views a built-in profile |
   | `C` | Built-in header details: copy to a custom profile |
   | `A` / `D` / `T` / `J` | Header editor: add field / delete selected field / template / bulk JSON |

   Letter shortcuts are case-insensitive and remain ordinary characters during text entry or search. `Home` / `End` jump to list boundaries, or move the text cursor during input. A saved provider form also offers `A` to add a model.

4. Enter connection settings for a new provider and press `Ctrl+S`. Then press `A` to add a model: discovery starts immediately and opens the provider model list. Press `Esc` to cancel discovery or dismiss the list and enter an ID manually. You can also return and add models later.

Provider, model, and header-profile edits are saved only with `Ctrl+S`, including directly from text inputs, multiline JSON, field options, provider model lists, and template pickers. `Enter` only applies input or a selection to the draft. Leaving an editor, including jumping to Add model, discards changes made since the last save without a confirmation or an implicit save. Unsaved new objects are not created. While entering a field, `Esc` cancels only that input; press it again to leave the editor.

Changed input shows Unsaved even before it is applied to the draft. Provider-wide impacts appear inline rather than requiring another confirmation when saving. A successful save shows Saved; validation or write failures retain the input and show an error. If persistence succeeds but subsequent synchronization has warnings, the status explicitly reports Saved with warnings; press `?` for full details. Deleting a saved provider, model, or header profile still requires a separate confirmation, which `Ctrl+S` does not accept. Language selection still takes effect immediately.

Saving updates and enables the model, but it does not force the current session to switch models.

## Provider and model configuration

Each provider can define:

- API protocol and base URL
- API key and authorization-header behavior
- Client-header identity
- Provider-specific HTTP(S) proxy
- Zero or more models

Pressing `A` to add a model starts discovery automatically. Editing an existing model does not send a request automatically; choose Provider model list to fetch on demand. Discovery sets a 10-second timeout and supports cancellation with `Esc`. However, Pi currently executes `!command` authentication/header commands synchronously: timeout and cancellation may be delayed during execution, so the limit is not a wall-clock guarantee including those commands. Discovery uses the same API root and configured credentials as chat, and distinguishes authentication failures, missing endpoints, rate limits, and provider errors. Failure, empty results, or cancellation leave the add form open for manual ID entry. There is no automatic retry.

Base URL represents the API root, to which the protocol endpoint is appended. For example, Anthropic with `https://gw.example.com/xxx` uses `/xxx/messages` for chat and `/xxx/models` for discovery. When entering a URL or switching protocols in the provider editor, a bare domain gets `/v1` for OpenAI / Anthropic or `/v1beta` for Gemini, including custom gateway domains. Gemini converts a final `/v1` path segment to `/v1beta`; switching from Gemini back to OpenAI / Anthropic converts a final `/v1beta` to `/v1`. The host, port, and path prefix are preserved, as are other explicit paths such as `/custom`, `/v1alpha`, and `/v2`.

The converted URL appears immediately in the form and, once saved, is shared by chat and model discovery. This version conversion only runs during those configuration actions: it does not migrate unedited URLs or rewrite model-specific endpoints or unmanaged native providers. Base URLs cannot contain query parameters (`?`), fragments (`#`), or embedded credentials; parameters generated by the SDK remain supported.

Standard Anthropic endpoints are converted to Pi's native SDK representation in `models.json`, so they also work without the extension. Custom version paths use private `state.json` metadata and require the extension's transport adapter. Toggling the proxy changes only the transport route, preserving the final endpoint, application headers, and payload. Proxy failures are reported.

Proxy egress uses Node's request-level `ProxyAgent`. Each chat and each model-discovery operation owns an isolated proxy scope; discovery pagination and sequential retries within that operation can reuse connections, while cancelling one operation cannot affect another operation for the same provider. The scope destroys its Agent and aborts CONNECT/provider TLS setup when the operation ends or is cancelled; session shutdown also reclaims every remaining in-flight proxy scope.

### Responses auto handoff

In `/model-manager` → Edit provider → Auto handoff → Handoff mode, use `← / →` to select Fixed count (default 80) or Random range (default 75–90). Press `Enter` to edit and `Ctrl+S` to save. This setting is off by default and applies only to managed `openai-responses` providers. Counts are integers from 1 to 999999, inclusive. **Changes to defaults do not override saved thresholds.** Providers with session ID rotation enabled keep their thresholds and now automatically start new sessions and send handoff summaries.

- Main sessions with a UI count HTTP requests dispatched per provider, including requests that fail or are cancelled after dispatch and each internal retry. Background calls and subagents are excluded. The threshold counts ordinary requests; the cumulative total also includes handoff requests. The first request per session and provider sets the target. Progress survives restarts and `/reload`.
- **Work in progress:** After tools finish, the next model request asks for a summary. A successful handoff resumes work in the new session. The threshold is a trigger, not a hard cap.
- **Final answer or pending decision:** Pi requests one summary at the end of the run, leaves the current conversation visible, and switches only when you submit your next plain text message. It does not answer again on its own. Late tool results or subagent replies trigger at most one refresh before switching. Further changes return buffered text to the editor. Readiness is held in memory and cleared on model, thinking level or branch changes, restart or `/reload`.
- **Gateway request limit:** Optional. Leave blank to disable, or enter a value above the fixed threshold or random maximum. With a limit of 100, the extension warns at 95 total requests and prioritizes a summary after tools finish. Dedicated summary turns can call only `session_handoff`. If a safe handoff is not possible, automatic continuation pauses in the original session. After 100, further counted requests to this provider, including retries, are blocked. This is a local count, not a balance reported by the gateway.
- On subsequent handoffs, the prompt asks the model to update the prior summary with user corrections, retain current constraints, decision rationale and verification results, and separate unfinished work from rejected approaches. The summary grants no new authorization.
- Pi creates a new session, restores the model and thinking level, and sends the labeled summary as the first message. Previous conversations and tool records are not replayed. Use `/resume` to revisit them. Default session headers and `prompt_cache_key` (when sent) follow the new session; explicit headers and hook overrides or deletions still take precedence.
- In the terminal, progress and the buffered message count appear above the editor. Keep typing during handoff. Plain text submitted with `Enter` is combined in order and sent alongside the summary in the first request. Unsent drafts stay in the editor. Summaries are collapsed by default; use `Ctrl+O` (Pi's configured tool expansion key) to expand them.
- Press `Esc` to cancel. A vetoed switch or failed dedicated summary restores buffered text to the old editor without sending it. If Pi has already started replacing the session, cancellation stops automatic continuation and restores text to the new editor instead. Buffering is in memory only and excludes images and commands.
- For observed manual `!` and `!!` commands, the switch waits for Pi to record completion. After two minutes without confirmation it skips this handoff. Later handoffs still wait for the command to finish. Commands entered during the final checks or switch remain in the editor for manual submission afterwards.
- With `pi-subagents`, regular async runs can transfer in the same process. Active workflows, detached foreground work or unknown status defer handoff. For unattended switches, set `"sessionSwitch": { "promptTimeoutMs": 3000, "timeoutAnswer": "take" }` in its `~/.pi/agent/extensions/subagent/config.json`. This also affects manual switches.
- In the `pi-subagents` transfer dialog, `Enter` buffers nonempty text. With an empty editor it confirms the selected option (default: stay here). Up/down arrows still navigate the options.

| Command | Action |
| --- | --- |
| `/model-manager-session-rotation` | Show handoffs on this branch, current provider progress and readiness. Shows the random range before the first draw and a separate cumulative total when a gateway limit is set. The popup closes after 5 seconds or on Esc or Enter. |
| `/model-manager-session-rotation-clean` | Confirm removal of handoff records inactive for 30 days in other sessions. |
| `/model-manager-session-rotation-clean all` | Confirm removal of handoff records for all sessions, including this one. |

Each handoff summary received in a new session increments the branch count. This count stays in local summary metadata and is not sent to the model. Manual forks inherit the count without incrementing it. Older summaries without a count give a lower bound ("at least N").

Opening an interactive main session automatically clears request counters in other sessions that have been inactive for over **3 days**. Long sessions check again on the first turn at least 24 hours after the last check. Both automatic and manual cleanup skip in-flight requests and preserve chats, handoff counts and settings. Changing just the gateway limit preserves progress. Clearing counters or changing the threshold or mode restarts counting on the next main request without changing the current session ID or resetting the gateway's quota.

### Chat protocol compatibility

When the API protocol is `openai-completions` (OpenAI Chat), the provider editor shows **Protocol compatibility**. Switch with `←` / `→`, or press `Enter` for the full descriptions; the setting applies to every model in that provider.

| Mode | Persisted behavior | Use when |
| --- | --- | --- |
| Standard · Pi default | Removes the `compat.supportsDeveloperRole` override and retains Pi's default endpoint compatibility decision | A regular Chat provider |
| Compatible · system | Writes `compat.supportsDeveloperRole: false`; system prompts for reasoning models use the `system` role | A gateway does not correctly handle the `developer` role, causing system prompts or persona instructions to fail |

Use **Standard · Pi default** first. Select **Compatible · system** only when the endpoint requires the `system` role; switching back to Standard restores Pi's default decision.

Model capabilities include:

- Display name
- Image input (text only, or text + image input)
- Reasoning support
- Anthropic Adaptive/Legacy Thinking
- OpenAI Responses Standard / Fast / Ultrafast service tiers
- Context window and maximum output tokens

Numeric input supports decimal `K` / `M`. Unitless values below 1000 retain the shorthand meaning of K. Existing small values are prefilled with an explicit unit (for example, `512` becomes `0.512K`), so confirming unchanged input preserves the original value.

### Responses service tiers

For managed providers using `openai-responses`, the model editor shows **Fast mode**. Unmanaged providers hide this option and show a prompt to save the provider configuration first. Cycle through the three tiers with `←` / `→`, or press `Enter` for the full descriptions. The model list also shows the selected tier. The Chinese UI uses 标准 / Fast / Ultrafast.

| Tier | Request behavior |
| --- | --- |
| Standard | Default; does not inject `service_tier`, leaving the provider default policy unchanged |
| Fast | Injects `service_tier: "priority"` |
| Ultrafast | Injects `service_tier: "ultrafast"` |

An explicit `service_tier` already present in the request takes precedence and is not overwritten. Standard does not force `service_tier: "default"`; switching back to Standard does not remove a value explicitly set by the caller. Existing Fast settings remain `priority`.

Fast and Ultrafast require support from the provider, account, and model, and may incur additional charges. The extension only injects request parameters; it does not detect the tier ultimately served or billed. Refer to the provider response and billing records.

## Client-header profiles

Pi's current extension request hooks do not expose the physical target of a virtual-model route. With `pi-virtual`, built-in headers and payload enhancements based on the selected model may not apply. Select the physical model directly when these enhancements are required.

| Profile | Behavior |
| --- | --- |
| Recommended | Claude Code for Anthropic Messages, Codex for OpenAI Completions/Responses, and Antigravity CLI for Google Gemini |
| Disabled | Adds no extension-managed client identity headers |
| Claude Code | Uses the built-in Claude Code compatibility headers and adds required Anthropic request metadata |
| Codex | Uses the built-in Codex Rust CLI compatibility headers |
| Antigravity CLI | Uses built-in Antigravity CLI identity headers with the existing Gemini endpoint and authentication |
| Custom | Uses a reusable name/value profile created in header management |

Built-in profiles live in `presets/builtin-client-headers.ts` and contain no authentication material. Selecting a built-in profile saves only the choice; requests use the plugin's definitions directly. Update the plugin and run `/reload` to use its latest fields. Claude Code's stable identity fields come from local captures of the real client. Codex's `codex_cli_rs` and Antigravity's `antigravity/cli` profiles follow [codex-proxy-rs](https://github.com/zyycn/codex-proxy-rs), with versions checked against the official stable npm release and Antigravity CLI release manifest respectively.

The Antigravity CLI profile supplies only its client-identity UA. It does not add OAuth, Cloud Code endpoints, or request-body wrappers. Gemini providers use it by default under Recommended; explicit Disabled or Custom selections keep their behavior.

These headers only help API gateways that require a recognized client identity; they do not replace an API key. The public repository and npm package contain **no request-capture tooling, user captures, authentication headers, or machine-local state**. Disable identity headers or create a custom profile if a built-in profile does not fit your endpoint.

Custom profiles reject authentication-related sensitive headers. Put authentication material in the provider's API-key setting instead.

The list always includes read-only ClaudeCode, Codex, and Antigravity CLI profiles; press `Enter` to inspect their fields and `C` to copy one into a custom profile. You can also create a custom profile and use `T` to apply a built-in template. The saved copy is independent and does not follow plugin updates.
Header management lists profile names, field counts, and referencing-provider counts, including providers with no models. Narrow layouts move IDs into the details. Press `N` to create a blank profile with an editable, generated ID. Press `A`, enter the header name, `Enter`, value, and `Enter`. Existing fields open directly on the value; `Tab` switches name/value. `D` only deletes the selected header field, `T` applies a template, and `J` opens bulk JSON. All paths edit the same draft; `Ctrl+S` saves it. Names are checked case-insensitively for conflicts; invalid input is retained with an error. A template replaces all headers in the draft without another confirmation: `Enter` only applies it to the draft, while `Ctrl+S` applies it and saves the whole profile. Deleting a whole profile lists affected providers before reverting them to automatic headers.

Explicit native headers override built-in templates; selecting a custom profile gives its values final priority. Header names are merged case-insensitively. Custom `anthropic-beta` lists are preserved in full, including when Adaptive Thinking is enabled.

Built-in identity headers are not copied into `models.json`; native paths without the extension do not receive them. Explicit headers and custom profiles are still saved. The extension tracks fields generated by custom profiles so it can update or remove them when a profile changes.

## Configuration files

| Path | Purpose |
| --- | --- |
| `~/.pi/agent/models.json` | Native Pi provider and model definitions; the single source of truth for model configuration |
| `~/.pi/agent/extensions/pi-model-manager/state.json` | Private metadata such as header choices, custom profiles, proxy switches, Responses service tiers and handoff rules, and Anthropic custom endpoint markers |
| `~/.pi/agent/extensions/pi-model-manager/session-rotation.sqlite` | Created on demand. Keeps only current progress and temporary in-flight reservations per session and provider, not ID history or chat content. |

The extension generates client headers, proxy settings, and dynamic registrations only for explicitly managed providers. Ownership requires both a managed ID in `state.json` and a `piModelManager.managed` marker on the Provider node in `models.json`; this prevents a deleted Provider ID from silently taking ownership of an unrelated native Provider that later reuses the same ID. Native providers without this ownership evidence remain unmanaged: saving unrelated settings does not rewrite their existing headers or unknown native fields. Built-in Pi providers cannot be edited or deleted through this extension.

Plugin configuration writes are serialized with a cross-process lock, and `enabledModels` also honors Pi's `proper-lockfile` lock. An intent journal makes the `models.json` / `state.json` pair recoverable after interruption, and readers reject an in-progress half-written pair. External editors do not honor these locks, so content hashes are still checked before saving; an external change cancels the save instead of being overwritten.

The configuration lock records both PID and system process start time to detect PID reuse; elapsed lock age never evicts an active owner. A failed identity query does not reclaim a potentially active lock, and writes cannot acquire a lock without verifying their own process identity. Queries use `pwsh` on Windows, `/proc` on Linux, and `/bin/ps` on macOS. The current process identity is cached within that process.

Existing `thinkingLevelMap` values on managed reasoning models, including matching `modelOverrides`, are synchronized to the complete same-name map on startup or save. This prevents disk overrides from restoring old restrictions in the host catalog; unmanaged providers are unchanged. Post-save catalog refresh uses local configuration only, without provider network refreshes.

This release supports only v6 `state.json` files. If you have an older configuration, back up `models.json` and `state.json`, then use an earlier extension release that can upgrade the configuration to v6. Do not just change the version number.

## Secrets and security

Pi extensions run with the current user's permissions and have full system access. Review the source before installing any third-party extension.

Prefer environment-variable or command references over plaintext secrets in `models.json`:

```text
$OPENAI_API_KEY
${ANTHROPIC_API_KEY}
!your-secret-command
```

Additional considerations:

- Custom client headers are not a credential store.
- Enabling the proxy routes that provider's requests through the configured proxy URL.
- Model discovery sends a network request to the configured provider endpoint.
- The repository ignores `state.json`, runtime logs, request captures, and other machine-specific files.

## Compatibility

| Component | Requirement |
| --- | --- |
| `@earendil-works/pi-coding-agent` | `>=1.12.0 <2` |
| `@earendil-works/pi-ai` | `>=1.12.0 <2` |
| `@earendil-works/pi-tui` | `>=1.12.0 <2` |
| Runtime mode | `/model-manager` requires the Pi TUI |

The TUI copy defaults to Simplified Chinese; press `L` on the dashboard to switch to English.

## Local development

```bash
git clone https://github.com/Qihuanxishini/pi-model-manager.git
cd pi-model-manager
npm install
pi -e .
```

Pi loads the TypeScript entry point directly; no separate build step is required. Do not commit `state.json`, `bootstrap-meta.json`, `node_modules`, or request-capture data.

Tests have separate stub and real-host entry points. The current real-host verification baseline is Pi `1.12.0`:

```bash
npm test
PI_TEST_RUNTIME_ROOT="/path/to/node_modules/@earendil-works/pi-coding-agent" npm run test:runtime
```

`npm test` uses test stubs and skips real-host cases. `test:runtime` runs only `tests/*-wire.test.ts`, covering the complete built-in provider guard and protocol transport. Set `PI_TEST_RUNTIME_ROOT` to the installed Pi package directory; use a `C:/...` path in Windows Git Bash. These tests use local responses and fake credentials without calling external model services.

Host-provided packages declare their supported version range in `peerDependencies`, matching the compatibility table above. Runtime modules are supplied by Pi.

Inspect the public package contents with:

```bash
npm pack --dry-run
```

## Reporting issues

Open a reproducible report in [GitHub Issues](https://github.com/Qihuanxishini/pi-model-manager/issues). Remove API keys, authentication headers, proxy credentials, and private endpoints before sharing configuration or logs.

## Friendly links

* [Linux DO](https://linux.do)

## License

This project is licensed under the [GNU Affero General Public License v3.0 only](./LICENSE). Modified distributions must provide the corresponding source, remain under AGPL-3.0, and identify their changes; they must not represent themselves as official releases. See [NOTICE](./NOTICE).
