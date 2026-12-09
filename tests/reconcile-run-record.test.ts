import { describe, expect, it } from "vitest";
import { reconcilePlan } from "../loaders/reconcile-run-record.mjs";

// The run-record reconciliation (Dec 2026 refresh audit, item 1):
// the pure plan over the recorded last successes and the
// live-table evidence, judged on two run dates. The live
// evidence gathered 9 Dec 2026 is the fixture shape here —
// the script itself reads today's truth from the database.

const RUN_5_JAN = new Date("2027-01-05T03:00:00Z");
const RUN_5_FEB = new Date("2027-02-05T03:00:00Z");

describe("reconcilePlan", () => {
  it("a quarterly loader filed 8 Dec moves, and stops being due on 5 Feb", () => {
    const recorded = { "load-planning-areas": "2026-11-17T13:56:00.000Z" };
    const evidence = { "load-planning-areas": "2026-12-08T18:22:00.000Z" };
    const [row] = reconcilePlan(recorded, evidence, [RUN_5_JAN, RUN_5_FEB]).filter(
      (r) => r.item === "load-planning-areas",
    );
    expect(row.change).toBe("moves");
    expect(row.recorded).toBe("2026-11-17T13:56:00.000Z");
    expect(row.actual).toBe("2026-12-08T18:22:00.000Z");
    // 5 Jan: due under both (17 Nov is 49 days, 8 Dec is 28 days — both past 25, but the
    // quarterly threshold is 70, so neither is due on 5 Jan; the move bites on 5 Feb).
    expect(row.verdicts[0]).toEqual({ dueRecorded: false, dueReconciled: false });
    // 5 Feb: 17 Nov is 80 days (due), 8 Dec is 59 days (not due).
    expect(row.verdicts[1]).toEqual({ dueRecorded: true, dueReconciled: false });
  });

  it("the 5 Jan run is unchanged by reconciliation for every monthly loader", () => {
    const recorded = { "load-crime": "2026-11-17T13:56:00.000Z" };
    const evidence = {};
    const [row] = reconcilePlan(recorded, evidence, [RUN_5_JAN, RUN_5_FEB]).filter(
      (r) => r.item === "load-crime",
    );
    expect(row.change).toBe("no-evidence");
    expect(row.actual).toBe("2026-11-17T13:56:00.000Z");
    expect(row.verdicts[0]).toEqual({ dueRecorded: true, dueReconciled: true });
  });

  it("a flood layer filed 27 Nov is due on 5 Feb under the record and not due reconciled", () => {
    const recorded = { "load-flood-zones": "2026-11-17T13:56:00.000Z" };
    const evidence = { "load-flood-zones": "2026-11-27T16:02:00.000Z" };
    const [row] = reconcilePlan(recorded, evidence, [RUN_5_JAN, RUN_5_FEB]).filter(
      (r) => r.item === "load-flood-zones",
    );
    expect(row.change).toBe("moves");
    // 27 Nov to 5 Feb 03:00 is 69.5 days — under the 70-day threshold, not due.
    expect(row.verdicts[1]).toEqual({ dueRecorded: true, dueReconciled: false });
  });

  it("evidence older than the record never moves it backwards", () => {
    const recorded = { "load-schools": "2026-11-20T19:09:00.000Z" };
    const evidence = { "load-schools": "2026-11-17T13:56:00.000Z" };
    const [row] = reconcilePlan(recorded, evidence, [RUN_5_JAN, RUN_5_FEB]).filter(
      (r) => r.item === "load-schools",
    );
    expect(row.change).toBe("evidence-older");
    expect(row.actual).toBe("2026-11-20T19:09:00.000Z");
  });

  it("gated and operator loaders carry no due-ness verdicts", () => {
    const rows = reconcilePlan({}, {}, [RUN_5_JAN, RUN_5_FEB]);
    for (const item of [
      "load-priority-habitats",
      "load-flood-defences",
      "load-streets",
      "load-noise",
    ]) {
      const row = rows.find((r) => r.item === item);
      if (!row) throw new Error(`no reconcile row for ${item}`);
      expect(row.verdicts).toEqual([
        { dueRecorded: null, dueReconciled: null },
        { dueRecorded: null, dueReconciled: null },
      ]);
    }
  });

  it("covers every registered loader, no more, no fewer", () => {
    const rows = reconcilePlan({}, {}, [RUN_5_JAN, RUN_5_FEB]);
    expect(rows.length).toBe(45);
  });
});
