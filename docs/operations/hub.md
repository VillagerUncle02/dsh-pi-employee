# Local Hub Operations

The hub is an on-demand, per-user singleton. `dsh-pi` CLI and the DSH plugin start it when needed; it is not a Windows service and has no autostart or TCP listener.

## Home and state layout

- Default home: `%LOCALAPPDATA%\dsh-pi-employee`.
- Override: set `DSH_PI_EMPLOYEE_HOME` to an absolute directory path. Relative paths are rejected at startup.
- Fixed files under the home:
  - `state/hub.sqlite3` — SQLite state (WAL mode, foreign keys, synchronous FULL, migration `v1`).
  - `logs/` — local diagnostic log root (component subdirectories, JSONL).
  - `run/hub.json` — runtime discovery file, written atomically after the pipe listener is bound and removed on clean shutdown. It contains only `protocolVersion`, `pipeName`, `token`, `hubInstanceId`, and `pid`. The token is generated from 32 random bytes and is never printed by the CLI or written to logs/errors.

## Isolation and runtime file protection

The hub listens only on a deterministic per-user Windows named pipe under `\\.\pipe\` (derived from a hash of the current user SID). It does not expose TCP or HTTP.

- The named pipe is created with `CreateNamedPipeW` using an explicit **protected** DACL whose owner is the current user and whose ACEs allow only the current user, `SYSTEM`, and Built-in `Administrators`. It is created with `PIPE_REJECT_REMOTE_CLIENTS` and `FILE_FLAG_FIRST_PIPE_INSTANCE`; there is no fallback to Node's default wide DACL.
- `run/hub.json` is created with the same protected DACL on the temporary file at creation time, then atomically moved into place. No temporary file with a wide DACL exists first.
- The deterministic pipe name is exclusive per user. A second hub entry that cannot bind exits without writing `run/hub.json`; `hub start` then probes and waits for the first instance rather than creating a second writer or overwriting its runtime file.
- Clients must still authenticate on the first protocol frame with `hello {protocolVersion: 1, token, clientKind, clientInstanceId}`. Missing/wrong tokens, wrong protocol versions, malformed frames, and frames over 1 MiB are rejected with a stable error envelope and disconnected without changing state.
- Isolation boundary: keep `DSH_PI_EMPLOYEE_HOME` inside the current user's profile or a temporary directory owned by that user. Other Windows user accounts cannot connect to the pipe or read the runtime file because of the explicit DACL; the local token is a second authentication layer.

## CLI commands

```text
dsh-pi hub start     Start the local hub in the background if not running
dsh-pi hub stop      Stop the local hub and remove its runtime file
dsh-pi hub status    Check the local hub via authenticated IPC
```

`dsh-pi --help` lists the same `hub start`, `hub stop`, and `hub status` commands.

Example with an isolated home (PowerShell):

```powershell
$env:DSH_PI_EMPLOYEE_HOME = "C:\temp\dsh-pi-hub-home"
dsh-pi hub start
dsh-pi hub status
dsh-pi hub stop
```

Equivalent POSIX shell form:

```bash
export DSH_PI_EMPLOYEE_HOME="/tmp/dsh-pi-hub-home"
dsh-pi hub start
dsh-pi hub status
dsh-pi hub stop
```

Behavior:

- `hub start` first probes the existing runtime file with a real authenticated IPC health request. If the hub is reachable it reports already running and spawns nothing. Otherwise it detaches the hub entry (`detached: true`, `windowsHide: true`, stdin/stdout/stderr ignored; it does not inherit a TUI), then waits for a real `hello` + `health.request` handshake. Readiness is bounded by `DEFAULT_HUB_READY_TIMEOUT_MS = 10000` ms; on timeout it kills the child started by this invocation and fails with a bounded error.
- `hub status` reads `run/hub.json`, performs a real authenticated pipe connection and `health.request`, and reports the hub instance id, pid, pipe name, and busy flag. It does not treat a stale runtime file as healthy.
- `hub stop` first asks the running hub to enter the stop gate.

## Explicit stop and `HUB_BUSY`

The stop gate treats any non-terminal DSH interval state (`queued`, `running`, `waiting_human`) as active work, queried through injected worker activity hooks.

- If any active DSH interval exists, `hub stop` returns `HUB_BUSY` (category `conflict`, `retryable=false`, summary `The hub is busy with active DSH work.`). It does not cancel work, does not call worker/attach shutdown hooks, and does not change the runtime file, SQLite state, workers, or PTYs. Tasks continue running.
- If no active DSH interval exists, the hub enters `stopping`, rejects new `delegate.request` calls with `HUB_BUSY`, calls the injected worker shutdown and attach-client close hooks exactly once, and stops accepting new work. It does not append business reports. After a successful stop result reaches the client, the hub process removes its own `run/hub.json`, closes the pipe server and database, and exits. Workers whose thread has no non-terminal DSH interval are considered idle even if a Controller is attached or a human-only PI turn is running; closing attach clients does not add reports. Real worker/PTY/attach reaping is wired through the injected hooks when those components are connected (verified in 7.5); the basic CLI composition uses the same stop gate and runtime cleanup contract.
- A second `hub stop` while stopping or after success returns success without invoking shutdown hooks a second time.

## Crash recovery semantics

A normal exit removes `run/hub.json`. On unexpected hub termination, the runtime file may remain; clients always attempt a real pipe connection before deciding the hub is unavailable.

On startup, before serving new IPC clients, the hub must scan accepted intervals in `queued`, `running`, or `waiting_human` that do not yet have a terminal report, mark each `interrupted`, close its message, and persist one unique `interrupted` report into the outbox with empty body and the fixed `HUB_INTERRUPTED` diagnostic (`Hub lost the active task before a terminal outcome.`). Already-terminal records are left unchanged. It must not start a new worker or rerun the task. Repeating startup is idempotent (no duplicate reports). Pending interrupted reports stay in the outbox until DSH becomes available and acknowledges them.

## Public outbox configuration

These environment variables configure report delivery retries. Values are integers in milliseconds; invalid/out-of-range values or `max < base` fail hub startup explicitly (parsing is owned by the unified hub composition root):

| Environment variable | Default | Allowed range | Meaning |
|---|---:|---:|---|
| `DSH_PI_REPORT_ACK_TIMEOUT_MS` | `10000` | `1`–`300000` | Wait for `report.ack` before treating an attempt as timed out |
| `DSH_PI_REPORT_RETRY_BASE_MS` | `250` | `1`–`60000` | Initial retry backoff |
| `DSH_PI_REPORT_RETRY_MAX_MS` | `30000` | `1`–`3600000` | Maximum retry backoff; must be `>=` base |

Defaults and bounds match the exported constants in `@dsh-pi-employee/contracts` (`DEFAULT_REPORT_ACK_TIMEOUT_MS`, `DEFAULT_REPORT_RETRY_BASE_MS`, `DEFAULT_REPORT_RETRY_MAX_MS` and their `*_BOUNDS`). Retries re-deliver the same `reportId` / `deliveryMessageId` with a fresh random `attemptId`; only persisted `reports.delivered_at` is delivery truth.
