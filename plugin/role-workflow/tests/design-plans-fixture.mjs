/** The fixed example of the brainstorm: one request, finished as a general plan and as a parallel plan. */
export const BASE = 'a'.repeat(40);
export const example = () => ({
  requirements: {
    goal: '문서 정리 도구에 목록 보기와 이름 바꾸기, 사용 안내를 더한다',
    scope: ['tools/docs 아래 명령', '사용 안내 문서'],
    exclusions: ['기존 저장 형식 변경'],
    base: '이 저장소의 main 기준',
    requiredBaseCommit: BASE,
    acceptance: [
      { id: 'AC1', text: '목록 명령이 문서 이름을 정렬해 보여 준다' },
      { id: 'AC2', text: '이름 바꾸기 명령이 대상이 없으면 오류로 끝난다' },
      { id: 'AC3', text: '사용 안내가 두 명령의 예시를 담는다' },
    ],
    checks: [{ id: 'C1', command: 'npm test' }, { id: 'C2', command: 'npm run typecheck' }],
  },
  general: {
    steps: [
      { title: '목록 명령 추가', targets: ['tools/docs/list.ts', 'tools/docs/list.test.ts'], deliverable: '정렬된 목록 출력', covers: ['AC1'], checks: ['C1'] },
      { title: '이름 바꾸기 명령 추가', targets: ['tools/docs/rename.ts', 'tools/docs/rename.test.ts'], deliverable: '대상 없음 오류가 있는 명령', covers: ['AC2'], checks: ['C1', 'C2'] },
      { title: '사용 안내 작성', targets: ['docs/usage.md'], deliverable: '두 명령의 예시', covers: ['AC3'], checks: ['C2'] },
    ],
  },
  parallel: {
    countReason: '명령 둘과 안내 하나가 서로 다른 파일을 쓰므로 세 갈래가 맞다. 안내는 두 명령의 이름을 알아야 해 뒤에 둔다',
    branches: [
      { id: 'A', title: '목록 명령', files: ['tools/docs/list.ts', 'tools/docs/list.test.ts'], dependsOn: [], difficulty: '낮음', deliverable: '정렬된 목록 출력', covers: ['AC1'], checks: ['C1'] },
      { id: 'B', title: '이름 바꾸기 명령', files: ['tools/docs/rename.ts', 'tools/docs/rename.test.ts'], dependsOn: [], difficulty: '보통', deliverable: '대상 없음 오류가 있는 명령', covers: ['AC2'], checks: ['C1'] },
      { id: 'C', title: '사용 안내', files: ['docs/usage.md'], dependsOn: ['B'], difficulty: '낮음', deliverable: '두 명령의 예시', covers: ['AC3'], checks: [] },
    ],
    integration: { order: ['A', 'B', 'C'], checks: ['C1', 'C2'] },
  },
});
export const unavailable = () => {
  const plans = example();
  delete plans.parallel;
  plans.parallelUnavailable = '명령이 한 파일을 함께 고쳐야 해 갈래로 나눌 수 없다';
  return plans;
};
