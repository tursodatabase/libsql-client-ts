import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createClient } from "../sqlite3.js";

function createTempDbUrl(): { dir: string; url: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "libsql-busy-test-"));
    const dbPath = path.join(dir, "test.db");
    return { dir, url: `file:${dbPath}` };
}

function cleanupTempDir(dir: string): void {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        // On Windows, native SQLite handles may finish closing asynchronously.
    }
}

describe("sqlite3 connection recovery after SQLITE_BUSY (#352)", () => {
    const dirs: string[] = [];

    afterEach(() => {
        while (dirs.length > 0) {
            cleanupTempDir(dirs.pop()!);
        }
    });

    test("transaction retry succeeds after BEGIN IMMEDIATE fails with SQLITE_BUSY", async () => {
        const { dir, url } = createTempDbUrl();
        dirs.push(dir);

        const first = createClient({ url, timeout: 0 });
        const second = createClient({ url, timeout: 0 });
        try {
            await first.execute("PRAGMA journal_mode=WAL");
            await first.execute(
                "CREATE TABLE entries (id INTEGER PRIMARY KEY)",
            );

            const held = await first.transaction("write");
            try {
                await expect(second.transaction("write")).rejects.toMatchObject(
                    { code: "SQLITE_BUSY" },
                );
            } finally {
                await held.commit();
            }

            // Subsequent retries on the same client must not inherit a poisoned
            // connection whose unfinalized statement causes COMMIT to fail with
            // "SQLITE_BUSY: cannot commit transaction - SQL statements in progress".
            for (let attempt = 1; attempt <= 3; attempt++) {
                const tx = await second.transaction("write");
                await tx.execute({
                    sql: "INSERT INTO entries VALUES (?)",
                    args: [attempt],
                });
                await tx.commit();
            }

            const visible = await first.execute(
                "SELECT id FROM entries ORDER BY id",
            );
            expect(visible.rows.map((r) => r.id)).toStrictEqual([1, 2, 3]);
        } finally {
            second.close();
            first.close();
        }
    });

    test("retried execute() write commits and is visible to other connections after SQLITE_BUSY", async () => {
        const { dir, url } = createTempDbUrl();
        dirs.push(dir);

        const first = createClient({ url, timeout: 0 });
        const second = createClient({ url, timeout: 0 });
        try {
            await first.execute("PRAGMA journal_mode=WAL");
            await first.execute("CREATE TABLE t (x INTEGER)");

            const held = await first.transaction("write");
            try {
                await expect(
                    second.execute("INSERT INTO t VALUES (1)"),
                ).rejects.toMatchObject({ code: "SQLITE_BUSY" });
            } finally {
                await held.commit();
            }

            // On a poisoned connection, this INSERT resolves locally while
            // staying trapped inside an uncommitted implicit transaction and is
            // invisible to other connections.
            await second.execute("INSERT INTO t VALUES (2)");

            const visible = await first.execute("SELECT x FROM t");
            expect(visible.rows.map((r) => r.x)).toStrictEqual([2]);
        } finally {
            second.close();
            first.close();
        }
    });

    test("batch() recovers after a prior write batch fails with SQLITE_BUSY", async () => {
        const { dir, url } = createTempDbUrl();
        dirs.push(dir);

        const first = createClient({ url, timeout: 0 });
        const second = createClient({ url, timeout: 0 });
        try {
            await first.execute("PRAGMA journal_mode=WAL");
            await first.execute("CREATE TABLE t (x INTEGER)");

            const held = await first.transaction("write");
            try {
                await expect(
                    second.batch(["INSERT INTO t VALUES (1)"], "write"),
                ).rejects.toMatchObject({ code: "SQLITE_BUSY" });
            } finally {
                await held.commit();
            }

            await second.batch(["INSERT INTO t VALUES (2)"], "write");

            const visible = await first.execute("SELECT x FROM t");
            expect(visible.rows.map((r) => r.x)).toStrictEqual([2]);
        } finally {
            second.close();
            first.close();
        }
    });

    test("queued waiter receives a fresh connection when a poisoned connection is discarded", async () => {
        const { dir, url } = createTempDbUrl();
        dirs.push(dir);

        const first = createClient({ url, timeout: 0 });
        const second = createClient({ url, timeout: 0, concurrency: 1 });
        try {
            await first.execute("PRAGMA journal_mode=WAL");
            await first.execute("CREATE TABLE t (x INTEGER)");

            const held = await first.transaction("write");
            const busyWrite = second.execute("INSERT INTO t VALUES (1)");
            const queuedRead = second.execute("SELECT 42 AS answer");

            await expect(busyWrite).rejects.toMatchObject({
                code: "SQLITE_BUSY",
            });
            const rs = await queuedRead;
            expect(rs.rows[0].answer).toStrictEqual(42);

            await held.commit();

            await second.execute("INSERT INTO t VALUES (2)");
            const visible = await first.execute("SELECT x FROM t");
            expect(visible.rows.map((r) => r.x)).toStrictEqual([2]);
        } finally {
            second.close();
            first.close();
        }
    });

    test("deferred transaction recovers after tx.execute() fails with SQLITE_BUSY", async () => {
        const { dir, url } = createTempDbUrl();
        dirs.push(dir);

        const first = createClient({ url, timeout: 0 });
        const second = createClient({ url, timeout: 0 });
        try {
            await first.execute("PRAGMA journal_mode=WAL");
            await first.execute("CREATE TABLE t (x INTEGER)");

            const held = await first.transaction("write");
            const deferred = await second.transaction("deferred");
            try {
                await expect(
                    deferred.execute("INSERT INTO t VALUES (1)"),
                ).rejects.toMatchObject({ code: "SQLITE_BUSY" });
            } finally {
                await deferred.rollback();
                await held.commit();
            }

            const retry = await second.transaction("write");
            await retry.execute("INSERT INTO t VALUES (2)");
            await retry.commit();

            const visible = await first.execute("SELECT x FROM t");
            expect(visible.rows.map((r) => r.x)).toStrictEqual([2]);
        } finally {
            second.close();
            first.close();
        }
    });

    test("in-memory database preserves schema and rows across transactions", async () => {
        const client = createClient({ url: ":memory:" });
        try {
            await client.execute("CREATE TABLE t (x INTEGER)");
            await client.execute("INSERT INTO t VALUES (1)");

            const tx = await client.transaction("write");
            await tx.execute("INSERT INTO t VALUES (2)");
            await tx.commit();

            const rs = await client.execute("SELECT x FROM t ORDER BY x");
            expect(rs.rows.map((r) => r.x)).toStrictEqual([1, 2]);
        } finally {
            client.close();
        }
    });
});
