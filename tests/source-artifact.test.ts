import { promises as fs } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { copySourceDirectory } from "../src/artifacts/source.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function directories(prefix: string): Promise<{ root: string; source: string; destination: string }> {
  const root = await fs.mkdtemp(path.join("/var/tmp", prefix));
  roots.push(root);
  const source = path.join(root, "workspace");
  const destination = path.join(root, "artifact", "source");
  await fs.mkdir(source, { recursive: true });
  await fs.writeFile(path.join(source, "index.html"), "<!doctype html><title>app</title>");
  return { root, source, destination };
}

describe("source artifact database exclusion", () => {
  it("omits Turborepo caches but preserves similarly named source directories", async () => {
    const { source, destination } = await directories("code-arena-source-turbo-");
    await fs.mkdir(path.join(source, ".turbo"), { recursive: true });
    await fs.mkdir(path.join(source, ".turbo-notes"), { recursive: true });
    await fs.writeFile(path.join(source, ".turbo", "cache.json"), "cached");
    await fs.writeFile(path.join(source, ".turbo-notes", "notes.txt"), "keep");

    await copySourceDirectory(source, destination);

    await expect(fs.stat(path.join(destination, ".turbo"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.readFile(path.join(destination, ".turbo-notes", "notes.txt"), "utf8"))
      .resolves.toBe("keep");
  });

  it("rejects a SQLite main database renamed to an unrelated extension", async () => {
    const { source, destination } = await directories("code-arena-source-sqlite-");
    const renamed = path.join(source, "application-state.bin");
    const database = new DatabaseSync(renamed);
    database.exec("CREATE TABLE records(id INTEGER PRIMARY KEY);");
    database.close();

    await expect(copySourceDirectory(source, destination)).rejects.toThrow("database file");
  });

  it.each([
    ["little-endian checksum WAL", Buffer.from([0x37, 0x7f, 0x06, 0x82])],
    ["big-endian checksum WAL", Buffer.from([0x37, 0x7f, 0x06, 0x83])]
  ])("rejects the %s header under a neutral filename", async (_label, header) => {
    const { source, destination } = await directories("code-arena-source-wal-");
    await fs.writeFile(path.join(source, "cached-state.bin"), Buffer.concat([header, Buffer.alloc(28)]));

    await expect(copySourceDirectory(source, destination)).rejects.toThrow("database file");
  });

  it.each([
    ["4-byte", Buffer.from([0x37, 0x7f, 0x06, 0x82])],
    ["31-byte", Buffer.concat([Buffer.from([0x37, 0x7f, 0x06, 0x83]), Buffer.alloc(27)])]
  ])("copies a neutral %s file beginning with a WAL magic", async (_label, contents) => {
    const { source, destination } = await directories("code-arena-source-short-wal-");
    const filename = "ordinary.bin";
    await fs.writeFile(path.join(source, filename), contents);

    await expect(copySourceDirectory(source, destination)).resolves.toBeUndefined();
    await expect(fs.readFile(path.join(destination, filename))).resolves.toEqual(contents);
  });

  it("retains the filename rule even when the contents are plain text", async () => {
    const { source, destination } = await directories("code-arena-source-db-name-");
    await fs.writeFile(path.join(source, "state.db-journal"), "not a database");

    await expect(copySourceDirectory(source, destination)).rejects.toThrow("database file");
  });

  it("does not classify SQLite signatures found away from the start of a file", async () => {
    const { source, destination } = await directories("code-arena-source-offset-");
    const values = [
      Buffer.from("SQLite format 3\0", "ascii"),
      Buffer.from([0x37, 0x7f, 0x06, 0x82]),
      Buffer.from([0x37, 0x7f, 0x06, 0x83])
    ];
    for (const [index, signature] of values.entries()) {
      await fs.writeFile(
        path.join(source, `ordinary-${index}.bin`),
        Buffer.concat([Buffer.from("prefix:"), signature, Buffer.from(":suffix")])
      );
    }

    await expect(copySourceDirectory(source, destination)).resolves.toBeUndefined();
    for (const index of values.keys()) {
      await expect(fs.readFile(path.join(destination, `ordinary-${index}.bin`)))
        .resolves.toEqual(await fs.readFile(path.join(source, `ordinary-${index}.bin`)));
    }
  });
});
