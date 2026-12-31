# pi-codex-permissions

A sandbox-first permission extension for [Pi](https://pi.dev/). Routine
workspace operations run inside the Codex OS sandbox without a model call.
Use `/permissions` to choose **Approve for me** (Codex Guardian) or **Ask me
for approval** for escalations. The same approval gate applies to direct
and nested Codemode calls.

> **Experimental.** This is an independent project, not an official OpenAI
> extension. It does not sandbox Pi or third-party extensions themselves.
> Only load trusted extensions. See [Limits](#limits) before installing.

## How permissions work

```mermaid
flowchart TD
    A[Pi tool call] --> B{Operation}
    B -->|Host reads or workspace and Pi writes| C[Codex sandbox: network off]
    B -->|Web search settings| S[Sanitized JSON]
    B -->|Reveal request| R{Human confirmation}
    R -->|Allow once| M[Next model context]
    R -->|Deny| F
    B -->|Other writes| W{Human confirmation}
    W -->|Allow once| C
    W -->|Deny| F
    B -->|Bash requesting network| D{Review}
    D -->|Allow once| E[Codex sandbox: network on for this command]
    D -->|Deny| F[Blocked]
    B -->|External tool| G{Provenance and policy}
    G -->|Unsupported or disabled| F
    G -->|Review required| H{External review}
    G -->|Preapproved| I[Trusted host tool outside the sandbox]
    H -->|Allow once| I
    H -->|Deny| F
```

In automatic mode, Guardian reviews eligible calls. Manual mode sends
required reviews to you. **An approval is not a new sandbox:** external
tools still run with host permissions. See [External tools](#external-tools)
and [Sandboxed execution path](#sandboxed-execution-path) for the exact rules.

## Requirements

- Linux x86-64, including WSL, with support for Codex's bundled Bubblewrap.
- Node.js 22 or later, npm, Python 3 at `/usr/bin/python3`, and Pi on your
  `PATH`. Tested with Pi 1.11.
- For Guardian, an existing Pi `openai-codex` login. Manual approvals do not
  require reviewer credentials.

The lockfile pins Codex 0.180.0 for Linux x86-64. Its recorded Guardian
review protocol is experimental.

## Install or update the user-wide copy

For a first install, clone the repository in a **trusted terminal outside Pi**:

```bash
git clone https://github.com/tong4ccount/pi-codex-permissions.git
cd pi-codex-permissions
```

For updates, use the same checkout as the original deployment. Review the
source, lockfile and deployment scripts, then run in the trusted terminal:

```bash
npm ci --ignore-scripts
npm test
npm run deploy
```

Deploy while idle. In the UI you already use (including Pi Web), run
`/reload` then `/permissions status`. **Match the Build line to the deployment
output before using tools.** A new chat alone may reuse an existing process.
The installer writes a manifest pointing to a versioned subtree containing
the entire runtime. Changed files give both the entry point and its imports
new paths. Pi must still rediscover extensions; an explicitly pinned old
`-e` path or disabled extension discovery will not pick up a new manifest.

If status is stale, run `/codex-permissions-info` in that same UI. It reports
the loaded build, process ID, module path and registered `/permissions`
command paths (including any numeric suffixes). It does not read credentials.
If even that command is missing, this UI has not registered the new build.
Do not assume a successful deployment proves which code is running.

The deployment is a standalone copy in `~/.pi/agent/extensions/pi-codex-permissions`
(or under `PI_CODING_AGENT_DIR`). It has its own dependencies, no link to the
editable source, and no auto-update. Edit the source in Pi; don't run the
deployment command through a sandboxed tool. Review the source, lockfile and
deployment scripts before each manual update. The installer creates a private
`codex-permissions.json` in the agent directory only if absent, with Guardian
and no fallback models. It never replaces an existing policy. Keep this file
in place: Codex temporarily creates an empty mount point for a missing
read-only file, which can break concurrent policy reads. To disable, move
the installed directory outside `extensions` and reload. That removes this
protection.

**Tool coverage:** Bash, read, write and edit keep their sandbox adapters.
Built-in Codemode delegates each nested call through the same gate as a direct
call. Other user-installed tools run **outside the sandbox**. Eligible calls
can be reviewed by Guardian; others default to human confirmation. The hook
does not prevent extension initialization, background work or access to
host credentials.
Install trusted code only.

## Try one isolated session

After installing dependencies and running the tests, start in this
repository and switch to a **different, trusted project** before launching Pi:

```bash
extension="$PWD/index.ts"
cd /path/to/your/project && pi -ne -nbt -e "$extension"
```

For parallel calls without deploying, first ensure the agent directory has
a valid `codex-permissions.json` (the default is `{"reviewer":{"fallback":[]}}`).
Do not overwrite an existing policy.

This is a one-session opt-in. It uses Pi's existing accounts and model
registry, but disables other extensions and native tools before adding the
adapter's four tools. Use `-e builtin:codemode --tools read,write,edit,bash,codemode`
as additional arguments for Codemode. Check that the status shows
`Codex · workspace and Pi writes · auto-review` and that `/permissions status` lists the expected chain.
Stop if the extension fails to load. Do not run this in the extension installation,
your home directory or an ancestor of the Pi agent directory. To stop using
this isolated session, exit and launch Pi normally. Normal Pi uses the deployed
copy if installed.

## Approval mode

Use `/permissions` in Pi to choose who reviews escalations. The footer
shows the current mode. Dismiss the menu to keep it. Use `/permissions status`
to inspect the active reviewer chain.

- **Approve for me** (`auto-review`, default): Guardian first for eligible
  requests. Only sandbox network reviews can fall back to configured Pi models.
- **Ask me for approval** (`manual`): required reviews go directly to you.
  No reviewer credentials are accessed. Without a UI, the escalation is denied.

The choice is held in memory. Reloading Pi or changing sessions resets it to
**Approve for me**. Switching modes cancels pending reviews, not already-running
commands. Both modes keep ordinary sandboxed operations automatic and leave
unsupported tools blocked. Neither changes the sandbox's filesystem rules.

### Reading a long approval request

Shell commands and indented JSON use fenced code blocks in every UI mode.
This preserves line breaks and indentation when Pi Web renders a terminal-style
dialog as Markdown. Plain terminals display the opening and closing delimiters
instead of a marker on every line. Agent-supplied reasons appear as unverified
prose, with markup and link-like tokens shown literally. A standalone Python
invocation with a quoted heredoc, such as `python3 -I - <<'PY'`, uses Python
highlighting. The shell wrapper and closing delimiter stay in the same block
so copying captures the entire command. Mixed scripts retain Bash highlighting.
URL and search lists use one item per line, and the Markdown
layout groups short options in a table. On long requests the permission
boundary appears above the details.

The formatter never shortens the command or arguments. Control characters
and text-direction overrides are escaped for display. The client controls
width, scrolling and buttons; check the last line and the ends of long lines
before approving. This changes presentation only, not what runs or who reviews.

## Filesystem permissions

The same native Codex profile applies to Bash, user shell commands and the
file tools. Switching reviewer modes does not change these boundaries.

| Operation | Default |
| --- | --- |
| Read ordinary files inside or outside the workspace | Automatic, subject to OS access |
| Write to the workspace or the active Pi agent directory | Automatic |
| Write to the user-owned Pi launcher package when recognized | Automatic |
| Write elsewhere | Human confirmation for one operation |
| Read active web search settings with Pi's read tool | Sanitized JSON, no prompt |
| Reveal a field or the entire web search configuration to the model | Human confirmation for each disclosure |
| Direct sandbox access to masked credentials, including writes | Denied |
| Modify the installed permissions extension or its policy | Denied |

The agent directory comes from Pi (normally `~/.pi/agent`). The package
grant applies only to the canonical launcher under an npm installation of
`@agegr/pi-web` or `@earendil-works/pi-coding-agent`, not the whole Node
installation. Other SDK hosts do not receive an automatic application grant.
Bash still gets a disposable home and sanitized environment; use absolute
paths. Reading installed docs does not require network access.

**Trust boundary:** automatic Pi writes include instructions, skills,
templates and executable code. Only use this with trusted projects. Review
changes before reloading or restarting Pi. The filesystem masks protect direct
access through sandboxed tools, not what code loaded later by the host can do.
A network-approved process can send data from any readable file.

### Outside writes

For `write` and `edit`, Pi displays the final path and proposed file contents.
Missing parent creation is deferred until approval. Only the fixed Python
writer gets the necessary parent directory mount. It never runs a user command.
For Bash, request `writeRoot` **before execution**, naming one existing absolute
directory. Approval covers that directory and its descendants for the command
and its children, including deletion. Use the narrowest directory possible.
Do not request a symlink, the whole home directory or a system root.

```js
await tools.bash({
  command: "cp report.txt /some/existing/export-directory/",
  writeRoot: "/some/existing/export-directory"
})
```

No command is replayed after a denial. Without `writeRoot`, an unapproved
outside write fails in the OS sandbox, including for user shell commands.
These approvals always require a UI. A combined network request still needs
the ordinary network review as well.

### Protected paths

Pi authentication, model and MCP credential files, web search credentials
and standard credential stores such as SSH, GnuPG, AWS, GitHub CLI and Codex
authentication are masked. The installed permission package, its
`codex-permissions.json`, and Pi's global settings and trust files stay
read-only. See `src/filesystem.js` for exact paths. Masks are path-based;
they cannot recognize secrets in arbitrary files, copies, history or logs.
Use `privatePaths` in the protected configuration to hide additional files
or directories, with absolute paths and no globs. Merge with existing keys:

```json
{ "privatePaths": ["/absolute/path/to/private-data"] }
```

Run `node scripts/check-filesystem.mjs` in the terminal used to start Pi Web.
It compares sandboxed file and Bash reads of the installed manifests, README,
documentation and an example, and reports the package versions. Pass the
absolute Pi Web package directory as its argument for nonstandard layouts.
After a manual deployment, run `/reload` and check `/permissions status`.
A new chat alone may not load the new extension.

### Web search credentials

Ask the agent to read `~/.pi/agent/web-search.json` normally. The trusted
reader returns a **sanitized view**, not the original file. It preserves
recognized provider names, modes, flags and bounded counts. Known sensitive
fields such as `exaApiKey` and `proxy` become `[REDACTED]`. Unknown names and
subtrees collapse into one placeholder. A masked field means the key exists,
not that the credential works. Never use this view as replacement file content.

If the model genuinely needs a value, ask in plain language, for example:
“Request the actual exaApiKey field from web-search.json. Don't print it.”
The agent requests `read` with `reveal: "exaApiKey"`. Alternatively, while Pi
is idle, run:

```text
/reveal ~/.pi/agent/web-search.json exaApiKey
```

**Omitting the field in the command requests the entire file**, equivalent to
`reveal: "*"`. A field selects one top-level property including any nested
values. No line ranges. Both routes ask you in either approval mode. Neither
Guardian nor a fallback model can authorize the request. No UI means denial.

The command starts a turn. Only a non-secret marker goes into Pi's history;
the reader inserts the value into the outgoing context once, not into the
tool result, Codemode script, or permission prompt. Subsequent reads still
return the sanitized view. **Disclosure is irreversible.** The provider,
request logging, retries, caches and trusted extensions may retain the data.
A model could also repeat it in a response or tool call that Pi saves.

Only the active agent directory's exact `web-search.json` is supported. Use
its absolute path for a custom profile. It must be a user-owned, regular
UTF-8 JSON object file up to 128 KiB with no links or group or world write
access. An explicit `privatePaths` mask blocks both views. No general
credential read, edit, write or Bash grant is created. Other masked files
such as `auth.json` stay blocked. This does not scan ordinary files for secrets.

## Optional reviewed customization

You can edit global instructions directly. For an explicit manual review
instead, draft Markdown inside the workspace. While Pi is idle, **you** run
`/apply-customization` with the destination relative to the active agent
directory (normally `~/.pi/agent`). Review the exact text and path in the
confirmation dialog. Only approve if you trust the change across projects.

| Workspace draft | Command in Pi | Effect |
| --- | --- | --- |
| `.pi-customize/AGENTS.md` | `/apply-customization AGENTS.md` | Append instructions, never replace existing text |
| `.pi-customize/prompts/demo.md` | `/apply-customization prompts/demo.md` | Create or replace one prompt template |
| `.pi-customize/skills/demo/SKILL.md` | `/apply-customization skills/demo/SKILL.md` | Create or replace one skill description |

This is an interactive command, **not a model-callable tool**. Even in
**Approve for me**, it requires a separate confirmation every time. The
extension reads the draft in the sandbox, checks both files again before
applying. This command does not change the sandbox grants. For replacements
the dialog includes both versions. Switching modes, changing sessions, or
declining cancels the request. Run `/reload` after approval. Drafts stay in
your workspace; ignore `/.pi-customize/` in other projects or remove drafts
when finished. Never include credentials.

Use lowercase letters, digits and hyphens in names (start with a letter or
digit, up to 64 characters). Drafts must be nonempty UTF-8 Markdown of at
most 12,000 bytes with LF line endings, no tabs or hidden controls. The same
limits apply to existing files being replaced. Global instructions are limited
to 128 KiB after appending. Linked targets, executable files and group- or
world-writable destinations are rejected. New and updated files are private
to the user. Do not edit the destination concurrently from other applications.

This optional command does not accept scripts, extensions, settings,
authentication files or permission policies.

## Workspace metadata and Git

Project-local `.pi` inherits the workspace write grant. Codex 0.180.0 protects
`.git` and `.codex` by default, so the adapter explicitly requests writes to
those two top-level directories, including when they do not yet exist.
These permissions apply to all sandboxed commands and file tools, not just
Git. No Git-specific approval or unsandboxed retry is involved. Network
access still requires a separate approval.

The adapter skips explicit grants for symlinks and non-directories, including
`.git` pointer files. It does not grant access to an external Git directory
for a linked worktree. Git does not inherit your global identity or credentials.
The grants do not extend to your home directory or installed Pi profile.

Review changes to project extensions, Git hooks and configuration before
loading them on the host. External tool approvals govern individual calls,
not code that runs when Pi loads an extension or a host Git command runs a hook.

To check the current source profile before deploying, run
`node scripts/check-git.mjs` in a trusted terminal. It tests workspace and
metadata writes separately from Git status, initialization, staging, committing,
branch creation and worktree creation. It uses disposable fixtures under
`/tmp`, never your current repository or remotes. It runs the same sandbox
adapter as the extension and exits unsuccessfully if any check fails.

## External tools

In **Approve for me**, the following user-installed tools are eligible for
Guardian by default:

- `web_search`, `fetch_content` and `source_check` from `npm:pi-web-access`.
- `read_pdf` from an auto-discovered `extensions/read-pdf.ts` or
  `extensions/read-pdf/index.ts` in the active agent directory (also `.js`).

For each eligible review, the disposable Codex App Server gets a one-tool
stdio MCP catalog (`src/catalog.mjs`). It advertises the real input schema but
rejects execution. The adapter checks the thread's catalog, submits a recorded
namespaced call, and verifies the response ID and evidence acknowledgment.
Only Pi can dispatch the approved operation. The review covers one call only.

Guardian receives the current raw user request, exact proposed arguments,
tool description, source and path, working directory, call IDs and up to four
recent same-turn tool names, IDs and error flags. Prior tool outputs and
credentials are not intentionally included. Arguments and prompts can contain
private data. Use manual mode when you don't want them sent for review.
The experimental endpoint's billing treatment is not guaranteed.

If evidence or a suitable schema is missing, Guardian is unavailable, or
policy requires a person, Pi asks you. No shell fallback model reviews host
calls. A denial, malformed decision, failed catalog verification, cancellation
or stale request blocks execution. Required confirmations fail closed without
a UI. Prompts lead with the action and target; internal IDs remain part of
validation, not the displayed message. Arguments are checked and frozen at the
hook; other trusted extensions must not rewrite them later. Pi's hook cannot
guarantee an extension's behavior.

Only tools with user-scoped Pi provenance and an absolute extension path are
eligible. Unidentified, temporary, project-local and unrelated built-in tools
remain blocked. So do `ls`, `find`, `grep`, `powershell` and `tool_search`
pending verified adapters. The PDF reader and `npm:pi-web-access` always
require review even under preapproval. Web tool activation and cached-result
access still require a human. Approval is **not** workspace
isolation: a PDF parser can write a host cache, and web tools can send data to
other services. This extension does not activate inactive tools.

### Optional audited provider settings

No configuration is needed for the default behavior. To inspect source identities
in a trusted terminal, run
`pi -e ./scripts/tool-inventory.js --no-session -p /tool-inventory`.
Only after auditing a provider, you may add `externalProviders` to the same
protected configuration as `reviewer`, for example:

```json
{
  "reviewer": { "primary": "guardian", "fallback": [] },
  "externalProviders": [
    {
      "source": "auto",
      "path": "/absolute/path/to/example/index.ts",
      "mode": "auto",
      "tools": {
        "send_report": { "mode": "prompt" },
        "remove_report": { "enabled": false }
      }
    }
  ]
}
```

An exact source and path match opts the provider into annotation-based policy.
Set `"guardian": true` on an audited provider or tool to allow Guardian review,
or `false` to require a human for calls needing review. Tool settings override
provider settings. To force human confirmation even for read-only hints, set
both `"mode": "prompt"` and `"guardian": false`. This identity is not a code
signature: recheck it after updates. Disabled
providers and tools take precedence. Tool mode overrides provider mode, then
defaults to `auto`. Missing hints require review under `auto` and `writes`.

- `auto`: review non-read-only tools that are destructive or open-world.
  Even open-world read-only calls can skip this check and disclose data.
- `writes`: review unless explicitly read-only.
- `prompt`: require review every time.
- `approve`: skip ordinary review, including without annotations. This can
  permit unattended host execution. Never use it for unaudited code.

## Fallback reviewers

By default, Guardian uses Pi's openai-codex OAuth login. No fallback model
is contacted unless configured. Set `~/.pi/agent/codex-permissions.json`
(or the same filename in the active Pi agent directory) to e.g.:

```json
{
  "reviewer": {
    "primary": "guardian",
    "fallback": ["deepseek/deepseek-flash", "local/qwen4-35b"]
  }
}
```

These are examples. Use exact Pi chat model IDs, including the provider.
Only the first slash separates the provider from the model name. Pi supplies
the credentials and endpoints. A provider registered by a disabled extension
will not be available in the isolated session. An empty array disables model
fallback. Invalid configuration blocks automatic review; manual mode does not use it.

## Sandboxed execution path

```text
Pi read, write, edit, Bash, user !  --> Codex sandbox (network off)
Pi Bash with network: true
  Ask me for approval              --> Ask human, or deny headless
  Approve for me                   --> Guardian
                                        | unavailable only
                                        v
                                   Pi models in order
                                        | all unavailable
                                        v
                                   Ask human, or deny headless

Allow --> one network-enabled sandboxed Bash invocation
Deny  --> stop; never ask another model for a different answer
```

The adapter never automatically reruns a failed shell command. The agent can
request network access up front or on a new call, with an optional reason.
Use a harmless prompt like "Create demo.txt and read it back" first.
A grant covers the entire shell command and its child processes, not just
one destination. Network authorization alone never grants additional writes.
On WSL, the resolver is readable under the host read policy, but network
access is still off by default. No proxy settings are passed to the command.

Reviews send the current raw user prompt, command, working directory and reason
to the reviewer. Only configure fallbacks you trust with this material.
Guardian runs in a separate disposable App Server; it gets no prior turns or
workspace snapshot. It assesses a recorded call, not a live Codex agent turn.
The adapter enforces the result. Pi fallbacks use a separate conservative
prompt and no tools. Reviewer timeout is 90 seconds each. Only an unavailable
reviewer (such as a missing login or model, timeout or recognized transport
failure) advances the chain. A human-only policy decision skips all remaining
models and requires explicit confirmation, as does missing user evidence.
Without a UI these requests stop. Cancellation, malformed decisions, unknown
RPC or provider errors and denials stop without a second vote. A fresh invocation
requires a fresh review.
No billing exemption is assumed for the experimental endpoint.

## Limits

- This is a tool adapter, not a sandbox for Pi itself, its UI, other extensions,
  model providers, or every possible host-side action. Use trusted projects and
  trusted extensions only. Do not combine with another Bash override.
- Host files are readable except for protected paths and OS restrictions.
  The sandbox does not inherit the host shell environment, home directory
  setting or initialization scripts. Cache and temporary writes outside
  automatic write roots need a separate grant.
- Ordinary file operations use Python inside the sandbox; reads are capped at
  16 MiB. The trusted web search reader is a separate, fixed-path operation.
  Bash defaults to 120 seconds. Startup overhead includes one Codex process
  per operation. There is no unsandboxed fallback.

## Testing

Run `npm ci --ignore-scripts` first. The tests use mock models, not real
accounts or API credits. They verify enforcement and routing, not AI judgment.

- `npm test` runs the full suite, including Pi CLI, Codemode and real Codex
  isolation checks. Run this on a supported Linux host before deploying.
- `npm run test:ci` runs the GitHub Actions suite, including a real Codex
  App Server with a loopback mock reviewer. It skips the Pi CLI and
  filesystem isolation tests that require a compatible host.
- `node scripts/check-credentials.mjs` tests the staged extension against Pi
  Web's installed SDK with an in-memory mock model, simulated approvals and
  synthetic credentials. Pass the Pi Web package directory for a nonstandard
  installation.
- Without loopback or nested sandbox support, run
  `node --test --test-skip-pattern='loopback model|Pi CLI|Codex isolates' test/*.test.js`.

## License

[MIT](LICENSE). Third-party dependencies retain their own licenses.
