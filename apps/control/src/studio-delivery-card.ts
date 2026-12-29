import {isHtmlPath,isStructuredKind,type StudioKind} from '@agent-os/contracts/studio';
import {maskDestinationText} from './content-destinations.ts';

/*
 * What the owner reads before a shared link goes out through a messenger (docs/artifacts.md "Send through a messenger"). Title, content,
 * file names and the channel's name are somebody else's text: each stays on its own line, without control or direction characters that
 * could pass for another line of the card, and every line of the preview is marked. Known secrets are masked.
 */
const kindLabels:Readonly<Record<StudioKind,string>>={web:'웹 페이지',code:'코드',document:'문서',slides:'슬라이드',spreadsheet:'스프레드시트',design:'디자인',data:'데이터',whiteboard:'화이트보드'};
const previewLimits={read:20_000,chars:600,lines:8,line:160} as const;

/** Text of one line as the card shows it. */
export const cardLine=(text:string)=>maskDestinationText(text).replace(/[\p{Cc}\p{Zl}\p{Zp}\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/gu,' ').replace(/\s+/g,' ').trim();
/** The title the owner approves; the same text is what the viewer gets, whatever the artifact is called by then. */
export const deliveryTitle=(title:string)=>cardLine(title)||'(제목 없음)';

/** The text a page shows without running it: no tags, scripts, styles or comments. One pass, whatever the markup. */
function pageText(html:string):string{
 let out='',at=0;
 for(;;){
  const open=html.indexOf('<',at);
  if(open<0)return out+html.slice(at);
  out+=html.slice(at,open)+' ';
  const tag=/^<(script|style|template|title)(?=[\s/>])/i.exec(html.slice(open,open+12))?.[1];
  // A browser also ends a comment at "--!>".
  const raw=html.startsWith('<!--',open)?'--!?>':tag?'</'+tag:undefined;
  let end=open;
  if(raw){const close=new RegExp(raw,'gi');close.lastIndex=open+4;end=close.exec(html)?.index??-1;}
  end=end<0?-1:html.indexOf('>',end);
  if(end<0)return out;
  at=end+1;
 }
}
const entities:Readonly<Record<string,string>>={'&lt;':'<','&gt;':'>','&quot;':'"','&#39;':"'",'&nbsp;':' ','&amp;':'&'};
/** The words of a structured artifact in their order, without ids, colors and positions. */
function structuredText(value:unknown,out:string[]=[],key=''):string[]{
 if(out.length>=200)return out;
 if(Array.isArray(value))for(const item of value)structuredText(item,out,key);
 else if(value&&typeof value==='object')for(const [name,item] of Object.entries(value))structuredText(item,out,name);
 else if(['text','name','title','label','value','alt','notes','rows','categories'].includes(key)&&value!==null&&value!=='')out.push(String(value));
 return out;
}
function previewLines(kind:StudioKind,entry:string,source:string):{lines:string[];more:boolean}{
 let text=source;
 if(isStructuredKind(kind)){try{text=structuredText(JSON.parse(source)).join('\n');}catch{/* shown as it is */}}
 else if(isHtmlPath(entry)){
  const words=pageText(source).replace(/&(?:lt|gt|quot|nbsp|amp|#39);/g,entity=>entities[entity]!);
  // A page that is drawn by its script has no words: its source says more than an empty preview.
  if(words.trim())text=words.replace(/\s*\n\s*/g,'\n').replace(/[^\S\n]+/g,' ');
 }
 // Masked before it is cut: half a secret would not be recognised.
 const all=maskDestinationText(text.slice(0,previewLimits.read)).split('\n').map(cardLine).filter(Boolean),lines:string[]=[];
 let left:number=previewLimits.chars,more=text.length>previewLimits.read||all.length>previewLimits.lines;
 for(const line of all.slice(0,previewLimits.lines)){
  if(left<=0){more=true;break;}
  const shown=line.slice(0,Math.min(previewLimits.line,left));
  if(shown.length<line.length)more=true;
  lines.push(shown);left-=shown.length;
 }
 return {lines,more};
}
const size=(bytes:number)=>bytes<1024?bytes+' B':bytes<1024*1024?(bytes/1024).toFixed(1)+' KB':(bytes/1024/1024).toFixed(1)+' MB';

export interface DeliveryCardInput {
 /** Already passed through deliveryTitle. */
 title:string;artifactId:string;kind:StudioKind;version:number;currentVersion:number;entry:string;files:Readonly<Record<string,string>>;bytes:number;
 viewerLogin:string;destination:{route:string;label:string};days:number;expiresAt:string;
}
export interface DeliveryCard {/** The question: one line. */summary:string;/** Everything that is approved, a line each. */details:string}
export function deliveryCard(input:DeliveryCardInput):DeliveryCard{
 const {lines,more}=previewLines(input.kind,input.entry,input.files[input.entry]??''),others=Object.keys(input.files).length-1;
 const until=input.expiresAt.replace('T',' ').replace('.000Z',' UTC');
 const details=[
  '제목: '+input.title,
  '종류: '+kindLabels[input.kind],
  '버전: '+input.version+(input.version===input.currentVersion?' (지금 최신)':' (지금 최신은 '+input.currentVersion+')')+' · 이 버전만 보입니다',
  '열람자: '+input.viewerLogin+' (로그인해야 열립니다)',
  '보낼 곳: '+cardLine(input.destination.label)+' ('+input.destination.route+')',
  '만료: '+until+' (승인 요청 기준 '+input.days+'일)',
  '아티팩트: '+input.artifactId,
  '내용 미리보기 ('+cardLine(input.entry)+(others?' 외 파일 '+others+'개':'')+', '+size(input.bytes)+'):',
  ...lines.length?lines.map(line=>'│ '+line):['│ (보여 줄 글이 없습니다)'],
  ...more?['│ … (뒤는 생략했습니다. 전체는 아티팩트 창에서 확인하세요.)']:[],
 ].join('\n');
 return {summary:'아티팩트 버전 '+input.version+'의 읽기 전용 링크를 '+input.destination.route+'(으)로 보낼까요? 열람자 '+input.viewerLogin+', '+input.days+'일',details};
}
