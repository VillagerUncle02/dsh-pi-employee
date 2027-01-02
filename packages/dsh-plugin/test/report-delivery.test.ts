import type { ReportDeliverFrame } from "@dsh-pi-employee/contracts";
import type { SafeLogFields } from "@dsh-pi-employee/diagnostics";
import { afterEach, describe, expect, it } from "vitest";

import {
  DSH_PI_REPORT_SOURCE_KIND,
  buildDshReportMessage,
  createDshReportDelivery,
  type DshInboxSnapshot,
  type DshReportAgent,
  type DshReportDeliveryPorts,
  type DshReportOutboundFrame,
} from "../src/index.js";

const MESSAGE_ID = "delivery-1";
const AGENT_ID = "session-a";

function frame(overrides: Partial<ReportDeliverFrame> = {}): ReportDeliverFrame {
  return {
    type: "report.deliver",
    attemptId: "attempt-1",
    reportId: "report-1",
    deliveryMessageId: MESSAGE_ID,
    dshSessionId: AGENT_ID,
    threadId: "thread-1",
    intervalId: "interval-1",
    status: "completed",
    text: "REPORT_BODY_42",
    truncated: false,
    ...overrides,
  };
}

function pluginMessage(
  id: string,
  kind: string = DSH_PI_REPORT_SOURCE_KIND,
): Record<string, unknown> {
  return { id, role: "user", source: { kind }, content: [{ type: "text", text: "x" }] };
}

interface FakeState {
  rawLog: unknown;
  rawLogImpl?: (id: string) => unknown;
  agents: Map<string, DshReportAgent>;
  inbox: Record<string, DshInboxSnapshot>;
  idle: Record<string, boolean>;
  flushResult: boolean | (() => Promise<boolean> | boolean);
  flushCalls: unknown[];
  followups: Array<{ agent: DshReportAgent; message: unknown }>;
  wakes: string[];
  sent: DshReportOutboundFrame[];
  diagnostics: Array<{ event: string; fields: SafeLogFields }>;
  readSessionCalls: string[];
  listedAgents?: DshReportAgent[];
  inboxReads: string[];
}

function makeHarness(initial: Partial<FakeState> = {}): {
  state: FakeState;
  ports: DshReportDeliveryPorts;
  delivery: ReturnType<typeof createDshReportDelivery>;
  addAgent: (id: string) => DshReportAgent;
} {
  const state: FakeState = {
    rawLog: { events: [] },
    agents: new Map(),
    inbox: {},
    idle: {},
    flushResult: true,
    flushCalls: [],
    followups: [],
    wakes: [],
    sent: [],
    diagnostics: [],
    readSessionCalls: [],
    inboxReads: [],
    ...initial,
  };
  const addAgent = (id: string): DshReportAgent => {
    const agent: DshReportAgent = { id, session: { id } };
    state.agents.set(id, agent);
    state.inbox[id] ??= { nextTurn: [], nextStep: [] };
    state.idle[id] ??= true;
    return agent;
  };
  const ports: DshReportDeliveryPorts = {
    readSession: async (id) => {
      state.readSessionCalls.push(id);
      return state.rawLogImpl ? await state.rawLogImpl(id) : state.rawLog;
    },
    flush: async (session) => {
      state.flushCalls.push(session);
      return typeof state.flushResult === "function"
        ? await state.flushResult()
        : state.flushResult;
    },
    agents: {
      list: () => state.listedAgents ?? [...state.agents.values()],
      get: (id) => state.agents.get(id),
    },
    isAgentIdle: (agent) => state.idle[agent.id] ?? false,
    readInbox: (agent) => {
      state.inboxReads.push(agent.id);
      return state.inbox[agent.id] ?? { nextTurn: [], nextStep: [] };
    },
    followup: (agent, message) => {
      state.followups.push({ agent, message });
    },
    wake: (agent) => {
      state.wakes.push(agent.id);
    },
    send: (outbound) => {
      state.sent.push(outbound);
    },
    diagnostic: (event, fields) => {
      state.diagnostics.push({ event, fields });
    },
  };
  return { state, ports, delivery: createDshReportDelivery(ports), addAgent };
}

async function waitFor(predicate: () => boolean, label = "condition"): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

afterEach(() => {
  // Each test owns its own harness.
});

describe("DSH report delivery adapter factory", () => {
  it("builds the stable report message shape", () => {
    const message = buildDshReportMessage(
      frame({
        status: "failed",
        diagnostic: { code: "PI_RUNTIME_FAILED", summary: "The PI worker failed." },
        truncated: true,
      }),
    );
    expect(message.id).toBe(MESSAGE_ID);
    expect(message.role).toBe("user");
    expect(message.source.kind).toBe("dsh-pi-report");
    const joined = message.content.map((block) => block.text).join("\n");
    expect(joined).toContain("thread_id: thread-1");
    expect(joined).toContain("report_id: report-1");
    expect(joined).toContain("interval_id: interval-1");
    expect(joined).toContain("status: failed");
    expect(joined).toContain("diagnostic_code: PI_RUNTIME_FAILED");
    expect(joined).toContain("diagnostic_summary: The PI worker failed.");
    expect(joined).toContain("truncated: true");
    expect(joined).toContain("REPORT_BODY_42");
  });

  it("readSession throw or uncertain result produces no frames and no side effects", async () => {
    const { state, delivery } = makeHarness({
      rawLogImpl: () => {
        throw new Error("read boom");
      },
    });
    const agent = { id: AGENT_ID, session: {} };
    state.agents.set(AGENT_ID, agent);
    await delivery.deliver(frame());
    state.rawLogImpl = () => ({ bad: true });
    await delivery.deliver(frame({ attemptId: "attempt-2" }));
    expect(state.sent).toEqual([]);
    expect(state.followups).toEqual([]);
    expect(state.wakes).toEqual([]);
    expect(state.flushCalls).toEqual([]);
  });

  it("consumed live requires flush true then acks once", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: { events: [{ type: "user/message", data: pluginMessage(MESSAGE_ID) }] },
    });
    addAgent(AGENT_ID);
    state.flushResult = false;
    await delivery.deliver(frame());
    expect(state.sent).toEqual([]);
    state.flushResult = true;
    await delivery.deliver(frame({ attemptId: "attempt-2" }));
    expect(state.sent).toEqual([
      {
        type: "report.ack",
        attemptId: "attempt-2",
        reportId: "report-1",
        deliveryMessageId: MESSAGE_ID,
      },
    ]);
    expect(state.flushCalls.length).toBe(2);
    expect(state.followups).toEqual([]);
    expect(state.wakes).toEqual([]);
  });

  it("consumed live flush throw or pending does not ack", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: { events: [{ type: "user/message", data: pluginMessage(MESSAGE_ID) }] },
    });
    addAgent(AGENT_ID);
    state.flushResult = () => Promise.reject(new Error("flush failed"));
    await delivery.deliver(frame());
    expect(state.sent).toEqual([]);
    let release!: (value: boolean) => void;
    state.flushResult = () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      });
    const pending = delivery.deliver(frame({ attemptId: "attempt-2" }));
    await waitFor(() => typeof release === "function", "pending flush");
    expect(state.sent).toEqual([]);
    release(true);
    await pending;
    expect(state.sent.length).toBe(1);
  });

  it("consumed cold acks directly without flush wake or followup", async () => {
    const { state, delivery } = makeHarness({
      rawLog: { events: [{ type: "user/message", data: pluginMessage(MESSAGE_ID) }] },
    });
    await delivery.deliver(frame());
    expect(state.sent).toEqual([
      {
        type: "report.ack",
        attemptId: "attempt-1",
        reportId: "report-1",
        deliveryMessageId: MESSAGE_ID,
      },
    ]);
    expect(state.flushCalls).toEqual([]);
    expect(state.wakes).toEqual([]);
    expect(state.followups).toEqual([]);
  });

  it("inserted cold replies notDelivered with the same identifiers", async () => {
    const { state, delivery } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage(MESSAGE_ID)] },
          },
        ],
      },
    });
    await delivery.deliver(frame());
    expect(state.sent).toEqual([
      {
        type: "report.notDelivered",
        attemptId: "attempt-1",
        reportId: "report-1",
        deliveryMessageId: MESSAGE_ID,
        reason: "TARGET_NOT_LIVE",
      },
    ]);
    expect(state.flushCalls).toEqual([]);
    expect(state.followups).toEqual([]);
  });

  it("inserted live idle flushes, wakes once, and acks", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage(MESSAGE_ID)] },
          },
        ],
      },
    });
    addAgent(AGENT_ID);
    state.inbox[AGENT_ID] = { nextTurn: [pluginMessage(MESSAGE_ID)], nextStep: [] };
    await delivery.deliver(frame());
    expect(state.flushCalls.length).toBe(1);
    expect(state.wakes).toEqual([AGENT_ID]);
    expect(state.sent[0]?.type).toBe("report.ack");
    expect(state.followups).toEqual([]);
  });

  it("inserted live busy acks without waking", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage(MESSAGE_ID)] },
          },
        ],
      },
    });
    addAgent(AGENT_ID);
    state.inbox[AGENT_ID] = { nextTurn: [pluginMessage(MESSAGE_ID)], nextStep: [] };
    state.idle[AGENT_ID] = false;
    await delivery.deliver(frame());
    expect(state.wakes).toEqual([]);
    expect(state.sent[0]?.type).toBe("report.ack");
    expect(state.followups).toEqual([]);
  });

  it("inserted live removed pending acks once with the safe diagnostic", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage(MESSAGE_ID)] },
          },
        ],
      },
    });
    addAgent(AGENT_ID);
    state.inbox[AGENT_ID] = { nextTurn: [], nextStep: [] };
    await delivery.deliver(frame());
    expect(state.sent.map((item) => item.type)).toEqual(["report.ack"]);
    expect(state.diagnostics.map((item) => item.event)).toContain(
      "report.pending_removed_after_accept",
    );
    expect(state.followups).toEqual([]);
    expect(state.wakes).toEqual([]);
  });

  it("none cold replies notDelivered", async () => {
    const { state, delivery } = makeHarness({ rawLog: { events: [] } });
    await delivery.deliver(frame());
    expect(state.sent).toEqual([
      {
        type: "report.notDelivered",
        attemptId: "attempt-1",
        reportId: "report-1",
        deliveryMessageId: MESSAGE_ID,
        reason: "TARGET_NOT_LIVE",
      },
    ]);
  });

  it("none live serializes concurrent attempts into one followup and ack", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent(AGENT_ID);
    let release!: (value: boolean) => void;
    let flushCount = 0;
    state.flushResult = () => {
      flushCount += 1;
      if (flushCount > 1) return true;
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    };
    const first = delivery.deliver(frame({ attemptId: "attempt-1" }));
    const second = delivery.deliver(frame({ attemptId: "attempt-2" }));
    await waitFor(() => state.followups.length === 1, "serialized followup");
    expect(state.followups.length).toBe(1);
    expect(state.sent).toEqual([]);
    state.rawLog = {
      events: [{ type: "user/message", data: pluginMessage(MESSAGE_ID) }],
    };
    release(true);
    await first;
    await second;
    expect(state.followups.length).toBe(1);
    expect(state.sent.map((item) => item.type)).toEqual(["report.ack", "report.ack"]);
  });

  it("none live followup failure or flush false does not ack", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent(AGENT_ID);
    state.flushResult = false;
    await delivery.deliver(frame());
    expect(state.sent).toEqual([]);
    expect(state.followups.length).toBe(1);
  });

  it("none live agent disappearing after followup does not ack", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: { events: [] },
      agents: new Map(),
    });
    addAgent(AGENT_ID);
    const originalGet = state.agents.get.bind(state.agents);
    let calls = 0;
    state.agents.get = (id) => {
      calls += 1;
      if (calls > 1) return undefined;
      return originalGet(id);
    };
    await delivery.deliver(frame());
    expect(state.followups.length).toBe(1);
    expect(state.sent).toEqual([]);
  });

  it("syncLiveAgents wakes idle plugin pending once, skips busy, and sends full snapshot", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent("A");
    addAgent("B");
    state.inbox.A = { nextTurn: [pluginMessage("p-1")], nextStep: [] };
    state.idle.A = true;
    state.inbox.B = { nextTurn: [pluginMessage("p-2")], nextStep: [] };
    state.idle.B = false;
    await delivery.syncLiveAgents();
    expect(state.wakes).toEqual(["A"]);
    expect(state.followups).toEqual([]);
    expect(state.sent).toEqual([{ type: "session.available", dshSessionIds: ["A", "B"] }]);
    await delivery.syncLiveAgents();
    expect(state.wakes).toEqual(["A"]);
  });

  it("onAgentCreated checks restore and sends deduplicated full snapshot including new agent", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent("A");
    const fresh = { id: "B", session: {} } as DshReportAgent;
    state.inbox.B = { nextTurn: [pluginMessage("p-3")], nextStep: [] };
    state.idle.B = true;
    await delivery.onAgentCreated(fresh);
    expect(state.wakes).toEqual(["B"]);
    expect(state.sent.at(-1)).toEqual({ type: "session.available", dshSessionIds: ["A", "B"] });
  });

  it("dispose suppresses all future deliveries", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent(AGENT_ID);
    delivery.dispose();
    await delivery.deliver(frame());
    await delivery.syncLiveAgents();
    expect(state.sent).toEqual([]);
    expect(state.followups).toEqual([]);
  });

  it("ignores inserted evidence for other ids and non-consumption events", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage("other")] },
          },
          { type: "agent/inbox/claimed", data: { message: pluginMessage(MESSAGE_ID) } },
          { type: "user/message", data: pluginMessage(MESSAGE_ID, "user") },
        ],
      },
    });
    addAgent(AGENT_ID);
    await delivery.deliver(frame());
    expect(state.followups.length).toBe(1);
    expect(state.sent[0]?.type).toBe("report.ack");
  });

  it("consumed evidence survives compaction: ack-only without followup or wake, live and cold", async () => {
    // 6.4(a) attempt matrix: consumed+compacted. The append-only raw log keeps the
    // consumed plugin user/message across compaction; compaction summary/checkpoint
    // events must not be mistaken for consumed or inserted evidence.
    const compactedRawLog = {
      events: [
        { type: "user/message", data: pluginMessage(MESSAGE_ID) },
        {
          type: "session/compacted",
          data: { compactionId: "compact-1", shadowedSeqs: [1, 2, 3], tokenEstimate: 4096 },
        },
        {
          type: "user/message",
          data: {
            id: "summary-1",
            role: "user",
            source: { kind: "compaction" },
            content: [{ type: "text", text: "COMPACT_SUMMARY_BODY" }],
          },
        },
        {
          type: "agent/inbox/spliced",
          data: { target: "next-turn", start: 0, inserted: [pluginMessage("unrelated")] },
        },
      ],
    };
    // Cold (no live agent): direct ack, no flush/wake/followup.
    const cold = makeHarness({ rawLog: compactedRawLog });
    await cold.delivery.deliver(frame());
    expect(cold.state.sent).toEqual([
      {
        type: "report.ack",
        attemptId: "attempt-1",
        reportId: "report-1",
        deliveryMessageId: MESSAGE_ID,
      },
    ]);
    expect(cold.state.flushCalls).toEqual([]);
    expect(cold.state.wakes).toEqual([]);
    expect(cold.state.followups).toEqual([]);
    // Live: flush true then ack-only; a second attempt only re-acks.
    const live = makeHarness({ rawLog: compactedRawLog });
    live.addAgent(AGENT_ID);
    await live.delivery.deliver(frame());
    await live.delivery.deliver(frame({ attemptId: "attempt-2" }));
    expect(live.state.sent.map((item) => item.type)).toEqual(["report.ack", "report.ack"]);
    expect(live.state.sent[1]).toMatchObject({ attemptId: "attempt-2" });
    expect(live.state.followups).toEqual([]);
    expect(live.state.wakes).toEqual([]);
    expect(live.state.flushCalls.length).toBe(2);
  });

  it("empty agent list sends an empty snapshot and duplicate listed ids are deduplicated", async () => {
    const { state, delivery } = makeHarness({ rawLog: { events: [] } });
    await delivery.syncLiveAgents();
    expect(state.sent).toEqual([{ type: "session.available", dshSessionIds: [] }]);
    const agentA: DshReportAgent = { id: "A", session: { id: "A" } };
    const agentB: DshReportAgent = { id: "B", session: { id: "B" } };
    state.listedAgents = [agentA, agentA, agentB, agentA];
    await delivery.syncLiveAgents();
    expect(state.sent.at(-1)).toEqual({
      type: "session.available",
      dshSessionIds: ["A", "B"],
    });
  });

  it("a delivery for one session performs no followup, flush, wake, or inbox read on another", async () => {
    const { state, delivery, addAgent } = makeHarness({ rawLog: { events: [] } });
    addAgent("A");
    addAgent("B");
    state.inbox.B = { nextTurn: [pluginMessage("p-b")], nextStep: [] };
    await delivery.deliver(frame({ dshSessionId: "A" }));
    expect(state.followups).toHaveLength(1);
    expect(state.followups[0]?.agent.id).toBe("A");
    expect(state.flushCalls).toEqual([state.agents.get("A")?.session]);
    expect(state.wakes).toEqual([]);
    expect(state.inboxReads).toEqual([]);
    expect(state.inbox.B).toEqual({ nextTurn: [pluginMessage("p-b")], nextStep: [] });
    expect(state.sent.map((item) => item.type)).toEqual(["report.ack"]);
  });

  it("repeat inserted attempts wake exactly once and ack each attempt without followup", async () => {
    const { state, delivery, addAgent } = makeHarness({
      rawLog: {
        events: [
          {
            type: "agent/inbox/spliced",
            data: { target: "next-turn", start: 0, inserted: [pluginMessage(MESSAGE_ID)] },
          },
        ],
      },
    });
    addAgent(AGENT_ID);
    state.inbox[AGENT_ID] = { nextTurn: [pluginMessage(MESSAGE_ID)], nextStep: [] };
    await delivery.deliver(frame({ attemptId: "attempt-1" }));
    await delivery.deliver(frame({ attemptId: "attempt-2" }));
    await delivery.deliver(frame({ attemptId: "attempt-3" }));
    expect(state.wakes).toEqual([AGENT_ID]);
    expect(state.followups).toEqual([]);
    expect(state.sent.map((item) => item.type)).toEqual([
      "report.ack",
      "report.ack",
      "report.ack",
    ]);
    expect(state.sent.map((item) => (item as { attemptId: string }).attemptId)).toEqual([
      "attempt-1",
      "attempt-2",
      "attempt-3",
    ]);
  });
});
