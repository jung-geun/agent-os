import {useEffect,useId,useRef,useState,type ReactNode,type RefObject} from 'react';
import {MacButton,MacPopup} from './mac-app/index.ts';
import {UiModal} from './ui-modal.tsx';
import type {Change} from './studio-history.ts';

/* Small fields and dialogs the artifact editors share (docs/artifacts.md). */
export interface EditorProps<T> {value:T;change:Change<T>;/** A line above the editor: what could not be done, or what else changed. */notify:(text:string)=>void}
/** Runs a change that may refuse (EditProblem, ImportProblem): the refusal is shown and nothing is changed. */
export const attempt=(notify:(text:string)=>void,work:()=>void)=>{try{work();}catch(reason){notify(reason instanceof Error?reason.message:'바꾸지 못했습니다.');}};

export const ToolGroup=({label,children}:{label:string;children:ReactNode})=><div className="studio-edit-group" role="group" aria-label={label}>{children}</div>;
export const ToolButton=({children,label,pressed,disabled,danger,onClick}:{children:ReactNode;label?:string;pressed?:boolean;disabled?:boolean;danger?:boolean;onClick:()=>void})=><MacButton small role={danger?'destructive':'secondary'} aria-label={label} title={label} aria-pressed={pressed} disabled={disabled} onClick={onClick}>{children}</MacButton>;

export function FieldRow({label,children}:{label:string;children:(id:string)=>ReactNode}){const id=useId();return <div className="studio-field"><label htmlFor={id}>{label}</label>{children(id)}</div>;}
export const TextRow=({label,value,onChange,lines=1,max=2_000,placeholder,inputRef}:{label:string;value:string;onChange:(value:string)=>void;lines?:number;max?:number;placeholder?:string;inputRef?:RefObject<HTMLTextAreaElement|null>})=><FieldRow label={label}>{id=>lines>1
 ?<textarea ref={inputRef} id={id} rows={lines} maxLength={max} value={value} placeholder={placeholder} onChange={event=>onChange(event.target.value)}/>
 :<input id={id} type="text" maxLength={max} value={value} placeholder={placeholder} onChange={event=>onChange(event.target.value)}/>}</FieldRow>;
export const ChoiceRow=<T extends string>({label,value,options,onChange}:{label:string;value:T;options:readonly {value:T;label:string}[];onChange:(value:T)=>void})=><FieldRow label={label}>{id=><MacPopup id={id} label={label} value={value} options={options} onChange={onChange}/>}</FieldRow>;
/** A number that is put in place while it is typed when it is one the field may hold; otherwise the last good one stays. */
export function NumberRow({label,value,onChange,min,max,step=1}:{label:string;value:number;onChange:(value:number)=>void;min:number;max:number;step?:number}){
 const [text,setText]=useState<string|null>(null);
 return <FieldRow label={label}>{id=><input id={id} type="number" min={min} max={max} step={step} value={text??String(Math.round(value*100)/100)} aria-invalid={text !== null&&!valid(text,min,max)||undefined}
  onChange={event=>{setText(event.target.value);if(valid(event.target.value,min,max))onChange(Number(event.target.value));}} onBlur={()=>setText(null)}/>}</FieldRow>;
}
const valid=(text:string,min:number,max:number)=>text.trim()!==''&&Number.isFinite(Number(text))&&Number(text)>=min&&Number(text)<=max;
const six=(color:string)=>{const hex=color.slice(1);return '#'+(hex.length===3?[...hex].map(char=>char+char).join(''):hex.slice(0,6)).toLowerCase();};
/** A colour, or none (the one the element has by itself, shown as `usual`). */
export const ColorRow=({label,value,usual,onChange}:{label:string;value:string|undefined;usual:string;onChange:(value:string|undefined)=>void})=><FieldRow label={label}>{id=><span className="studio-color"><input id={id} type="color" value={six(value??usual)} onChange={event=>onChange(event.target.value)}/><MacButton small role="secondary" aria-label={label+' 기본값으로'} disabled={value === undefined} onClick={()=>onChange(undefined)}>기본</MacButton></span>}</FieldRow>;

/** A button that opens the file picker. The chosen file can be chosen again. */
export function FileButton({label,accept,onFile,disabled,small=true,children}:{label?:string;accept:string;onFile:(file:File)=>void;disabled?:boolean;small?:boolean;children:ReactNode}){
 const input=useRef<HTMLInputElement>(null);
 return <><MacButton small={small} role="secondary" aria-label={label} disabled={disabled} onClick={()=>input.current?.click()}>{children}</MacButton><input ref={input} type="file" accept={accept} hidden aria-hidden="true" tabIndex={-1} onChange={event=>{const file=event.target.files?.[0];event.target.value='';if(file)onFile(file);}}/></>;
}
/** Asks for one or two short texts. `check` answers what is wrong, or null. */
export function AskDialog({title,fields,action,check,onClose,onDone}:{title:string;fields:readonly {label:string;value:string;placeholder?:string}[];action:string;check:(values:string[])=>string|null;onClose:()=>void;onDone:(values:string[])=>void}){
 const heading=useId(),base=useId(),first=useRef<HTMLInputElement>(null),[values,setValues]=useState(()=>fields.map(field=>field.value)),[error,setError]=useState('');
 useEffect(()=>{first.current?.select();},[]);
 return <UiModal labelledBy={heading} size="md" className="studio-dialog" onClose={onClose} initialFocus={first as RefObject<HTMLElement|null>}>
  <h2 id={heading}>{title}</h2>
  <form onSubmit={event=>{event.preventDefault();const wrong=check(values);if(wrong)setError(wrong);else onDone(values);}}>
   <div className="ui-modal-body studio-dialog-fields">
    {fields.map((field,index)=><div key={field.label} className="studio-dialog-field"><label htmlFor={base+index}>{field.label}</label><input ref={index?undefined:first} id={base+index} type="text" autoComplete="off" maxLength={2_000} value={values[index]} placeholder={field.placeholder} onChange={event=>{setValues(values.map((value,at)=>at===index?event.target.value:value));setError('');}}/></div>)}
    {error&&<p role="alert" className="error">{error}</p>}
   </div>
   <div className="studio-dialog-actions"><button type="button" className="secondary" onClick={onClose}>취소</button><button type="submit">{action}</button></div>
  </form>
 </UiModal>;
}
