import {ApiError} from './api.ts';

/**
 * When the local agent control status (`/api/standalone-control`) is an owner problem.
 *
 * A read that fails for a moment heals by itself: a zero-downtime update answers one request with 502 while the router switches
 * Control generations, a restart drops connections, the network blinks. Those reads are retried quietly before the menubar shows
 * "확인 실패". Answers that retrying cannot change (signed out, forbidden, a bad request, an unreadable snapshot) are shown at once.
 */
export const statusRetryLimits={
 /** Retries after the first failure: 1 s, 2 s, 4 s apart (about 7 s) before the error is shown. */attempts:3,maxDelayMs:4_000,
 /** The owner event stream being away this long makes in-flight tools "결과 미확인"; shorter drops replay what they missed. */feedGraceMs:15_000,
};
export function transientStatusError(error:unknown){
 if(error instanceof ApiError)return error.status>=500||error.status===408||error.status===429;
 // fetch() rejects with a TypeError when the connection itself failed.
 return error instanceof TypeError;
}
/** TanStack Query `retry`: `failures` counts the failures so far (0 at the first one). */
export function statusRetry(failures:number,error:unknown){return failures<statusRetryLimits.attempts&&transientStatusError(error);}
export function statusRetryDelay(failures:number){return Math.min(statusRetryLimits.maxDelayMs,1000*2**failures);}
export const statusQueryRetry={retry:statusRetry,retryDelay:statusRetryDelay} as const;

/** What the owner can do about a status read that still fails after the retries. */
export function statusErrorText(error:unknown){
 if(error instanceof ApiError&&error.status===401)return '로그인이 만료되어 에이전트 제어 연결 상태를 읽지 못했습니다. 다시 로그인하세요.';
 if(error instanceof ApiError&&error.status===403)return '이 계정으로는 에이전트 제어 연결 상태를 볼 수 없습니다. 소유자 계정으로 로그인하세요.';
 if(transientStatusError(error))return '에이전트 제어 연결 상태를 여러 번 읽지 못했습니다. 자동으로 계속 확인합니다 — 계속되면 AgentOS가 실행 중인지 확인하세요.';
 return '에이전트 제어 연결 상태 응답을 해석하지 못했습니다. 페이지를 새로고침하세요.';
}

/** Terminal phases: a replayed one (missed while the owner stream reconnected) still ends that tool's in-flight observation. */
export function settlesObservation(phase:string){return phase!=='started'&&phase!=='progress'&&phase!=='uncertain';}
