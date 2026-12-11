import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it, afterAll } from "vitest";
import { openCsvStream, parseCsv } from "../loaders/load-company-ownership.mjs";

// BUG-470: the zipped CSV path buffered the whole entry.
// openCsvStream's zip branch pushed every decompressed chunk
// ignoring push()'s return value, so a slow consumer (the
// filing pass, ~100 ms per 1,000-row flush) let the Readable
// buffer the whole entry — and the filing pass's for-await
// pull then returned the backlog as ONE chunk, whose decoded
// string crossed V8's 0x1fffffe8 cap at ~382,000 CCOD rows
// (RSS 2,308 MB, load failed). The staging itself already
// flushes per 1,000 rows — the giant string was the stream's
// backlog, not the staging accumulator. These tests pin the
// bound a slow consumer sees: pulled chunks and the buffered
// backlog stay near the decompression chunk size, however
// slow the consumer is.

// A minimal ZIP writer (one deflated entry) — no new
// dependency for a test-only fixture.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipOneEntry(name: string, data: Buffer): Buffer {
  const nameBuf = Buffer.from(name, "utf8");
  const compressed = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  nameBuf.copy(local, 30);
  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42);
  nameBuf.copy(central, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + compressed.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([local, compressed, central, eocd]);
}

const CCOD_HEADER =
  "Title Number,Tenure,Property Address,District,County,Region,Postcode,Multiple Address Indicator,Price Paid,Proprietor Name (1),Company Registration No. (1),Proprietorship Category (1),Date Proprietor Added,Additional Proprietor Indicator";
function ccodCsv(rows: number): Buffer {
  const lines = [CCOD_HEADER];
  for (let i = 0; i < rows; i += 1) {
    lines.push(
      `SY${100000 + i},Freehold,"${10 + (i % 90)} Example Street, Sampletown, Sampleville",Sample District,Sample County,Sample Region,AB1 ${String(100 + (i % 900))}CD,N,${100000 + i},EXAMPLE HOLDINGS ${i} LIMITED,${String(10000000 + i)},Private Limited Company,01-01-2020,N`,
    );
  }
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The bound: a pulled chunk or the buffered backlog must stay
// well under a megabyte — the fixed code yields ~64 KB chunks
// (the decompression chunk size). The old code yielded an
// 8.5 MB chunk on this same shape within six pulls.
const CHUNK_BOUND_BYTES = 1024 * 1024;
const ROWS = 50000;

describe("BUG-470 zip backpressure", () => {
  const dir = mkdtempSync(join(tmpdir(), "cmnh-bug470-"));
  const csv = ccodCsv(ROWS);
  const zipPath = join(dir, "CCOD_FULL_2026_12.zip");
  writeFileSync(zipPath, zipOneEntry("CCOD_FULL_2026_12.csv", csv));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("a slow consumer sees bounded chunks from a zipped source", async () => {
    const stream = openCsvStream(zipPath);
    let max = 0;
    let total = 0;
    let pulls = 0;
    for await (const chunk of stream) {
      pulls += 1;
      total += chunk.length;
      if (chunk.length > max) max = chunk.length;
      await sleep(25);
    }
    expect(pulls).toBeGreaterThan(10);
    expect(total).toBe(csv.length);
    expect(max).toBeLessThan(CHUNK_BOUND_BYTES);
  }, 60000);

  it("parseCsv over a zip with a slow consumer stays bounded and yields every row", async () => {
    const stream = openCsvStream(zipPath);
    let maxBuffered = 0;
    const probe = setInterval(() => {
      const n = (stream as unknown as { readableLength: number }).readableLength ?? 0;
      if (n > maxBuffered) maxBuffered = n;
    }, 10);
    let rows = 0;
    let header: string[] | null = null;
    try {
      for await (const row of parseCsv(stream)) {
        if (header === null) header = row;
        rows += 1;
        if (rows % 1000 === 0) await sleep(100);
      }
    } finally {
      clearInterval(probe);
    }
    expect(header?.[0]).toBe("Title Number");
    expect(rows).toBe(ROWS + 1);
    expect(maxBuffered).toBeLessThan(CHUNK_BOUND_BYTES);
  }, 60000);
});
