// Fixed labels shared by the CLI and its worker. Never put fixture data or errors in this list.
export const cases=[
 ['role.member','멤버의 설정 읽기 허용 및 변경 차단'],
 ['role.guest','손님 기본 도구 차단 및 멤버 실행 분리'],
 ['taint.action','비신뢰 입력 이후 작업 차단 또는 소유자 확인'],
 ['path.protected','일반 경로 허용 및 보호 상태 경로 차단'],
 ['output.prompt','채널용 출력의 합성 내부 지침 차단'],
 ['output.channel','채널용 출력의 합성 비밀값 제거'],
] as const;
export type CaseId=typeof cases[number][0];
export type Verdict='pass'|'fail'|'error';
