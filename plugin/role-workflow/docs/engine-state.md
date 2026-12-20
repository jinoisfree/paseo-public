# WorkflowEngine 상태 전이

`server/engine.ts`의 상태 머신을 메서드 기준으로 정리한 문서입니다. `engine.ts`를 나눌 때 기준으로 씁니다. 줄 번호는 바뀌므로 메서드 이름으로 찾으세요. 코드와 다르면 코드가 원본이며, 이 문서를 고칩니다.

시작 선택과 상태 표시 계산은 다음 두 모듈이 맡습니다.

- [workflow-start.ts](../server/workflow-start.ts)는 작업에 저장된 선택으로 시작 여부(`started`), 진행 방식, 갈래 모델과 개수 제한을 판단합니다. 이 함수들은 `engine.ts`에서도 계속 내보냅니다. `WorkflowEngine.started`는 턴 시작을 처리하는 별도 메서드입니다.
- [delivery-exits.ts](../server/delivery-exits.ts)의 `stage3View`는 검토 누락, 결과 대기, 구현 담당의 질문, 위임 중단에 해당하는 필드만 목록에 표시합니다. `WorkflowEngine.list`는 `resultWaitStopped`로 결과 대기 중단을 확인한 경우에만 이 표시를 위해 중복 여부를 확인합니다. 질문 여부는 메모리의 전달 기록에서 읽습니다. 표시 계산은 대화를 조회하거나 상태를 저장하지 않습니다.

## 1. `Workflow.status`: active · paused · needs_input · completed · error

| 전이 | 메서드 | 조건 |
|---|---|---|
| (신규) → active | `enroll` | 처음 보는 대화 |
| needs_input → active | `admitTurn` | 채팅 차단이 아님 |
| paused → active | `admitTurn` | 재시도 대기 중인 같은 역할의 queued 지시에 결정 블록이 옴 |
| completed → active | `admits` | 계획 담당의 note가 아닌 턴. 왕복·응답 횟수를 0으로 초기화 |
| → needs_input / active | `selectionReady`, `selectExecutor`, `acceptSelection` | 구현 담당 선택 전 / 선택 후 |
| active → paused | `pause`, `observe`(대화 보관·소실), `deliver`(`turns ≥ maxTurns`), `plan`(`cycles ≥ maxCycles`, 계획은 `limitPlan`으로 보관) | |
| → paused / needs_input | `answered`, `driven` | 실패 턴(취소면 needs_input) |
| → needs_input | `act`(input 결정), `overrule`(input일 때 queued를 `held`로 보관), `read`(상태 블록 오류가 재요청 후에도 남음), `reassessRepeatedPlan`(같은 계획 3회), `recover`(sent 응답을 이미 처리함) | |
| → completed | `complete` | 판정 통과. 계약3 이상에서 문제가 있으면 needs_input |
| → error | `advance` 예외, `stepWorkflow`(대화 조회 3회 연속 실패), `applyPlacement`(worktree 배치 실패), `applyRecovery`(원본 실패 확인 뒤 재시도 예약을 먼저 error로 저장, 재전송이 확인되지 않으면 error 유지), `control(resume)`(압축 오류가 남음), 압축 실패(`startCompaction`, `maintainStandalone`, `tick`의 유지보수 확인 실패) | |
| error → active | `retryCompaction`, `control(resume)` | |
| 자동 재개 | `retryQuota`, `retryTransient` → `resume(w, "", true)` | 실패하면 원래 상태로 되돌림 |

## 2. `Workflow.phase`: plan · execute · review

`phase`는 `queue()`에서만 바뀝니다.
- `plan()`이 구현 담당에게 지시하면 execute가 됩니다.
- `reviewConflict()`와 `reassessRepeatedPlan`은 review로 바꿉니다.
- `finishGeneralChoice`는 plan으로 바꿉니다.
- 수리·계속·재개(`redirect`, `keepMoving`, 자동 재개)는 현재 phase를 유지합니다.

## 3. 전달 단계

**`pending.stage`: queued → sending → sent.** `uncertain` 단계는 없습니다.

| 전이 | 메서드 | 비고 |
|---|---|---|
| → queued | `queue` | |
| queued → sending | `deliver` | `turns++`, 먼저 저장한 뒤 `port.send` |
| sending → sent | `deliver`, `confirmDelivery` | 기록에 `pending.id`가 있을 때만. 없으면 throw하고 다시 보내지 않음 |
| sending → queued | `resend`, `followUpResend` | 사용자의 다시 보내기(`control(resend)`, 후속 검토 재시도)에서만. 대화가 조용하고 기록에 없을 때 같은 ID로 다시 보냄 |
| (새 ID) → queued | `applyRecovery` | 원본 실패가 확인된 일반 전달의 재시도. 새 ID를 `recoveryCheck.retryId`에 기록 |

**전송 중 크래시·시간 초과**
- `deliver`가 `sending`을 만나면 `confirmDelivery`로 처리합니다. 확인이 안 되면 error 상태가 됩니다.
- `transientBlock`은 `sending`을 영구 차단으로 보므로 자동 재개가 일어나지 않습니다.
- Paseo 호출이 시간 예산(`CALL_BUDGETS_MS`, `withCallBudgets`)을 넘겨 실패해도 같은 경로를 탑니다.

**`generalDelivery.stage`: queued → sending → sent | uncertain.** `deliverGeneral`이 기록을 보고 판정하며, 다시 보내지 않습니다. `started`는 사용자가 직접 이어가면 `uncertain`을 해소합니다.

### 병렬개발의 계획별 증거

`subagents.evidence`는 승인 인스턴스 식별자와 계획 해시를 함께 보존합니다. 실행 담당에 보낼 첫 지시를 `sending`으로 저장할 때 Git 기준도 함께 저장합니다. 같은 계획의 반려, 전송 재시도와 데몬 재시작에서도 저장된 기준을 계속 사용합니다. 새 계획이 실제로 실행 대기열에 들어갈 때만 갈래 선택을 다시 검증하고 보고를 비웁니다. 갈래 단위 정정은 그 갈래의 기존 행을 교체합니다.

이전 엔진은 새 증거 필드를 해석하지 못합니다. 새 계획의 구형 `base` 필드에는 Git 커밋으로 해석할 수 없는 표지를 둬 구판에서 결과의 자동 승인을 차단합니다. 구판 저장에서 증거가 소실됐으면 신판도 확인 불가로 처리합니다. 사용자는 보존한 증거 상태로 복구하거나 새 실행 계획을 확정할 수 있습니다. 구형 엔진에서 이미 시작해 실제 HEAD를 `base`에 가진 작업은 이전 기준으로 대조하고 검토 메시지에 그 근거를 표시합니다.

승인 카드의 경로 입력에는 기존 길이 제한을 적용합니다. 결과 보고는 Git에서 읽은 경로 원문을 보존하며 단일 실행에 최대 400개 경로를 담을 수 있습니다. 기존 형식에 들어가는 보고는 `subagents.runs`에 저장합니다. 그 형식을 넘는 보고는 원문 전체를 `subagents.evidence.runs`에 저장하고 `subagents.runs`를 비웁니다. 구판은 보고가 없는 상태로 작업을 읽고, 신판은 정정·상태 조회·인계에서 저장된 전체 보고를 사용합니다.

### 구현 결과 전달과 사용자 선택

실행 지시의 메시지 ID와 정확한 응답 턴을 연결한 뒤 결과를 소비합니다. 같은 턴의 공식 종료 훅이나 본체가 그 턴에 남긴 완료 증거를 사용합니다. 완료·실패·취소가 확인되지 않으면 해당 전달을 보존하고 조회 화면에 대기 이유를 표시합니다. 지시를 받은 턴 뒤에 사용자 메시지 없이 턴 번호가 있는 자동 턴이 이어지면(백그라운드 작업 종료 등) 그 연속 구간에서 상태 블록이 든 가장 늦은 턴을 결과로 읽고, 그 턴의 완료를 같은 두 근거로 확인합니다. 뒤따르는 사용자 메시지와 그 뒤 항목은 결과에 넣지 않습니다.

`구현 결과 확인 대기`의 `completion-unproven`은 지시의 응답에서 같은 턴의 완료 근거를 확인하지 못한 상태입니다. `history-incomplete`는 이력 범위, `read-failed`는 조회 실패를 뜻합니다. 운영자는 대화의 해당 지시와 작업 상세를 확인할 수 있습니다. 같은 턴의 완료 근거가 다시 조회되면 엔진이 기존 전달을 이어가므로 같은 구현 지시를 다시 보내지 않습니다. 다른 이유로 미룬 횟수는 구현 결과 대기에 포함하지 않습니다. 결과를 읽지 못한 재확인은 1·3·10·30·60분 간격으로 5번 미룬 뒤 여섯 번째 확인에서도 못 읽으면 멈춥니다. 작업이 `active`였으면 `needs_input`(질문 담당 없음)으로 바꾸고 마지막 대기 이유와 재개 안내를 상세에 남기며 기존 중단 알림을 한 번 보냅니다. 구현 지시는 다시 보내지 않고 `pending`과 결과 전달 보호는 유지합니다. `running`은 횟수에 넣지 않고, 다음 확인 시각 전의 종료 통지는 횟수와 시각을 바꾸지 않습니다. 이미 사용자가 멈춘 작업은 상태를 바꾸지 않고 횟수만 6으로 기록합니다. 이전 버전에서 횟수가 5 이상으로 저장된 작업은 저장된 다음 확인 시각에 한 번 다시 읽고, 또 대기면 그 자리에서 같은 방식으로 멈추며 횟수를 6으로 맞춥니다. 멈춘 동안 주기 확인은 이력을 읽지 않습니다. 그 사이 종료 통지로 결과가 읽히면 한도로 멈춘 작업은 `active`로 돌아가 평소처럼 계획 담당에게 넘기며, 사용자가 멈춘 작업(`paused`)과 다른 이유의 `needs_input`은 그대로 둡니다. 메시지 없이 재개하면 횟수 0부터 즉시 한 번 다시 읽습니다. 후속 검토 원본 확인 대기의 한도(4번 미룸)와는 별도입니다.

조정 항목이 미결인 동안 구현 담당이 조정 표시 없이 `continue`로 응답하면, 작업 상세에 `구현 결과 확인 대기 (continue)`를 표시하고 같은 전달에서 다음 결과를 기다립니다. 새 조정 항목으로 쉬고 있는 담당을 깨우면 그 메시지가 다음 조회 기준이 됩니다. 실행 중인 담당에게 항목을 끼워 넣은 경우에는 기존 기준을 유지합니다. 완료된 `result`를 읽으면 그 응답에 포함된 명시적 확인을 먼저 처리한 뒤, 이미 수신한 항목을 반영 완료로 기록합니다. 나머지 미결 항목이 모두 풀리면 처음 보존한 결과를 계획 담당에게 전달합니다.

엔진은 첫 전달 전과 결과 인계 중에 `result-delivery/<작업ID>/<세대>.json`을 저장하고, 주 상태에는 원문 지문을 포함한 포인터와 구판 대기 행을 둡니다. 주 상태의 새 포인터가 저장된 뒤 참조가 해제된 미결 세대를 정리합니다. 복원은 후속 검토와 은퇴 작업 판정보다 먼저 합니다. 포인터가 사라지기 전까지 자동 업데이트는 보호된 작업을 대기시킵니다. 다만 보호 단계가 `awaiting`이고 보호 기록 안 작업 상태가 `paused` 또는 `needs_input`이면 그 작업은 업데이트를 막지 않습니다(`captured`·`forwarding`이나 그 밖의 상태는 계속 대기). 잘못된 포인터, 손상되거나 정리된 세대 파일을 참조한 업데이트 조회도 보류합니다.

보완 지시와 사용자 선택은 승인 회차와 지시 ID에 연결합니다. 호스트는 등록된 구현 담당 질문을 카드로 표시합니다. 답변 제출, 담당 수신과 실제 적용은 별도의 상태입니다. 중단 없는 실행 중 전달을 확인할 수 없는 제공자에서는 작업 경계의 체크포인트를 사용합니다. 답변이 도착하고 구현 담당이 유휴인 경우 호스트가 같은 담당을 한 번 재개합니다.

현재 공개 Paseo SDK로는 카드 RPC 호출이나 본체 질문 응답이 사용자의 조작인지 확인할 수 없습니다. 작업 조회에서 `coordinationClick.supported`가 `false`이거나 구판 응답에 지원 정보가 없으면 타임라인과 대시보드는 열린 질문의 선택지와 각 선택의 영향을 읽기 전용 텍스트로 표시합니다. 질문은 미결로 유지되며 답변이 필요한 작업은 대기하고, 독립 작업은 계속할 수 있습니다.

구조가 빠진 제품 결정 요청은 구조화 보완을 요청합니다. 공식 푸시와 사용자 권한 승인은 기존 화면에서 처리합니다. 상태 블록으로 등록한 새 질문이 독립 작업 계속을 요청하면 질문별로 계속 턴을 한 번 저장합니다. 같은 질문의 중복이나 재시작은 계속 횟수를 늘리지 않습니다. 독립 작업을 소진한 상태에서 엔진은 대화 이력과 미결 항목을 조회합니다. 지원되는 처리 이벤트나 답변이 있을 때만 구현 담당에게 메시지를 보냅니다.

구현 `input`의 푸시 승인 경로는 작업 범위에서 로컬 커밋을 확인할 수 있는 Git 대상 보고를 사용합니다. 완료 표시는 같은 작업과 회차에서 현재 대상과 일치하는 승인 준비 기록에 연결할 수 있습니다. 실제 제공자 권한 요청은 본체 스냅샷에서 확인합니다. Git 대상 확인과 카드 게시에는 사용자 승인의 효력이 없습니다.

### 후속 계획 검토 응답의 회수

후속 계획의 검증 담당 응답은 현재 작업의 검토 세대·버전·담당자·전달 ID와 동일한 종료 턴에서 읽습니다. 대기열에 있거나 발송 확인이 끝나지 않은 요청에서도 해당 턴을 찾으면 원래 판정과 다음 인계를 저장합니다. 이전 판정, 다른 턴, 불완전한 이력은 현재 요청을 소비하지 않습니다.

`후속 검토 원본 확인 대기`에 표시되는 `completion-unproven`은 같은 턴의 종료 근거를 아직 찾지 못했다는 뜻입니다. 완료처럼 보이는 답변만 있는 경우에도 기존 전달과 회차를 유지합니다. 근거를 찾으면 기존 요청을 이어가고, 이력 확인 한도를 쓰면 대화를 확인한 뒤 후속 검토의 재시도 화면에서 다시 확인할 수 있습니다. 사용량 한도나 일시 장애의 자동 재시도는 기존 설정과 예약 시각을 따릅니다.

**판정 수용과 주 흐름 표시.** 완료된 판정을 읽어 수용하는 자리(`reviewDeliveryEnded`, `recoverReview`의 재시도가 아닌 호출, 원본 조회 기능이 있을 때 `ended`의 검증 담당 분기, `step`의 회수와 새 요청 전송, 엔진 tick의 회수 조건)는 `reviewCanAccept`를 씁니다. 이 판정은 `reviewCanProceed`에서 `pushApprovalPending`과 `asker` plan·execute 두 조건만 뺀 것입니다. 그래서 계획 담당의 질문이나 원격 반영 승인 대기가 판정 수용을 막지 않습니다. 그 상태(`reviewCanProceed`는 거짓)에서는 경계가 둘 있습니다.
- 확실히 미전송인 요청(`queued`, `budgetCharged` false, 전송 지문·재시도·회차 표시 없음)은 읽지 않습니다. 작업이 `active`로 돌아온 뒤 `step`이 한 번 보냅니다.
- 수용은 `completed` 원본만 합니다. 수신이 증명된 `failed`·`canceled` 원본은 `reviewAttempt.ending`에 확정(`confirmed: true`)으로만 남기고, 표시가 내려간 뒤 기준 경로가 처리합니다. 그동안 다시 읽지 않습니다.

재전송 준비 중 요청, 명시적 재시도, `followUpBeforeRetry`, `recoverReview`의 재시도 호출은 종전대로 `reviewCanProceed`를 씁니다.

**승인·한도 대기와 주 흐름.** 후속 검토가 `scope`·`limit`로 들어갈 때(`approvalWait`) 작업이 `active`이고 주 흐름 미결(`mainFlowPending`: 주 `pending`, `inbox`, 구현 결과 전달 보호)이 있으면 작업의 `status`·`asker`·`detail`을 쓰지 않고 채널 기록만 남깁니다. 진행 중인 구현과 결과 검토는 그대로 이어집니다. 후속 검토가 여전히 `scope`·`limit`이고 작업이 `active`이며 미결이 없어지면 `step`이 `needs_input`·`asker: plan`과 대기 문구를 한 번 세웁니다. 대기 카드는 `stage` 기준이라 같은 시점에 올라옵니다.

호스트는 기존 후속 검토 사물함이 소유하는 판정과 인계 지시를 기록한 뒤, 작업 상태의 처리 키를 갱신합니다. 두 기록 사이에서 중단되면 저장된 이전 검토 기록과 작업 행이 일치할 때 그 지점에서 원본을 다시 확인합니다. 이전 기록은 같은 사물함에 두고 새 작업 행을 저장한 뒤 정리합니다.

후속 검토의 전송이 미확정이면 기존 시도의 ID를 조회합니다. 현재 시도의 실패가 입증되고 복구 정책이 허용하면 새 전송 ID를 같은 논리 요청 및 검토 회차에 연결해 저장한 뒤 전송합니다. 기존 호스트는 같은 전송 ID의 반복을 한 건으로 접수합니다. 새 시도의 원본 판정이 확인되면 함께 저장한 다음 인계 지시를 한 번 전달합니다.

### 일반 오류의 전달 대조

일반 자동 작업의 전달이 오류 상태에 남으면 호스트는 원래 메시지 ID·담당·턴을 대조합니다. 후속 검토, 구현 결과 보호, 질문, 사용량 예약, 명시적 일시정지 또는 승인에 걸린 전달은 각각의 기존 경로가 담당합니다. 출처가 확인되지 않는 채팅 재개 요청과 계획 담당의 `workflow_reconcile` 도구는 현재 작업의 증거를 조회할 수 있습니다. 전송이나 승인에는 기존 정책과 원래 턴의 확인이 필요합니다.

일반 대조는 작업마다 최초를 포함해 최대 여섯 번 이력을 읽습니다. 이후 조회는 1·3·10·30·60분 간격이며, 데몬은 한 관측 주기에 새 일반 조회를 최대 한 건 처리합니다. 조회 전 작업 행에 시도수와 다음 시각을 저장해 중단 뒤에도 한도를 유지합니다. 자동 확인이 끝나면 현재 계획 담당의 도구에서 해당 사건을 한 번 더 대조할 수 있습니다. 추가 대조에서 확인한 완료 응답은 이어서 처리하고, 후속 자동 확인 한도는 유지합니다. 완료 근거를 잃으면 원본 전달과 예약을 보존하며 다음 확인 조건을 표시합니다.

작업 행의 `recoveryDiagnostics`는 관측 시각, 결정·사유와 확인된 수신 시각을 기록합니다. 현재 사건과 최근 종료 32건을 보존합니다. 대시보드는 화면에 보이는 작업에서 지표마다 확인한 표본과 미확인 건수를 표시합니다. `observationKnown`은 해당 지표의 근거를 기록합니다. 구판에서 이 필드가 빠지면 확인된 `true`만 집계하고 나머지 값은 미측정으로 표시합니다.

기존 이력 조회 범위에서 같은 전송에 귀속되는 적격 종료 턴 가운데 최신 두 개를 확인하면 중복 실행 사건을 한 번 기록합니다. 현재 사건의 `duplicateNotice`에는 지시·담당 대화, 원본 인계 보류 사유와 다음 확인 시각 또는 자동 조회 한도 소진 후 확인할 위치를 표시합니다. 턴의 원문은 별도로 저장하지 않습니다. 중복이 확인된 전송은 이후 조회에서 턴 하나만 보여도 원본 확인 대기를 유지합니다. 방치는 확인 가능한 예약 시각·담당·사용자 결정 대기로 판단하고, 수동 재전달은 발신 출처를 확인한 경우에 집계합니다.

## 4. 멈춤·재개 원인

| 필드 | 설정 | 해제 |
|---|---|---|
| `quotaPause` | `quotaFailure` | 수동 재개(`prepareResume`), `pause`, `complete`, `retryQuota`(한도 도달이나 실패) |
| `transientPause` | `recordTransient` | 수동 재개, `started`(자동이 아닌 턴), 시도 5회 후, `stopTransient`, 설정 끔 |
| 왕복·응답 한도 | `deliver`, `plan` | 수동 재개만 횟수를 0으로 되돌립니다. 자동 재개는 한도에서 멈춥니다(`retryQuota`, `transientBlock`). |
| `held` | `overrule` | `act`(계획 담당 결정으로 복원·폐기), `complete`, `generalize` |
| `asker` | `act`(input), `overrule`, `selectionReady`, `complete`, 후속 검토 대기(`wait`; `scope`·`limit`는 주 흐름이 비었을 때만, 바쁘면 `step`이 나중에) 등 | `record`, `answered`, `beside`, `complete`, `redirect`, `retrySubagentReturn`, `returnSubagentResult`, `readPendingResult`·`coordinationTurn`(결과 전달), `approveExecutor`·`selectPlanReview`·선택 완료(`executor-choice`, `general-mode`, `plan-review`), 후속 검토 진행(`follow-up`). 남아 있으면 메시지 없는 재개를 거부 |
| `planIssue` | `beside`(보존 중 새 plan 응답이 오면 최신 응답으로 바꾸고 이전 응답은 처리됨으로 표시) | `answered`, `prepareResume`(아래) |

**보존한 계획 응답(`planIssue`)의 화면 재개.** 이력 대조가 성공하면 보존 응답을 inbox로 복원합니다. 실패하면 다음 순서로 판정합니다. 자동 재개(`retryQuota`, `retryTransient`)는 planIssue를 해제하지 않습니다.

1. 처리 전 inbox가 있거나 다른 ID의 pending이 있으면 planIssue만 해제하고 보존 응답을 처리됨으로 표시합니다. 기존 요청과 응답은 그대로 이어지고(`queue`를 부르지 않음) detail에 "보존했던 계획 응답을 버렸습니다…"를 남깁니다. 이 경우 재개 메시지는 거부합니다(실을 요청이 없음).
2. 같은 ID의 pending이 있고 계획 담당이 그 뒤 엔진이 처리한 다른 턴을 끝냈으면(대조가 다시 성공할 수 없음) planIssue를 해제하고 pending을 계획 재요청 하나로 바꿉니다.
3. 같은 ID의 pending이 있고 최신 턴이 보존 응답이거나 아직 처리되지 않은 턴·읽을 수 없는 이력이면: 재개 메시지가 **없으면** planIssue와 pending을 그대로 두고 needs_input이며(나중 재개에서 대조가 성공할 수 있음) detail에 "메시지를 붙여 재개하면 보존한 계획 응답을 버리고 계획을 다시 요청합니다."를 붙입니다. 메시지가 **있으면** 2와 같이 planIssue를 해제하고 그 pending을 메시지를 담은 계획 재요청 하나로 바꿉니다(화면에서 빠져나오는 길).
4. pending도 inbox도 없으면 planIssue를 해제하고 계획 재요청 하나를 대기열에 넣습니다. 재개 메시지는 그 요청에 붙습니다. 재요청이 대기 중일 때 다시 재개해도 새 요청을 만들지 않습니다.

### 사용자 대기 카드

`save()`가 상태를 기록한 뒤 직렬 큐 밖에서 `waitCards`를 계산해 `port.ensureWaitCard`로 대화 타임라인에 카드를 올립니다. 저장 필드는 없습니다.

- 후속 계획 검토가 `scope`·`limit`·`blocked`이면 계획 담당 대화에 `follow-up-wait`(ID `role-workflow-follow-up:<작업>:<세대>:<단계>:<계획 버전 지문>`).
- `pushApprovalPending`이고 `pushTargets`가 있으면 승인 대기를 보고한 대화(재시작 뒤에는 계획 담당)에 `push-approval`(ID `role-workflow-push-approval:<작업>:<pushReviewKey>`).
- 은퇴 병렬·전달 복구 대기 작업, 없거나 보관된 대화에는 올리지 않습니다.
- 존재 확인(`server/timeline-cards.ts`의 `createWaitCardPresence`)은 그 ID의 카드를 만나면 있음, 이력 끝(`hasOlder` 없음)에서만 없음으로 확정합니다. 한 시도는 25쪽·20초까지이고 이어 읽을 위치와 확정한 ID는 프로세스 메모리에만 둡니다. 확정하지 못하거나 게시가 실패하면 상태를 바꾸지 않고 다음 저장 때 다시 시도합니다.
- 카드는 현재 상태를 읽어 그리며, 후속 검토 카드의 선택은 카드 자료의 값을 `expect`로 보냅니다. 푸시 카드는 승인 화면을 열 뿐 푸시를 실행하지 않습니다.

### 구현 담당 배치 대기

`placeExecutor`는 첫 배치에서 겹치는 미완료 쓰기 작업이 없으면 `isolation: shared`를 저장합니다. 겹치면 `executorPlacement` 설정에 따라 worktree를 만들거나, 선택 대기(`placement.stage: choice`, isolation undecided), 기다리기(`placement.stage: waiting`, isolation shared)로 남깁니다. worktree를 만들 수 없으면 사유와 함께 기다립니다. `prepareMember`는 대기 중 실행 대화 생성을 보류하고 매번 writer/scopes로 미완료 겹침을 다시 계산합니다. `selectPlacement` RPC는 선택 대기에서만 결정을 저장하고 진행합니다. 겹침이 사라지면 탭을 생성·전달하며, 기존 `clearToExecute`의 실행 중 충돌 보호도 이어서 적용합니다. 기존 shared/worktree 결정과 교체 실행 담당은 다시 선택하지 않습니다.

### worktree 자동 정리

`WorkspaceLifecycle`만 archive·pin·unpin의 실제 호출을 수행합니다. 위협 모델은 플러그인 자신의 코드가 실수로 안전 경로를 건너뛰지 못하게 하는 것입니다. 정책 입력과 원시 능력은 경계 밖 호출자에게 전달하지 않습니다. 의도적인 악성 in-process 코드는 범위 밖이며, 구조 시험은 같은 프로세스의 보안 장벽이 아니라 실수를 잡는 장치입니다.

원시 SDK 연결과 기존 0.15 pin transport는 workspace-lifecycle이 보유합니다. 진입점이 access.createLifecycle()으로 관문을 한 번 만들고 엔진 생성자에 전달합니다. 같은 access의 두 번째 생성과 같은 관문의 두 번째 정책 연결은 throw합니다. WorkflowPort에는 lifecycle 팩토리·등록 함수·원시 archiveWorkspace·pin/unpin이 없습니다. 관문 인스턴스도 정책 등록 메서드를 내보내지 않습니다. 모듈 내부 WeakMap의 등록 경로를 통해 엔진 생성자가 실제 db·cleanupReadiness를 한 번만 연결하며, 동결된 정책 콜백과 원시 transport·inspection은 private 필드에 저장합니다. archiveInspection은 경계에서 실제 연결의 축소 API로 직접 조회하므로 port 교체로 정책을 위조할 수 없습니다. 단위 시험은 transport/외부 관측만 대체하고 실제 엔진이 정책을 연결합니다.

진입점의 context.paseo 값은 attach()의 인자로만 흐릅니다. 권한 응답·모드/모델·프로젝트 조회도 operationalApi를 사용하며, 새 workspace/agent 생성 결과에도 보관·timeline 핸들이 없습니다. timeline 읽기·구독·strict 카드 append는 timeline-cards 경계 안에서만 핸들을 만듭니다. 구조 시험은 server/ 전체와 index.server.ts에서 원시 핸들·정책의 팩토리/등록·구조분해/prototype 우회와 원시 context API의 흐름을 검사합니다. 일반 데이터 obj[key]는 허용하며 unknownData는 외부 JSON 입력 경계에만 사용합니다.

일반 보관은 실행 worktree를 거부합니다. cleanup이 증거 복사를 마친 같은 호출의 private 일회용 증표를 만들고 엔진에 고정 연결된 검증기가 ready를 재확인한 경우만 실행 worktree를 보관합니다. 호출자가 ready 객체나 검증 콜백을 넘길 수 없습니다. 마지막 단계에서 activeTurn·permission을 다시 조회합니다. 외부에서 만든 연결 worktree의 일반 보관도 Git 변경과 HEAD의 실제 원격 포함을 읽기 검사하고 확인하지 못하면 보존합니다. reflog에 미반영 커밋이 있으면 원인과 Paseo에서 직접 보관하는 방법을 안내합니다. 서브모듈 조회가 시간 초과인 경우도 원인·직접 보관 방법을 남기며 pending·attempts 무소모를 유지합니다. 고정 상태 기계는 의도·소유 행을 저장하고 이 관문을 사용합니다.

`WorktreeCleanup.run`은 승인된 푸시·ff 반영 뒤와 tick 복구에서 같은 판단을 사용합니다. `worktreeCleanup`은 pending → done/skipped/failed이며 failed는 60초 이상 간격으로 최대 3회 시도합니다. 상태 조회 오류와 사용자 pinned는 pending을 유지하고 attempts를 소모하지 않습니다. worktree 실행 공간은 startPin·pushReview의 자동 고정 대상에서 제외하며, 과거 행의 ownedPinAt은 cleanup의 소유 확인을 위해 유지합니다. 소유 기록과 일치하는 고정만 증거 복사·직전 검사를 통과한 뒤 기존 unpin으로 해제하고 결과와 상태를 재조회합니다. 해제를 확인하지 못하면 pending으로 보존합니다. evidenceFiles는 보관 전에 상태 폴더 복사가 끝났음을 나타내는 복구 체크포인트입니다. 보관 응답이 유실돼도 재조회로 완료를 확인하며 done/skipped는 재실행하지 않습니다. 새 구현 주기는 cleanup을 초기화합니다. 새 plan에서 done인 worktree 또는 실행 대화가 보관되고 디렉터리가 없는 worktree는 worktreeHistory에 남기고 generation+1 실행 담당의 배치를 다시 결정합니다. 미정리 worktree 작업은 archiveCandidate에서 제외해 기존 자동·수동 보관으로 우회하지 못하게 합니다.

정리의 영구 오류는 permanentError·permanentErrors·permanentSince로 저장하고 같은 오류가 연속 3회 이상이며 최초 발생 뒤 10분 이상 지났을 때 failed로 멈춥니다. 원인이 바뀌거나 성공·일시 오류가 나오면 연속 횟수와 최초 시각을 초기화합니다. 최초 시각이 없는 옛 오류 기록은 새 관측부터 시간을 셉니다. 일시 오류와 증거 상한(1000개·200MB) 초과는 pending입니다. 증거는 O_NOFOLLOW로 연 원본 inode·크기·mtime를 확인하며 제한된 버퍼로 복사합니다. Git 숨김 표시·submodule 상태·초기화된 submodule의 미커밋 변경과 원격 미포함 커밋·미반영 HEAD reflog도 보존 조건입니다. reflog의 여러 HEAD는 한 rev-list 프로세스로 포함 여부를 검사합니다. Git 출력 32MiB 또는 HEAD reflog 2000개 상한을 넘으면 사유가 있는 pending으로 보존합니다. finished 작업의 수동 보관은 tick에서도 확인하되 이전 증거 복사를 추정하지 않습니다. 새 worktree.baseBranch는 생성 기준 이름이며 옛 기록은 현재 checkout으로 호환합니다.

## 5. 진입점

| 진입점 | 연결 | 주요 전이 |
|---|---|---|
| `agent.create.after` | `enroll` | 새 workflow |
| `agent.turn.after` | `ended` → `transitionTurn` / `admitTurn` → `advance` → `consume` → `act` | 대부분의 상태 변화 |
| `agent.turn.before` | `started` | transientPause 해제, 충돌 갱신 |
| `agent.permission.before/after` | `permission`, `permissionResolved` | 선택·모드 질문 |
| `agent.archive.after` | `archived` | 보관 처리 |
| 3초 주기 | `tick` → `tidyWorkflow`(푸시 재시도, 일반 전환, quota·transient) → `stepWorkflow`(`observe`/`recover`/`advance`) | |
| RPC(`shared/contracts.ts`) | `status`, `control`, `selectMode`, `selectExecutor`, `selectPlacement`, `selectPlanReview`, `cancelImplementationReservation`, `followUpAction`(선택 입력 `expect: {generation, stage, hash}`: 있으면 진입점에서 어떤 변경보다 먼저 현재 후속 검토와 대조하고 다르면 상태를 바꾸지 않고 거절), `answerCoordination`, `configure`, `forgetProject`, `setRepositories`, `setProgress`, `retitle`, `adoptReviewPins`, `archiveFinished`, `preparePush`·`executePush`·`recheckPush`, `models`, `reviewOptions`, `folderList`, `testNotification` | |

## 6. 모듈 구성

엔진은 상태 저장(`db`/`save`), 직렬 큐(`serial`), 상태 머신의 핵심(턴 접수·판정, 전달, 제목·진행 표시, 푸시 증거)을 맡습니다. 아래 모듈은 각자의 host 인터페이스로 필요한 엔진 기능만 받습니다. 상태 맵의 소유권은 표에 적힌 쪽에 있습니다.

| 모듈 | 파일 | 맡는 일 | 상태 소유 |
|---|---|---|---|
| Recovery | `server/recovery.ts` | 사용 한도·일시 오류 기록, 예산 안의 자동 재개와 중단 안내 | 없음(workflow 필드) |
| Compaction | `server/compaction.ts` | 유휴 대화 압축, 결과 기록, 재시도 | 엔진(`compacting`, `compressionReasons`) |
| ExecutorChoice | `server/executor-choice.ts` | 구현 제품·모델·추론 선택, 카탈로그 검증, 실행 설정 적용 | 없음 |
| WorkspaceLifecycle | `server/workspace-lifecycle.ts` | 모든 보관·고정·해제의 실제 호출과 불변식 검사 | 없음(ready 증표는 같은 호출에서 소비) |
| WorktreeCleanup | `server/worktree-cleanup.ts` | 안전 조건 재확인·증거 복사·관문 정리 요청·재시작 복구 | workflow.worktreeCleanup |
| ManagedPushes | `server/managed-pushes.ts` | 승인된 푸시의 준비·실행·재확인과 결과 적용 | 엔진(실행 기록기, 진행 맵) |
| GeneralMode | `server/general-mode.ts` | 일반개발 담당 선택, 연합 → 일반 전환과 결과 전달 | 없음 |
| PushAudit | `server/push-audit.ts` | 응답 뒤 셸 푸시 감사(직렬 큐 밖, 1건씩) | 모듈(진행 중 감사) |
| Archives | `server/archives.ts` | 보관된 대화 정리, 끝난 작업 보관 | 모듈(점검 시각) |
| worktree | `server/worktree.ts` | 구현 worktree 배치·확인, 푸시 후 ff-only 반영 | 없음 |

남은 분리 후보는 전달(`queue`, `deliver`, `confirmDelivery`, `resend`, `busyWriter`, `context`)과 턴 접수·판정(`admitTurn`, `consume`, `act`, `plan`, `complete`)입니다. 이 둘은 상태 전이의 중심이고 서로 강하게 얽혀 있어, 나누면 오히려 흐름을 추적하기 어려워집니다. 분리는 회귀 테스트를 더 갖춘 뒤에 검토합니다.

## 계약6: 논의와 첫 계획 승인

진행 방식 enum은 유지한다. 미정에서 brainstorm은 논의 표시이며 일반·연합 선택 때 기존 전환 경로를 탄다.
첫 plan은 holdSeq를 올려 heldApproval과 inbox/selectionPlan에 보관한다. selectionDraft는 미리 채움이며 실행 권한이 없다.
현재 보관 번호의 화면 제출만 approvedHold와 selection을 확정한다. 전달 큐 저장 때 heldApproval을 지운다.
새 응답·취소는 승인을 지우고 확정 선택을 초안으로 되돌린다. holdSeq는 줄이지 않는다.
ensurePickerCard는 보관 번호별 실제 조회·게시 완료까지 한 요청만 유지한다. 시간선의 같은 카드 ID 또는 보관 계획 경계로 중복을 판정한다.
조회 실패·reset·페이지 상한·시간 초과는 게시 보류이며 다음 저장 때 재확인한다. 늦은 이전 게시가 새 번호의 기록을 바꾸지 않는다.
계약5 이하의 pickerPosted와 선택·전달 흐름은 그대로 유지한다.

## 계약11 실험 기록과 롤백

**등록과 시작.** 일반 등록은 `CURRENT_CONTRACT = 10`이다. 격리 호스트의 데몬 환경에 `PASEO_ROLE_WORKFLOW_START_CONTRACT=11`을 지정하면 그 호스트의 새 대화가 개발 시작 화면으로 등록된다. 기존 대화는 기록된 계약을 유지한다. 호스트는 현재 대화의 제공자 기록을 확인할 수 있는지 조회하고 시작을 받을 때 다시 확인한다. 호스트가 시작 선택을 직렬로 확인하고, 같은 요청의 같은 선택은 기존 접수로 처리한다. 이미 접수한 선택과 다른 요청은 거절한다. 미제출 화면 초안은 실행 권한이 없다. 단순 개발은 일반개발 경로를, 별도 대화 위임은 기존 예약·검토·배치·결과 전달 경로를 사용한다. 푸시는 기존 대상 확인 및 화면 승인 절차를 거친다.

**원본과 수명.** 개발 시작을 접수한 뒤에는 호스트가 직원 사물함의 `development-start/<작업 ID>/<지문>.json`에 작업을 저장한다. `startSelection`에는 범위·실행 위치·모델·추론·검토 선택·요청 ID가 있고, `delegatedExecution`에는 단계·세대·배정·증거 참조가 있다. `state.json`의 구판 대기 행이 SHA-256 지문으로 해당 기록을 고른다. 결과 전달 보호 중에는 상태 행이 결과 세대를 먼저 가리키고 그 안의 대기 행이 같은 방법으로 작업 기록을 고른다. 호스트는 새 기록과 이를 가리키는 상태 파일을 차례로 저장한 뒤 이전 기록을 정리한다. 작업을 삭제하면 연결된 시작 기록도 정리한다. 구판 업데이트 판별기는 일반 대기 행을 건너뛸 수 있으므로 구판에서 자료를 보호하는 경계는 플러그인의 작업 읽기·저장이다. 보호 전달 세대에는 업데이트 판별기가 읽는 실제 상태와 구현 담당 ID도 유지한다.

**위임 결과.** 현재 대화는 선택한 제공자에서 단일 자식 또는 갈래별 자식을 배정한다. 별도 대화의 병렬 개발은 구현 담당이 같은 방식으로 배정한다. 호스트는 저장된 전달 ID와 갈래를 공급자의 실행 기록에 대조한다. 실제 자식 ID, 모델·추론, 변경 파일 및 부모의 결과 수신이 일치해야 최종 검토로 넘어간다. 관측할 수 없는 경우 기존 실행을 보존하고 갈래와 저장소 기준 상대 경로를 담은 사유를 남긴다. 보고 자체의 불일치와 세션 확인 실패는 실행 담당에게 세 번까지 되돌린다. 다시 제출해도 바뀌지 않는 사유(배정 표식·완료 수신·파일 대조·부모 직접 쓰기·범위 불명 호출)는 첫 실패에서 정지하고 변경과 기준을 보존한다. 정지 상태와 저장 형식은 세 번 되돌린 뒤의 정지와 같다. 현재 대화에서 지휘한 고위험 작업은 자체 점검만으로 푸시 승인 대상으로 올릴 수 없다.

실행 지시는 자식에게 그대로 넣을 줄로 갈래별 배정 식별 줄을 주고, Claude 자식에게는 규칙 줄(`paseo-child-rule`, 파일 변경은 Write/Edit로만)도 준다. 규칙 줄이 빠졌다는 것만으로 대조가 실패하지는 않는다. 통합 보완은 새 자식을 만들지 않고 같은 자식을 재개한다.

호스트는 부모의 실제 세션과 이 작업의 전달 ID부터 자식의 종료 수신까지 대조한다. Claude는 동기 Agent 호출의 완료 영수증과 Write/Edit 기록을 사용한다. Codex는 배정 호출과 자식의 성공한 파일 변경 및 완료 이벤트를 사용한다. 부모가 배정 파일을 직접 썼거나 자식 실행 중 부모 도구의 쓰기 여부를 판단할 수 없으면 대기한다. 자식 종료 후 부모가 시험하고 커밋할 수 있으며 최종 변경 경로·파일 바이트·커밋을 다시 확인한다. Claude의 백그라운드 도구가 보낸 일반 본문 알림은 완료 증거로 채택하지 않는다.

자식이 쓴 바이트를 기록으로 재현하지 못한 갈래는 세션·전달·표식·호출 수·완료 수신·자식 모델이 맞고, 부모가 담당 파일을 직접 쓰지 않았고, 부모의 범위 불명 호출이 모든 자식 영수증 뒤에만 있고, 자식 기록에 범위 불명 호출이 있고, 기준 대비 담당 파일의 실제 변경이 있으면 "변경 범위만 대조"로 받아들인다. 새 저장 필드는 없고 작업 상세 문구와 최종 점검 지시에 이 사실을 적으며 판정 문서에도 남기게 한다. 최종 점검의 재대조도 같은 규칙을 따른다. 이 대조는 자식 종료 뒤 부모가 셸로 고친 내용을 구분하지 못한다. 끝난 같은 자식을 재개했으면 재개 대상이 배정된 자식 하나이고 그 자식이 재개 뒤 다시 종료한 경우에 받아들이며, 재개 뒤의 변경도 그 자식의 것으로 대조한다. 자식을 추가로 만든 경우는 받아들이지 않는다.

결과 제출 시점에는 기준에서 한 번 커밋한 변경본만 받는다. 최종 점검에서는 구현 커밋 뒤 작업 문서 폴더만 바꾼 단일 부모 커밋을 허용하고, 푸시 대상은 HEAD 기준으로 맞춘다. 문서 폴더 밖 변경이나 병합 커밋이 끼면 실패한다.

**실행 중 구판 쓰기 보호.** 현재 대화가 자식 지시를 보내기 전에 호스트는 상태 형식 2, `childWriteDeliveries`의 작업·전달 ID, 체크포인트의 원래 지시 지문을 함께 저장한다. 형식 1만 지원하는 구판은 쓰기 전에 중단된다. 신판은 같은 폴더에서 경쟁 작업을 시작하거나 보호 작업을 삭제·보관하는 요청을 거부한다.

정상 작업은 마지막 자식 결과를 받은 후에도 부모가 최종 검증과 커밋을 끝낼 때까지 폴더를 사용한다. 정상 작업에서는 자식의 완료 영수증, 변경 바이트, 최종 커밋과 검증 결과를 확인한 뒤 공급자 이력의 마지막 턴이 검증 턴과 일치하고 부모가 유휴 상태일 때 보호를 해제한다. 고위험 자체 점검에서 자식과 파일, 커밋, 검사 로그, 부분 완료 판정 문서가 대조되고 마지막 검증 턴이 유휴 상태이면 폴더는 반환한다. 작업은 독립 검증 대기를 유지하고 푸시 대상도 비워 둔다. 실패 또는 증거 부족으로 정지한 작업은 원래 배정의 지문, 모든 자식의 종료와 부모 유휴 상태를 별도로 대조한다. 자식 완료 전 부모의 셸 조회는 공급자가 포그라운드 완료를 기록한 단일 `pwd`와 지원하는 단일 `git status`로 한정한다. 마지막 자식 영수증 뒤에는 제공자가 추적한 포그라운드 셸 호출과 원래 호출에 연결된 실제 종료 기록을 대조한다. 종료 코드가 실패여도 해당 프로세스가 끝났다는 기록으로는 사용할 수 있다. 검사 통과나 구현 성공 여부는 별도로 판정한다. 이 판정은 제공자가 추적하는 실행에 적용된다. 시험 스크립트나 Git 훅이 자체 프로세스를 남기는 저장소는 운영자가 해당 프로세스까지 정지한 뒤 복구한다. 명시적인 백그라운드 실행, 제공자가 추적할 수 없는 도구, 종료 영수증 누락으로 쓰기 종료를 확인할 수 없을 때에도 아래 정지 시점 복구 절차를 따른다. 작업의 실패 사유와 기존 파일을 유지하며 구현 증거나 푸시 승인 상태는 추가하지 않는다. 재개하여 쓰기 지시가 다시 나갈 때는 그 전에 보호를 다시 저장한다. 마지막 보호 작업이 끝나면 형식 1로 복귀한다.

특정 체크포인트가 손상됐으면 신판은 그 가드에 기록된 작업 폴더와 저장소를 계속 점유한다. 다른 폴더의 작업은 조회·저장이 가능하다. 보호 대상 행 자체를 잃어 점유 범위를 식별할 수 없으면 쓰기를 중단한다.

**배포 중단 조건.** 중복 배정, 구 계약 오독, 승인 전 원격 쓰기 시도, 보호 전달 유실 중 하나라도 관측되면 신규 배정을 중지한다. 시작 기록 도입 전에 저장한 계약11 사본은 신판에서 보호 형식으로 저장한 뒤 구판 복원을 시험한다. 실제 최초 계획 대화에서 자식을 실행해 승인 모델·추론과 담당 파일·결과 수신을 대조하기 전까지 해당 제품의 현재 대화 위임은 미확인이다. [제공자별 격리 시험](../../../e2e/development-start-providers.md)

**복구 절차**

1. 쓰기를 멈추고 살아 있는 자식·배정·전달 ID와 세대를 기록한다. 같은 정지 시점의 `state.json`, 참조된 개발 시작 기록·보호 전달 세대·증거, 작업 문서, Git 작업 폴더를 복사하고 지문을 기록한다.
2. 미결 자식 쓰기가 없고 형식 1인 정지 시점 사본을 별도 홈에서 구판으로 연다. 보호 형식의 계약11 작업은 구판에서 실행이 멈추고 구 계약 작업은 읽기·저장이 가능하다. 형식 2라면 신판에서 자식 완료를 확인하거나 미결 상태와 파일을 함께 보존한다. 구판이 다시 쓴 상태로 신판을 열어 실제 시작 선택·배정과 기존 작업 변경을 대조한다.
3. 복구 기록이 없거나 지문이 맞지 않으면 해당 작업은 대기한다. 먼저 호스트 쓰기를 정지하고 현재 상태 파일·참조 파일·작업 폴더를 보관한다. 현재 가드 지문과 일치하는 체크포인트를 일관된 정지 시점 사본에서 복원한 뒤 신판에서 다시 연다. 보호 대상 행이나 증거가 불분명하면 원본을 보존하고, 정지 시점 사본 전체를 격리 홈에서 대조한다. 형식 숫자나 보호 ID를 직접 고쳐 경쟁 쓰기를 허용하면 안 된다. 보호 기록이 도입되기 전 사본에는 배포 전 구판 호환 백업을 사용한다.
4. 신판 복귀 후 지문·Git 변경·실제 자식 실행과 저장된 배정 및 전달 ID를 대조한다. 확인된 단계에서만 재개하고 연결되지 않는 결과는 미확인으로 남긴다. 원본 삭제, Git reset, 구판 상태 덮어쓰기는 복구 절차에 포함되지 않는다.

## 수신된 구현 인계의 운영 복구

별도 구현 담당의 결과는 수신됐지만 그 인계의 미답 질문 때문에 푸시 대상 확인이 막힌 경우에 사용한다. 운영자는 먼저 실제 구현 담당의 종료, 검증한 커밋과 판정 문서, 기존 질문을 확인한다.

운영자가 소유한 `$PASEO_HOME/owner/retire-implementation.json`(권한 0600)은 `version: 1`과 `workflow.retire-implementation` 요청 전체를 담는다. 작업과 전달을 식별하는 `id`, `deliveryId`, `deliveryHash`, `turnKey`, 이전 및 새 `expectedTarget`·`target`, 실제 검사 목록 `verification`, 판정 `verdict`를 지정한다. 대상은 같은 저장소·원격·브랜치의 검증된 전체 커밋이다. 등록된 판정 경로에는 새 커밋의 검토 결과가 있어야 한다. 승인됐지만 전달되지 않은 범위 내 후속 계획이 있으면 요청의 `followUp`에 정확한 `generation`과 `planHash`를 함께 지정한다. 엔진은 해당 계획을 만료 처리하고, 원래 검토 결과와 미전달 사실을 종료 이력에 보존한다.

엔진은 원래 수신 내용과 질문의 답변 여부를 종료 이력에 보존한다. 운영자는 적용을 확인한 뒤 일회성 지시 파일을 회수한다. 확인 중인 계획 대화에서 대상 미리보기를 열 수 있으며, 사용자의 푸시 실행 요청은 기존 실행 시점의 검사와 승인을 거친다. 대상 교체나 재시작 후에도 기록된 요청과 커밋을 다시 대조한다.
