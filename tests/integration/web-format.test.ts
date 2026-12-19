import {describe,expect,it} from 'vitest';
import {binaryBytes,connectionStateLabels,decimal1,errorText,gib,monthDayTime,shortDateSeconds,shortDateTime,splitList,when,whenShort} from '../../apps/web/src/format.ts';

// The shared helpers replaced per-screen copies; each case pins them to the copy they replaced, so no screen's text changes.
const samples=['2026-12-19T03:04:05.000Z','not a date','',null,undefined] as const;
const guarded=(empty:string,style?:Intl.DateTimeFormatOptions)=>(value:string|null|undefined)=>{if(!value)return empty;const date=new Date(value);return Number.isNaN(date.getTime())?value:date.toLocaleString('ko-KR',style);};
const plain=(empty:string,style?:Intl.DateTimeFormatOptions)=>(value:string|null|undefined)=>value?new Date(value).toLocaleString('ko-KR',style):empty;

describe('web format helpers',()=>{
 it('errorText: the message of an Error, otherwise the fallback',()=>{
  expect(errorText(new Error('boom'))).toBe('boom');
  expect(errorText('text')).toBe('요청을 처리하지 못했습니다.');
  expect(errorText(undefined,'다른 문구')).toBe('다른 문구');
 });
 it('when matches the guarded copies (raw text for a non-date) and the plain ones (Invalid Date)',()=>{
  for(const value of samples){
   expect(whenShort(value)).toBe(guarded('—',{dateStyle:'short',timeStyle:'short'})(value));
   expect(when(value,{empty:'없음',style:shortDateSeconds})).toBe(guarded('없음',{dateStyle:'short',timeStyle:'medium'})(value));
   expect(when(value,{empty:'',style:monthDayTime})).toBe(guarded('',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})(value));
   expect(when(value)).toBe(guarded('—')(value));
   expect(when(value,{keepRaw:false})).toBe(plain('—')(value));
   expect(when(value,{empty:'아직 없음',keepRaw:false})).toBe(plain('아직 없음')(value));
   expect(when(value,{empty:'',style:shortDateTime,keepRaw:false})).toBe(plain('',{dateStyle:'short',timeStyle:'short'})(value));
  }
  expect(when('not a date',{keepRaw:false})).toBe('Invalid Date');
  expect(when(0,{empty:'없음',keepRaw:false})).toBe(new Date(0).toLocaleString('ko-KR'));
 });
 it('numbers and bytes keep their old text',()=>{
  const old=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
  const loop=(units:string[])=>(value:number)=>{if(value<1024)return old.format(value)+' B';let size=value/1024,index=0;while(size>=1024&&index<units.length-1){size/=1024;index++;}return old.format(size)+' '+units[index];};
  for(const value of [0,1,512.25,1023,1024,1536,10*1024**2+7,3.3*1024**3,5*1024**4,9*1024**5,1234567.89]){
   expect(decimal1.format(value)).toBe(old.format(value));
   expect(binaryBytes(value)).toBe(loop(['KiB','MiB','GiB','TiB'])(value));
   expect(binaryBytes(value,'KB')).toBe(loop(['KB','MB','GB','TB'])(value));
   expect(gib(value)).toBe((value/1024**3).toLocaleString('ko-KR',{maximumFractionDigits:1})+' GiB');
  }
 });
 it('splitList and the connection state labels',()=>{
  expect(splitList(' a, b\n\tc,,a ')).toEqual(['a','b','c','a']);
  expect(splitList(' a, b\n\tc,,a ',true)).toEqual(['a','b','c']);
  expect(splitList('  ')).toEqual([]);
  expect(connectionStateLabels).toEqual({off:'꺼짐',connecting:'연결 중',ready:'연결됨',error:'오류'});
 });
});
