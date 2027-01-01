# Paseo 오케스트라, Studio, Clarify

[Paseo](https://paseo.sh)용 플러그인 세 개를 담은 저장소입니다. Paseo 0.22.4 이상이 필요합니다.

| 플러그인 | 하는 일 | 설치 주소 |
| --- | --- | --- |
| **오케스트라** (`paseo-orchestrator`) | 작업 유형별 순위표에 따라 모델을 고르고, 한도가 찼거나 계속 실패한 모델은 건너뜁니다. [설명](OVERVIEW.md) | `git:MyProject-JS/paseo-orchestrator` |
| **Studio** (`paseo-studio`) | 게임 제작처럼 큰 요청을 분야별 팀장과 작업자에게 나누어 병렬로 처리합니다. [설명](paseo-studio/OVERVIEW.md) | `git:MyProject-JS/paseo-orchestrator:paseo-studio` |
| **Clarify** (`paseo-clarify`) | 급하게 친 글을 작은 모델이 하려는 말이 또렷하게 정리한 뒤 에이전트에게 보냅니다. [설명](paseo-clarify/OVERVIEW.md) | `git:MyProject-JS/paseo-orchestrator:paseo-clarify` |

필요한 것만 설치해도 됩니다. Studio만 설치해도 동작하지만, 한도 회피와 GPU 대기 같은 기능은 오케스트라가 함께 있어야 적용됩니다.

## 설치

### 명령으로 설치

```sh
paseo plugin install git:MyProject-JS/paseo-orchestrator
paseo plugin install git:MyProject-JS/paseo-orchestrator:paseo-studio
paseo plugin install git:MyProject-JS/paseo-orchestrator:paseo-clarify
```

Windows에서 `paseo` 명령을 찾을 수 없다면 PowerShell에서 앱에 들어 있는 실행 파일을 사용합니다.

```powershell
$paseo = "$env:LOCALAPPDATA\Programs\Paseo\resources\bin\paseo.cmd"
& $paseo plugin install git:MyProject-JS/paseo-orchestrator
& $paseo plugin install git:MyProject-JS/paseo-orchestrator:paseo-studio
& $paseo plugin install git:MyProject-JS/paseo-orchestrator:paseo-clarify
```

### 앱 화면에서 설치

설정의 플러그인 화면에서 메뉴를 열어 **소스에서 설치**를 고르고, 위 표의 설치 주소를 한 번에 하나씩 붙여 넣습니다.

Paseo 0.23부터는 같은 창에서 설치할 호스트를 고릅니다. 이미 설치된 호스트는 선택을 해제합니다.

플러그인 페이지에 **설치 불가, (호스트)의 로컬 플러그인**이라고 나오면, 그 플러그인이 다른 호스트의 폴더에서 직접 실행 중이어서 앱이 설치 주소를 알 수 없는 상태입니다. 설치 버튼 대신 **소스에서 설치**에 주소를 붙여 넣으면 됩니다. 한 호스트라도 주소로 설치하면 그다음 호스트부터는 설치 버튼이 나옵니다.

## 설치한 뒤

1. 오케스트라는 기본 순위로 바로 시작할 수 있습니다. 순위 자체를 바꾸려면 설정의 플러그인 화면에서 **Orchestrator → 현재 설치된 모델로 전체 순위 자동 추천**을 실행하고 미리보기를 확인한 뒤 적용합니다. 순위표는 컴퓨터마다 따로 저장됩니다.
2. 사용할 워크스페이스의 입력창 위에서 오케스트라와 Studio 버튼을 켭니다. 기본은 둘 다 꺼짐입니다.
3. Clarify는 설치하면 바로 켜집니다. 플러그인 화면에서 **Clarify**를 열어 모델 순위를 고르고, 크래프톤이나 LG를 쓰려면 API 키를 넣습니다.

## 오케스트라에 새 AI를 연결하면

Paseo에서 공급자가 사용 가능한 상태가 되면 다음 작업 배정부터 새 모델을 평가합니다. 기본 순위와 새로 자동 추천을 적용한 순위에는 저장 목록 밖의 모델 중 작업에 맞는 모델을 한도 지갑별로 한 개씩 예비 후보로 붙입니다. 저장한 순서는 유지되며, 자동 후보는 연결이 끊기면 빠집니다. 한도와 최근 실패, 도구 지원, 다른 회사 모델 우선 검수 규칙은 예비 후보에도 적용됩니다.

- 입력창의 **오케스트라** 메뉴와 설정의 작업별 순위에 자동 예비 모델도 이름과 순위 번호가 표시됩니다. 예를 들어 저장된 후보가 3개이면 자동 후보는 4순위부터 이어지고 이름 옆에 **(자동)** 이 붙습니다. 작업을 펼칠 필요 없이 열린 화면에서 30초마다 갱신됩니다.
- **Orchestrator → 작업별 모델 순위**에서 연결한 호스트 이름과 자동 후보를 포함한 공급자별 작업 수를 확인합니다. 휴대폰에서 이전 순위가 보이면 같은 호스트인지 확인하고 **새로 읽기**를 누릅니다. 이 버튼은 저장된 순위를 바꾸지 않습니다.
- 설정 버전 8부터 기본 작업 27개 모두에 GPT가 1~3순위로 포함됩니다. Codex가 준비되지 않은 호스트에서는 배정할 때 건너뜁니다.
- 이전에 직접 편집한 순위에는 저장한 모델만 사용합니다. 기존 설정에서는 과거의 자동 추천과 직접 편집을 구분할 수 없어 기본 순위와 다르면 같은 방식으로 보호합니다. 해당 작업에서 **이 작업에 자동 예비 후보 사용**을 켜면 자동으로 보충합니다.
- 후보를 직접 편집하면 그 작업의 자동 보충이 꺼집니다. 전체 기능은 **모델 자동 추천 → 새 모델을 자동 예비 후보로 사용**에서 끌 수 있습니다.

## 미등록 작업과 담당 모델 확인

총괄이 작업을 위임할 때 분야를 생략하거나 `auto` 또는 등록되지 않은 분야명을 보내면, 오케스트라는 작업 제목과 필요할 경우 지시문의 앞부분을 읽어 분류합니다. Blender처럼 등록된 항목에 해당하면 저장 순위와 전용 도구, 동시 실행 제한을 그대로 적용합니다. 여러 항목에 걸치는 모호한 분야명은 정확한 항목을 다시 요청합니다.

PCB·회로와 CAD·기구 설계는 추론·코딩·시각 능력 등을 기준으로 그때 사용 가능한 모델의 순위를 정합니다. 점수가 비슷하면 고성능 GPT를 우선합니다. 그 밖의 미분류 작업에는 모델 설명과 일치하는 전문 용어를 반영합니다. 이 순위는 추정치이며 설정에 저장되지 않습니다. **새 모델을 자동 예비 후보로 사용**을 끄면 미등록 작업의 자동 배정도 꺼집니다.

작업 중에는 입력창 위 **오케스트라** 버튼에 담당 모델이 나옵니다. 여러 작업자가 동시에 실행되면 대표 모델과 나머지 인원수를 표시합니다. 버튼을 누르면 **이 대화의 담당 모델**에서 총괄과 작업자별 모델, 작업명, 배정 순위와 상태를 볼 수 있습니다. 표시는 앱의 에이전트 상태를 사용하므로 별도 AI 호출이나 채팅 알림이 필요 없습니다. 작업 종료 표시는 검증 통과를 뜻하지 않습니다.

## 업데이트

```sh
paseo plugin update paseo-orchestrator
paseo plugin update paseo-studio
paseo plugin update paseo-clarify
```

오케스트라와 Studio는 함께 업데이트하는 것을 권합니다. 오케스트라가 오래된 버전이면 Studio는 순위표만 사용합니다.

## 개발

루트가 오케스트라이고, `paseo-studio` 폴더가 Studio, `paseo-clarify` 폴더가 Clarify입니다. 각 폴더에서 실행합니다.

```sh
npm install
npm run typecheck
npm test
```
