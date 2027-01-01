# Local PI Workers

The hub owns one background PI worker per delegated thread. A worker is a real
interactive PI TUI process running in a ConPTY, launched with the built
`pi-bridge` extension. No terminal or attach client is required for the worker
to receive a task, run PI, settle, and persist its report.

## Process and path contract

- Hub home defaults to `%LOCALAPPDATA%\dsh-pi-employee` and can be overridden
  only with an absolute `DSH_PI_EMPLOYEE_HOME`.
- Fixed home contents are `state/hub.sqlite3`, `logs/`, and `run/hub.json`.
- The hub resolves the user's `pi` command (by default the `pi` executable on
  `PATH`; tests may configure a resolver that points at the same installed
  version). It starts PI in the delegated thread's absolute `workdir` with:
  - `TERM=xterm-256color`, `COLORTERM=truecolor`
  - the seven worker environment values described below (hub values override
    inherited values)
  - `--extension <built pi-bridge entry>`; no `--mode rpc`, and the user's
    normal PI extensions, skills, and session persistence remain enabled
- The worker's cwd, PTY, console output, and process lifetime belong to the hub.
  The hub continuously consumes PTY output even while no client is attached.
  Its persistent identity is the thread; each worker process incarnation gets a
  fresh `workerInstanceId` and worker token.
- A clean hub shutdown removes `run/hub.json`. An explicit `hub stop` is refused
  with `HUB_BUSY` while any DSH interval is `queued`, `running`, or
  `waiting_human`. When no active DSH interval remains, the hub terminates and
  reaps idle worker processes and PTYs (including threads used only for human
  input) without creating new reports.

## Worker environment contract (D6)

The bridge is enabled only when all seven values are present and valid. If any
value is missing, empty, malformed, has a relative path, or uses a protocol
version other than `"1"`, the bridge is **inert**: it does not connect, log,
or create files, and normal native PI continues to run. The bridge reads only
these values; it never reads `run/hub.json` or other user PI configuration.

| Variable | Meaning | Secret? |
|---|---|---|
| `DSH_PI_EMPLOYEE_HOME` | Resolved absolute hub home path | No |
| `DSH_PI_HUB_PIPE` | Exact current-user named pipe path for this hub instance | No |
| `DSH_PI_HUB_TOKEN` | Hub runtime authentication token | **Yes** |
| `DSH_PI_HUB_PROTOCOL_VERSION` | Exact protocol version string `"1"` | No |
| `DSH_PI_THREAD_ID` | Stable thread identifier for this worker | No |
| `DSH_PI_WORKER_INSTANCE_ID` | Identifier for this worker process incarnation | No |
| `DSH_PI_WORKER_TOKEN` | Per-worker random registration/authentication secret | **Yes** |

`DSH_PI_HUB_TOKEN` and `DSH_PI_WORKER_TOKEN` are never written to logs, error
summaries, SQLite plaintext columns, or diagnostics. The hub supplies the
values explicitly at spawn time; inherited values are overwritten. Tests and
operators must use an isolated `DSH_PI_EMPLOYEE_HOME` and must not expose real
credentials or the user's real PI profile to test workers.

## Hub configuration: worker registration timeout

| Environment variable | Default | Allowed range | Owner |
|---|---:|---:|---|
| `DSH_PI_WORKER_REGISTER_TIMEOUT_MS` | `15000` | integers `1000`–`120000` | Hub composition root only |

This setting bounds how long the hub waits for a spawned worker's
`worker.register` after PTY start. It is a hub configuration value, not part of
the bridge's seven-value activation contract, and it is never passed to the
bridge for deciding whether to activate. Invalid values (non-integer,
out-of-range, or otherwise malformed) fail hub startup explicitly.

If PTY start, the registration window, or the bridge connection fails, the hub
terminates and reaps the worker-owned process tree, marks the worker instance
retired, and closes the current non-terminal DSH interval with a `failed`
report (for example `PI_START_FAILED` or `BRIDGE_DISCONNECTED`). The hub never
auto-restarts that worker, never re-sends the old message, and rejects a later
registration from a retired worker instance. The independent offered-task
fallback is 10000 ms and is strictly later than the bridge's 5000 ms
injection-confirmation window.

## Terminal statuses and fixed diagnostics

A DSH task interval ends in exactly one of five terminal statuses:

| Status | Diagnostic code(s) | Fixed summary |
|---|---|---|
| `completed` | none (diagnostic omitted) | — |
| `incomplete` | `PI_NO_FINAL_TEXT` | `PI settled normally without non-empty final text.` |
| `incomplete` | `PI_INCOMPLETE_STOP` | `PI settled without a normal stop completion.` |
| `aborted` | `PI_ABORTED` | `PI run ended aborted.` |
| `failed` | `PI_RUNTIME_FAILED` | `PI run failed at runtime.` |
| `failed` | `PI_START_FAILED` | `PI worker failed to start.` |
| `failed` | `PI_INPUT_FAILED` | `PI did not confirm the injected task input.` |
| `failed` | `BRIDGE_DISCONNECTED` | `PI bridge connection was lost.` |
| `interrupted` | `HUB_INTERRUPTED` | `Hub lost the active task before a terminal outcome.` |

Classification uses PI's final assistant `stopReason` and the
`agent_settled{aborted}` idle boundary: runtime `error` maps to
`failed/PI_RUNTIME_FAILED`; abort maps to `aborted/PI_ABORTED`; normal `stop`
with non-empty assistant text maps to `completed`; normal `stop` without text
maps to `incomplete/PI_NO_FINAL_TEXT`; other non-error stop reasons (for
example `length`, `toolUse`, `pending`, `deferred`) map to
`incomplete/PI_INCOMPLETE_STOP`. Diagnostics carry only the fixed code and
whitelisted summary; raw `errorMessage`, stack traces, environment values, and
free-form error text are never forwarded. If the hub itself loses the active
task before a terminal outcome (for example during crash recovery), startup
creates one `interrupted` report with `HUB_INTERRUPTED` and does not rerun the
worker.

## Report bounds and outbox persistence

The bridge captures only the active DSH interval's last non-empty assistant
text up to 64 KiB of raw UTF-8 bytes, truncating on a Unicode scalar boundary
and marking `captureTruncated`. The full original text remains only in PI's
local session. The hub stores at most that 64 KiB prefix and delivers at most a
32 KiB prefix, setting `truncated` when either capture or delivery was cut.
Reports are persisted in SQLite before any delivery attempt and stay pending
in the hub outbox until a matching DSH `report.ack` arrives. Human-only PI
intervals produce no DSH interval, final-text report, or outcome; after a human
interval settles, the bridge sends only `worker.idle`.

## Human attention and `waiting_human`

The bridge subscribes only to PI 1.12.0's official `ui_prompt_start` and
`ui_prompt_end` notifications, covering `ctx.ui.select/confirm/input/editor/
custom`. It reports `worker.humanAttention` with `state: "waiting" | "resolved"`
and `kind`, plus the active interval identity when applicable; it never reads
or transmits title, prompt, answer, or screen contents, and never selects,
types, or otherwise operates the UI on the human's behalf. The hub transitions
a matching `running` DSH interval to `waiting_human` on `waiting` and back to
`running` on `resolved`, without creating a report or terminal timestamp.
Repeated same-state notifications are idempotent; notifications for queued or
terminal intervals do not change state. If the hub restarts while an interval
is waiting, startup recovery produces one `interrupted` report instead of
duplicating attention state. Opaque UI that does not emit these official events
is outside this guarantee.

## Trust preflight boundary

Before creating a thread, the hub's read-only `PiTrustResolver` checks the PI
agent directory's `defaultProjectTrust` and `trust.json` against the workdir
and its ancestors, following PI's protected-resource rules. Saved allow/deny
and always/never policies are honored as PI's own policy; only when the final
decision requires human attention does delegation fail with
`HUMAN_ATTENTION_REQUIRED`. The resolver never writes `trust.json`, never
passes `--approve`, and fails closed for unknown formats or versions. The
bridge does not connect before PI's `session_start`, so trust decisions emitted
before `session_start` are not reported as runtime human-attention frames; the
bridge's own `project_trust` handling remains defense-in-depth `undecided` only.
Runtime human-attention tracking is limited to the official `ctx.ui` events
described above.
