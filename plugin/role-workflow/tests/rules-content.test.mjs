import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { RULES, RULES_VERSION } from "../server/rules-content.ts";
import { DEFAULT_REVIEW_ROUNDS } from "../shared/plan-review.ts";

test("generated rules exactly match their sorted LF sources and content version", async () => {
  const source = new URL("../rules/", import.meta.url);
  const names = (await readdir(source)).filter((name) => name.endsWith(".md")).sort();
  const expected = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [name, await readFile(new URL(name, source), "utf8")]),
    ),
  );
  assert.deepEqual(Object.keys(RULES), names, "npm run rules:sync 필요");
  assert.deepEqual(RULES, expected, "npm run rules:sync 필요");
  assert.match(RULES["40-paseo-role-workflow.md"], /계획 담당은 진행·대기 질문에 인계 기록의 `executionStart`를 근거로 답한다.*executorSelected=true.*stage=waiting.*reason/);
  assert.ok(
    Object.values(RULES).every((body) => !body.includes("\r")),
    "LF sources required",
  );
  assert.equal(
    RULES_VERSION,
    createHash("sha256").update(JSON.stringify(expected)).digest("hex").slice(0, 12),
    "npm run rules:sync 필요",
  );
});

test("AT-ESN-05: the rules and README describe the contract 7 reservation", async () => {
  const common = RULES["00-common.md"];
  const workflow = RULES["40-paseo-role-workflow.md"];
  const readme = await readFile(new URL("../../../README.md", import.meta.url), "utf8");
  assert.match(common, /미리 예약.*다시 고르지 않.*40-paseo-role-workflow 5절/);
  assert.match(workflow, /첫 plan은 사용자가 그 계획을 보고 구현 담당을 고른 뒤 전달된다\. 구현 담당을 미리 예약했다면 다시 고르지 않는다\(5절\)/);
  assert.match(workflow, /`executionStart`.*`executorSelected=true`.*`reserved=true`.*구현 담당 선택을 다시 요구하지 않는다/);
  assert.match(readme, /연합개발의 구현 제품·모델·추론[^\n]*\n[^\n]*예약[^\n]*자동으로 시작/);
});

test("REQ-E14C-01.AC-02: the rules and plugin README state the default plan review limit", async () => {
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
  const verification = RULES["30-verification.md"];
  assert.ok(verification.includes(`검토는 기본 최대 ${DEFAULT_REVIEW_ROUNDS}회`));
  assert.ok(readme.includes(`계획 검증은 기본 최대 ${DEFAULT_REVIEW_ROUNDS}회`));
  for (const body of [verification, readme]) assert.doesNotMatch(body, /최대 5회/);
});
