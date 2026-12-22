# 웹 검색

설정 → **웹 검색**에서 링크 엔진의 순서를 바꾸거나 개별 엔진을 끌 수 있습니다. 기본 순서는 Brave → Tavily → Ollama Cloud → SearXNG → Google 검색(Gemini) → DuckDuckGo(HTML)입니다. 앞 엔진이 실패하거나 결과가 없으면 다음 엔진으로 넘어갑니다. 202·403·429 응답을 받은 엔진은 `Retry-After`까지(없으면 5분) 쉬고, API 키가 401로 거부되면 설정이나 연결 키가 바뀔 때까지 쉽니다. 소유자의 엔진별 테스트는 대기와 캐시를 건너뜁니다.

- `links`: 출처 링크가 필요할 때 사용합니다. 직접 지정한 링크 엔진만 쓰려면 장애 전환을 끄세요.
- `deep`: 사용 가능한 앞쪽 엔진 최대 세 개를 동시에 조회합니다. 중복 주소를 합쳐 결과별 검색 엔진을 표시합니다.
- `answer`: 빠른 사실 확인용입니다. 자동 순서는 Gemini → Perplexity → OpenAI → Claude로 그대로이며, 모두 실패하면 링크 검색을 사용합니다.

DuckDuckGo는 키 없이 사용할 수 있고 다른 엔진은 소유자가 설정하거나 연결해야 합니다. Ollama Cloud는 전용 키 또는 연결된 Cloud API 키를 사용하며, 로컬 Ollama는 사용하지 않습니다. Google 검색은 Gemini API 키 연결의 [Google Search grounding](https://ai.google.dev/gemini-api/docs/google-search)을 사용합니다. 신규 가입이 종료되고 2027-01-01에 서비스가 끝나는 Google Custom Search JSON API는 사용하지 않습니다. API 요청은 요금이 발생할 수 있습니다. 특히 OpenAI·Anthropic 검색은 답변형에만 사용되며 링크·심층 검색에는 포함되지 않습니다.

새 링크 설정과 Ollama 키는 구버전이 읽는 `web-search.json`과 분리됩니다. v0.1.48로 돌아가도 기존 파일의 키를 계속 읽을 수 있습니다.
