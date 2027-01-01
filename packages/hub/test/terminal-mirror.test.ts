import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { TerminalMirror } from "../src/index.js";

const loadModule = createRequire(import.meta.url);
const { Terminal } = loadModule("@xterm/headless") as typeof import("@xterm/headless");
type Xterm = InstanceType<typeof Terminal>;

interface CellSnapshot {
  readonly chars: string;
  readonly width: number;
  readonly fg: number;
  readonly fgMode: number;
  readonly bg: number;
  readonly bgMode: number;
  readonly bold: number;
  readonly italic: number;
  readonly underline: number;
  readonly inverse: number;
}

interface ScreenSnapshot {
  readonly cols: number;
  readonly rowsCount: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly bufferType: "normal" | "alternate";
  readonly rows: ReadonlyArray<{
    readonly text: string;
    readonly cells: readonly CellSnapshot[];
  }>;
}

function captureScreen(terminal: Xterm): ScreenSnapshot {
  const buffer = terminal.buffer.active;
  const rows: ScreenSnapshot["rows"][number][] = [];
  for (let y = 0; y < terminal.rows; y += 1) {
    const line = buffer.getLine(y);
    const cells: CellSnapshot[] = [];
    for (let x = 0; x < terminal.cols; x += 1) {
      const cell = line?.getCell(x);
      if (!cell) continue;
      cells.push({
        chars: cell.getChars(),
        width: cell.getWidth(),
        fg: cell.getFgColor(),
        fgMode: cell.getFgColorMode(),
        bg: cell.getBgColor(),
        bgMode: cell.getBgColorMode(),
        bold: cell.isBold(),
        italic: cell.isItalic(),
        underline: cell.isUnderline(),
        inverse: cell.isInverse(),
      });
    }
    rows.push({ text: line?.translateToString(true) ?? "", cells });
  }
  return {
    cols: terminal.cols,
    rowsCount: terminal.rows,
    cursorX: buffer.cursorX,
    cursorY: buffer.cursorY,
    bufferType: buffer.type,
    rows,
  };
}

function writeXterm(terminal: Xterm, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => {
    terminal.write(data, () => resolve());
  });
}

async function replaySnapshot(snapshot: {
  rows: number;
  cols: number;
  snapshot: string;
}): Promise<ScreenSnapshot> {
  const replay = new Terminal({
    cols: snapshot.cols,
    rows: snapshot.rows,
    allowProposedApi: true,
    scrollback: 0,
  });
  try {
    await writeXterm(replay, snapshot.snapshot);
    return captureScreen(replay);
  } finally {
    replay.dispose();
  }
}

function cellText(screen: ScreenSnapshot, row: number, col: number): string {
  return screen.rows[row]?.cells[col]?.chars ?? "";
}

function expectSameVisibleState(actual: ScreenSnapshot, expected: ScreenSnapshot): void {
  expect(actual.cols).toBe(expected.cols);
  expect(actual.rowsCount).toBe(expected.rowsCount);
  expect(actual.cursorX).toBe(expected.cursorX);
  expect(actual.cursorY).toBe(expected.cursorY);
  expect(actual.bufferType).toBe(expected.bufferType);
  expect(actual.rows.map((row) => row.text)).toEqual(expected.rows.map((row) => row.text));
  expect(actual.rows).toEqual(expected.rows);
}

describe("TerminalMirror", () => {
  it("consumes chunks by seq, serializes colored/cleared/positioned screens, and replays exactly", async () => {
    const mirror = new TerminalMirror({ cols: 24, rows: 6 });
    const reference = new Terminal({
      cols: 24,
      rows: 6,
      allowProposedApi: true,
      scrollback: 0,
    });
    try {
      const first = "\x1b[31mred\x1b[0m \x1b[1;44mblue\x1b[0m\r\n";
      const second = "\x1b[2;3Hinserted\x1b[0m\r\n\x1b[4;5H*";
      await Promise.all([
        writeXterm(reference, first),
        mirror.write({ seq: 1, data: Buffer.from(first) }),
      ]);
      await Promise.all([writeXterm(reference, second), mirror.write(2, Buffer.from(second))]);
      const snapshot1 = await mirror.snapshot();
      expect(snapshot1).toMatchObject({ seq: 2, rows: 6, cols: 24 });
      const replay1 = await replaySnapshot(snapshot1);
      const referenceState1 = captureScreen(reference);
      expectSameVisibleState(replay1, referenceState1);
      expect(replay1.rows[0]!.text).toContain("red blue");
      expect(cellText(replay1, 0, 0)).toBe("r");
      expect(replay1.rows[0]!.cells[0]).toMatchObject({ fg: 1, bold: 0 });
      expect(replay1.rows[0]!.cells[4]).toMatchObject({ bg: 4 });
      expect(replay1.rows[0]!.cells[4]!.bold).not.toBe(0);
      expect(replay1.rows[1]!.text).toContain("ins");
      expect(replay1.cursorX).toBe(5);
      expect(replay1.cursorY).toBe(3);

      const duplicate = mirror.write({ seq: 2, data: "SHOULD_NOT_APPEAR" });
      await duplicate;
      const afterDuplicate = await mirror.snapshot();
      expect(afterDuplicate.seq).toBe(2);
      expect(afterDuplicate.snapshot).toBe(snapshot1.snapshot);
      await expect(mirror.write({ seq: 4, data: "GAP" })).rejects.toThrow(/out of order/);

      const clear = "\x1b[2J\x1b[H\x1b[32mfresh\x1b[0m";
      await Promise.all([writeXterm(reference, clear), mirror.write(3, clear)]);
      const snapshot2 = await mirror.snapshot();
      expect(snapshot2.seq).toBe(3);
      expect(snapshot2.snapshot).not.toContain("red");
      expect(snapshot2.snapshot).not.toContain("inserted");
      expectSameVisibleState(await replaySnapshot(snapshot2), captureScreen(reference));

      await expect(mirror.write({ seq: 2, data: "old" })).resolves.toBeUndefined();
      expect((await mirror.snapshot()).seq).toBe(3);
    } finally {
      reference.dispose();
      mirror.close();
    }
  });

  it("serializes alt-screen state and restores it on replay", async () => {
    const mirror = new TerminalMirror(30, 8);
    const reference = new Terminal({
      cols: 30,
      rows: 8,
      allowProposedApi: true,
      scrollback: 0,
    });
    try {
      const enter = "\x1b[?1049h\x1b[2J\x1b[H\x1b[35mALT\x1b[0m \x1b[6;9Hc";
      await Promise.all([writeXterm(reference, enter), mirror.write({ seq: 1, data: enter })]);
      const snapshot = await mirror.snapshot();
      expect(snapshot).toMatchObject({ seq: 1, rows: 8, cols: 30 });
      const replay = await replaySnapshot(snapshot);
      expectSameVisibleState(replay, captureScreen(reference));
      expect(replay.bufferType).toBe("alternate");
      expect(replay.rows[0]!.text).toContain("ALT");
      expect(cellText(replay, 0, 0)).toBe("A");
      expect(replay.rows[0]!.cells[0]).toMatchObject({ fg: 5 });
      expect(replay.cursorX).toBe(9);
      expect(replay.cursorY).toBe(5);
    } finally {
      reference.dispose();
      mirror.close();
    }
  });

  it("resizes, waits for pending writes before snapshotting, and replays the resized screen", async () => {
    const mirror = new TerminalMirror(20, 5);
    const reference = new Terminal({
      cols: 20,
      rows: 5,
      allowProposedApi: true,
      scrollback: 0,
    });
    try {
      const before = "\x1b[33mhello\x1b[0m\r\n";
      await Promise.all([writeXterm(reference, before), mirror.write(1, before)]);
      const resizeSeq = await mirror.resize(32, 9);
      expect(resizeSeq).toBe(1);
      expect(mirror.cols).toBe(32);
      expect(mirror.rows).toBe(9);
      reference.resize(32, 9);
      const after = "\x1b[2;2Hworld \x1b[36mcyan\x1b[0m";
      await Promise.all([writeXterm(reference, after), mirror.write(2, after)]);
      const snapshot = await mirror.snapshot();
      expect(snapshot).toMatchObject({ seq: 2, rows: 9, cols: 32 });
      const replay = await replaySnapshot(snapshot);
      expectSameVisibleState(replay, captureScreen(reference));
      expect(replay.rows[0]!.text).toContain("hello");
      expect(replay.rows[1]!.text).toContain("world cyan");

      // Snapshot is a barrier for queued writes even without awaiting each write.
      const pending = mirror.write(3, "\x1b[3;1Hqueued");
      const barrier = await mirror.snapshot();
      await pending;
      expect(barrier.seq).toBe(3);
      expect(barrier.snapshot).toContain("queued");
      reference.write("\x1b[3;1Hqueued");
      await mirror.flush();
      expectSameVisibleState(
        await replaySnapshot(await mirror.snapshot()),
        captureScreen(reference),
      );
    } finally {
      reference.dispose();
      mirror.close();
    }
  });

  it("preserves split multibyte UTF-8 across chunk boundaries", async () => {
    const mirror = new TerminalMirror({ cols: 20, rows: 3 });
    const bytes = Buffer.from("你好世界", "utf8");
    let seq = 0;
    for (const byte of bytes) {
      seq += 1;
      await mirror.write({ seq, data: Buffer.from([byte]) });
    }
    const snapshot = await mirror.snapshot();
    expect(snapshot.seq).toBe(seq);
    const replay = await replaySnapshot(snapshot);
    expect(replay.rows[0]!.text).toBe("你好世界");
  });

  it("does not carry unbounded scrollback and rejects operations after close", async () => {
    const mirror = new TerminalMirror({ cols: 80, rows: 4 });
    const lines: string[] = [];
    for (let index = 0; index < 300; index += 1) {
      lines.push(`line-${String(index).padStart(4, "0")}`);
    }
    const payload = lines.join("\r\n");
    await mirror.write(1, payload);
    const snapshot = await mirror.snapshot();
    expect(snapshot.rows).toBe(4);
    expect(snapshot.snapshot).not.toContain("line-0000");
    expect(snapshot.snapshot).not.toContain("line-0100");
    expect(snapshot.snapshot).toContain("line-0299");
    expect(snapshot.snapshot.length).toBeLessThan(1000);
    const replay = await replaySnapshot(snapshot);
    expect(replay.rows.map((row) => row.text)).toEqual([
      "line-0296",
      "line-0297",
      "line-0298",
      "line-0299",
    ]);

    mirror.close();
    expect(mirror.isClosed).toBe(true);
    await expect(mirror.write(2, "after close")).rejects.toThrow(/closed/);
    await expect(mirror.snapshot()).rejects.toThrow(/closed/);
    await expect(mirror.resize(20, 2)).rejects.toThrow(/closed/);
    mirror.dispose();
  });
});
