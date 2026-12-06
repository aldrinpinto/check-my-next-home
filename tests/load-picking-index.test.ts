// The picking index's sales pass (plan step M7.15B):
// the streaming loader, its SQL dedupe, the golden
// proof, the DISTINCT-count proof and the tolerance
// refusal — driven over the fake picking database
// (tests/fixtures/picking-index.ts), the charging-zones
// fake-pool pattern: the loader's exported functions
// against a recording, simulating client, no database.
//
// The load-bearing pins:
//   - the loader NEVER writes price_paid (source pin +
//     the fake holds no price_paid writes to make);
//   - streaming shape: the fixture file's 40 real
//     transactions file 34 distinct homes (repeat sales
//     dedupe in SQL, not in memory);
//   - two flats in one building never collapse into one
//     home (the wrong-merge negative), on a generated
//     district-sized slice;
//   - a re-extract whose distinct count moves beyond
//     tolerance is refused and files nothing;
//   - the edition swap is atomic: a failure mid-swap
//     leaves the previous edition serving.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  GOLDEN_PICKING_ROWS,
  loadPickingIndexFromFile,
  loadPickingIndexFromLines,
  parseArgs,
  partsFromRecord,
  stagePickingIndex,
  streamPickingParts,
  verifyGoldenPickingRows,
} from "../loaders/load-picking-index.mjs";
import { ensureExtractTable } from "../loaders/picking-index-filing.mjs";
import { FakePickingDb } from "./fixtures/picking-index";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");
const loaderSource = readFileSync(path.join(repoRoot, "loaders/load-picking-index.mjs"), "utf8");
const fixtureLines = readFileSync(
  path.join(repoRoot, "tests/fixtures/picking-index/pp-complete.csv"),
  "utf8",
)
  .split(/\r?\n/)
  .filter((line) => line.trim() !== "");

function ppdLine(fields: {
  id: string;
  postcode: string;
  paon: string;
  saon?: string;
  street: string;
  town?: string;
}): string {
  const values = [
    fields.id,
    "250000",
    "2024-05-01 00:00",
    fields.postcode,
    "T",
    "N",
    "F",
    fields.paon,
    fields.saon ?? "",
    fields.street,
    "",
    fields.town ?? "TESTTOWN",
    "TEST DISTRICT",
    "TEST COUNTY",
    "A",
    "A",
  ];
  return values.map((v) => `"${v}"`).join(",");
}

describe("load-picking-index — the CLI takes no postcodes, by design", () => {
  it("accepts the nation (no args) or one --file directory", () => {
    expect(parseArgs([])).toEqual({ fileDir: null, restart: false });
    expect(parseArgs(["--file", "tests/fixtures/picking-index"])).toEqual({
      fileDir: "tests/fixtures/picking-index",
      restart: false,
    });
    expect(parseArgs(["--restart"])).toEqual({ fileDir: null, restart: true });
  });

  it("errors on a postcode instead of silently dropping its slot", () => {
    expect(() => parseArgs(["CM3 2JT"])).toThrow(/takes no postcodes/);
    expect(() => parseArgs(["--", "CM3 2JT"])).toThrow(/takes no postcodes/);
    expect(() => parseArgs(["--file"])).toThrow(/--file needs a directory/);
  });
});

describe("load-picking-index — price_paid is never written", () => {
  it("the loader source contains no write to price_paid", () => {
    expect(loaderSource).not.toMatch(/INSERT INTO price_paid/);
    expect(loaderSource).not.toMatch(/UPDATE price_paid/);
    expect(loaderSource).not.toMatch(/DELETE FROM price_paid/);
    expect(loaderSource).not.toMatch(/TRUNCATE price_paid/);
  });

  it("carries the sold-prices loader's record logic as its own copy", () => {
    // load-sold-prices.mjs runs its main on import (no
    // import guard), so the parser is copied, not
    // imported — the comment in the loader says so.
    expect(loaderSource).toContain("runs its main on import");
    expect(loaderSource).not.toContain('from "./load-sold-prices.mjs"');
  });

  it("the copied parser reads the golden fixture to the golden figures", async () => {
    // Behavioural parity with load-sold-prices.mjs's own
    // golden check: 19 Birkdale Rise, £588,995, 15 Jun 2023.
    const { parsePpdLine, toRecord } = await import("../loaders/load-picking-index.mjs");
    const records = fixtureLines
      .map((line) => toRecord(parsePpdLine(line)))
      .filter((r) => r !== null);
    const golden = records.filter(
      (r) => r.postcode === "CM3 2JT" && r.paon === "19" && r.street === "BIRKDALE RISE",
    );
    expect(golden).toHaveLength(1);
    expect(golden[0].price).toBe(588995);
    expect(golden[0].saleDate).toBe("2023-06-15");
  });
});

describe("partsFromRecord", () => {
  it("keeps the parts and files empty strings as null", () => {
    expect(
      partsFromRecord({
        postcode: "CM3 2JT",
        paon: "19",
        saon: "",
        street: "BIRKDALE RISE",
        town: "CHELMSFORD",
      }),
    ).toEqual({
      postcode: "CM3 2JT",
      paon: "19",
      saon: null,
      street: "BIRKDALE RISE",
      town: "CHELMSFORD",
    });
  });

  it("refuses a row that cannot name a home", () => {
    expect(
      partsFromRecord({ postcode: "", paon: "19", saon: "", street: "X", town: "" }),
    ).toBeNull();
    expect(
      partsFromRecord({ postcode: "CM3 2JT", paon: "", saon: "", street: "", town: "" }),
    ).toBeNull();
  });
});

describe("the fixture pass — real rows, SQL dedupe", () => {
  it("streams 40 transactions into 40 staged rows, malformed counted", async () => {
    const batches: unknown[][] = [];
    const stats = await streamPickingParts(fixtureLines, async (batch: unknown[]) => {
      batches.push(batch);
    });
    expect(stats).toEqual({ rowsRead: 40, malformed: 0, unusable: 0 });
    expect(batches.flat()).toHaveLength(40);
  });

  it("files 34 distinct homes over 2 postcodes, golden proof green", async () => {
    const db = new FakePickingDb();
    const logs: string[] = [];
    const { counts } = await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture",
      log: (line: string) => logs.push(line),
    });
    expect(counts).toEqual({ postcodes: 2, homes: 34, streets: 2 });
    expect(logs.join("\n")).toContain("34 distinct homes");
    expect(logs.join("\n")).toContain("2 distinct postcodes");
    expect(logs.join("\n")).toContain("2 distinct streets-with-town");

    const birkdale = db.index.filter((r) => r.postcode === "CM3 2JT");
    expect(birkdale).toHaveLength(27);
    const golden = db.index.find((r) => r.home_key === "19||BIRKDALE RISE");
    expect(golden).toMatchObject({
      postcode: "CM3 2JT",
      paon: "19",
      street: "BIRKDALE RISE",
      town: "CHELMSFORD",
      sources: ["sales"],
      sales_edition: "fixture",
    });
    // The editions row carries the proof counts.
    const edition = db.editions.find((e) => e.source === "sales");
    expect(edition).toMatchObject({
      edition: "fixture",
      postcodes: 2,
      homes: 34,
      streets: 2,
      previous_homes: null,
    });
    // The derived street table (M7.15C, migration 0031)
    // rebuilt with the union: one row per (street,
    // postcode), its town and home count riding with it.
    expect(db.streets).toHaveLength(2);
    expect(db.streets).toContainEqual({
      street_norm: "BIRKDALE RISE",
      street_display: "BIRKDALE RISE",
      town: "CHELMSFORD",
      town_norm: "CHELMSFORD",
      postcode: "CM3 2JT",
      home_count: 27,
    });
    expect(db.streets).toContainEqual({
      street_norm: "EXETER ROAD",
      street_display: "EXETER ROAD",
      town: "LONDON",
      town_norm: "LONDON",
      postcode: "E16 1GN",
      home_count: 7,
    });
    // The derived place table (M7.15D, migration 0032)
    // rebuilt with the same union: one row per (place,
    // district) the index holds homes under the town in.
    expect(db.places).toHaveLength(2);
    expect(db.places).toContainEqual({
      place_norm: "CHELMSFORD",
      place_display: "CHELMSFORD",
      outward: "CM3",
      postcode_count: 1,
    });
    expect(db.places).toContainEqual({
      place_norm: "LONDON",
      place_display: "LONDON",
      outward: "E16",
      postcode_count: 1,
    });
  });

  it("drives the committed fixture directory through the --file path itself", async () => {
    const db = new FakePickingDb();
    const { counts } = await loadPickingIndexFromFile(
      db as never,
      path.join(repoRoot, "tests/fixtures/picking-index"),
      { log: () => {} },
    );
    expect(counts).toEqual({ postcodes: 2, homes: 34, streets: 2 });
  });

  it("files no place pairing on a single record, and none from an unparseable postcode (the CM92 follow-up)", async () => {
    // The M7.15D deploy witness, in its real filed
    // shape (play server, 19 Nov 2026): one deed files
    // SANDRINGHAM HOUSE, SANDRINGHAM AVENUE under the
    // postcode CM92 1LX and the town CHELMSFORD — a
    // postcode the directory places in Harlow. The
    // original derivation filed the pair (CHELMSFORD,
    // CM92) and the dropdown offered CM92 as a
    // Chelmsford district. The corrected derivation
    // (migration 0033) withholds it twice over, and
    // each guard is isolated here:
    //   - the floor: CM92 1LX is grammatically valid,
    //     so only the no-single-record-pairings rule
    //     can withhold the pair (one home);
    //   - the grammar: the CROYDON pair below rests on
    //     TWO homes, so only the grammar can withhold
    //     it — its filed postcodes' first token is the
    //     mis-keyed 'CRO' (for CR0), one of four
    //     ungrammatical outwards the national filing
    //     held ('CRO', 'HRW', 'NNR6' and 'UNKNOWN', the
    //     last a literal postcode one deed carries,
    //     also witnessed below at two homes).
    const lines = [
      ...fixtureLines,
      ppdLine({
        id: "witness-cm92",
        postcode: "CM92 1LX",
        paon: "SANDRINGHAM HOUSE",
        street: "SANDRINGHAM AVENUE",
        town: "CHELMSFORD",
      }),
      ppdLine({
        id: "witness-cro-1",
        postcode: "CRO 1AA",
        paon: "1",
        street: "WITNESS ROAD",
        town: "CROYDON",
      }),
      ppdLine({
        id: "witness-cro-2",
        postcode: "CRO 1AA",
        paon: "2",
        street: "WITNESS ROAD",
        town: "CROYDON",
      }),
      ppdLine({
        id: "witness-unknown-1",
        postcode: "UNKNOWN",
        paon: "1",
        street: "WITNESS STREET",
        town: "WIRRAL",
      }),
      ppdLine({
        id: "witness-unknown-2",
        postcode: "UNKNOWN",
        paon: "2",
        street: "WITNESS STREET",
        town: "WIRRAL",
      }),
    ];
    const db = new FakePickingDb();
    await loadPickingIndexFromLines(db as never, lines, {
      edition: "fixture",
      log: () => {},
    });
    // The records themselves stand — the index keeps
    // every home it filed; only the pairings are
    // withheld.
    expect(db.index.some((r) => r.postcode === "CM92 1LX")).toBe(true);
    expect(db.index.some((r) => r.postcode === "UNKNOWN")).toBe(true);
    // The genuine pairs stand unchanged.
    expect(db.places).toHaveLength(2);
    expect(db.places).toContainEqual({
      place_norm: "CHELMSFORD",
      place_display: "CHELMSFORD",
      outward: "CM3",
      postcode_count: 1,
    });
    // And no phantom pairing is filed: not the
    // single-record CM92, not the ungrammatical CRO,
    // not the literal UNKNOWN.
    expect(db.places.some((p) => p.outward === "CM92")).toBe(false);
    expect(db.places.some((p) => p.outward === "CRO")).toBe(false);
    expect(db.places.some((p) => p.place_norm === "WIRRAL")).toBe(false);
  });

  it("is idempotent: a second identical pass files the same index", async () => {
    const db = new FakePickingDb();
    await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture",
      log: () => {},
    });
    const first = JSON.stringify(db.index);
    const { counts } = await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture-2",
      log: () => {},
    });
    expect(counts).toEqual({ postcodes: 2, homes: 34, streets: 2 });
    expect(JSON.stringify(db.index)).toBe(first.replaceAll("fixture", "fixture-2"));
    const edition = db.editions.find((e) => e.source === "sales");
    expect(edition?.previous_homes).toBe(34);
  });
});

describe("the district-sized slice — flats never merge", () => {
  // 200 houses sold twice each + a 40-flat block in one
  // building + malformed and unusable lines, generated
  // in-test (a committed slice this size would be noise).
  function districtLines(): string[] {
    const lines: string[] = [];
    for (let n = 1; n <= 200; n += 1) {
      for (const id of [`h${n}a`, `h${n}b`]) {
        lines.push(
          ppdLine({
            id,
            postcode: "TS1 1AA",
            paon: String(n),
            street: "DISTRICT ROAD",
          }),
        );
      }
    }
    for (let f = 1; f <= 40; f += 1) {
      lines.push(
        ppdLine({
          id: `f${f}`,
          postcode: "TS1 1AA",
          paon: "DISTRICT HOUSE, 1",
          saon: `FLAT ${f}`,
          street: "DISTRICT ROAD",
        }),
      );
    }
    lines.push("this is not a ppd line");
    lines.push(ppdLine({ id: "nopc", postcode: "", paon: "1", street: "DISTRICT ROAD" }));
    return lines;
  }

  it("files 240 distinct homes; Flat 4 and Flat 5 stay separate homes", async () => {
    const db = new FakePickingDb();
    const stats = await stagePickingIndex(db as never, districtLines());
    expect(stats.rowsRead).toBe(442);
    expect(stats.malformed).toBe(1);
    expect(stats.unusable).toBe(1);
    expect(db.salesStage).toHaveLength(440);

    const { stagedCounts } = await import("../loaders/picking-index-filing.mjs");
    const staged = await stagedCounts(db as never, "sales");
    expect(staged).toEqual({ postcodes: 1, homes: 240 });

    const keys = new Set(db.salesStage.map((r) => r.home_key));
    expect(keys.has("DISTRICT HOUSE 1|FLAT 4|DISTRICT ROAD")).toBe(true);
    expect(keys.has("DISTRICT HOUSE 1|FLAT 5|DISTRICT ROAD")).toBe(true);
  });
});

describe("the tolerance refusal and the atomic swap", () => {
  it("refuses a re-extract that shrinks the nation beyond tolerance", async () => {
    const db = new FakePickingDb();
    await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture",
      log: () => {},
    });
    const before = JSON.stringify(db.index);
    const tiny = [
      ppdLine({ id: "x1", postcode: "TS1 1AA", paon: "1", street: "ONLY ROAD" }),
      ppdLine({ id: "x2", postcode: "TS1 1AA", paon: "2", street: "ONLY ROAD" }),
    ];
    // BUG-248: the refusal is a failed run — one line, at the
    // tolerance proof, with no re-run to offer. (BUG-368:
    // the run's one staged chunk earns its checkpoint line
    // first, so the refusal is the second line.)
    const lines: string[] = [];
    await expect(
      loadPickingIndexFromLines(db as never, tiny, {
        edition: "truncated",
        log: (line: string) => lines.push(line),
      }),
    ).rejects.toThrow(/refused/);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/checkpoint 2 transactions · staged 2 · resume from 2$/);
    expect(lines[1]).toMatch(
      /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d\d\dZ load-picking-index failed · tolerance proof · filed 0 of 34 · picking index: the sales re-extract was refused — its distinct home count \(2\) moves beyond the 2% tolerance against the filed edition \(34\); the filed edition keeps serving · resume from no re-run — the re-extract is outside tolerance; check the source file$/,
    );
    expect(lines.every((l) => !l.startsWith("load-"))).toBe(true);
    // Nothing swapped; the refusal is on the record.
    expect(JSON.stringify(db.index)).toBe(before);
    const edition = db.editions.find((e) => e.source === "sales");
    expect(edition?.homes).toBe(34);
    expect(edition?.last_rejected_homes).toBe(2);
  });

  it("a failure mid-swap rolls the whole filing back", async () => {
    const db = new FakePickingDb();
    await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture",
      log: () => {},
    });
    const beforeIndex = JSON.stringify(db.index);
    const beforeEditions = JSON.stringify(db.editions);
    db.failOn = "INSERT INTO picking_index_build (postcode";
    await expect(
      loadPickingIndexFromLines(db as never, fixtureLines, {
        edition: "fixture-2",
        log: () => {},
      }),
    ).rejects.toThrow(/injected failure/);
    db.failOn = null;
    expect(JSON.stringify(db.index)).toBe(beforeIndex);
    expect(JSON.stringify(db.editions)).toBe(beforeEditions);
  });
});

describe("resume (BUG-368)", () => {
  // 2,500 distinct homes on one street, after the
  // fixture's 40 lines: three 1,000-row stage batches
  // (1,000 + 1,000 + 540), so a kill can land between
  // checkpoints. The fixture lines ride first, so the
  // run's golden proof still holds.
  function resumeLines(): string[] {
    const lines = [...fixtureLines];
    for (let n = 1; n <= 2500; n += 1) {
      lines.push(
        ppdLine({ id: `r${n}`, postcode: "TS1 1AA", paon: String(n), street: "RESUME ROAD" }),
      );
    }
    return lines;
  }
  const EXPECTED = { postcodes: 3, homes: 2534, streets: 3 };
  const distinctHomes = (db: FakePickingDb) =>
    new Set(db.index.map((r) => `${r.postcode}\u0001${r.home_key}`)).size;

  it("kill mid-read resumes and files every home exactly once", { timeout: 30_000 }, async () => {
    const db = new FakePickingDb();
    const killLines: string[] = [];
    db.setFailAfterStageInserts(2);
    await expect(
      loadPickingIndexFromLines(db as never, resumeLines(), {
        edition: "fixture",
        log: (line: string) => killLines.push(line),
      }),
    ).rejects.toThrow(/simulated kill/);
    // Two 1,000-row chunks staged, the checkpoint at
    // 2,000 lines read; the third chunk never landed.
    expect(db.salesStage).toHaveLength(2000);
    expect(db.checkpoints.get("load-picking-index")?.next_start_index).toBe(2000);
    expect(db.checkpoints.get("load-picking-index")?.filed_count).toBe(2000);
    // The staged seqs are dense from 0 — the prefix
    // proof's ground.
    const seqs = db.salesStage.map((r) => r.seq ?? -1).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 2000 }, (_, i) => i));
    expect(
      killLines.some((l) =>
        /checkpoint 2,000 transactions · staged 2,000 · resume from 2,000$/.test(l),
      ),
    ).toBe(true);
    // And the failure line names the resume point.
    expect(killLines.some((l) => /resume from checkpoint 2,000 \(edition fixture\)/.test(l))).toBe(
      true,
    );

    db.setFailAfterStageInserts(null);
    const lines: string[] = [];
    const { counts, stats } = await loadPickingIndexFromLines(db as never, resumeLines(), {
      edition: "fixture",
      log: (line: string) => lines.push(line),
    });
    expect(counts).toEqual(EXPECTED);
    expect(stats.rowsRead).toBe(2540);
    expect(
      lines.some((l) =>
        /resuming from checkpoint · 2,000 rows staged · edition fixture · resume from 2,000/.test(
          l,
        ),
      ),
    ).toBe(true);
    expect(db.index).toHaveLength(2534);
    expect(distinctHomes(db)).toBe(2534);
    expect(db.index.some((r) => r.home_key === "19||BIRKDALE RISE")).toBe(true);
    expect(db.index.some((r) => r.home_key === "6||EXETER ROAD")).toBe(true);
    // The swap cleared staging and the checkpoint together.
    expect(db.salesStage).toHaveLength(0);
    expect(db.checkpoints.get("load-picking-index")).toBeUndefined();
  });

  it(
    "a kill between the insert and its checkpoint trims the staged tail on resume",
    { timeout: 30_000 },
    async () => {
      const db = new FakePickingDb();
      db.setFailAfterCheckpoints(1);
      await expect(
        loadPickingIndexFromLines(db as never, resumeLines(), {
          edition: "fixture",
          log: () => {},
        }),
      ).rejects.toThrow(/simulated kill/);
      // Chunk 1 staged + checkpointed; chunk 2 staged, its
      // checkpoint never landed.
      expect(db.salesStage).toHaveLength(2000);
      expect(db.checkpoints.get("load-picking-index")?.filed_count).toBe(1000);
      expect(db.checkpoints.get("load-picking-index")?.next_start_index).toBe(1000);

      db.setFailAfterCheckpoints(null);
      const lines: string[] = [];
      const { counts } = await loadPickingIndexFromLines(db as never, resumeLines(), {
        edition: "fixture",
        log: (line: string) => lines.push(line),
      });
      expect(counts).toEqual(EXPECTED);
      expect(
        lines.some((l) =>
          /trimmed 1,000 staged rows past the checkpoint · resume re-stages them/.test(l),
        ),
      ).toBe(true);
      expect(
        lines.some((l) =>
          /resuming from checkpoint · 1,000 rows staged · edition fixture · resume from 1,000/.test(
            l,
          ),
        ),
      ).toBe(true);
      expect(db.index).toHaveLength(2534);
      expect(distinctHomes(db)).toBe(2534);
      expect(db.salesStage).toHaveLength(0);
      expect(db.checkpoints.get("load-picking-index")).toBeUndefined();
    },
  );

  it(
    "an edition change discards the staged rows and starts from zero",
    { timeout: 30_000 },
    async () => {
      const db = new FakePickingDb();
      db.setFailAfterStageInserts(2);
      await expect(
        loadPickingIndexFromLines(db as never, resumeLines(), {
          edition: "fixture",
          log: () => {},
        }),
      ).rejects.toThrow(/simulated kill/);
      expect(db.salesStage).toHaveLength(2000);

      db.setFailAfterStageInserts(null);
      const lines: string[] = [];
      const { counts } = await loadPickingIndexFromLines(db as never, resumeLines(), {
        edition: "fixture-2",
        log: (line: string) => lines.push(line),
      });
      expect(counts).toEqual(EXPECTED);
      expect(
        lines.some((l) =>
          /discarding stale checkpoint · edition changed \(fixture → fixture-2\) · starting from 0/.test(
            l,
          ),
        ),
      ).toBe(true);
      expect(lines.some((l) => /resuming from checkpoint/.test(l))).toBe(false);
      expect(db.index).toHaveLength(2534);
      expect(distinctHomes(db)).toBe(2534);
      expect(db.editions.find((e) => e.source === "sales")?.edition).toBe("fixture-2");
    },
  );

  it("--restart discards the checkpoint and starts from zero", { timeout: 30_000 }, async () => {
    const db = new FakePickingDb();
    db.setFailAfterStageInserts(2);
    await expect(
      loadPickingIndexFromLines(db as never, resumeLines(), {
        edition: "fixture",
        log: () => {},
      }),
    ).rejects.toThrow(/simulated kill/);
    expect(db.salesStage).toHaveLength(2000);

    db.setFailAfterStageInserts(null);
    const lines: string[] = [];
    const { counts } = await loadPickingIndexFromLines(db as never, resumeLines(), {
      edition: "fixture",
      log: (line: string) => lines.push(line),
      restart: true,
    });
    expect(counts).toEqual(EXPECTED);
    expect(
      lines.some((l) =>
        /restart requested — discarding checkpoint and staging · starting from 0/.test(l),
      ),
    ).toBe(true);
    expect(lines.some((l) => /resuming from checkpoint/.test(l))).toBe(false);
    expect(db.index).toHaveLength(2534);
    expect(distinctHomes(db)).toBe(2534);
    expect(db.salesStage).toHaveLength(0);
    expect(db.checkpoints.get("load-picking-index")).toBeUndefined();
  });
});

describe("verifyGoldenPickingRows", () => {
  it("names the missing golden home", () => {
    expect(() => verifyGoldenPickingRows({})).toThrow(/19 BIRKDALE RISE/);
    const rows = {
      "CM3 2JT": [
        {
          home_key: GOLDEN_PICKING_ROWS[0].homeKey,
          paon: "19",
          saon: null,
          street: "BIRKDALE RISE",
          town: "CHELMSFORD",
        },
      ],
      "E16 1GN": [
        {
          home_key: GOLDEN_PICKING_ROWS[1].homeKey,
          paon: "6",
          saon: null,
          street: "EXETER ROAD",
          town: "LONDON",
        },
      ],
    };
    expect(() => verifyGoldenPickingRows(rows)).not.toThrow();
  });
});

describe("beginPickingStaging ensures the extract tables (BUG-418)", () => {
  // The 5 Dec refresh staged 31.7M rows and then died at the
  // swap because picking_sales_extract was gone — migration
  // 0030 is its only creator and nothing in the loader
  // recreated it. The prepare path must ensure the extract
  // table, so a future drop fails fast here instead of after
  // ~48 minutes at the swap.
  const migration = readFileSync(
    path.join(repoRoot, "db/migrations/0030_picking_index.sql"),
    "utf8",
  );
  const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
  function migrationDdl(table: string): string {
    const match = new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?\\);`).exec(migration);
    if (!match) throw new Error(`migration 0030 has no CREATE for ${table}`);
    return match[0];
  }
  function recordingClient(existing: Set<string>) {
    const statements: { sql: string; params: unknown[] }[] = [];
    return {
      statements,
      query: async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        if (sql === "SELECT to_regclass($1) AS oid") {
          const name = String(params[0]).replace("public.", "");
          return { rows: existing.has(name) ? [{ oid: 12345 }] : [{ oid: null }] };
        }
        return { rows: [] };
      },
    };
  }

  it("recreates a missing extract table from the migration 0030 DDL, verbatim", async () => {
    for (const [source, table] of [
      ["sales", "picking_sales_extract"],
      ["epc", "picking_epc_extract"],
    ] as const) {
      const client = recordingClient(new Set());
      expect(await ensureExtractTable(client as never, source)).toEqual({ created: true });
      const creates = client.statements.filter((s) => s.sql.startsWith("CREATE TABLE"));
      expect(creates).toHaveLength(1);
      // Verbatim except the deliberate differences: the issued
      // CREATE carries IF NOT EXISTS (idempotency — the
      // migration runs once) and no trailing semicolon.
      expect(norm(creates[0].sql).replace("CREATE TABLE IF NOT EXISTS", "CREATE TABLE")).toBe(
        norm(migrationDdl(table)).replace(/;$/, ""),
      );
    }
  });

  it("leaves an existing extract table untouched", async () => {
    const client = recordingClient(new Set(["picking_sales_extract", "picking_epc_extract"]));
    expect(await ensureExtractTable(client as never, "sales")).toEqual({ created: false });
    expect(await ensureExtractTable(client as never, "epc")).toEqual({ created: false });
    expect(client.statements.filter((s) => s.sql.startsWith("CREATE TABLE"))).toHaveLength(0);
    expect(client.statements.filter((s) => s.sql === "SELECT to_regclass($1) AS oid")).toHaveLength(
      2,
    );
  });

  it("a fixture pass checks the extract table exists at prepare", async () => {
    const db = new FakePickingDb();
    await loadPickingIndexFromLines(db as never, fixtureLines, {
      edition: "fixture",
      log: () => {},
    });
    expect(
      db.calls.some(
        (c) =>
          c.sql === "SELECT to_regclass($1) AS oid" &&
          c.params[0] === "public.picking_sales_extract",
      ),
    ).toBe(true);
  });
});
