---
title: 모바일·앱 설치
nav_order: 24
---

# 모바일·앱 설치

Agent OS 웹 데스크탑은 휴대폰 화면에 맞춰 창을 전체 화면으로 열고, 리소스 위젯은 CPU·RAM만 먼저 보여주며 "더 보기"로 펼칩니다.

## 홈 화면에 추가

HTTPS 주소(예: `https://agentos.example.com`)에서 독립 창 앱을 만들 수 있습니다.

| 기기 | 방법 |
|---|---|
| iOS Safari | 공유 → 홈 화면에 추가 |
| Android Chrome | 앱 설치 |

## 오프라인 동작

서비스 워커(`apps/web/public/sw.js`)는 정적 `/assets/*`와 오프라인 앱 셸만 캐시하고 API·터미널·컴퓨터·MCP·로그인 응답은 저장하지 않습니다. 오프라인에서는 화면 틀만 열리고 데이터는 서버 연결이 필요합니다.

App Store/Play 배포용 네이티브 래퍼는 아직 없습니다.
