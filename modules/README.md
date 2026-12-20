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
