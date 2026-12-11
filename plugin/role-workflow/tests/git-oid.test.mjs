import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const LITERAL = "/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/";

async function sources(dir) {
  const files = [];
  for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sources(relative)));
    else if (/\.(?:ts|tsx|mts|cts|js|mjs)$/.test(entry.name)) files.push(relative);
  }
  return files;
}

test("REQ-22.AC-01-T1: the full commit hash pattern accepts only 40 or 64 lowercase hex characters", async () => {
  const { FULL_OID, isFullOid } = await import("../shared/git-oid.ts");
  assert.ok(FULL_OID instanceof RegExp);
  for (const value of ["a".repeat(40), "0123456789abcdef".repeat(4), "f".repeat(64), "0123456789abcdef".repeat(2) + "01234567"]) {
    assert.equal(isFullOid(value), true, value);
    assert.equal(FULL_OID.test(value), true, value);
  }
  for (const value of [
    "a".repeat(39), "a".repeat(41), "a".repeat(63), "a".repeat(65),
    "A".repeat(40), "A".repeat(64), "a".repeat(39) + "G", "",
    ` ${"a".repeat(40)}`, `${"a".repeat(40)} `, `${"a".repeat(40)}\n`, `\n${"a".repeat(64)}`,
  ]) {
    assert.equal(isFullOid(value), false, JSON.stringify(value));
    assert.equal(FULL_OID.test(value), false, JSON.stringify(value));
  }
});

test("REQ-22.AC-01-T2: only shared/git-oid.ts and server/engine.ts spell the anchored full hash literal", async () => {
  const found = [];
  for (const file of [...(await sources("server")), ...(await sources("shared"))]) {
    if ((await readFile(path.join(root, file), "utf8")).includes(LITERAL)) found.push(file);
  }
  assert.deepEqual(found.sort(), ["server/engine.ts", "shared/git-oid.ts"]);
});

test("REQ-22.AC-02-T1: ls-remote output yields the hash of exactly one exact-ref row", async () => {
  const { advertisedRefHash } = await import("../server/git-environment.ts");
  const ref = "refs/heads/main", tip = "b".repeat(40), other = "c".repeat(64);
  assert.equal(advertisedRefHash(`${tip}\t${ref}\n`, ref), tip, "exact ref");
  assert.equal(advertisedRefHash(`${other}\t${ref}`, ref), other, "64-character hash");
  assert.equal(advertisedRefHash(`${tip}\t${ref}\n${other}\t${ref}\n`, ref), null, "two rows for the same ref");
  assert.equal(advertisedRefHash(`${tip}\trefs/heads/x/main\n`, ref), null, "suffix-only match");
  assert.equal(advertisedRefHash(`${other}\trefs/heads/x/main\n${tip}\t${ref}\n`, ref), tip, "suffix row ignored");
  assert.equal(advertisedRefHash(`\r\n${other}\trefs/heads/dev\r\n\r\n${tip}\t${ref}\r\n\r\n`, ref), tip, "CRLF and blank lines");
  assert.equal(advertisedRefHash(`${"B".repeat(40)}\t${ref}\n`, ref), null, "first field is not a full hash");
  assert.equal(advertisedRefHash(`${"b".repeat(39)}\t${ref}\n`, ref), null, "short first field");
  assert.equal(advertisedRefHash("", ref), null, "empty output");
});
