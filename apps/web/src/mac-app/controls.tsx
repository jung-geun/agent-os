import {useId,type ButtonHTMLAttributes,type CSSProperties,type KeyboardEvent,type ReactNode} from 'react';
import {DesktopIcon} from '../desktop-icons.tsx';
import type {DesktopIconName} from '../web-desktop-apps.ts';

/** Toolbar / inline icon-only button: the label is its accessible name and tooltip. */
export function MacIconButton({icon,label,pressed,size=16,className,...rest}:{icon:DesktopIconName;label:string;pressed?:boolean;size?:number}&Omit<ButtonHTMLAttributes<HTMLButtonElement>,'children'|'aria-label'>){
 return <button type="button" className={'mac-icon-button'+(className?' '+className:'')} aria-label={label} title={label} aria-pressed={pressed} {...rest}><DesktopIcon name={icon} size={size}/></button>;
}

export type MacButtonRole='primary'|'secondary'|'destructive';
/** Push button roles: primary (accent fill), secondary (bordered), destructive (red label). The console's 42px size; small for rows. */
export function MacButton({role='primary',small,className,type='button',...rest}:{role?:MacButtonRole;small?:boolean}&ButtonHTMLAttributes<HTMLButtonElement>){
 const variant=role==='secondary'?' secondary':role==='destructive'?' danger':'';
 return <button type={type} className={'mac-button'+variant+(small?' mac-small':'')+(className?' '+className:'')} {...rest}/>;
}

/** Segmented control: one pressed option of a few (view modes, ranges). */
export function MacSegmented<T extends string>({label,options,value,onChange,className}:{label:string;options:readonly {value:T;label:ReactNode;title?:string}[];value:T;onChange:(value:T)=>void;className?:string}){
 return <div className={'mac-segmented'+(className?' '+className:'')} role="group" aria-label={label}>
  {options.map(option=><button key={option.value} type="button" aria-pressed={option.value===value} title={option.title} onClick={()=>onChange(option.value)}>{option.label}</button>)}
 </div>;
}

/** Search field with the magnifier; `label` names it for assistive technology. */
export function MacSearchField({label,value,onChange,placeholder,className,onKeyDown,id}:{label:string;value:string;onChange:(value:string)=>void;placeholder?:string;className?:string;onKeyDown?:(event:KeyboardEvent<HTMLInputElement>)=>void;id?:string}){
 return <div className={'mac-search'+(className?' '+className:'')} role="search">
  <DesktopIcon name="search" size={14}/>
  <input id={id} type="search" aria-label={label} placeholder={placeholder??'검색'} value={value} onChange={event=>onChange(event.target.value)} onKeyDown={onKeyDown} autoComplete="off" spellCheck={false}/>
 </div>;
}

/** Toggle switch: a checkbox with role=switch. Give it a visible label (MacToggleRow) or `label`. */
export function MacToggle({checked,onChange,label,labelledBy,describedBy,disabled,id}:{checked:boolean;onChange:(checked:boolean)=>void;label?:string;labelledBy?:string;describedBy?:string;disabled?:boolean;id?:string}){
 return <input id={id} type="checkbox" role="switch" className="mac-switch" checked={checked} aria-checked={checked} disabled={disabled} aria-label={labelledBy?undefined:label} aria-labelledby={labelledBy} aria-describedby={describedBy} onChange={event=>onChange(event.target.checked)}/>;
}

/** Pop-up button: a native select drawn like the macOS pop-up. */
export function MacPopup<T extends string>({value,onChange,options,label,labelledBy,disabled,id}:{value:T;onChange:(value:T)=>void;options:readonly {value:T;label:string}[];label?:string;labelledBy?:string;disabled?:boolean;id?:string}){
 return <select id={id} className="mac-popup" value={value} disabled={disabled} aria-label={labelledBy?undefined:label} aria-labelledby={labelledBy} onChange={event=>onChange(event.target.value as T)}>
  {options.map(option=><option key={option.value} value={option.value}>{option.label}</option>)}
 </select>;
}

/** A white glyph on a coloured rounded square (System Settings item icons). */
export type MacTone='blue'|'indigo'|'purple'|'pink'|'red'|'orange'|'green'|'teal'|'gray'|'graphite'|'brown'|'mint';
export function MacAppIcon({icon,tone,size=22}:{icon:DesktopIconName;tone:MacTone;size?:number}){
 return <span className="mac-app-icon" data-tone={tone} style={{'--mac-icon-size':size+'px'} as CSSProperties} aria-hidden="true"><DesktopIcon name={icon} size={Math.round(size*.68)}/></span>;
}

/** Empty state: an icon, a title and what to do next. */
export function MacEmptyState({icon='document',title,children,action}:{icon?:DesktopIconName;title:string;children?:ReactNode;action?:ReactNode}){
 const id=useId();
 return <div className="mac-empty" role="status" aria-labelledby={id}>
  <span className="mac-empty-icon"><DesktopIcon name={icon} size={40}/></span>
  <div className="mac-empty-title" id={id}>{title}</div>
  {children&&<div className="mac-empty-text">{children}</div>}
  {action}
 </div>;
}

/** Highlights every case-insensitive occurrence of `query` in `text` (search results, like System Settings). */
export function MacHighlight({text,query}:{text:string;query:string}){
 const needle=query.trim().toLocaleLowerCase();
 if(!needle)return <>{text}</>;
 const parts:ReactNode[]=[],lower=text.toLocaleLowerCase();
 let from=0;
 for(let at=lower.indexOf(needle);at>=0;at=lower.indexOf(needle,from)){
  if(at>from)parts.push(text.slice(from,at));
  parts.push(<mark key={at}>{text.slice(at,at+needle.length)}</mark>);
  from=at+needle.length;
 }
 if(from<text.length)parts.push(text.slice(from));
 return <>{parts}</>;
}
