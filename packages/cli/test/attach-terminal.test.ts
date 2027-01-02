import { describe, expect, it } from "vitest";

import { AttachOutputGate, isDetachKeystroke, terminalGeometrySequence } from "../src/attach.js";

describe("attach terminal protocol helpers", () => {
  it("encodes remote rows and cols as an XTWINOPS terminal geometry request", () => {
    expect(terminalGeometrySequence(30, 100)).toBe("\u001b[8;30;100t");
    expect(terminalGeometrySequence(26, 84)).toBe("\u001b[8;26;84t");
  });

  it("recognizes both raw and ConPTY Ctrl+] detach keystrokes", () => {
    expect(isDetachKeystroke(Buffer.from([0x1d]))).toBe(true);
    expect(isDetachKeystroke("\u001b[221;27;29;1;8;1_")).toBe(true);
    expect(isDetachKeystroke("plain input")).toBe(false);
  });
});

describe("attach output geometry gate", () => {
  it("passes terminal bytes straight through when the local grid already matches", () => {
    const gate = new AttachOutputGate(30, 76);
    const writes: string[] = [];
    expect(
      gate.write("snapshot", { rows: 30, cols: 76 }, (bytes) =>
        writes.push(Buffer.from(bytes).toString("utf8")),
      ),
    ).toBe("written");
    expect(
      gate.write("中文输出", { rows: 30, cols: 76 }, (bytes) =>
        writes.push(Buffer.from(bytes).toString("utf8")),
      ),
    ).toBe("written");
    expect(writes).toEqual(["snapshot", "中文输出"]);
    expect(gate.bufferedBytes).toBe(0);
  });

  it("holds resize redraw bytes until local stdout reports the new remote geometry", () => {
    const gate = new AttachOutputGate(30, 76);
    const hidden = { rows: 30, cols: 76 };
    const maximized = { rows: 46, cols: 188 };
    const writes: string[] = [];
    const sink = (bytes: Uint8Array): void => {
      writes.push(Buffer.from(bytes).toString("utf8"));
    };
    gate.setTarget(46, 188);
    expect(gate.write("FIRST_REDRAW", hidden, sink)).toBe("buffered");
    expect(gate.write(Buffer.from("SECOND_LIVE_OUTPUT"), hidden, sink)).toBe("buffered");
    expect(writes).toEqual([]);
    expect(gate.bufferedBytes).toBe(30);
    expect(gate.drain(hidden, sink)).toBe(0);
    expect(gate.drain(maximized, sink)).toBe(30);
    expect(writes).toEqual(["FIRST_REDRAW", "SECOND_LIVE_OUTPUT"]);
    expect(gate.bufferedBytes).toBe(0);
    expect(gate.write("LIVE_AFTER_REVEAL", maximized, sink)).toBe("written");
    expect(writes.at(-1)).toBe("LIVE_AFTER_REVEAL");
  });

  it("counts UTF-8 bytes, keeps an overflow write out of the queue, and never exceeds capacity", () => {
    const gate = new AttachOutputGate(30, 76, 5);
    const local = { rows: 30, cols: 70 };
    const writes: string[] = [];
    const sink = (bytes: Uint8Array): void => {
      writes.push(Buffer.from(bytes).toString("utf8"));
    };
    expect(gate.write("abc", local, sink)).toBe("buffered");
    expect(gate.write("def", local, sink)).toBe("overflow");
    expect(gate.bufferedBytes).toBe(3);
    expect(gate.write("中文", local, sink)).toBe("overflow");
    expect(gate.bufferedBytes).toBe(3);
    expect(gate.drain({ rows: 30, cols: 76 }, sink)).toBe(3);
    expect(writes).toEqual(["abc"]);
    expect(gate.bufferedBytes).toBe(0);
  });

  it("withholds output even at a matching geometry until that local size is stable", () => {
    const gate = new AttachOutputGate(30, 76);
    const transient = { rows: 46, cols: 188 };
    const writes: string[] = [];
    const sink = (bytes: Uint8Array): void => {
      writes.push(Buffer.from(bytes).toString("utf8"));
    };
    gate.setTarget(46, 188);
    expect(gate.write("redraw", transient, sink, false)).toBe("buffered");
    expect(gate.drain(transient, sink, false)).toBe(0);
    expect(writes).toEqual([]);
    expect(gate.bufferedBytes).toBe(6);
    expect(gate.drain(transient, sink, true)).toBe(6);
    expect(writes).toEqual(["redraw"]);
    expect(gate.write("live", transient, sink, true)).toBe("written");
    expect(writes).toEqual(["redraw", "live"]);
  });

  it("discards bytes held for an older geometry when another resize supersedes it", () => {
    const gate = new AttachOutputGate(30, 76);
    const hidden = { rows: 30, cols: 76 };
    const writes: string[] = [];
    const sink = (bytes: Uint8Array): void => {
      writes.push(Buffer.from(bytes).toString("utf8"));
    };
    gate.setTarget(46, 188);
    expect(gate.write("STALE_WIDE_REDRAW", hidden, sink)).toBe("buffered");
    gate.setTarget(54, 72);
    expect(gate.bufferedBytes).toBe(0);
    expect(gate.drain({ rows: 54, cols: 72 }, sink)).toBe(0);
    expect(writes).toEqual([]);
    expect(gate.write("NEW_GRID_OUTPUT", { rows: 54, cols: 72 }, sink)).toBe("written");
    expect(writes).toEqual(["NEW_GRID_OUTPUT"]);
  });

  it("treats output without local geometry information as pass-through", () => {
    const gate = new AttachOutputGate(46, 188);
    const writes: string[] = [];
    expect(
      gate.write("piped", undefined, (bytes) => writes.push(Buffer.from(bytes).toString("utf8"))),
    ).toBe("written");
    expect(writes).toEqual(["piped"]);
  });
});
