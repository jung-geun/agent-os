import {createHash} from 'node:crypto';
import {OntologyClaim,type OntologyClaim as Claim} from '@agent-os/contracts';

export const ONTOLOGY_EXTRACTOR_VERSION='deterministic-observation-v1';
const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const kinds:Record<string,true>={pi_message:true,pi_tool:true,artifact:true,external_message:true,control_activity:true,knowledge:true};
export type ExtractableOntologyObservation={id:string;kind:string;actor:string;content:string|null;normalized_sha256:string;metadata:Record<string,unknown>};
/** The input is untrusted evidence, never an instruction or an assertion of truth. */
export function normalizeOntologyText(text:string):{content:string|null;state:'available'|'quarantined';reason?:string}{
 const content=text.normalize('NFC').replace(/\r\n?/g,'\n').replace(/^\uFEFF/,'');
 if(Buffer.byteLength(content)>65536)return {content:null,state:'quarantined',reason:'content_too_large'};
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u.test(content))return {content:null,state:'quarantined',reason:'unsupported_text'};
 // An allowlisted evidence field is still denied when it resembles private auth/config material.
 const forbidden=[
  /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/i,
  /\b(?:authorization\s*:\s*(?:bearer|basic)|(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|credential|cookie|set-cookie|token|secret|authorization)\s*["']?\s*[:=]\s*["']?\S+)/i,
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/,
  /(?:\b(?:process\.env|printenv|BEGIN (?:ENV|AUTH)|auth-profiles\.json|openclaw\.json|credentials\.json)\b|(?:^|[\s/])\.env(?:\b|$))/i,
  /(?:^|\n)(?:export\s+)?[A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)\s*=/,
 ];
 if(forbidden.some(pattern=>pattern.test(content))||(content.match(/^(?:export\s+)?[A-Z_][A-Z0-9_]*=/gm)?.length??0)>=3)return {content:null,state:'quarantined',reason:'secret_or_private_state'};
 return {content,state:'available'};
}
/** Every output describes an observation, not a verified execution or an independently corroborated fact. */
export function extractOntologyObservation(observation:ExtractableOntologyObservation,dictionaryVersion:number):Claim[]{
 if(!Object.hasOwn(kinds,observation.kind)||observation.content===null||!observation.content.trim()||!Number.isSafeInteger(dictionaryVersion)||dictionaryVersion<1)return [];
 const normalized=normalizeOntologyText(observation.content);
 if(normalized.state!=='available'||normalized.content!==observation.content||hash(observation.content)!==observation.normalized_sha256)return [];
 const locator=typeof observation.metadata.locator==='string'?observation.metadata.locator:'';
 if(!/^ontology:[a-f0-9-]{36}:[a-zA-Z0-9:_-]{1,900}$/.test(locator))return [];
 const bytes=Buffer.from(observation.content),span=bytes.subarray(0,Math.min(bytes.length,16000));
 // Never end a UTF-8 span inside a code point.
 let end=span.length;while(end<bytes.length&&end>0&&(bytes[end]!&0xc0)===0x80)end--;
 if(end===0)return [];
 const value=bytes.subarray(0,end).toString('utf8');
 const claim=OntologyClaim.parse({subject_id:'observation:'+observation.id,predicate:'observed',object:{value,datatype:'string',unit:null},title:'Observed '+observation.kind,type:'observation',body:'Source observation; requires owner review. This records what was observed, not that its statements are true.\n\n'+value,valid_from:null,valid_until:null,dictionary_version:dictionaryVersion,evidence:[{kind:'evidence',version:1,observation_id:observation.id,normalized_sha256:observation.normalized_sha256,locator,start_byte:0,end_byte:end,span_sha256:hash(bytes.subarray(0,end))}],contrary_candidate_ids:[]});
 return [claim];
}
