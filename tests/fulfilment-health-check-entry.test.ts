import { describe, expect, it, vi } from "vitest";

// BUG-443's guard (scripts/fulfil-reports.ts's
// BUG-107 shape): the health-check entry must run
// ONLY when executed directly — importing the module
// is side-effect-free, so no test claim is ever
// inserted, no capture listener ever opened, and no
// worker pass ever run by an import.

describe("scripts/fulfilment-health-check — the health-check entry (BUG-443)", () => {
  it("importing the module runs nothing: main is exported, unexecuted", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("the entry must not exit on import");
    }) as typeof process.exit);
    try {
      const entry = await import("../scripts/fulfilment-health-check");
      expect(typeof entry.main).toBe("function");
      // Give any stray fire-and-forget run a beat to
      // betray itself before judging the silence.
      await new Promise((resolve) => setTimeout(resolve, 25));
      const printed = [...log.mock.calls, ...error.mock.calls].flat().join(" ");
      expect(printed).not.toContain("fulfilment-health-check:");
      expect(exit).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
      exit.mockRestore();
    }
  });
});
