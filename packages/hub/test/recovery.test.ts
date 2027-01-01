import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { REPORT_DIAGNOSTICS, reportDiagnostic, type Clock } from "@dsh-pi-employee/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { HubRepository, openHubDatabase } from "../src/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface Fixture {
  readonly db: ReturnType<typeof openHubDatabase>;
  readonly repo: HubRepository;
  readonly dbPath: string;
  readonly now: () => number;
  readonly setNow: (value: number) => void;
  close(): void;
}

function setup(): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-pi-recovery-"));
  tempDirs.push(dir);
  const dbPath = path.join(dir, "hub.sqlite3");
  const db = openHubDatabase(dbPath, { nowMs: 1 });
  let current = 5000;
  const clock: Clock = { now: () => current };
  let counter = 0;
  const repo = new HubRepository(db, {
    clock,
    newId: () => `recovery-id-${++counter}`,
  });
  return {
    db,
    repo,
    dbPath,
    now: () => current,
    setNow: (value: number) => {
      current = value;
    },
    close: () => db.close(),
  };
}

function accept(repo: HubRepository, suffix: string) {
  const result = repo.acceptDelegation({
    messageId: `message-${suffix}`,
    correlationId: `corr-${suffix}`,
    dshSessionId: `dsh-${suffix}`,
    workdir: "C:\\work\\project",
    content: `task ${suffix}`,
  });
  if (!result.ok) throw new Error(`accept failed: ${result.code}`);
  return result.value;
}

function toRunning(repo: HubRepository, accepted: ReturnType<typeof accept>, worker = "worker-1") {
  expect(repo.markTaskOffered(accepted.intervalId, accepted.messageId, worker).outcome).toBe(
    "applied",
  );
  expect(repo.recordTaskAccepted(accepted.intervalId, accepted.messageId, worker).outcome).toBe(
    "applied",
  );
}

function count(db: ReturnType<typeof openHubDatabase>, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number };
  return row.count;
}

function snapshot(db: ReturnType<typeof openHubDatabase>): string {
  const tables = ["threads", "messages", "interval_runs", "reports"] as const;
  const result: Record<string, unknown> = {};
  for (const table of tables) {
    result[table] = db.prepare(`SELECT * FROM ${table} ORDER BY rowid ASC`).all();
  }
  return JSON.stringify(result);
}

describe("startup interrupted recovery transaction", () => {
  it("recovers queued/running/waiting_human exactly once, preserves terminal and inconsistent rows, and keeps reports pending", () => {
    const fixture = setup();
    const { db, repo } = fixture;

    const queued = accept(repo, "queued");
    const running = accept(repo, "running");
    toRunning(repo, running);
    const waiting = accept(repo, "waiting");
    toRunning(repo, waiting);
    expect(
      repo.recordHumanAttention({
        workerInstanceId: "worker-1",
        threadId: waiting.threadId,
        intervalId: waiting.intervalId,
        state: "waiting",
        kind: "confirm",
      }).outcome,
    ).toBe("applied");

    const completed = accept(repo, "completed");
    toRunning(repo, completed);
    const completedOutcome = repo.recordOutcome({
      intervalId: completed.intervalId,
      messageId: completed.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-completed",
      status: "completed",
      capturedText: "final text",
      captureTruncated: false,
    });
    if (!completedOutcome.ok) throw new Error("completed outcome failed");

    const failed = accept(repo, "failed");
    toRunning(repo, failed);
    const failedOutcome = repo.recordOutcome({
      intervalId: failed.intervalId,
      messageId: failed.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-failed",
      status: "failed",
      capturedText: "",
      captureTruncated: false,
      diagnostic: reportDiagnostic("PI_RUNTIME_FAILED"),
    });
    if (!failedOutcome.ok) throw new Error("failed outcome failed");

    const aborted = accept(repo, "aborted");
    toRunning(repo, aborted);
    const abortedOutcome = repo.recordOutcome({
      intervalId: aborted.intervalId,
      messageId: aborted.messageId,
      workerInstanceId: "worker-1",
      correlationId: "corr-aborted",
      status: "aborted",
      capturedText: "partial abort",
      captureTruncated: false,
      diagnostic: reportDiagnostic("PI_ABORTED"),
    });
    if (!abortedOutcome.ok) throw new Error("aborted outcome failed");

    // Inconsistent boundary 1: terminal interval with no report must be left unchanged.
    const missingReport = accept(repo, "missing-report");
    db.prepare(
      "UPDATE interval_runs SET state = 'failed', terminal_at = ?, worker_instance_id = 'worker-1' WHERE interval_id = ?",
    ).run(fixture.now(), missingReport.intervalId);
    db.prepare(
      "UPDATE messages SET dispatch_state = 'closed', updated_at = ? WHERE message_id = ?",
    ).run(fixture.now(), missingReport.messageId);
    const missingIntervalBefore = repo.getInterval(missingReport.intervalId);
    const missingMessageBefore = repo.getMessage(missingReport.messageId);

    // Inconsistent boundary 2: nonterminal interval that already has a report must not be rewritten or duplicated.
    const nonterminalWithReport = accept(repo, "nonterminal-report");
    db.prepare(
      `INSERT INTO reports (report_id, interval_id, thread_id, source_message_id, delivery_message_id, correlation_id, status, body, truncated, diagnostic_code, diagnostic_summary, created_at, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, 'completed', 'existing report', 0, NULL, NULL, ?, NULL)`,
    ).run(
      "existing-report-id",
      nonterminalWithReport.intervalId,
      nonterminalWithReport.threadId,
      nonterminalWithReport.messageId,
      "existing-delivery-id",
      "corr-nonterminal-report",
      fixture.now(),
    );
    const nonterminalIntervalBefore = repo.getInterval(nonterminalWithReport.intervalId);
    const nonterminalMessageBefore = repo.getMessage(nonterminalWithReport.messageId);
    const nonterminalReportBefore = repo.getReport("existing-report-id");

    const threadsBefore = count(db, "threads");
    const messagesBefore = count(db, "messages");
    const intervalsBefore = count(db, "interval_runs");
    const reportsBefore = count(db, "reports");

    fixture.setNow(9000);
    const recovery = repo.recoverInterrupted();
    expect(recovery.reports).toHaveLength(3);
    expect(recovery.reports.map((report) => report.interval_id).sort()).toEqual(
      [queued.intervalId, running.intervalId, waiting.intervalId].sort(),
    );

    const cases = [queued, running, waiting];
    for (const item of cases) {
      const interval = repo.getInterval(item.intervalId)!;
      expect(interval.state).toBe("interrupted");
      expect(interval.terminal_at).toBe(9000);
      expect(interval.attention_kind).toBeNull();
      const message = repo.getMessage(item.messageId)!;
      expect(message.dispatch_state).toBe("closed");
      expect(message.updated_at).toBe(9000);
      const report = repo.getReportByInterval(item.intervalId);
      expect(report).toBeDefined();
      expect(report).toMatchObject({
        interval_id: item.intervalId,
        thread_id: item.threadId,
        source_message_id: item.messageId,
        correlation_id: `corr-${item.messageId.replace("message-", "")}`,
        status: "interrupted",
        body: "",
        truncated: 0,
        diagnostic_code: "HUB_INTERRUPTED",
        diagnostic_summary: REPORT_DIAGNOSTICS.HUB_INTERRUPTED.summary,
        created_at: 9000,
        delivered_at: null,
      });
      expect(report!.delivery_message_id.length).toBeGreaterThan(0);
    }

    // Terminal intervals and their reports are unchanged.
    expect(repo.getInterval(completed.intervalId)!.state).toBe("completed");
    expect(repo.getInterval(failed.intervalId)!.state).toBe("failed");
    expect(repo.getInterval(aborted.intervalId)!.state).toBe("aborted");
    expect(repo.getReportByInterval(completed.intervalId)).toEqual(completedOutcome.value);
    expect(repo.getReportByInterval(failed.intervalId)).toEqual(failedOutcome.value);
    expect(repo.getReportByInterval(aborted.intervalId)).toEqual(abortedOutcome.value);

    // Inconsistent boundaries remain untouched and do not get duplicate reports.
    expect(repo.getInterval(missingReport.intervalId)).toEqual(missingIntervalBefore);
    expect(repo.getMessage(missingReport.messageId)).toEqual(missingMessageBefore);
    expect(repo.getReportByInterval(missingReport.intervalId)).toBeUndefined();
    expect(repo.getInterval(nonterminalWithReport.intervalId)).toEqual(nonterminalIntervalBefore);
    expect(repo.getMessage(nonterminalWithReport.messageId)).toEqual(nonterminalMessageBefore);
    expect(repo.getReport("existing-report-id")).toEqual(nonterminalReportBefore);

    expect(count(db, "threads")).toBe(threadsBefore);
    expect(count(db, "messages")).toBe(messagesBefore);
    expect(count(db, "interval_runs")).toBe(intervalsBefore);
    expect(count(db, "reports")).toBe(reportsBefore + 3);

    // DSH is unreachable in this fixture: every report remains pending, including the recovered ones.
    const pending = repo.listPendingReports();
    expect(pending).toHaveLength(reportsBefore + 3);
    expect(pending.filter((report) => report.diagnostic_code === "HUB_INTERRUPTED")).toHaveLength(
      3,
    );
    expect(pending.every((report) => report.delivered_at === null)).toBe(true);

    // Repeated recovery is idempotent and creates no new state.
    const snapshotAfterFirst = snapshot(db);
    const second = repo.recoverInterrupted();
    expect(second.reports).toEqual([]);
    expect(snapshot(db)).toBe(snapshotAfterFirst);

    fixture.close();

    // Reopening the real SQLite file and repeating recovery is still idempotent.
    const reopened = openHubDatabase(fixture.dbPath, { nowMs: 1 });
    const reopenedRepo = new HubRepository(reopened, {
      clock: { now: () => 12000 },
      newId: () => "reopened-id",
    });
    try {
      expect(reopenedRepo.recoverInterrupted().reports).toEqual([]);
      expect(count(reopened, "reports")).toBe(reportsBefore + 3);
      expect(snapshot(reopened)).toBe(snapshotAfterFirst);
    } finally {
      reopened.close();
    }
  });
});
