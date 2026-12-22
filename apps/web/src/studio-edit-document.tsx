import {memo,useCallback,useEffect,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
import {MacPopup,MacSegmented} from './mac-app/index.ts';
import {blockMarkdown,convertBlock,docTypes,importMarkdown,linkAddress,newBlock,putLink,toggleMark,type DocBlock,type DocType,type TextRange} from './studio-document.ts';
import {AskDialog,attempt,FileButton,ToolButton,ToolGroup,type EditorProps} from './studio-edit-parts.tsx';
import {fileText} from './studio-import.ts';
import {StudioMarkdown} from './studio-render.tsx';

/*
 * The document editor (docs/artifacts.md): one field for each block, drawn like what it is. The words keep their Markdown marks (**굵게**),
 * the block's own mark (#, -, >) is its type. "미리보기" shows the document as it will look.
 */
type Do=(block:DocBlock,action:{text:TextRange;tag:string}|{set:Partial<DocBlock>;tag?:string}|{split:TextRange}|{merge:true}|{move:number}|{remove:true}|{leave:TextRange}|{after:DocBlock})=>void;
const typeLabel=(type:DocType)=>docTypes.find(item=>item.value===type)!.label;

function useGrow(text:string,type:DocType){
 const field=useRef<HTMLTextAreaElement>(null);
 // Grows with its text, also when the window's width changes.
 useLayoutEffect(()=>{const element=field.current;if(!element)return;const set=()=>{element.style.height='auto';element.style.height=element.scrollHeight+2+'px';};set();let width=element.clientWidth;const observer=new ResizeObserver(()=>{if(element.clientWidth!==width){width=element.clientWidth;set();}});observer.observe(element);return()=>observer.disconnect();},[text,type]);
 return field;
}
interface BlockProps {block:DocBlock;number:number;count:number;active:boolean;caret:{from:number;to:number}|null;onActive:(key:string)=>void;onDo:Do;onCaret:()=>void}
const BlockField=memo(function BlockField({block,number,count,active,caret,onActive,onDo,onCaret}:BlockProps){
 const field=useGrow(block.text,block.type),root=useRef<HTMLLIElement>(null),[linking,setLinking]=useState<TextRange|null>(null),{type}=block,words=!['code','table','rule'].includes(type);
 useEffect(()=>{if(!caret)return;const element=field.current;if(element){element.focus({preventScroll:true});element.setSelectionRange(caret.from,caret.to);}else root.current?.querySelector<HTMLElement>('input,select')?.focus({preventScroll:true});root.current?.scrollIntoView({block:'nearest'});onCaret();},[caret,field,onCaret]);
 const range=():TextRange=>({text:block.text,from:field.current?.selectionStart??block.text.length,to:field.current?.selectionEnd??block.text.length});
 const mark=(sign:'**'|'*'|'`')=>onDo(block,{text:toggleMark(range(),sign),tag:'mark-'+Math.random()});
 const keys=(event:KeyboardEvent<HTMLTextAreaElement>)=>{
  if(event.nativeEvent.isComposing)return;
  const {key}=event,control=(event.ctrlKey||event.metaKey)&&!event.altKey,at=range(),use=()=>event.preventDefault();
  if(event.altKey&&(key==='ArrowUp'||key==='ArrowDown')){use();onDo(block,{move:key==='ArrowUp'?-1:1});return;}
  if(control&&words&&!event.shiftKey){const letter=key.toLowerCase();if(letter==='b'){use();mark('**');return;}if(letter==='i'){use();mark('*');return;}if(letter==='e'){use();mark('`');return;}if(letter==='k'){use();setLinking(at);return;}}
  if(key==='Enter'&&!event.shiftKey&&!control){
   if(type==='paragraph'||type[0]==='h'){use();onDo(block,{split:at});}
   // An empty last line ends a list or a quote.
   else if(type!=='code'&&at.from===at.to&&at.to===at.text.length&&/(?:^|\n)\s*$/.test(at.text)){use();onDo(block,{leave:at});}
  }
  else if(key==='Backspace'&&at.from===0&&at.to===0){if(type!=='paragraph'&&type!=='code'){use();onDo(block,{set:{type:'paragraph'}});}else if(number>1&&(type==='paragraph'||!block.text)){use();onDo(block,{merge:true});}}
 };
 const table=block.table,cells=(rows:string[][],tag?:string)=>onDo(block,{set:{table:{align:table!.align,rows}},...tag?{tag}:{}});
 return <li ref={root} className="studio-doc-block" data-type={type} data-active={active||undefined} onFocus={()=>onActive(block.key)}>
  {type==='rule'?<button type="button" className="studio-doc-rule" aria-label={number+'번째 블록: 구분선'} onClick={()=>onActive(block.key)} onKeyDown={event=>{if(event.altKey&&(event.key==='ArrowUp'||event.key==='ArrowDown')){event.preventDefault();onDo(block,{move:event.key==='ArrowUp'?-1:1});}else if(event.key==='Delete'||event.key==='Backspace'){event.preventDefault();onDo(block,{remove:true});}}}><hr/></button>
   :type==='table'&&table?<div className="studio-doc-table" role="group" aria-label={number+'번째 블록: 표'}>
    <div className="studio-table-scroll"><table><tbody>{table.rows.map((row,r)=><tr key={r}>{row.map((cell,c)=>{const Tag=r?'td':'th';return <Tag key={c}><input type="text" aria-label={(r?r+'행 ':'제목 행 ')+(c+1)+'열'} value={cell} onChange={event=>cells(table.rows.map((line,at)=>at===r?line.map((old,index)=>index===c?event.target.value:old):line),'cell-'+block.key+'-'+r+'-'+c)}/></Tag>;})}</tr>)}</tbody></table></div>
    {active&&<div className="studio-edit-group"><ToolButton onClick={()=>cells([...table.rows,table.rows[0]!.map(()=>'')])}>행 추가</ToolButton><ToolButton disabled={table.rows.length<2} onClick={()=>cells(table.rows.slice(0,-1))}>마지막 행 삭제</ToolButton><ToolButton disabled={table.rows[0]!.length>=50} onClick={()=>onDo(block,{set:{table:{align:[...table.align,null],rows:table.rows.map(row=>[...row,''])}}})}>열 추가</ToolButton><ToolButton disabled={table.rows[0]!.length<2} onClick={()=>onDo(block,{set:{table:{align:table.align.slice(0,-1),rows:table.rows.map(row=>row.slice(0,-1))}}})}>마지막 열 삭제</ToolButton></div>}
   </div>
   :<textarea ref={field} rows={1} value={block.text} spellCheck={type!=='code'} aria-label={number+'번째 블록: '+typeLabel(type)} placeholder={type==='paragraph'?'내용을 입력하세요':type==='ul'||type==='ol'?'한 줄에 한 항목':typeLabel(type)} onChange={event=>onDo(block,{set:{text:event.target.value},tag:'text-'+block.key})} onKeyDown={keys}/>}
  {type==='code'&&/^\s*```\s*$/m.test(block.text)&&<p className="muted studio-note">``` 만 있는 줄에서 코드 블록이 끝납니다.</p>}
  {active&&<div className="studio-doc-tools">
   <MacPopup label="블록 종류" value={type} options={docTypes} onChange={next=>next==='rule'&&blockMarkdown(block)?onDo(block,{after:newBlock('rule')}):onDo(block,{set:convertBlock(block,next)})}/>
   {type==='code'&&<input type="text" className="studio-doc-language" aria-label="코드 언어" placeholder="언어" maxLength={30} value={block.language??''} onChange={event=>onDo(block,{set:{language:event.target.value.replace(/[^\w+-]/g,'')},tag:'language-'+block.key})}/>}
   {words&&<ToolGroup label="글자"><ToolButton label="굵게 (Ctrl+B)" onClick={()=>mark('**')}><b>가</b></ToolButton><ToolButton label="기울임 (Ctrl+I)" onClick={()=>mark('*')}><i>가</i></ToolButton><ToolButton label="코드 (Ctrl+E)" onClick={()=>mark('`')}>{'<>'}</ToolButton><ToolButton label="링크 (Ctrl+K)" onClick={()=>setLinking(range())}>링크</ToolButton></ToolGroup>}
   <ToolGroup label="블록 이동과 삭제"><ToolButton label="블록 위로 (Alt+↑)" disabled={number===1} onClick={()=>onDo(block,{move:-1})}>↑</ToolButton><ToolButton label="블록 아래로 (Alt+↓)" disabled={number===count} onClick={()=>onDo(block,{move:1})}>↓</ToolButton><ToolButton danger label="블록 삭제" onClick={()=>onDo(block,{remove:true})}>삭제</ToolButton></ToolGroup>
  </div>}
  {linking&&<AskDialog title="링크" action="넣기" fields={[{label:'보이는 글',value:linking.text.slice(linking.from,linking.to)},{label:'주소',value:'',placeholder:'https://'}]} onClose={()=>setLinking(null)} check={([,address])=>linkAddress(address!)?null:'http 또는 https 주소를 넣으세요.'} onDone={([label,address])=>{setLinking(null);onDo(block,{text:putLink(linking,label!,linkAddress(address!)!),tag:'link-'+Math.random()});}}/>}
 </li>;
});

export function DocumentEditor({value:blocks,change,notify}:EditorProps<readonly DocBlock[]>){
 const [active,setActive]=useState<string|null>(blocks[0]?.key??null),[caret,setCaret]=useState<{key:string;from:number;to:number}|null>(null),[mode,setMode]=useState<'edit'|'preview'>('edit');
 const doneCaret=useCallback(()=>setCaret(null),[]);
 const focus=(key:string,from=0,to=from)=>{setActive(key);setCaret({key,from,to});};
 const apply=useCallback<Do>((block,action)=>{
  const {key}=block,edit=(patch:Partial<DocBlock>)=>({...block,...patch,source:undefined});
  const swap=(now:readonly DocBlock[],...items:DocBlock[])=>now.flatMap(item=>item.key===key?items:[item]);
  if('text' in action){change(now=>swap(now,edit({text:action.text.text})),action.tag);focus(key,action.text.from,action.text.to);}
  else if('set' in action)change(now=>swap(now,edit(action.set)),action.tag);
  else if('split' in action){const {text,from,to}=action.split,next=newBlock('paragraph',text.slice(to));change(now=>swap(now,edit({text:text.slice(0,from)}),next));focus(next.key);}
  else if('leave' in action){const next=newBlock(),text=action.leave.text.trimEnd();change(now=>text?swap(now,edit({text}),next):swap(now,next));focus(next.key);}
  else if('after' in action)change(now=>swap(now,block,action.after));
  else if('move' in action){change(now=>{const at=now.findIndex(item=>item.key===key),to=at+action.move;if(to<0||to>=now.length)return now;const list=now.filter(item=>item.key!==key);return [...list.slice(0,to),block,...list.slice(to)];});focus(key);}
  else change(now=>{
   const at=now.findIndex(item=>item.key===key),before=now[at-1],merge='merge' in action&&before&&!['code','table','rule'].includes(before.type)&&block.text!=='';
   if(merge){focus(before.key,before.text.length);return now.flatMap(item=>item.key===key?[]:item.key===before.key?[{...before,text:before.text+block.text,source:undefined}]:[item]);}
   if('merge' in action&&block.text!=='')return now;
   const next='merge' in action?before:now[at+1]??before,rest=now.filter(item=>item.key!==key);
   if(!rest.length){const empty=newBlock();focus(empty.key);return [empty];}
   if(next)focus(next.key,'merge' in action?next.text.length:0);
   return rest;
  });
 },[change]);
 const add=(items:DocBlock[])=>{change(now=>{const at=now.findIndex(item=>item.key===active);return at<0?[...now,...items]:[...now.slice(0,at+1),...items,...now.slice(at+1)];});focus(items[0]!.key);};
 const pickFile=async(file:File)=>{try{const items=importMarkdown(fileText(new Uint8Array(await file.arrayBuffer())));attempt(notify,()=>add(items));notify('“'+file.name+'”에서 블록 '+items.length.toLocaleString('ko-KR')+'개를 넣었습니다.');}catch(reason){notify(reason instanceof Error?reason.message:'파일을 읽지 못했습니다.');}};
 return <div className="studio-edit-document">
  <div className="studio-edit-tools">
   <MacSegmented label="문서 보기" options={[{value:'edit',label:'편집'},{value:'preview',label:'미리보기'}]} value={mode} onChange={setMode}/>
   {mode==='edit'&&<ToolGroup label="블록 추가"><span>추가</span>{(['paragraph','h2','ul','table','code'] as const).map(type=><ToolButton key={type} label={typeLabel(type)+' 추가'} onClick={()=>add([newBlock(type)])}>{typeLabel(type)}</ToolButton>)}<FileButton accept=".md,.markdown,.txt" label="Markdown 가져오기" onFile={file=>void pickFile(file)}>가져오기</FileButton></ToolGroup>}
  </div>
  <div className="studio-edit-scroll">{mode==='preview'?<div className="studio-page"><div className="studio-paper">{blocks.map((block,index)=><StudioMarkdown key={block.key} text={blockMarkdown(block)} path={'blocks/'+(index+1)}/>)}</div></div>
   :<div className="studio-page"><div className="studio-paper"><ol className="studio-doc" aria-label="문서 블록">{blocks.map((block,index)=><BlockField key={block.key} block={block} number={index+1} count={blocks.length} active={block.key===active} caret={caret?.key===block.key?caret:null} onActive={setActive} onDo={apply} onCaret={doneCaret}/>)}</ol>
    {!blocks.length&&<p className="muted studio-note">빈 문서입니다. 위에서 블록을 추가하거나 Markdown 파일을 가져오세요.</p>}
    <p className="muted studio-note">Enter 새 블록 · Shift+Enter 줄바꿈 · Alt+↑↓ 순서 바꾸기 · Ctrl/⌘+B 굵게 · I 기울임 · K 링크</p></div></div>}</div>
 </div>;
}
