# 설비 틀

[설치기](../scripts/setup.py)의 `module_plan`은 [`equipment.plan`](../scripts/equipment.py)을 호출해 설치 대상을 정한다.
선택한 프로필의 권장 설비와 사장 지시서(`owner/policy.json`)의 `decisions.modules`에 등록된 설비를 함께 검토한다.
사용자가 정한 `enabled` 값을 우선하며, 결정이 없으면 새 설치에서만 프로필의 권장 설비를 허용한다.
허가된 설비도 각 `module.json`에 정의된 충돌이 있거나 의존 설비·버전 조건을 충족하지 못하면 제외한다.

실행기는 토큰·CLI만 선택한다. 제공자 env의 홈·권한·모델은 바꾸지 않는다.
Claude에는 금고에서 선택한 `PASEO_CLAUDE_KEYCHAIN_SERVICE`·`PASEO_CLAUDE_KEYCHAIN_ACCOUNT`를 전달한다.
제품 내장 CLI, Homebrew(Apple silicon·Intel), PATH 순으로 찾으며 없으면 한국어 오류를 낸다.
Paseo는 `PASEO_APP`(기본 `/Applications/Paseo.app`) 내장 CLI만 쓴다.
계정 전환은 명시적인 `use`만 수행하며, 템플릿이나 이 문서를 읽는 것으로 설치·로그인·재시작은 일어나지 않는다.

설치기는 설치할 파일을 정할 때 각 `module.json`을 [공용 스키마](../plugin/role-workflow/shared/presets/schemas/module.schema.json)로 검증한다.
`target`의 `$INSTALL_ROOT`는 `$PASEO_HOME/airport`로, `$LAUNCH_AGENTS`는 `~/Library/LaunchAgents`로 바꾼다. 같은 공용 런타임 파일은 한 번 설치한다.
현재 실행 예: `python3 modules/claude-launcher/launcher.py --version`.

## 시험용 컴퓨터 (test-host)

프로젝트의 시험 명령을 시험용 컴퓨터로 보내 돌린다. 설치와 설정은 [README](../README.md#시험용-컴퓨터선택-설비), 언제 쓰는지는 모든 프로젝트에 적용되는 [규칙 5.7](../plugin/role-workflow/rules/20-implementation.md#57-시험-실행-위치)을 따른다.
설치 위치는 `$PASEO_HOME/airport/modules/test-host/test-host.py`(`PASEO_HOME` 기본값 `~/.paseo`)다.

```
test-host.py run [--project DIR] [--cwd SUB] [--screen] [--local] [--jobs N]
                 [--exclude PATHSPEC]… [--setup 'SHELL'] -- 명령 인자…
test-host.py status | on | off
```

예:

```sh
python3 "${PASEO_HOME:-$HOME/.paseo}/airport/modules/test-host/test-host.py" run \
  --setup '[ "$TEST_HOST_PLACE" = local ] || npm ci --ignore-scripts' -- npm test
```

- `--project`는 프로젝트 폴더, 기본은 지금 폴더다. `--cwd`는 그 안에서 준비와 명령을 돌릴 하위 폴더다. `--local`은 이번만 이 컴퓨터에서 돌린다.
- `--screen`은 화면이 필요한 시험을 표시한다. 설정한 시간이고, 전원이 연결돼 있고, 접속 계정의 화면이 켜진 채 잠기지 않았고, 10분 동안 입력이 없을 때만 시험용 컴퓨터에서 돈다. 도중에 어긋나면 멈추고 이 컴퓨터에서 처음부터 돌린다.
- `--setup`은 의존성 설치 같은 준비이며 `/bin/bash -c`로 돈다. 명령은 셸을 거치지 않고 인자 그대로 실행한다. 이 컴퓨터에서 돌 때도 원래 프로젝트 폴더에서 준비와 명령을 똑같이 거치므로, `npm ci` 같은 준비는 그 폴더의 `node_modules`를 다시 만든다. 이를 피하려면 예처럼 `TEST_HOST_PLACE`가 `local`일 때 건너뛴다.
- 준비와 명령의 표준 입력은 비어 있다. `PATH` 뒤에는 `$HOME/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`이 붙는다.
- Paseo 대화에서 돌리면 시험용 컴퓨터에서 도는 동안 왼쪽 목록의 그 작업 공간에 배지가, 그 대화의 입력창 위에 경과 시간이 표시된다. 이 표시를 지원하는 Paseo에서만 보이며, 이 컴퓨터에서 돌 때는 표시하지 않는다.
- 시험용 컴퓨터가 잠들어 있으면 깨운다. 접속될 때마다 그 컴퓨터가 같은 망에서 쓰는 주소를 기억해 두었다가, 다음 실행에서 접속과 동시에 그 주소의 SSH 포트에도 연결을 걸고 10초 동안 접속을 되풀이한다. 다른 망에 있으면 깨우지 못하고 이 컴퓨터에서 돈다. `--screen`이면 깨우지 않는다.
- 시험하는 동안 시험용 컴퓨터를 잠들지 않게 붙잡는다. 전원이 연결됐을 때만 듣고, 화면은 켜지 않으며, 실행이 끝나거나 끊기면 풀린다. 파일을 보내다 끊겨 시험을 시작하지 못해도 2분 안에 풀린다.
- `status`는 상태를 보여 주고 `on`·`off`는 시험용 컴퓨터 사용을 켜고 끈다.

| 환경 변수 | 값 |
| --- | --- |
| `TEST_HOST_PLACE` | `remote`(시험용 컴퓨터) 또는 `local`(이 컴퓨터) |
| `TEST_HOST_WORK` | 그 실행의 임시 폴더 |
| `TEST_HOST_JOBS` | 동시에 돌릴 수. `--jobs`가 우선하며, 없으면 시험용 컴퓨터는 논리 코어 수, 이 컴퓨터는 절반 |

종료 코드는 시험 명령의 코드 그대로다. 그 밖에 사용법 오류는 2, 이 컴퓨터에서도 준비에 실패하면 3, 사용자가 중단하면 130이다.
시험이 실패하면 그 결과가 답이며 다시 돌리지 않는다. 접속·준비에 실패하거나, 시험용 컴퓨터에 그 명령이 없거나, 도중에 끊기면 이 컴퓨터에서 처음부터 돌린다.
시험용 컴퓨터의 출력은 끝난 뒤에 표준 오류까지 합쳐 표준 출력으로 나온다. 표준 출력의 마지막 줄은 `시험용 컴퓨터에서 돌림` 또는 `이 컴퓨터에서 돌림(이유)`다.

보내는 것은 Git이 추적하는 파일과 아직 추적하지 않는 파일(커밋하지 않은 변경 포함), HEAD까지의 기록이다. 무시 파일은 보내지 않는다. `--exclude`로 준 경로는 작업 파일에서만 빠진다. 이미 커밋한 내용은 기록에 담겨 함께 가고, 시험 쪽에서는 지운 파일로 보인다. 하위 모듈이 있거나 커밋이 없는 저장소와 Git 저장소가 아닌 폴더는 이 컴퓨터에서 돌린다.

시험용 컴퓨터에서는 차단을 걸고 돌린다. 이 컴퓨터에서 돌 때는 걸지 않는다.

- 막는 것: 허용 목록 밖의 시스템 서비스(창·클립보드·알림·소리·AppleScript·다른 앱 실행 포함), 사용자의 Desktop·Documents·Downloads·iCloud·다른 앱 보관함과 외장 디스크의 내용 읽기·쓰기. `--screen`이면 다른 앱 실행·작업 등록·AppleScript만 막는다.
- 실수로 화면을 쓰는 것을 막는 장치이며, 악의적인 우회를 막는 보안 경계가 아니다.
- `open`으로 앱을 띄우는 시험은 `--screen`을 붙여도 실패한다.
- 차단 안에서는 `sandbox-exec`를 겹쳐 쓸 수 없다. Swift 시험은 `--screen`일 때도 `swift test --disable-sandbox`로 돌린다.
- 브라우저를 띄우는 시험은 이 컴퓨터에서 돌린다.
