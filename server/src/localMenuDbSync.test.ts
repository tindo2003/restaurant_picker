import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getEtagSidecarPath,
  normalizeEtag,
  parseS3Uri,
  syncLocalMenuDbFromS3,
  type S3SyncAdapter,
} from './services/localMenuDbSync.js';
import { LocalMenuIndex } from './services/localMenuIndex.js';

function buildFixtureSqliteBytes(restaurantNames: string[]): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-s3-fixture-'));
  const dbPath = path.join(dir, 'source.db');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE restaurants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        address TEXT NOT NULL DEFAULT '',
        city TEXT NOT NULL DEFAULT '',
        postal_code TEXT NOT NULL DEFAULT '',
        lat REAL,
        lng REAL,
        phone TEXT,
        website_url TEXT,
        source_type TEXT
      );
      CREATE TABLE dishes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        restaurant_id INTEGER NOT NULL,
        raw_name TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        native_name TEXT,
        category TEXT,
        description TEXT,
        price_raw TEXT,
        price_min_cents INTEGER,
        is_addon INTEGER NOT NULL DEFAULT 0,
        flavor_tags TEXT,
        dietary_tags TEXT,
        source_url TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE dishes_fts USING fts5(
        raw_name,
        canonical_name,
        native_name,
        description,
        flavor_tags,
        dietary_tags,
        tokenize='unicode61 remove_diacritics 2'
      );
    `);

    restaurantNames.forEach((name, idx) => {
      const r = db
        .prepare(
          `INSERT INTO restaurants (name, address, city, postal_code, lat, lng, website_url, source_type)
           VALUES (?, ?, 'SAN JOSE', '95121', ?, ?, 'https://example.com/menu', 'official_site') RETURNING id`,
        )
        .get(name, `${100 + idx} Tully Rd`, 37.33 + idx * 0.002, -121.88) as {
        id: number;
      };
      const d = db
        .prepare(
          `INSERT INTO dishes (restaurant_id, raw_name, canonical_name, description, price_raw, price_min_cents, is_addon, flavor_tags, dietary_tags, source_url)
           VALUES (?, 'Bun Bo Hue', 'Bun Bo Hue', 'Spicy lemongrass beef noodle soup', '$16.50', 1650, 0, '["spicy","brothy"]', '[]', 'https://example.com/menu') RETURNING id`,
        )
        .get(r.id) as { id: number };
      db.prepare(
        `INSERT INTO dishes_fts (rowid, raw_name, canonical_name, native_name, description, flavor_tags, dietary_tags)
         VALUES (?, 'Bun Bo Hue', 'Bun Bo Hue', '', 'Spicy lemongrass beef noodle soup', 'spicy brothy', '')`,
      ).run(d.id);
    });
    db.close();
    return fs.readFileSync(dbPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('Section 5 Step 3 — S3 startup sync for LocalMenuIndex', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dishmap-s3-sync-test-'));
    tempDirs.push(d);
    return d;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('parses valid S3 URIs and normalizes ETags cleanly', () => {
    expect(parseS3Uri('s3://dishmap-prod/scc-menus-compact.db')).toEqual({
      bucket: 'dishmap-prod',
      key: 'scc-menus-compact.db',
    });
    expect(
      parseS3Uri('  s3://dishmap-prod/indexes/v2/scc-menus-compact.db  '),
    ).toEqual({
      bucket: 'dishmap-prod',
      key: 'indexes/v2/scc-menus-compact.db',
    });
    expect(() => parseS3Uri('https://example.com/file.db')).toThrow();
    expect(() => parseS3Uri('s3://bucket-only')).toThrow();
    expect(() => parseS3Uri('s3://bucket-only/')).toThrow();

    expect(normalizeEtag('"abc123-42"')).toBe('abc123-42');
    expect(normalizeEtag('W/"def456"')).toBe('def456');
    expect(normalizeEtag('   ')).toBeNull();
    expect(normalizeEtag(null)).toBeNull();
  });

  it('returns disabled without network calls when s3Uri or targetPath is unset', async () => {
    let headCalls = 0;
    const adapter: S3SyncAdapter = {
      async headObject() {
        headCalls++;
        return { etag: 'x', contentLength: 0 };
      },
      async getObject() {
        throw new Error('should not download');
      },
    };

    const r1 = await syncLocalMenuDbFromS3({
      s3Uri: null,
      targetPath: '/tmp/unused.db',
      adapter,
    });
    const r2 = await syncLocalMenuDbFromS3({
      s3Uri: 's3://bucket/scc-menus-compact.db',
      targetPath: null,
      adapter,
    });

    expect(r1.status).toBe('disabled');
    expect(r2.status).toBe('disabled');
    expect(headCalls).toBe(0);
  });

  it('downloads atomically via .tmp -> rename, caches ETag on restart, and swaps on ETag update', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'nested', 'scc-menus-compact.db');
    const s3Uri = 's3://dishmap-index-bucket/releases/scc-menus-compact.db';

    const dbV1 = buildFixtureSqliteBytes([
      'Bun Bo Hue An Nam',
      'Pho Ha Noi',
      'Hue Restaurant',
    ]);
    const dbV2 = buildFixtureSqliteBytes([
      'Bun Bo Hue An Nam',
      'Pho Ha Noi',
      'Hue Restaurant',
      'Com Tam Thien Huong',
    ]);

    let activeBytes = dbV1;
    let activeEtag = '"etag-v1-101"';
    let headCalls = 0;
    let getCalls = 0;
    const seenRequests: Array<{ bucket: string; key: string }> = [];

    const adapter: S3SyncAdapter = {
      async headObject(bucket, key) {
        headCalls++;
        seenRequests.push({ bucket, key });
        return { etag: activeEtag, contentLength: activeBytes.length };
      },
      async getObject() {
        getCalls++;
        // Stream in small chunks to verify streaming pipeline -> .tmp -> rename
        const chunkSize = 4096;
        const chunks: Buffer[] = [];
        for (let i = 0; i < activeBytes.length; i += chunkSize) {
          chunks.push(activeBytes.subarray(i, i + chunkSize));
        }
        return {
          etag: activeEtag,
          contentLength: activeBytes.length,
          body: Readable.from(chunks),
        };
      },
    };

    // 1. Cold startup downloads v1 atomically and writes .etag sidecar
    const res1 = await syncLocalMenuDbFromS3({ s3Uri, targetPath, adapter });
    expect(res1.status).toBe('downloaded');
    expect(res1.etag).toBe('etag-v1-101');
    expect(res1.bytesDownloaded).toBe(dbV1.length);
    expect(headCalls).toBe(1);
    expect(getCalls).toBe(1);
    expect(seenRequests[0]).toEqual({
      bucket: 'dishmap-index-bucket',
      key: 'releases/scc-menus-compact.db',
    });

    // No leftover .tmp files in target directory
    const filesAfterV1 = fs.readdirSync(path.dirname(targetPath));
    expect(filesAfterV1.some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(fs.existsSync(getEtagSidecarPath(targetPath))).toBe(true);

    // LocalMenuIndex opens the synced DB cleanly in read-only mode
    const indexV1 = new LocalMenuIndex({
      dbPath: targetPath,
      minCoverageRestaurants: 3,
    });
    expect(indexV1.isAvailable()).toBe(true);
    expect(indexV1.getStatus().restaurantCount).toBe(3);
    indexV1.close();

    // 2. Restart with unchanged ETag skips GetObject completely
    const res2 = await syncLocalMenuDbFromS3({ s3Uri, targetPath, adapter });
    expect(res2.status).toBe('up_to_date');
    expect(res2.etag).toBe('etag-v1-101');
    expect(res2.bytesDownloaded).toBe(0);
    expect(headCalls).toBe(2);
    expect(getCalls).toBe(1);

    // 3. New S3 ETag triggers atomic swap to v2
    activeBytes = dbV2;
    activeEtag = '"etag-v2-202"';
    const res3 = await syncLocalMenuDbFromS3({ s3Uri, targetPath, adapter });
    expect(res3.status).toBe('downloaded');
    expect(res3.etag).toBe('etag-v2-202');
    expect(res3.bytesDownloaded).toBe(dbV2.length);
    expect(getCalls).toBe(2);

    const indexV2 = new LocalMenuIndex({
      dbPath: targetPath,
      minCoverageRestaurants: 3,
    });
    expect(indexV2.isAvailable()).toBe(true);
    expect(indexV2.getStatus().restaurantCount).toBe(4);
    indexV2.close();

    // 4. Changing S3 URI forces re-download even if ETag matches
    const res4 = await syncLocalMenuDbFromS3({
      s3Uri: 's3://dishmap-index-bucket/releases/bay-area-menus-compact.db',
      targetPath,
      adapter,
    });
    expect(res4.status).toBe('downloaded');
    expect(getCalls).toBe(3);
  });

  it('rejects corrupt/truncated S3 payloads, cleans up .tmp, and preserves existing valid DB on failure', async () => {
    const dir = makeTempDir();
    const targetPath = path.join(dir, 'scc-menus-compact.db');
    const s3Uri = 's3://dishmap-index-bucket/scc-menus-compact.db';
    const validDb = buildFixtureSqliteBytes([
      'Spot 1',
      'Spot 2',
      'Spot 3',
    ]);

    // Seed an existing valid DB via initial sync
    const goodAdapter: S3SyncAdapter = {
      async headObject() {
        return { etag: '"good-etag"', contentLength: validDb.length };
      },
      async getObject() {
        return {
          etag: '"good-etag"',
          contentLength: validDb.length,
          body: validDb,
        };
      },
    };
    const initial = await syncLocalMenuDbFromS3({
      s3Uri,
      targetPath,
      adapter: goodAdapter,
    });
    expect(initial.status).toBe('downloaded');

    // Corrupt non-SQLite response (e.g., proxy HTML error page) with new ETag
    const corruptPayload = Buffer.from(
      '<html><body>502 Bad Gateway - not a sqlite file at all</body></html>'.repeat(
        4,
      ),
    );
    const corruptAdapter: S3SyncAdapter = {
      async headObject() {
        return { etag: '"corrupt-etag"', contentLength: corruptPayload.length };
      },
      async getObject() {
        return {
          etag: '"corrupt-etag"',
          contentLength: corruptPayload.length,
          body: corruptPayload,
        };
      },
    };
    const corruptRes = await syncLocalMenuDbFromS3({
      s3Uri,
      targetPath,
      adapter: corruptAdapter,
    });
    expect(corruptRes.status).toBe('failed');
    expect(corruptRes.error).toMatch(/not a valid SQLite database/i);

    // Truncated stream (size mismatch against ContentLength)
    const truncatedAdapter: S3SyncAdapter = {
      async headObject() {
        return { etag: '"trunc-etag"', contentLength: validDb.length };
      },
      async getObject() {
        return {
          etag: '"trunc-etag"',
          contentLength: validDb.length,
          body: validDb.subarray(0, 512),
        };
      },
    };
    const truncRes = await syncLocalMenuDbFromS3({
      s3Uri,
      targetPath,
      adapter: truncatedAdapter,
    });
    expect(truncRes.status).toBe('failed');
    expect(truncRes.error).toMatch(/Incomplete S3 download/i);

    // S3 network outage
    const outageAdapter: S3SyncAdapter = {
      async headObject() {
        throw new Error('AccessDenied: simulated S3 failure');
      },
      async getObject() {
        throw new Error('should not be called');
      },
    };
    const outageRes = await syncLocalMenuDbFromS3({
      s3Uri,
      targetPath,
      adapter: outageAdapter,
    });
    expect(outageRes.status).toBe('failed');

    // No orphan .tmp files left behind and original valid DB + ETag remain intact
    expect(fs.readdirSync(dir).some((f) => f.endsWith('.tmp'))).toBe(false);
    expect(fs.readFileSync(targetPath).equals(validDb)).toBe(true);
    const index = new LocalMenuIndex({
      dbPath: targetPath,
      minCoverageRestaurants: 3,
    });
    expect(index.isAvailable()).toBe(true);
    expect(index.getStatus().restaurantCount).toBe(3);
    index.close();
  });
});
