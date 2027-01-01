import { describe, expect, it } from "vitest";

import { DSH_PLUGIN_INJECT, DSH_PLUGIN_NAME, apply, inject, name } from "../src/index.js";

describe("dsh-pi-employee plugin entry", () => {
  it("declares the public Cordis plugin metadata and injects required DSH services", () => {
    expect(name).toBe(DSH_PLUGIN_NAME);
    expect(inject).toEqual(DSH_PLUGIN_INJECT);
    expect(inject).toEqual(["tools", "agents", "sessions", "sessionQuery"]);
  });

  it("fails explicitly when required DSH services are missing instead of pretending reports work", async () => {
    await expect(apply(undefined)).rejects.toThrow(/plugin context/);
    await expect(
      apply({
        tools: { register: () => () => undefined },
        agents: { list: () => [], get: () => undefined },
        sessions: { flush: () => Promise.resolve(true) },
      }),
    ).rejects.toThrow(/sessionQuery/);
    await expect(
      apply({
        tools: { register: () => () => undefined },
        agents: { list: () => [], get: () => undefined },
        sessions: {},
        sessionQuery: { readSession: () => Promise.resolve({ events: [] }) },
      }),
    ).rejects.toThrow(/service methods/);
  });
});
