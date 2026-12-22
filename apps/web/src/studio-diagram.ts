/*
 * Mermaid diagrams (docs/artifacts.md). The source is hostile and Mermaid is a large parser that writes markup, so it never runs on the
 * console's origin and its markup never reaches it:
 *  1. Mermaid (securityLevel strict) runs in a hidden iframe with sandbox="allow-scripts" (opaque origin) and a CSP without network.
 *  2. That frame draws the diagram and reports it as plain data: shapes with their geometry and computed colours. No styles, links,
 *     images, HTML or event handlers.
 *  3. The console accepts only the elements, attributes and value shapes listed here (readDiagram) and makes the SVG elements itself.
 */
export type DiagramNode=string|{tag:DiagramTag;attributes:Record<string,string>;/** A node, message or label of the diagram: can be picked on its own. */part?:boolean;children:DiagramNode[]};
export const diagramTags=['svg','g','path','rect','circle','ellipse','line','polyline','polygon','text','tspan','defs','marker'] as const;
export type DiagramTag=(typeof diagramTags)[number];
const length=/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:px|em|%)?$/i,numbers=/^[-+\d.,eE\s]*$/,color=/^(?:none|transparent|currentcolor|#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([\d.,%\s/]+\)|color\(srgb [\d.\s/]+\))$/i,word=/^[a-z-]{1,24}$/i;
/** Attribute (React's spelling) → what its value may look like. Anything that could name a resource is only a marker of this diagram. */
const attributePatterns:Readonly<Record<string,RegExp>>={
 d:/^[-+\d.,\sMmLlHhVvCcSsQqTtAaZzeE]*$/,points:numbers,viewBox:numbers,transform:/^(?:\s*(?:translate|rotate|scale|matrix|skewX|skewY)\([-+\d.,eE\s]*\)\s*,?)*$/,
 x:length,y:length,width:length,height:length,cx:length,cy:length,r:length,rx:length,ry:length,x1:length,y1:length,x2:length,y2:length,dx:length,dy:length,refX:length,refY:length,markerWidth:length,markerHeight:length,
 fill:color,stroke:color,strokeWidth:length,opacity:length,fillOpacity:length,strokeOpacity:length,fontSize:length,fontWeight:/^(?:\d{3}|bold|normal)$/,fontStyle:word,textAnchor:/^(?:start|middle|end)$/,dominantBaseline:word,strokeLinecap:word,strokeLinejoin:word,
 strokeDasharray:/^(?:none|[\d.,\spx]+)$/,orient:/^(?:auto|auto-start-reverse|-?[\d.]+)$/,markerUnits:/^(?:strokeWidth|userSpaceOnUse)$/,
 markerStart:/^url\(#[\w.-]{1,200}\)$/,markerMid:/^url\(#[\w.-]{1,200}\)$/,markerEnd:/^url\(#[\w.-]{1,200}\)$/,id:/^[\w.-]{1,200}$/,
};
export const diagramLimits={sourceChars:50_000,nodes:20_000,depth:60,textChars:2_000,attributeChars:200_000,milliseconds:15_000} as const;

/** The reported drawing if every part of it is on the lists above; unknown attributes are dropped, an unknown element refuses the whole. Ids get `prefix`. */
export function readDiagram(value:unknown,prefix:string):Exclude<DiagramNode,string>|null{
 let nodes=0;
 const read=(item:unknown,depth:number):DiagramNode|null=>{
  if(++nodes>diagramLimits.nodes||depth>diagramLimits.depth)return null;
  if(typeof item==='string')return item.slice(0,diagramLimits.textChars);
  if(!item||typeof item!=='object')return null;
  const {tag,attributes,children,part}=item as Record<string,unknown>;
  if(!(diagramTags as readonly unknown[]).includes(tag)||!Array.isArray(children)||!attributes||typeof attributes!=='object')return null;
  const kept:Record<string,string>={};
  for(const [name,raw] of Object.entries(attributes as Record<string,unknown>)){
   const pattern=Object.hasOwn(attributePatterns,name)?attributePatterns[name]!:null;
   if(!pattern||typeof raw!=='string'||raw.length>diagramLimits.attributeChars||!pattern.test(raw))continue;
   kept[name]=name==='id'?prefix+raw:name.startsWith('marker')&&raw.startsWith('url(#')?'url(#'+prefix+raw.slice(5):raw;
  }
  const inside:DiagramNode[]=[];
  for(const child of children){const node=read(child,depth+1);if(node===null)return null;inside.push(node);}
  return {tag:tag as DiagramTag,attributes:kept,...part===true?{part:true}:{},children:inside};
 };
 const root=read(value,0);
 return root&&typeof root!=='string'&&root.tag==='svg'?root:null;
}

/** Runs in the sandboxed frame. It only ever sees the diagram's source; what it reports is checked again by readDiagram. */
const frameScript=String.raw`(()=>{
'use strict';
const up=window.parent;let nonce='';
const say=(type,body)=>up.postMessage({studioDiagram:1,nonce,type,...body},'*');
const skip=new Set(['style','script','title','desc','metadata','image','use','symbol','foreignobject','lineargradient','radialgradient','filter','clippath','mask','pattern','animate','set']);
const plain=['d','points','viewBox','transform','x','y','width','height','cx','cy','r','rx','ry','x1','y1','x2','y2','dx','dy','refX','refY','markerWidth','markerHeight','orient','markerUnits','id'];
const styled={fill:'fill',stroke:'stroke',strokeWidth:'stroke-width',strokeDasharray:'stroke-dasharray',strokeLinecap:'stroke-linecap',strokeLinejoin:'stroke-linejoin',opacity:'opacity',fillOpacity:'fill-opacity',strokeOpacity:'stroke-opacity'};
const typed={fontSize:'font-size',fontWeight:'font-weight',fontStyle:'font-style',textAnchor:'text-anchor',dominantBaseline:'dominant-baseline'};
const usual={strokeDasharray:'none',strokeLinecap:'butt',strokeLinejoin:'miter',opacity:'1',fillOpacity:'1',strokeOpacity:'1',fontStyle:'normal',dominantBaseline:'auto',stroke:'none'};
const parts=/(?:^|\s)(?:node|cluster|edgeLabel|classGroup|stateGroup|statediagram-state|actor|messageText|noteText|labelText|loopText|section|commit-label|entityBox|task)(?:\s|$)/;
const walk=item=>{
 if(item.nodeType===3)return item.data.trim()?item.data:null;
 if(item.nodeType!==1)return null;
 const tag=item.localName.toLowerCase(),style=getComputedStyle(item);
 if(style.display==='none'||style.visibility==='hidden')return null;
 if(tag==='foreignobject')return label(item);
 if(skip.has(tag))return null;
 const attributes={},shape=!['svg','g','defs','a','marker'].includes(tag);
 for(const name of plain){const value=item.getAttribute(name);if(value!==null&&(name!=='id'||tag==='marker'))attributes[name]=value;}
 for(const [name,css] of [['markerStart','marker-start'],['markerMid','marker-mid'],['markerEnd','marker-end']]){const match=/#([\w.-]+)["']?\)/.exec(item.getAttribute(css)||(shape?style.getPropertyValue(css):''));if(match)attributes[name]='url(#'+match[1]+')';}
 if(shape)for(const [name,css] of Object.entries(styled)){const value=style.getPropertyValue(css);if(value&&value!==usual[name])attributes[name]=value;}
 else if(style.opacity!=='1')attributes.opacity=style.opacity;
 if(tag==='text'||tag==='tspan')for(const [name,css] of Object.entries(typed)){const value=style.getPropertyValue(css);if(value&&value!==usual[name])attributes[name]=value;}
 const children=[...item.childNodes].map(walk).filter(child=>child!==null);
 return {tag:tag==='a'?'g':tag,attributes,part:parts.test(item.getAttribute('class')||'')&&!!(item.textContent||'').trim(),children};
};
// Labels some diagrams write as HTML: their text, centred where the box is.
const label=item=>{
 const lines=(item.innerText||item.textContent||'').split('\n').map(line=>line.trim()).filter(Boolean);
 if(!lines.length)return null;
 const holder=item.querySelector('span,p,div')||item,style=getComputedStyle(holder),size=parseFloat(style.fontSize)||14;
 const x=(item.x.baseVal.value||0)+item.width.baseVal.value/2,y=(item.y.baseVal.value||0)+item.height.baseVal.value/2-(lines.length-1)*size*.6;
 return {tag:'text',attributes:{x:String(x),y:String(y),fill:style.color,fontSize:size+'px',textAnchor:'middle',dominantBaseline:'central'},children:lines.map((line,index)=>({tag:'tspan',attributes:{x:String(x),y:String(y+index*size*1.2)},children:[line]}))};
};
let drawn=0;
const draw=async data=>{
 const box=document.getElementById('box');
 try{
  mermaid.initialize({startOnLoad:false,securityLevel:'strict',htmlLabels:false,flowchart:{htmlLabels:false},class:{htmlLabels:false},theme:data.dark?'dark':'neutral',fontFamily:data.font,maxTextSize:50000,maxEdges:500,suppressErrorRendering:true,
   secure:['secure','securityLevel','startOnLoad','maxTextSize','maxEdges','suppressErrorRendering','htmlLabels','fontFamily','themeCSS','theme','themeVariables']});
  const {svg}=await mermaid.render('d'+(++drawn),data.source);
  box.innerHTML=svg;
  const root=box.querySelector('svg');
  if(!root)throw new Error('empty');
  const view=root.viewBox.baseVal;
  if(!view||!view.width){const area=root.getBBox();root.setAttribute('viewBox',[area.x-8,area.y-8,area.width+16,area.height+16].join(' '));}
  const tree=walk(root),shown=root.viewBox.baseVal;
  tree.attributes={viewBox:[shown.x,shown.y,shown.width,shown.height].join(' '),width:String(shown.width),height:String(shown.height)};
  say('drawn',{id:data.id,tree});
 }catch(error){say('failed',{id:data.id,message:String(error&&error.message||error).slice(0,500)});}
 box.textContent='';
};
addEventListener('message',event=>{
 const data=event.data;
 if(event.source!==up||!data||data.studioDiagram!==1)return;
 if(data.type==='load'&&!nonce){nonce=data.nonce;const script=document.createElement('script');script.textContent=data.library;document.head.append(script);say(window.mermaid?'ready':'failed',{message:'library'});}
 else if(data.type==='draw'&&data.nonce===nonce)draw(data);
});
})();`;
/** Exported for the test that reads what the frame may do. */
export const diagramFrameHtml='<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'"></head><body><div id="box"></div><script>'+frameScript+'</script></body></html>';
export const diagramFont='-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif';

interface Renderer {draw(source:string,dark:boolean):Promise<unknown>;close():void}
/** One hidden frame, made when the first diagram is shown; Mermaid's file is fetched (from this console) then, not before. */
async function openRenderer():Promise<Renderer>{
 const {default:url}=await import('@mermaid-js/tiny/dist/mermaid.tiny.js?url');
 const response=await fetch(url);
 if(!response.ok)throw new Error('다이어그램 도구를 불러오지 못했습니다 ('+response.status+').');
 const library=await response.text(),nonce=crypto.randomUUID(),frame=document.createElement('iframe'),waiting=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void}>();
 frame.setAttribute('sandbox','allow-scripts');frame.setAttribute('aria-hidden','true');frame.tabIndex=-1;frame.title='다이어그램 그리기';
 // Drawn (text is measured in it) but never seen or reachable.
 frame.style.cssText='position:fixed;left:0;top:0;width:1200px;height:900px;border:0;opacity:0;pointer-events:none;z-index:-1;clip-path:inset(50%)';
 frame.srcdoc=diagramFrameHtml;
 let count=0,ready:(()=>void)|null=null,refused:((reason:Error)=>void)|null=null;
 const listen=(event:MessageEvent)=>{
  const data=event.data as {studioDiagram?:unknown;nonce?:unknown;type?:unknown;id?:unknown;tree?:unknown;message?:unknown}|null;
  if(event.source!==frame.contentWindow||!data||typeof data!=='object'||data.studioDiagram!==1||data.nonce!==nonce)return;
  if(data.type==='ready')return ready?.();
  const entry=typeof data.id==='number'?waiting.get(data.id):undefined,failure=new Error(typeof data.message==='string'?data.message.slice(0,500):'그리지 못했습니다.');
  if(!entry){if(data.type==='failed')refused?.(failure);return;}
  waiting.delete(data.id as number);
  if(data.type==='drawn')entry.resolve(data.tree);else entry.reject(failure);
 };
 window.addEventListener('message',listen);
 const close=()=>{window.removeEventListener('message',listen);frame.remove();for(const entry of waiting.values())entry.reject(new Error('다이어그램 그리기를 멈췄습니다.'));waiting.clear();};
 try{
  await new Promise<void>((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('다이어그램 도구가 응답하지 않습니다.')),diagramLimits.milliseconds);
   ready=()=>{clearTimeout(timer);resolve();};refused=reason=>{clearTimeout(timer);reject(reason);};
   frame.onload=()=>frame.contentWindow?.postMessage({studioDiagram:1,type:'load',nonce,library},'*');
   document.body.append(frame);
  });
 }catch(error){close();throw error;}
 return {close,draw:(source,dark)=>new Promise((resolve,reject)=>{const id=++count;waiting.set(id,{resolve,reject});frame.contentWindow?.postMessage({studioDiagram:1,type:'draw',nonce,id,source,dark,font:diagramFont},'*');})};
}

let renderer:Promise<Renderer>|null=null,queue:Promise<unknown>=Promise.resolve();
const drawings=new Map<string,Promise<unknown>>();
async function drawNow(source:string,dark:boolean):Promise<unknown>{
 renderer??=openRenderer();
 const own=renderer;
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  const used=await own;
  // A diagram that never ends takes its frame with it; the next one starts in a new frame.
  return await Promise.race([used.draw(source,dark),new Promise((_,reject)=>{timer=setTimeout(()=>{used.close();if(renderer===own)renderer=null;reject(new Error('다이어그램이 너무 복잡해 그리기를 멈췄습니다.'));},diagramLimits.milliseconds);})]);
 }catch(error){if(renderer===own&&await own.then(()=>false,()=>true))renderer=null;throw error;}
 finally{clearTimeout(timer);}
}
/** The reported drawing of a Mermaid source (still to be checked with readDiagram). One at a time; the newest 40 are kept. */
export function drawMermaid(source:string,dark:boolean):Promise<unknown>{
 if(source.length>diagramLimits.sourceChars)return Promise.reject(new Error('다이어그램 코드가 너무 깁니다 ('+diagramLimits.sourceChars.toLocaleString('ko-KR')+'자까지).'));
 const key=(dark?'d':'l')+source,known=drawings.get(key);
 if(known)return known;
 const drawing=queue.then(()=>drawNow(source,dark));
 queue=drawing.catch(()=>undefined);
 drawings.set(key,drawing);
 drawing.catch(()=>drawings.delete(key));
 if(drawings.size>40)drawings.delete(drawings.keys().next().value!);
 return drawing;
}
