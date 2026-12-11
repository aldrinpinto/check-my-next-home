// BUG-467: Companies House stamps the snapshot with its
// publication day (BasicCompanyDataAsOneFile-YYYY-MM-DD.zip),
// never the first of the month — the old month-first probe
// 404s on every month. Discovery now reads the Free Company
// Data Product index page first and falls back to probing
// day-stamped names walking back from today.
import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as companyOwnership from "../loaders/load-company-ownership.mjs";

// Namespace import, not named imports: on the old loader
// latestSnapshotFile does not exist, and a named import
// would fail the whole file at link time instead of
// failing each test — the fail-before proof needs the
// per-test failures.
const { CH_INDEX_URL, downloadCompaniesHouse } = companyOwnership;
const latestSnapshotFile = companyOwnership.latestSnapshotFile as (html: string) => string | null;

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function installFetch(stub: unknown) {
  globalThis.fetch = stub as unknown as typeof fetch;
}

function okText(body: string) {
  return {
    ok: true,
    status: 200,
    text: async () => body,
    json: async () => JSON.parse(body),
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}

function httpError(status: number) {
  return {
    ok: false,
    status,
    text: async () => "",
    json: async () => ({}),
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function fullBody(text: string) {
  return new Response(text).body;
}

function dayStamp(back: number) {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back));
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// A cut-down copy of the live index page (11 Dec 2026):
// the AsOneFile snapshot plus the split product and an
// older snapshot, so "latest" has something to choose.
const INDEX_HTML = [
  "<!DOCTYPE html>",
  "<html><head><title>Companies House</title></head><body>",
  '<a href="BasicCompanyDataAsOneFile-2026-11-06.zip">BasicCompanyDataAsOneFile-2026-11-06.zip  (468Mb)</a>',
  '<a href="BasicCompanyDataAsOneFile-2026-12-10.zip">BasicCompanyDataAsOneFile-2026-12-10.zip  (469Mb)</a>',
  '<a href="BasicCompanyData-2026-12-10-part1_7.zip">BasicCompanyData-2026-12-10-part1_7.zip  (69Mb)</a>',
  '<a href="BasicCompanyData-2026-12-10-part2_7.zip">BasicCompanyData-2026-12-10-part2_7.zip  (70Mb)</a>',
  "</body></html>",
].join("\n");

describe("BUG-467 Companies House snapshot discovery", () => {
  it("discovers the day-stamped file from the index page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bug467-discovery-"));
    try {
      const calls: string[] = [];
      installFetch(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        calls.push(u);
        if (u === CH_INDEX_URL) return okText(INDEX_HTML);
        if (init?.headers?.Range) {
          if (u.endsWith("BasicCompanyDataAsOneFile-2026-12-10.zip"))
            return {
              ok: true,
              status: 206,
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          return httpError(404);
        }
        return { ok: true, status: 200, body: fullBody("ZIP-BYTES") };
      });
      const result = await downloadCompaniesHouse(dir, {
        delaysMs: [],
        retryBudgetMs: 30_000,
      });
      expect(result.edition).toBe("2026-12");
      expect(result.path).toContain("BasicCompanyDataAsOneFile-2026-12-10.zip");
      expect(await readFile(result.path, "utf8")).toBe("ZIP-BYTES");
      expect(calls).toHaveLength(3);
      expect(calls[0]).toBe(CH_INDEX_URL);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("falls back to day-stamped probes when the index cannot be read", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bug467-discovery-"));
    try {
      const calls: string[] = [];
      const probed: string[] = [];
      installFetch(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        const u = String(url);
        calls.push(u);
        if (u === CH_INDEX_URL) return httpError(404);
        if (init?.headers?.Range) {
          probed.push(u);
          if (u.includes(dayStamp(0))) return httpError(404);
          if (u.includes(dayStamp(1)))
            return {
              ok: true,
              status: 206,
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          return httpError(404);
        }
        return { ok: true, status: 200, body: fullBody("ZIP-BYTES") };
      });
      const result = await downloadCompaniesHouse(dir, {
        delaysMs: [],
        retryBudgetMs: 30_000,
      });
      expect(result.edition).toBe(dayStamp(1).slice(0, 7));
      expect(result.path).toContain(`BasicCompanyDataAsOneFile-${dayStamp(1)}.zip`);
      expect(await readFile(result.path, "utf8")).toBe("ZIP-BYTES");
      expect(calls[0]).toBe(CH_INDEX_URL);
      expect(probed).toHaveLength(2);
      expect(probed[0]).toContain(dayStamp(0));
      expect(probed[1]).toContain(dayStamp(1));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly when neither the index nor the walk-back answers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bug467-discovery-"));
    try {
      installFetch(async (url: unknown, init?: { headers?: Record<string, string> }) => {
        if (String(url) === CH_INDEX_URL) return httpError(404);
        if (init?.headers?.Range) return httpError(404);
        throw new Error("unexpected download fetch");
      });
      await expect(
        downloadCompaniesHouse(dir, { delaysMs: [], retryBudgetMs: 100 }),
      ).rejects.toThrow(
        /no Companies House snapshot file answered on the index page or in the last 40 days/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("latestSnapshotFile (BUG-467)", () => {
  it("picks the latest AsOneFile link and ignores the split product", () => {
    expect(latestSnapshotFile(INDEX_HTML)).toBe("BasicCompanyDataAsOneFile-2026-12-10.zip");
  });

  it("returns null when the page names no snapshot", () => {
    expect(latestSnapshotFile("<html><body>No files here</body></html>")).toBeNull();
  });

  it("returns null when the page lists only the split product", () => {
    const html = [
      '<a href="BasicCompanyData-2026-12-10-part1_7.zip">part1</a>',
      '<a href="BasicCompanyData-2026-12-10-part2_7.zip">part2</a>',
    ].join("\n");
    expect(latestSnapshotFile(html)).toBeNull();
  });
});
