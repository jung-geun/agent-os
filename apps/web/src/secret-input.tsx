import {useState} from 'react';
import {api} from './api.ts';
import './secret-input.css';

/*
 * A secret field that takes either the secret itself (직접 입력) or a SecretRef (참조) the server resolves when it needs the value
 * (apps/control/src/secret-ref.ts, docs/secret-refs.md): env:NAME, file:/abs/path, keychain:service/account, op://vault/item/field.
 * The field's value is the string that is saved: the secret, or the whole reference. The 확인 button asks the server to resolve a
 * reference once (POST /api/secrets/resolve-test) and shows only whether it worked; the value never comes back.
 */
export type SecretRefKind='env'|'file'|'keychain'|'op';
export const secretRefKinds:SecretRefKind[]=['env','file','keychain','op'];
const prefixes:Record<SecretRefKind,string>={env:'env:',file:'file:',keychain:'keychain:',op:'op://'};
export const secretRefLabels:Record<SecretRefKind,string>={env:'환경 변수 (env)',file:'파일 (file)',keychain:'macOS 키체인 (keychain)',op:'1Password (op)'};
const guides:Record<SecretRefKind,{placeholder:string;hint:string}>={
 env:{placeholder:'OPENAI_API_KEY',hint:'AgentOS Control 프로세스의 환경 변수 이름입니다. 형식 env:NAME'},
 file:{placeholder:'/Users/me/.secrets/openai-key',hint:'홈 폴더 안의 절대 경로. 내 계정 소유, 권한 600(chmod 600), 1MB 미만, 심볼릭 링크 불가. 끝 줄바꿈은 지웁니다. 형식 file:/abs/path'},
 keychain:{placeholder:'agentos-openai/me',hint:'키체인 "일반 암호"의 서비스/계정. 만들기: security add-generic-password -s agentos-openai -a me -w. 형식 keychain:service/account'},
 op:{placeholder:'Private/OpenAI/credential',hint:'1Password CLI(op)가 설치되고 로그인되어 있어야 합니다. 형식 op://vault/item/field'},
};
/** The kind of reference a value is, or undefined for a literal secret (only these prefixes make a reference). */
export function secretRefKindOf(value:string):SecretRefKind|undefined{
 const text=value.trim();
 return secretRefKinds.find(kind=>text.startsWith(prefixes[kind]));
}

/** 설정됨 / 설정됨 · 참조: keychain / 없음. */
export function SecretStatus({set,refKind}:{set:boolean;refKind?:string|null}){
 return <span className={'secret-status '+(set?'on':'off')}>{set?(refKind?'설정됨 · 참조: '+refKind:'설정됨'):'없음'}</span>;
}

interface TestResult {ok:boolean;kind:string|null;error?:string}
export function SecretInput({id,value,onChange,disabled,required,placeholder,maxLength=32768,label}:{id:string;value:string;onChange:(value:string)=>void;disabled?:boolean;required?:boolean;placeholder?:string;maxLength?:number;/** Accessible name of the direct input. */label:string}){
 const initial=secretRefKindOf(value);
 const [mode,setMode]=useState<'direct'|'ref'>(initial?'ref':'direct'),[kind,setKind]=useState<SecretRefKind>(initial??'keychain');
 const [testing,setTesting]=useState(false),[result,setResult]=useState<TestResult>();
 const prefix=prefixes[kind],rest=value.startsWith(prefix)?value.slice(prefix.length):'';
 const switchMode=(next:'direct'|'ref')=>{if(next===mode)return;setMode(next);setResult(undefined);onChange('');};
 const switchKind=(next:SecretRefKind)=>{setKind(next);setResult(undefined);onChange(rest?prefixes[next]+rest:'');};
 async function test(){
  setTesting(true);setResult(undefined);
  try{setResult(await api<TestResult>('/api/secrets/resolve-test',{ref:value}));}
  catch(error){setResult({ok:false,kind:null,error:error instanceof Error?error.message:'확인하지 못했습니다.'});}
  finally{setTesting(false);}
 }
 const directLooksLikeRef=mode==='direct'&&secretRefKindOf(value)!==undefined;
 return <div className="secret-input" data-mode={mode}>
  <div className="secret-input-modes" role="radiogroup" aria-label={label+' 입력 방식'}>
   <label><input type="radio" name={id+'-mode'} checked={mode==='direct'} disabled={disabled} onChange={()=>switchMode('direct')}/>직접 입력</label>
   <label><input type="radio" name={id+'-mode'} checked={mode==='ref'} disabled={disabled} onChange={()=>switchMode('ref')}/>참조 (env·file·keychain·1Password)</label>
  </div>
  {mode==='direct'?<>
   <input id={id} type="password" aria-label={label} value={value} required={required} maxLength={maxLength} placeholder={placeholder} autoComplete="off" spellCheck={false} disabled={disabled} onChange={event=>onChange(event.target.value)}/>
   {directLooksLikeRef&&<small className="secret-input-warn">이 값은 참조 형식(env:, file:, keychain:, op://)으로 시작해 참조로 해석됩니다.</small>}
  </>:<>
   <div className="secret-input-ref">
    <select aria-label={label+' 참조 종류'} value={kind} disabled={disabled} onChange={event=>switchKind(event.target.value as SecretRefKind)}>
     {secretRefKinds.map(item=><option key={item} value={item}>{secretRefLabels[item]}</option>)}
    </select>
    <code className="secret-input-prefix" aria-hidden="true">{prefix}</code>
    <input id={id} aria-label={label+' 참조'} value={rest} required={required} maxLength={Math.max(1,maxLength-prefix.length)} placeholder={guides[kind].placeholder} autoComplete="off" spellCheck={false} disabled={disabled} onChange={event=>{setResult(undefined);onChange(event.target.value?prefix+event.target.value:'');}}/>
    <button type="button" className="secondary" disabled={disabled||testing||!rest.trim()} onClick={()=>void test()}>{testing?'확인 중…':'참조 확인'}</button>
   </div>
   <small className="muted">{guides[kind].hint} 저장되는 것은 참조뿐이고, 값은 쓸 때마다 서버가 읽습니다(60초 캐시).</small>
   {result&&(result.ok?<small className="secret-input-ok" role="status">참조를 읽을 수 있습니다 ({result.kind}). 값은 표시하지 않습니다.</small>:<small className="secret-input-error" role="alert">{result.error??'참조를 읽지 못했습니다.'}</small>)}
  </>}
 </div>;
}
