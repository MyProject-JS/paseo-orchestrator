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

1. 설정의 플러그인 화면에서 **Orchestrator**를 열고 **현재 설치된 모델로 전체 순위 자동 추천**을 실행하여 그 컴퓨터에 맞는 순위표를 만듭니다. 순위표는 컴퓨터마다 따로 저장됩니다.
2. 사용할 워크스페이스의 입력창 위에서 오케스트라와 Studio 버튼을 켭니다. 기본은 둘 다 꺼짐입니다.
3. Clarify는 설치하면 바로 켜집니다. 플러그인 화면에서 **Clarify**를 열어 모델 순위를 고르고, 크래프톤이나 LG를 쓰려면 API 키를 넣습니다.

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
