# Gemini API 비용 보고: Google Cloud 결제 내보내기

**AI 프로바이더 → Gemini → Gemini BigQuery 비용 보고**는 Cloud Billing에서 BigQuery로 내보낸 비용을 통화별로 합계합니다. Gemini 추론 키나 Antigravity 로그인은 사용하지 않습니다. AgentOS는 내보내기를 설정하거나 프로젝트·데이터 세트·뷰를 만들지 않습니다.

## 소유자 설정

1. 결제 계정 관리자가 [표준 사용량 비용 내보내기](https://cloud.google.com/billing/docs/how-to/export-data-bigquery-setup)를 미리 설정합니다.
2. 추적할 Gemini 프로젝트와 서비스/SKU를 정확한 ID로 제한한 BigQuery 보고 뷰를 준비합니다. 뷰에는 [표준 내보내기 구조](https://cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage)의 `usage_start_time` (TIMESTAMP), `currency` (STRING), `cost`, `credits[].amount`가 필요합니다. 다른 서비스까지 포함하는 전체 내보내기 테이블을 그대로 지정하지 않습니다.
3. 조회용 Google 주체에는 쿼리 프로젝트의 `bigquery.jobs.create`(예: BigQuery Job User)와 지정 뷰를 읽는 최소 권한만 부여합니다. 가능하면 [승인된 뷰](https://cloud.google.com/bigquery/docs/authorized-views)를 써서 원본 결제 테이블의 읽기 권한은 주지 않습니다.
4. 해당 주체로 발급한 단기 Google OAuth 액세스 토큰의 SecretRef를 등록합니다. 토큰을 채팅이나 설정 화면에 직접 붙여넣지 않습니다. AgentOS는 액세스 토큰을 자동 갱신하지 않으므로 만료 시 참조 대상에서 새 토큰으로 교체합니다.
5. 보고 뷰 `project.dataset.view`와 그 BigQuery 위치(예: `US`)를 저장하고 수동으로 조회합니다. 표시된 청구 바이트 상한은 **쿼리당** 제한이며, 금액 상한 또는 무료 보장이 아닙니다.

보고서는 완료된 UTC 날짜를 기준으로 최근 1·7·30일의 **총비용**, **적용 크레딧**(내보내기에 기록된 부호 유지), **크레딧 반영 비용**을 통화별로 구분합니다. 내보내기가 지연될 수 있습니다. 적용 크레딧은 잔여 선불 잔액이 아니며, API 키별 토큰은 이 보고에 포함되지 않습니다. 토큰은 AgentOS 연결별 자체 집계에서 확인합니다.
