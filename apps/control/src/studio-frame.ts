import {posix} from 'node:path';
import {isPreviewSource,studioChannel,studioProtocol,studioSelectionBytes} from '@agent-os/contracts/studio';

/*
 * The document of GET /api/studio/artifacts/:id/frame: hostile HTML/CSS/JS shown inside the console (docs/artifacts.md).
 *
 * How the iframe gets the content: the console sets `src` to the route. That one navigation is started by the console's own page, so the
 * owner's session cookie authenticates it although the document it loads has an opaque origin and never sees a cookie. The alternatives
 * are weaker: a srcdoc written by the console carries no response headers (its CSP would have to come from markup), and a capability URL
 * is a secret the artifact could read from its own address.
 *
 * Two documents, both with the CSP below and both sandboxed without allow-same-origin:
 *  - the shell (this response): fixed code, no artifact content except as the escaped `srcdoc` of the inner frame. It alone talks to the
 *    console, and it keeps the per-load nonce.
 *  - the artifact, in that inner frame, with its own opaque origin and the CSP it inherits from the shell.
 * A sandboxed page may still navigate ITSELF, and no directive of its own CSP stops `location='https://evil/?'+data`. A frame's navigation
 * is checked against the CSP of the page that embeds it, so the shell's `default-src 'none'` (frame-src) refuses it. That also holds when
 * the URL is opened directly in a tab.
 *
 * WebRTC is the one network API no CSP directive covers in today's browsers (Chromium ignores `webrtc 'block'`): a STUN server's name could
 * carry data out. The first script of the artifact's document (`guardScript`) removes the RTC constructors, and keeps the artifact from
 * making a new window that still has them: `srcdoc` frames and javascript: pages, refused through the Trusted Types default policy that the
 * CSP requires. A browser without Trusted Types keeps only the first half of that. The same script takes the history methods away: WebKit and
 * Firefox let a sandboxed frame move the whole tab back or forward, which neither the sandbox nor a CSP stops.
 */
export const studioFrameCsp="default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-src 'none'; frame-ancestors 'self'; require-trusted-types-for 'script'; trusted-types default; sandbox allow-scripts";
export const studioFrameHeaders:Readonly<Record<string,string>>={
 'content-type':'text/html; charset=utf-8','content-security-policy':studioFrameCsp,'x-content-type-options':'nosniff','cache-control':'no-store','referrer-policy':'no-referrer',
 'x-dns-prefetch-control':'off','x-robots-tag':'noindex, nofollow',
};

/**
 * The very first script. It uses only functions taken before the artifact runs and never a method looked up later, so a changed prototype
 * cannot switch it off; `trusted-types default` without 'allow-duplicates' keeps the artifact from adding a policy of its own.
 */
const guardScript=String.raw`(()=>{
'use strict';
document.currentScript.remove();
for(const name of Object.getOwnPropertyNames(window))if(/^(?:webkit)?RTC|^XSLTProcessor$/.test(name))delete window[name];
// A sandboxed frame shares the tab's history in WebKit and Firefox: history.back() would take the whole console (or the viewer's page) away.
for(const [api,names] of [['History',['back','forward','go']],['Navigation',['back','forward','traverseTo']]])if(window[api])for(const name of names)delete window[api].prototype[name];
const {apply}=Reflect,{indexOf,slice,toLowerCase}=String.prototype;
const ends=char=>char===' '||char==='\n'||char==='\t'||char==='\r'||char==='\f'||char==='/'||char==='>'||char==='<';
// Renames iframe tags (also with an XML prefix) and breaks XML entities, which could spell one. A tag cut off at the end of a
// document.write could be finished by the next one: it becomes text.
const html=(text,written)=>{
 let out='',from=0;
 for(let at=apply(indexOf,text,['<',0]);at>=0;at=apply(indexOf,text,['<',at+1])){
  let end=at+1;
  while(end<text.length&&!ends(text[end]))end++;
  const name=apply(toLowerCase,apply(slice,text,[at+1,end]),[]);
  if(written&&end===text.length){out+=apply(slice,text,[from,at])+'&lt;';from=at+1;}
  else if(name==='iframe'||apply(slice,name,[-7])===':iframe'||apply(slice,name,[0,7])==='!entity'){out+=apply(slice,text,[from,at])+'<x-';from=at+1;}
 }
 return out+apply(slice,text,[from]);
};
if(window.trustedTypes)trustedTypes.createPolicy('default',{
 createHTML:(text,_type,sink)=>sink==='HTMLIFrameElement srcdoc'?null:html(text,sink==='Document write'||sink==='Document writeln'),
 createScript:(text,_type,sink)=>sink==='Location href'?null:text,
 createScriptURL:text=>text,
});
})();`;

/** Reports to the shell. The artifact can break or imitate it; that only affects what it reports, which is untrusted anyway. */
const innerScript=String.raw`(()=>{
'use strict';
const up=window.parent,post=(t,body)=>up.postMessage({studio:1,t,...body},'*');
document.currentScript.remove();
let on=false,box=null,sized='';
const one=text=>String(text||'').replace(/\s+/g,' ').trim();
const say=text=>post('error',{message:one(text).slice(0,500)});
addEventListener('error',event=>say(event.message||'error'));
addEventListener('unhandledrejection',event=>say('Unhandled rejection: '+(event.reason&&event.reason.message||event.reason)));
addEventListener('securitypolicyviolation',event=>say('Blocked by the sandbox: '+event.effectiveDirective+' '+event.blockedURI));
// Links: '#part' scrolls (the document has no address of its own); others would only replace the page with an error.
addEventListener('click',event=>{
 const link=!event.defaultPrevented&&event.target instanceof Element&&event.target.closest('a[href],area[href]');
 if(!link)return;
 event.preventDefault();
 const href=link.getAttribute('href')||'';
 if(href[0]!=='#')return;
 let id=href.slice(1);try{id=decodeURIComponent(id);}catch{}
 const target=id?document.getElementById(id):document.documentElement;
 if(target)target.scrollIntoView();
});
const unique=selector=>{try{return document.querySelectorAll(selector).length===1;}catch{return false;}};
const selectorOf=element=>{
 const parts=[];
 for(let item=element;item&&item.nodeType===1;item=item.parentElement){
  const id=item.getAttribute('id'),byId=id&&id.length<=100?'#'+CSS.escape(id):'';
  if(byId&&unique(byId)){parts.unshift(byId);break;}
  const tag=CSS.escape(item.localName),parent=item.parentElement;
  if(!parent||item===document.body){parts.unshift(tag);break;}
  const same=[...parent.children].filter(child=>child.localName===item.localName);
  parts.unshift(same.length>1?tag+':nth-of-type('+(same.indexOf(item)+1)+')':tag);
 }
 while(parts.length>1&&parts.join(' > ').length>512)parts.shift();
 return parts.join(' > ').slice(0,512);
};
const at=event=>{const item=event.target;return item instanceof Element&&item!==box?item:null;};
const rectOf=element=>{const r=element.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};};
const mark=element=>{
 if(!element){if(box)box.remove();box=null;return;}
 if(!box){box=document.createElement('div');box.setAttribute('aria-hidden','true');}
 if(!box.isConnected)document.documentElement.append(box);
 const r=rectOf(element);
 box.style.cssText='all:initial;position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:2px solid #2f6fed;background:rgba(47,111,237,.12);left:'+r.x+'px;top:'+r.y+'px;width:'+r.width+'px;height:'+r.height+'px';
};
const stop=event=>{if(!on)return false;event.preventDefault();event.stopImmediatePropagation();return true;};
for(const type of ['pointerdown','pointerup','mousedown','mouseup','dblclick','auxclick','contextmenu','submit'])addEventListener(type,stop,true);
addEventListener('mousemove',event=>{if(on)mark(at(event));},true);
addEventListener('click',event=>{
 if(!stop(event))return;
 const item=at(event);
 if(!item)return;
 mark(item);
 const text=one(item.innerText||item.textContent||item.getAttribute('aria-label')||item.getAttribute('alt')||item.getAttribute('title'));
 post('picked',{selection:{text:text.slice(0,2048),tag:item.localName,selector:selectorOf(item)},rect:rectOf(item)});
},true);
addEventListener('message',event=>{
 if(event.source!==up||!event.data||event.data.studio!==1||event.data.t!=='pick')return;
 on=event.data.enabled===true;
 document.documentElement.style.cursor=on?'crosshair':'';
 if(!on)mark(null);
});
const measure=()=>{const root=document.documentElement,width=root.scrollWidth,height=root.offsetHeight;if(sized!==width+'x'+height){sized=width+'x'+height;post('resize',{width,height});}};
new ResizeObserver(measure).observe(document.documentElement);
addEventListener('load',measure);
post('hello',{});
})();`;

/** The shell's code. Every message is rebuilt here field by field, so what reaches the console always fits the protocol (contracts/studio.ts). */
const shellScript=String.raw`(()=>{
'use strict';
const viewer=window.parent!==window?window.parent:null,encoder=new TextEncoder();
let nonce='',picking=false,errors=0,lastPick=0,size=null,sizeTimer=0;
const waiting=[];
const inner=()=>{const frame=document.getElementById('artifact');return frame&&frame.contentWindow;};
const text=(value,max)=>typeof value==='string'?value.slice(0,max):'';
const number=(value,min,max)=>typeof value==='number'&&Number.isFinite(value)?Math.min(max,Math.max(min,value)):0;
const send=(type,body)=>{if(viewer&&nonce)viewer.postMessage({channel:'${studioChannel}',v:${studioProtocol},nonce,type,...body},location.origin);};
const sendSize=()=>{sizeTimer=0;if(size)send('resize',size);};
const pick=()=>{const frame=inner();if(frame)frame.postMessage({studio:1,t:'pick',enabled:picking},'*');};
const fit=value=>{
 const selection={text:text(value.text,2048),tag:text(value.tag,64).toLowerCase(),selector:text(value.selector,512)};
 const over=()=>encoder.encode(JSON.stringify(selection)).length>${studioSelectionBytes};
 while(over()&&selection.text)selection.text=selection.text.slice(0,Math.floor(selection.text.length*.9));
 if(over())selection.selector='';
 return selection;
};
const fromArtifact=data=>{
 if(data.t==='hello')pick();
 else if(data.t==='error'){
  if(errors++>=20)return;
  const body={message:text(data.message,500)};
  if(nonce)send('error',body);else waiting.push(body);
 }else if(data.t==='resize'){
  size={width:Math.round(number(data.width,0,100000)),height:Math.round(number(data.height,0,100000))};
  if(!sizeTimer)sizeTimer=setTimeout(sendSize,100);
 }else if(data.t==='picked'&&picking&&data.selection&&data.rect&&performance.now()-lastPick>150){
  lastPick=performance.now();
  const {x,y,width,height}=data.rect;
  send('picked',{selection:fit(data.selection),rect:{x:number(x,-100000,100000),y:number(y,-100000,100000),width:number(width,0,100000),height:number(height,0,100000)}});
 }
};
const fromViewer=data=>{
 if(data.channel!=='${studioChannel}'||data.v!==${studioProtocol}||typeof data.nonce!=='string'||!/^[A-Za-z0-9_-]{16,64}$/.test(data.nonce))return;
 if(data.type==='init'){nonce=data.nonce;send('ready');sendSize();for(const body of waiting.splice(0))send('error',body);}
 else if(data.type==='pick'&&data.nonce===nonce){picking=data.enabled===true;pick();}
};
addEventListener('message',event=>{
 const data=event.data;
 if(!data||typeof data!=='object')return;
 if(event.source===inner()){if(data.studio===1)fromArtifact(data);}
 else if(viewer&&event.source===viewer)fromViewer(data);
});
})();`;

// ---- the artifact as one document --------------------------------------------------------------------------------------------------------

/** Inlining the same file many times must not turn a 2 MB version into an endless answer: past this, references stay as they are. */
const inlineBudget=8*1024*1024;
const escapeAttribute=(text:string)=>text.replaceAll('&','&amp;').replaceAll('"','&quot;');
const attribute=(tag:string,name:string)=>{const match=new RegExp('\\s'+name+'\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))','i').exec(tag);return match?match[1]??match[2]??match[3]??'':null;};
/** The file a relative reference in `from` names, or null (another address, a data: URL, a missing file). */
function referenced(files:Readonly<Record<string,string>>,from:string,reference:string|null):string|null{
 if(!reference||/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(reference))return null;
 let path=reference.replace(/[?#].*$/s,'');
 try{path=decodeURIComponent(path);}catch{/* as written */}
 path=path.startsWith('/')?posix.normalize(path.slice(1)):posix.normalize(posix.join(posix.dirname(from),path));
 return Object.hasOwn(files,path)?path:null;
}

/**
 * The version as one HTML document, because the frame loads nothing: its own stylesheets, scripts and SVG images named by a relative path are put
 * in place. The rewriting only has to be right for ordinary pages; safety never depends on it (sandbox and CSP hold for any text).
 * JavaScript modules that import one another by path do not work.
 */
export function studioBundle(files:Readonly<Record<string,string>>,entry:string):string{
 let budget=inlineBudget;
 const take=(text:string)=>{if(text.length>budget)return null;budget-=text.length;return text;};
 const svg=(path:string|null)=>{const text=path&&/\.svg$/i.test(path)?take(files[path]!):null;return text === null?null:'data:image/svg+xml;base64,'+Buffer.from(text).toString('base64');};
 const css=(text:string,from:string)=>text.replace(/url\(\s*(["']?)([^"'()\s]{1,300})\1\s*\)/gi,(whole,_quote,reference:string)=>{const data=svg(referenced(files,from,reference));return data?'url("'+data+'")':whole;}).replace(/<\/(style)/gi,'<\\/$1');
 const last:string[]=[];
 // [^<>] keeps every scan short on hostile input.
 let html=files[entry]!.replace(/^\uFEFF?\s*<!doctype[^<>]{0,500}>/i,'')
  .replace(/<link\s[^<>]{0,2000}>/gi,tag=>{
   if(!/(?:^|\s)stylesheet(?:\s|$)/i.test(attribute(tag,'rel')??''))return tag;
   const path=referenced(files,entry,attribute(tag,'href')),text=path?take(files[path]!):null;
   if(!path||text === null)return tag;
   const media=attribute(tag,'media');
   return '<style'+(media?' media="'+escapeAttribute(media)+'"':'')+'>'+css(text,path)+'</style>';
  })
  .replace(/<script\s[^<>]{0,2000}>\s{0,1000}<\/script\s{0,10}>/gi,whole=>{
   const tag=whole.slice(0,whole.indexOf('>')+1),path=referenced(files,entry,attribute(tag,'src')),text=path?take(files[path]!):null;
   if(text === null)return whole;
   const type=attribute(tag,'type'),out='<script'+(type?' type="'+escapeAttribute(type)+'"':'')+'>'+text.replace(/<\/(script)/gi,'<\\/$1').replace(/<!--/g,'<\\!--')+'</script>';
   // An inline script cannot be deferred: it goes to the end, where the page has been parsed.
   if(/\sdefer(?=[\s=/>])/i.test(tag)&&type?.toLowerCase()!=='module'){last.push(out);return '';}
   return out;
  })
  .replace(/<(?:img|image|use)\s[^<>]{0,2000}>/gi,tag=>tag.replace(/(\s(?:src|href|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi,(whole,name:string,double?:string,single?:string)=>{const data=svg(referenced(files,entry,double??single??null));return data?name+'"'+data+'"':whole;}));
 if(last.length){const end=html.toLowerCase().lastIndexOf('</body'),at=end<0?html.length:end;html=html.slice(0,at)+last.join('')+html.slice(at);}
 // Frames inside the artifact are not supported (guardScript). Last, so that nothing put together above can become one.
 return '<!doctype html><script>'+guardScript+'</script><script>'+innerScript+'</script>'+html.replace(/<(?=iframe)/gi,'<x-');
}

/** What the page around a script prints: its console output and errors, as text. */
const previewConsole=String.raw`(()=>{
const out=document.getElementById('studio-console'),show=(kind,values)=>{
 const line=document.createElement('div');line.className=kind;
 line.textContent=values.map(value=>{if(typeof value==='string')return value;try{return value instanceof Error?String(value):JSON.stringify(value)??String(value);}catch{return String(value);}}).join(' ').slice(0,10000);
 if(out.childElementCount<1000)out.append(line);
};
for(const kind of ['log','info','debug','warn','error']){const old=console[kind];console[kind]=(...values)=>{show(kind,values);old.apply(console,values);};}
addEventListener('error',event=>show('error',[event.message]));
addEventListener('unhandledrejection',event=>show('error',['Unhandled rejection: '+(event.reason&&event.reason.message||event.reason)]));
})();`;
const previewCss='body{margin:0;padding:20px;font:15px/1.6 system-ui,sans-serif;color:#1d2733;background:#fff}';
/**
 * A code artifact's script or stylesheet as a page: the script with its console output, the stylesheet on a sample of common elements.
 * It goes through the same bundling, sandbox and CSP as any other artifact page.
 */
export function studioPreviewPage(files:Readonly<Record<string,string>>,entry:string):{files:Record<string,string>;entry:string}{
 const dir=posix.dirname(entry),page=(dir==='.'?'':dir+'/')+'__studio-preview.html',name=encodeURIComponent(posix.basename(entry));
 const html=/\.css$/i.test(entry)
  ?'<!doctype html><html lang="ko"><head><meta charset="utf-8"><link rel="stylesheet" href="'+name+'"></head><body><header><h1>제목 1</h1><p>본문 문단입니다. <a href="#sample">링크</a>와 <strong>강조</strong>, <code>코드</code>가 있습니다.</p></header><main><h2 id="sample">제목 2</h2><ul><li>목록 하나</li><li>목록 둘</li></ul><blockquote>인용문</blockquote><p><button type="button">버튼</button> <input value="입력란" aria-label="입력란"></p><table><thead><tr><th>이름</th><th>값</th></tr></thead><tbody><tr><td>가</td><td>1</td></tr><tr><td>나</td><td>2</td></tr></tbody></table><div class="card container box">div.card.container.box</div></main></body></html>'
  :'<!doctype html><html lang="ko"><head><meta charset="utf-8"><style>'+previewCss+'#studio-console{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace}#studio-console .warn{color:#7a4a00}#studio-console .error{color:#b3323d}</style></head><body><div id="root"></div><div id="app"></div><div id="studio-console"></div><script>'+previewConsole+'</script><script'+(/\.mjs$/i.test(entry)||/^\s*(?:import|export)\s/m.test(files[entry]!)?' type="module"':'')+' src="'+name+'"></script></body></html>';
 return {files:{...files,[page]:html},entry:page};
}

/** The response body of the frame route. */
export function studioFrameHtml(files:Readonly<Record<string,string>>,entry:string):string{
 if(isPreviewSource(entry))({files,entry}=studioPreviewPage(files,entry));
 return '<!doctype html><html><head><meta charset="utf-8"><title>Artifact</title><style>html,body{margin:0;height:100%;overflow:hidden}iframe{display:block;border:0;width:100%;height:100%}</style><script>'+shellScript+'</script></head>'
  +'<body><iframe id="artifact" title="Artifact" sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="'+escapeAttribute(studioBundle(files,entry))+'"></iframe></body></html>';
}
