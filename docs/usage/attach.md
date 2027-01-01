# Attach to a Managed PI Worker

`dsh-pi attach` connects a local terminal to the live native PI TUI owned by a
hub-managed worker thread. It is a real terminal client: input, output, and
resize go through the authenticated hub IPC and the worker's ConPTY. Attaching
or detaching never starts a second PI process and closing a client never stops
the worker.

## Command

```text
dsh-pi attach <thread_id> [--takeover]
```

`dsh-pi attach --help` prints the same usage. The thread id is returned by
`pi_delegate` (`thread_id` / `threadId`), and the hub must be running with a
live worker for that thread. If the hub is unavailable, the thread is unknown,
or no worker is live, the command exits non-zero with `HUB_UNAVAILABLE`,
`THREAD_NOT_FOUND`, or `TARGET_NOT_LIVE` on stderr.

## Roles

- **Controller** — the first client attached to a thread with no current
  controller becomes Controller. Controller keyboard input is written to the
  worker PTY; Controller terminal resize updates the PTY/mirror dimensions and
  broadcasts `terminal.resized` to every attached client.
- **Observer** — a later client without `--takeover` is read-only. It receives
  the current visible screen snapshot and live output/resize events, but its
  input and resize requests are rejected with `ROLE_FORBIDDEN` without changing
  the PTY. The CLI discards Observer keystrokes (except the detach key).
- **`--takeover`** — explicitly requests Controller. The hub atomically demotes
  the old Controller to Observer and sends role-change notifications to both
  clients; the old Controller's subsequent input/resize is rejected and the
  new Controller's input/resize controls the PTY.

If the Controller detaches, the worker keeps running. A subsequent attach
without another Controller present becomes Controller; existing Observers do
not auto-promote. The last Controller-set dimensions are retained for the next
client.

## Terminal behavior

- The client puts the terminal in raw mode and writes only terminal protocol
  data (the current screen snapshot, PTY output bytes, and terminal redraw
  sequences) to stdout. Human-readable errors are written to stderr only
  after restoring the terminal.
- A new client receives a `terminal.snapshot` of the visible screen followed
  by ordered live PTY output. While the snapshot is being serialized, new
  output is buffered per client and flushed after the snapshot without losing
  or duplicating bytes.
- On `terminal.resized{rows,cols,seq}`, the client updates its known terminal
  dimensions and continues displaying the PTY's redraw output at the new size.
  A Controller sends `terminal.resize` for its current outer terminal size on
  attach and whenever the outer terminal is resized.
- Output frames carry at most 256 KiB of raw PTY bytes per chunk before base64
  encoding, keeping each protocol frame below the 1 MiB limit.

## Detach and shutdown

- Press **Ctrl+]** to detach. Both a raw `0x1d` byte and the ConPTY Win32 input
  mode `CSI Vk;Sc;Uc;Kd;Cs;Rc_` encoding for Ctrl+] are detected. The client
  restores terminal raw mode, closes its connection, exits with code 0, and
  releases its role; the worker and PI session remain alive.
- Closing the terminal window or losing the attach connection also restores
  the terminal and releases the role. It does not kill the worker.
- If the worker exits, the hub stops, or a fatal protocol/transport error
  occurs, the client restores the terminal, prints a readable message to
  stderr, and exits non-zero.

## Slow clients and backpressure

Every attach client has an independent ordered send queue with a 2 MiB cap
(including queued frames and frames not yet accepted by the socket). When
`write` returns false the hub stops writing to that client until `drain`.
If a client cannot drain and its queue reaches the cap, the hub closes that
client with `attach.closed{reason:"backpressure"}` and writes a bounded
`attach.backpressure` diagnostic; it never drops bytes silently or pretends
the client is in sync. The slow client can reconnect to obtain a fresh screen
snapshot. Fast clients, the PTY consumer, and the mirror never wait for a slow
client, and the worker keeps running.

## Human-facing PI UI and scope limits

The attach client is a transparent terminal pipe, so official PI TUI prompts
that the hub can observe as `worker.humanAttention` (for example native
confirm/input dialogs) can be viewed and handled by a person through an
attached Controller. Opaque or custom terminal UI drawn inside the PI process
is not guaranteed to be classified or recognized by the hub; the attach client
only displays and forwards terminal bytes and never answers prompts itself.
The hub never auto-answers a human gate.

Only an explicit `dsh-pi hub stop` reclaims idle workers and PTYs (when no
non-terminal DSH interval is active). Detaching every attach client is not a
stop; the worker continues its task and persists its report.

## Diagnostics

When configured, attach writes JSONL diagnostics under
`$DSH_PI_EMPLOYEE_HOME/logs/attach/` using safe fields such as thread id,
client id, role, rows, cols, seq, and stable error codes. It never logs
terminal snapshot/output bytes or the hub token.
