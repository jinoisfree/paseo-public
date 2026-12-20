import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { JsonStore, nodeStoreFileOps } from "../server/store.ts";

const identity = value => value;

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "store-durability-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "state.json") };
}

const temps = async dir => (await readdir(dir)).filter(name => name.endsWith(".tmp"));

// Records the durable-write steps over the real filesystem and can fail one named step.
function recordingOps(dir, failAt) {
  const steps = [];
  const label = (kind, file) => {
    if (kind === "sync") return file === dir ? "fsync-dir" : "fsync-temp";
    return kind;
  };
  const step = async (name, run) => {
    steps.push(name);
    if (name === failAt) throw Object.assign(new Error(`injected ${name} failure`), { code: "EIO" });
    return run();
  };
  const ops = {
    ...nodeStoreFileOps,
    async open(file, flags, mode) {
      const handle = await nodeStoreFileOps.open(file, flags, mode);
      return {
        writeFile: (data, options) => step(label("write", file), () => handle.writeFile(data, options)),
        sync: () => step(label("sync", file), () => handle.sync()),
        async close() {
          await handle.close();
          if (file !== dir) await step("close", () => undefined);
        },
      };
    },
    rename: (from, to) => step("rename", () => nodeStoreFileOps.rename(from, to)),
  };
  return { ops, steps };
}

test("REQ-06.AC-01-T1 durable write order is temp write, temp fsync, close, rename, directory fsync", async t => {
  const { dir, file } = await fixture(t);
  const { ops, steps } = recordingOps(dir);
  await new JsonStore(file, () => ({}), identity, ops).write({ ok: true });
  assert.deepEqual(steps, ["write", "fsync-temp", "close", "rename", "fsync-dir"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ok: true });
});

test("REQ-06.AC-01-T2 default file operations write the same content, mode 0600 and leave no temp file", async t => {
  const { dir, file } = await fixture(t);
  const nested = path.join(dir, "nested", "state.json");
  const value = { workflows: [{ id: "a", title: "한글" }] };
  await new JsonStore(nested, () => ({}), identity).write(value);
  assert.equal(await readFile(nested, "utf8"), JSON.stringify(value, null, 2));
  assert.equal((await stat(nested)).mode & 0o777, 0o600);
  assert.equal((await stat(path.dirname(nested))).mode & 0o777, 0o700);
  assert.deepEqual(await temps(path.dirname(nested)), []);
  await new JsonStore(file, () => ({}), identity).write(value);
  assert.deepEqual(await temps(dir), []);
});

for (const failure of ["write", "fsync-temp", "close"]) {
  test(`REQ-06.AC-02-T1 ${failure} failure rethrows, never renames, removes its temp file and keeps the target`, async t => {
    const { dir, file } = await fixture(t);
    await writeFile(file, "{\"old\":true}");
    const { ops, steps } = recordingOps(dir, failure);
    await assert.rejects(new JsonStore(file, () => ({}), identity, ops).write({ old: false }), { message: `injected ${failure} failure` });
    assert.equal(steps.includes("rename"), false);
    assert.deepEqual(await temps(dir), []);
    assert.equal(await readFile(file, "utf8"), "{\"old\":true}");
  });
}

test("REQ-06.AC-02-T2 rename failure rethrows, removes its temp file and keeps the target", async t => {
  const { dir, file } = await fixture(t);
  await writeFile(file, "{\"old\":true}");
  const { ops } = recordingOps(dir, "rename");
  await assert.rejects(new JsonStore(file, () => ({}), identity, ops).write({ old: false }), /injected rename/);
  assert.deepEqual(await temps(dir), []);
  assert.equal(await readFile(file, "utf8"), "{\"old\":true}");
});

test("REQ-06.AC-02b-T1 directory fsync failure rethrows after the target already holds the new content", async t => {
  const { dir, file } = await fixture(t);
  await writeFile(file, "{\"old\":true}");
  const { ops } = recordingOps(dir, "fsync-dir");
  await assert.rejects(new JsonStore(file, () => ({}), identity, ops).write({ old: false }), /injected fsync-dir/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { old: false });
  assert.deepEqual(await temps(dir), []);
});

test("REQ-06.AC-03-T1 a temp file left by another call stays untouched", async t => {
  const { dir, file } = await fixture(t);
  const foreign = path.join(dir, "state.json.11111111-2222-3333-4444-555555555555.tmp");
  await writeFile(foreign, "{\"trunc");
  await new JsonStore(file, () => ({}), identity).write({ ok: true });
  const { ops } = recordingOps(dir, "rename");
  await assert.rejects(new JsonStore(file, () => ({}), identity, ops).write({ ok: false }));
  assert.deepEqual(await temps(dir), [path.basename(foreign)]);
  assert.equal(await readFile(foreign, "utf8"), "{\"trunc");
});

for (const code of ["EEXIST", "EACCES"]) {
  test(`REQ-06.AC-03 failed exclusive open (${code}) preserves the conflicting file without attempting removal`, async t => {
    const { file } = await fixture(t);
    await writeFile(file, '{"old":true}');
    const removals = [];
    let foreign, openError;
    const ops = {
      ...nodeStoreFileOps,
      async open(candidate, flags, mode) {
        assert.equal(flags, "wx");
        foreign = candidate;
        await writeFile(foreign, "other writer", { flag: "wx" });
        try {
          if (code === "EACCES") throw Object.assign(new Error("access denied"), { code });
          return await nodeStoreFileOps.open(candidate, flags, mode);
        } catch (error) {
          openError = error;
          throw error;
        }
      },
      async rm(candidate, options) {
        removals.push(candidate);
        await nodeStoreFileOps.rm(candidate, options);
      },
    };
    await assert.rejects(new JsonStore(file, () => ({}), identity, ops).write({ old: false }),
      error => error === openError && error.code === code);
    assert.deepEqual(removals, []);
    assert.equal(await readFile(foreign, "utf8"), "other writer");
    assert.equal(await readFile(file, "utf8"), '{"old":true}');
  });
}
