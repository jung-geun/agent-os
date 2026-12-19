import {expect,test} from 'vitest';
import {z} from 'zod';
import {QueryClient} from '@tanstack/react-query';
import {ApiError} from '../../apps/web/src/api.ts';
import {settlesObservation,statusErrorText,statusQueryRetry,statusRetry,statusRetryDelay,statusRetryLimits,transientStatusError} from '../../apps/web/src/standalone-control-model.ts';
import {EffectorFence} from '../../apps/control/src/control-generation.ts';

/*
 * "호스트 연결 확인 실패 — 에이전트 제어 연결 상태를 읽지 못했습니다": during a zero-downtime update the new generation fenced
 * GET /api/standalone-control (503 "새 버전 준비 중") until the old one ended, and the web showed every failed 5-second poll at once.
 */
const unavailable=(status=502)=>new ApiError('request_failed','서버가 요청을 처리하지 못했습니다 ('+status+').',status);

test('the owner status read stays open while a new generation waits for the old one; its writes and agent control stay fenced',()=>{
 const fence=new EffectorFence(false);
 expect(fence.blocks('GET','/api/standalone-control')).toBe(false);
 expect(fence.blocks('GET','/api/standalone-control?x=1')).toBe(false);
 expect(fence.blocks('DELETE','/api/standalone-control/fake-connection')).toBe(true);
 expect(fence.blocks('POST','/internal/external/control')).toBe(true);
 expect(fence.blocks('GET','/internal/external/control')).toBe(true);
 expect(fence.blocks('GET','/api/vm/sandboxes')).toBe(true);
});

test('only failures that heal by themselves are retried, a bounded number of times',()=>{
 for(const error of [unavailable(),unavailable(503),unavailable(500),new ApiError('request_failed','시간 초과',408),new ApiError('rate_limited','잠시 뒤',429),new TypeError('Failed to fetch')])
  expect(transientStatusError(error),String(error)).toBe(true);
 for(const error of [new ApiError('unauthorized','x',401),new ApiError('forbidden','x',403),new ApiError('bad_request','x',400),new ApiError('not_found','x',404),new z.ZodError([]),new Error('x')])
  expect(transientStatusError(error),String(error)).toBe(false);
 expect([0,1,2,3].map(failures=>statusRetry(failures,unavailable()))).toEqual([true,true,true,false]);
 expect(statusRetry(0,new ApiError('unauthorized','x',401))).toBe(false);
 expect([0,1,2,3].map(statusRetryDelay)).toEqual([1000,2000,4000,statusRetryLimits.maxDelayMs]);
});

test('a status read that fails briefly resolves without an error; one that keeps failing errors after the retries',async()=>{
 const client=new QueryClient();
 try{
  let calls=0;
  const value=await client.fetchQuery({queryKey:['brief'],queryFn:async()=>{calls++;if(calls<3)throw unavailable();return 'ok';},...statusQueryRetry});
  expect(value).toBe('ok');expect(calls).toBe(3);
  let failing=0;
  await expect(client.fetchQuery({queryKey:['lasting'],queryFn:async()=>{failing++;throw unavailable();},retry:statusQueryRetry.retry,retryDelay:0})).rejects.toBeInstanceOf(ApiError);
  expect(failing).toBe(1+statusRetryLimits.attempts);
  let signedOut=0;
  await expect(client.fetchQuery({queryKey:['signed-out'],queryFn:async()=>{signedOut++;throw new ApiError('unauthorized','x',401);},...statusQueryRetry})).rejects.toBeInstanceOf(ApiError);
  expect(signedOut).toBe(1);
 }finally{client.clear();}
},20_000);

test('the remaining errors say what to do',()=>{
 expect(statusErrorText(new ApiError('unauthorized','x',401))).toMatch(/다시 로그인/);
 expect(statusErrorText(new ApiError('forbidden','x',403))).toMatch(/소유자 계정/);
 expect(statusErrorText(unavailable())).toMatch(/자동으로 계속 확인.*AgentOS가 실행 중인지/);
 expect(statusErrorText(new z.ZodError([]))).toMatch(/새로고침/);
});

test('a replayed end settles an in-flight tool; a replayed start or progress does not',()=>{
 for(const phase of ['completed','dispatched','applied','rejected','expired','failed','cancelled'])expect(settlesObservation(phase),phase).toBe(true);
 for(const phase of ['started','progress','uncertain'])expect(settlesObservation(phase),phase).toBe(false);
});
