import { test } from "node:test";
import assert from "node:assert/strict";
import { RULES } from "../server/rules-content.ts";

test("AC-1/2: design guide has one short original and stage links", () => {
 const guide = RULES['15-design-guide.md'];
 assert.ok(guide.trimEnd().split('\n').length <= 90);
 for (const text of ['소유 칸','공식 원본','쓰기 주체','수명','gh search repos|code|issues','GET','웹 검색','선택지 2~4개','파일로 쓰지 않음','개발 안 함','일반개발·개발 안 함','라이선스']) assert.ok(guide.includes(text), text);
 for (const file of ['README.md','00-common.md','10-planning.md','40-paseo-role-workflow.md']) assert.ok(RULES[file].includes('15-design-guide'),file);
 // New tasks register one current contract; older contracts keep their behaviour through one table (40 section 5.1).
 assert.match(RULES['00-common.md'],/신규 작업은 계약10으로 등록하며, 기존 작업은 그 계약의 동작을 유지한다\(계약별 차이는 40-paseo-role-workflow 5\.1\)/);
 assert.match(RULES['40-paseo-role-workflow.md'],/신규 작업은 모두 계약10으로 등록한다.*기존 작업은 그 계약의 동작을 유지한다/);
 assert.match(RULES['40-paseo-role-workflow.md'],/\| 5 +\| 화면 선택은 있으나 브레인스토밍과 첫 계획 승인 게이트가 없다/);
 assert.match(RULES['40-paseo-role-workflow.md'],/\| 6 +\| 브레인스토밍과 첫 계획 승인 게이트는 있으나 계획 검증\(reviewer\)과 구현 예약이 없다/);
});

// v3.6 restored specification: protect the entire manual rather than only its title.
test("AC-2: restored foundation, research and discussion requirements", () => {
 const guide=RULES['15-design-guide.md'];
 for(const text of ['외부 기술·도구 선택','2회 이상','최소 근간','완성 상태 한 문장 + 칸 표','①','⑨ 날짜 붙은 결정','칸 / 원본 위치 / 둘 것 / 두지 않을 것 / 쓰기 주체 / 수명','기계로 검사','AGENTS.md 맨 위','근간 개정안','실제 소비자','쿼리 10개 이하','표현 6~10개','원조를 한 단계 추적','직접 해당/인접/일부/방치','그대로 쓰기/포크/기여/직접 구현/추가 조사','URL@전체 커밋','LICENSE 파일 확인','학습 지식은 가설','결과가 없다고 새롭다고 판단하지','코드는 복사하지 않고','하위 에이전트','최대 4개','의존 항목은 다음 차례','결정 요약 양식','위험도 1차 판단','(a)','(b)','(c)','답을 기다리는 질문','오픈소스로 충분','좋네요','그냥 해줘','REQ·AC','plan`은 쓰지 않는다']) assert.ok(guide.includes(text),text);
 assert.doesNotMatch(guide,/한 번에 중요한 결정 하나/);
});

// REQ-15.AC-01b-T1: the fixed mode and plan-review question sentences stay exactly as in base commit f79a8fa.
test("REQ-15.AC-01b-T1: design guide section 5 fixed question sentences match the base commit", () => {
 const guide=RULES['15-design-guide.md'];
 const section=guide.split('## 5. 브레인스토밍 절차')[1];
 assert.ok(section.includes("끝내기 질문은 질문 도구로 낸다. 첫 질문의 제목은 `진행 방식을 선택하세요` 그대로 쓰고 선택지 라벨은 정확히 `일반개발`·`연합개발`·`병렬개발`·`개발 안 함`이다. 같은 질문 도구 호출에 두 번째 질문 `계획 검증을 켤까요?`(header `계획검증`, 선택지 라벨 정확히 `켜기`·`끄기`)를 함께 내며, 첫 답이 연합개발·병렬개발일 때만 적용하고 일반개발·개발 안 함이면 두 번째 답은 무시한다. 검증 여부는 위험도로 자동 설정하거나 추천하지 않는다.\n"));
 assert.ok(section.includes("진행 방식 질문에 브레인스토밍을 제시할 때 라벨은 정확히 `브레인스토밍`이다. 추천과 이유는 설명란에 쓰고 라벨에 `(추천)`을 붙이지 않는다.\n"));
});
