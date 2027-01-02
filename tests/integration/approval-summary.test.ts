import {describe,expect,it} from 'vitest';
import {callSummary,impactLine,impactSummary,impactText} from '@agent-os/contracts/approval-summary';

const names=['대상 경로','파일 수·크기','Git 추적·미커밋','작업 폴더 참조','심볼릭 링크','하드 링크','프로젝트','자동화'];
describe('what an approval card says first',()=>{
 it('folds a report that found nothing into one remark, never into silence',()=>{
  expect(impactLine(names.map(name=>name+': 확인하지 못함').join('\n'))).toBe('영향 확인 못 함');
  expect(impactLine(undefined)).toBeNull();
 });
 it('keeps every finding and says when a part was not checked',()=>{
  const report=['걸린 부분: rm -rf build','대상 경로: /w/build · 그 외 확인하지 못함','파일 수·크기: 12개 · 3565158 B (확인한 범위, 나머지 확인하지 못함)','Git 추적·미커밋: 추적 3개 · 미커밋 2개','작업 폴더 참조: 1개 (uses.txt) · 나머지 확인하지 못함','심볼릭 링크: 0개 (작업 폴더 내)','하드 링크: 0개 (작업 폴더 내)','프로젝트: 0개','자동화: 1개 (nightly)'].join('\n');
  expect(impactSummary(report)).toEqual({why:'rm -rf build',facts:['/w/build','파일 12개 3.4 MB','미커밋 2개','작업 폴더 참조 1개 (uses.txt)','자동화 1개 (nightly)'],partial:true});
  expect(impactLine(report)).toMatch(/일부만 확인$/);
  expect(impactText(report)).toMatch(/^rm -rf build → \/w\/build · /);   // channels have no other place for the part that asked
 });
 it('says settings in words and leaves every other line in the command',()=>{
  expect(callSummary({tool:'exec',input:'bash ship.sh\n\n# timeoutMs: 600000\n# background: true\n# cwd: /w'})).toEqual({command:'bash ship.sh',settings:['제한 10분','백그라운드','폴더 /w']});
  expect(callSummary({tool:'exec',input:'ls\n\n# host: neo\n# timeoutMs: 1500'})).toEqual({command:'ls\n\n# host: neo',settings:['제한 1.5초']});
  expect(callSummary({tool:'exec',input:'# timeoutMs: 1\nrm x'}).command).toBe('# timeoutMs: 1\nrm x');
  expect(callSummary({tool:'write_file',input:'a\n\n# cwd: /w',truncated:true,redacted:true})).toEqual({command:'a\n\n# cwd: /w',settings:['비밀값 가림','가운데 생략']});
 });
});
