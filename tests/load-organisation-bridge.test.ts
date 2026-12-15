import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { beginFiling, bridgeEdition, processBridge } from "../loaders/load-organisation-bridge.mjs";
import { createProgressLogger } from "../loaders/progress.mjs";

// Guards the organisation-bridge loader (plan step M12.10(b),
// BUG-506): the platform's local-authority register files as
// the bridge between the directory's council NAME and the
// organisation entity the brownfield and Article 4 supplier
// gates are keyed by. The join is on the ONS local-authority
// district code, never on the platform's own name ("London
// Borough of Hackney" is not the directory's "Hackney").
// Ended authorities are excluded; a current authority with
// no district name in the ONSPD lookup is a contract
// failure, never a silently missing bridge row. The fixture
// (a cut of the live local-authority file, captured 15 Dec
// 2026, plus the ONSPD LAD names for its districts)
// reproduces the locked goldens below. The filing proof runs
// in CI against a real PostGIS.

const loader = readFileSync(join(process.cwd(), "loaders/load-organisation-bridge.mjs"), "utf8");
const fixtureDir = join(process.cwd(), "tests/fixtures/organisation-bridge");

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const push = () => {
    row.push(field);
    field = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") push();
    else if (ch === "\n") {
      push();
      rows.push(row);
      row = [];
    } else if (ch !== "\r") field += ch;
  }
  if (field !== "" || row.length > 0) {
    push();
    rows.push(row);
  }
  const header = rows[0].map((h) => h.replace(/^﻿/, "").trim());
  return rows
    .slice(1)
    .filter((r) => r.length > 1)
    .map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

function loadFixture() {
  const rows = parseCsv(readFileSync(join(fixtureDir, "local-authority.csv"), "utf8"));
  const ladRows = parseCsv(readFileSync(join(fixtureDir, "lad-names.csv"), "utf8"));
  const ladNameByCode = new Map(ladRows.map((r) => [r.code, r.name]));
  return { rows, ladNameByCode };
}

describe("organisation bridge loader sources", () => {
  it("files the platform's local-authority register from the files host, OGL v3.0", () => {
    expect(loader).toContain("https://files.planning.data.gov.uk/dataset/local-authority.csv");
    expect(loader).toContain("Open Government Licence v3.0");
  });

  it("joins on the district code, never on the platform's own name", () => {
    expect(loader).toContain("local-authority-district");
    // The platform name is filed for audit only — the join
    // key is the code, and the directory name comes from
    // the ONSPD lookup, never from the platform's name.
    expect(loader).not.toMatch(/ladNameByCode\.get\(row\["name"\]\)/);
  });

  it("stamps the retrieval date as the source date (no edition exists)", () => {
    expect(loader).toContain("sourceDate = new Date().toISOString().slice(0, 10)");
    expect(bridgeEdition("2026-12-15", "abc")).toMatch(/^2026-12-15:[0-9a-f]{16}$/);
  });
});

describe("bridge fixture goldens (15 Dec 2026 capture)", () => {
  it("the cut holds 12 rows: 11 current, 1 ended", () => {
    const { rows } = loadFixture();
    expect(rows.length).toBe(12);
    expect(rows.filter((r) => r["end-date"] !== "").length).toBe(1);
    expect(rows.filter((r) => r["end-date"] === "").length).toBe(11);
  });

  it("files 10 bridge rows from the cut; the ended Allerdale row and the county-council Essex row file nothing", () => {
    const { rows, ladNameByCode } = loadFixture();
    const processed = processBridge(rows, ladNameByCode);
    expect(processed.total).toBe(12);
    expect(processed.ended).toBe(1);
    expect(processed.notDistrict).toBe(1);
    expect(processed.filed.length).toBe(10);
    expect(processed.filed.map((r) => r.organisationEntity)).not.toContain("27");
    expect(processed.filed.map((r) => r.organisationEntity)).not.toContain("133");
  });

  it("resolves the golden councils by directory name to their entities", () => {
    const { rows, ladNameByCode } = loadFixture();
    const { filed } = processBridge(rows, ladNameByCode);
    const byName = new Map(filed.map((r) => [r.councilName, r]));
    expect(byName.get("Braintree")?.organisationEntity).toBe("56");
    expect(byName.get("Newham")?.organisationEntity).toBe("246");
    expect(byName.get("Epsom and Ewell")?.organisationEntity).toBe("129");
    expect(byName.get("Hackney")?.organisationEntity).toBe("163");
    expect(byName.get("Hackney")?.localAuthorityDistrict).toBe("E09000012");
    expect(byName.get("Hackney")?.organisationName).toBe("London Borough of Hackney");
    // The April 2025 code reissue: the platform rows carry
    // the old codes, the bridge files the new ones.
    expect(byName.get("Barnsley")?.organisationEntity).toBe("50");
    expect(byName.get("Barnsley")?.localAuthorityDistrict).toBe("E08000038");
    expect(byName.get("Sheffield")?.organisationEntity).toBe("294");
    expect(byName.get("Sheffield")?.localAuthorityDistrict).toBe("E08000039");
  });

  it("a current non-district authority is excluded and counted, not a contract failure", () => {
    const { rows, ladNameByCode } = loadFixture();
    // Essex County Council (entity 133, type CTY) is current
    // and its code is not a district code — it is excluded,
    // and the bridge still files the ten districts.
    const processed = processBridge(rows, ladNameByCode);
    expect(processed.notDistrict).toBe(1);
    expect(processed.filed.length).toBe(10);
  });
});

describe("processBridge contract failures", () => {
  it("a current authority with no LAD name throws — never a silently missing row", () => {
    const { rows } = loadFixture();
    const empty = new Map<string, string>();
    expect(() => processBridge(rows, empty)).toThrow(/no LAD name for district/);
  });

  it("a duplicate district code throws", () => {
    const { rows, ladNameByCode } = loadFixture();
    const doubled = [...rows, { ...rows[0] }];
    expect(() => processBridge(doubled, ladNameByCode)).toThrow(/duplicate district/);
  });

  it("a duplicate council name throws", () => {
    const { rows, ladNameByCode } = loadFixture();
    // A second row for a different district that the LAD
    // lookup spells with the same council name.
    const doubled = [...rows, { ...rows[1], "local-authority-district": "E99999999" }];
    const lad = new Map(ladNameByCode);
    lad.set("E99999999", "Braintree");
    expect(() => processBridge(doubled, lad)).toThrow(/duplicate council name/);
  });
});

describe("resume (BUG-368)", () => {
  function createFakeClient() {
    let staged: Record<string, unknown>[] = [];
    let live: Record<string, unknown>[] = [];
    const checkpoints = new Map<string, Record<string, unknown>>();
    let insertCalls = 0;
    let failAfterInserts: number | null = null;
    const query = async (sql: string, params: unknown[] = []) => {
      const text = typeof sql === "string" ? sql : String(sql);
      if (text === "SELECT to_regclass($1) AS oid") return { rows: [{ oid: 12345 }] };
      if (/CREATE TABLE IF NOT EXISTS organisation_bridge_stage/.test(text)) {
        return { rows: [] };
      }
      if (/INSERT INTO organisation_bridge_stage/.test(text)) {
        insertCalls += 1;
        if (failAfterInserts !== null && insertCalls > failAfterInserts) {
          throw new Error("simulated kill");
        }
        for (let r = 0; r < params.length / 7; r++) {
          const b = r * 7;
          staged.push({
            council_name: params[b] as string,
            organisation_entity: params[b + 1] as string,
            local_authority_district: params[b + 2] as string,
            organisation_name: params[b + 3] as string,
            source_name: params[b + 4] as string,
            source_date: params[b + 5] as string,
            seq: params[b + 6] as number,
          });
        }
        return { rows: [], rowCount: params.length / 7 };
      }
      if (
        /SELECT loader, edition, expected, next_start_index, read_count, filed_count, state, updated_at/.test(
          text,
        )
      ) {
        const row = checkpoints.get(params[0] as string);
        return { rows: row ? [row] : [] };
      }
      if (/INSERT INTO loader_checkpoint/.test(text)) {
        checkpoints.set(params[0] as string, {
          loader: params[0] as string,
          edition: params[1] as string,
          expected: params[2] as number | null,
          next_start_index: params[3] as number,
          read_count: params[4] as number,
          filed_count: params[5] as number,
          state: JSON.parse(params[6] as string) as Record<string, unknown>,
        });
        return { rows: [] };
      }
      if (/DELETE FROM loader_checkpoint WHERE loader =/.test(text)) {
        checkpoints.delete(params[0] as string);
        return { rows: [] };
      }
      if (/SELECT count\(\*\)::int AS n, coalesce\(sum\(seq\)/.test(text)) {
        return {
          rows: [
            {
              n: staged.length,
              s: staged.reduce((a, r) => a + (r.seq as number), 0),
              m: staged.length ? Math.max(...staged.map((r) => r.seq as number)) : 0,
            },
          ],
        };
      }
      if (/DELETE FROM organisation_bridge_stage WHERE seq >=/.test(text)) {
        staged = staged.filter((r) => (r.seq as number) < (params[0] as number));
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT count\(\*\)::int AS n FROM organisation_bridge_stage/.test(text)) {
        return { rows: [{ n: staged.length }] };
      }
      if (/DELETE FROM organisation_bridge\b/.test(text)) {
        live = [];
        return { rows: [] };
      }
      if (/INSERT INTO organisation_bridge\b/.test(text)) {
        live = [...staged];
        return { rows: [] };
      }
      if (/SELECT count\(\*\)::int AS n FROM organisation_bridge\b/.test(text)) {
        return { rows: [{ n: live.length }] };
      }
      if (/^TRUNCATE (\w+)$/.test(text)) {
        const table = text.split(" ")[1];
        if (table === "organisation_bridge_stage") staged = [];
        return { rows: [] };
      }
      if (/pg_total_relation_size/.test(text)) {
        return { rows: [{ bytes: staged.length * 1024 }] };
      }
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) return { rows: [] };
      throw new Error(`fake client: unhandled SQL: ${sql}`);
    };
    return {
      query,
      staged: () => staged,
      live: () => live,
      checkpoints,
      setFailAfterInserts: (n: number | null) => {
        insertCalls = 0;
        failAfterInserts = n;
      },
    };
  }
  type FakeClient = ReturnType<typeof createFakeClient>;
  const EDITION = "2026-12-15:0123456789abcdef";
  const SOURCE_DATE = "2026-12-15";
  const { filed } = processBridge(loadFixture().rows, loadFixture().ladNameByCode);
  // Synthetic bridge rows in the filer's shape: 1,200 distinct
  // councils, so the staging runs in three 500-row chunks.
  const makeRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      councilName: `Test Council ${i}`,
      organisationEntity: String(1000 + i),
      localAuthorityDistrict: `E${String(i).padStart(8, "0")}`,
      organisationName: `Test Council ${i} Organisation`,
    }));

  async function runLoad(fake: FakeClient, rows: typeof filed, { restart = false } = {}) {
    const progress = createProgressLogger({ name: "load-organisation-bridge" });
    const filer = await beginFiling(progress, { client: fake as never, restart });
    const prep = await filer.prepareResume(EDITION, rows.length);
    const startOffset = prep.resumed ? prep.checkpoint.next_start_index : 0;
    await filer.stageRows(rows.slice(startOffset), SOURCE_DATE);
    await filer.finishFiling(rows.length, SOURCE_DATE);
    return { filer };
  }

  it("the fixture files its 10 rows exactly once", { timeout: 60_000 }, async () => {
    const fake = createFakeClient();
    await runLoad(fake, filed);
    expect(fake.live().length).toBe(10);
    expect(new Set(fake.live().map((r) => r.council_name as string)).size).toBe(10);
    expect(fake.staged().length).toBe(0);
    expect(fake.checkpoints.get("load-organisation-bridge")).toBeUndefined();
  });

  it(
    "kill mid-stage resumes from the last chunk and files every row exactly once",
    { timeout: 60_000 },
    async () => {
      const rows = makeRows(1200);
      const fake = createFakeClient();
      // The first 500-row chunk lands and checkpoints at
      // 500; the second chunk (insert 2) dies — 500 staged,
      // the checkpoint at 500, the live table untouched.
      fake.setFailAfterInserts(1);
      await expect(runLoad(fake, rows)).rejects.toThrow(/simulated kill/);
      expect(fake.staged().length).toBe(500);
      expect(fake.checkpoints.get("load-organisation-bridge")?.next_start_index).toBe(500);
      expect(fake.live().length).toBe(0);

      fake.setFailAfterInserts(null);
      await runLoad(fake, rows);
      expect(fake.live().length).toBe(1200);
      expect(new Set(fake.live().map((r) => r.council_name as string)).size).toBe(1200);
      expect(fake.staged().length).toBe(0);
      expect(fake.checkpoints.get("load-organisation-bridge")).toBeUndefined();
    },
  );

  it(
    "an edition change discards the staged rows and starts from zero",
    { timeout: 60_000 },
    async () => {
      const rows = makeRows(1200);
      const fake = createFakeClient();
      fake.setFailAfterInserts(1);
      await expect(runLoad(fake, rows)).rejects.toThrow(/simulated kill/);
      expect(fake.staged().length).toBe(500);

      const progress = createProgressLogger({ name: "load-organisation-bridge" });
      const filer = await beginFiling(progress, { client: fake as never });
      const prep = await filer.prepareResume("2099-01-01:deadbeefdeadbeef", 1200);
      expect(prep.resumed).toBe(false);
      expect(fake.staged().length).toBe(0);
      expect(fake.checkpoints.get("load-organisation-bridge")).toBeUndefined();
    },
  );

  it("--restart discards the checkpoint and starts from zero", { timeout: 60_000 }, async () => {
    const fake = createFakeClient();
    const progress = createProgressLogger({ name: "load-organisation-bridge" });
    const filer = await beginFiling(progress, { client: fake as never });
    const prep = await filer.prepareResume("2099-01-01:deadbeefdeadbeef", 8);
    expect(prep.resumed).toBe(false);
    expect(fake.staged().length).toBe(0);
  });
});
