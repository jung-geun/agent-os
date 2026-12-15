import {useId,type ReactNode} from 'react';
import {Link} from 'react-router';
import {DesktopIcon} from '../desktop-icons.tsx';
import {MacPopup,MacToggle} from './controls.tsx';

/**
 * Inset group box (System Settings): an optional caption, a rounded box of rows separated by hairlines, an optional footnote.
 * Put MacRow / MacToggleRow / MacPopupRow / MacLinkRow / MacValueRow (or a free `.mac-group-item` block) inside.
 */
export function MacGroup({title,footer,actions,children,className,labelledBy}:{title?:ReactNode;footer?:ReactNode;actions?:ReactNode;children:ReactNode;className?:string;labelledBy?:string}){
 const id=useId(),heading=title?id:labelledBy;
 return <section className={'mac-group'+(className?' '+className:'')} aria-labelledby={heading}>
  {(title||actions)&&<div className="mac-group-head">{title&&<h3 className="mac-group-title" id={id}>{title}</h3>}{actions}</div>}
  <div className="mac-group-box">{children}</div>
  {footer&&<div className="mac-group-footer">{footer}</div>}
 </section>;
}
/** A free-form block inside a group box (a form, a table, a paragraph) that keeps the box's padding and separators. */
export function MacGroupItem({children,className}:{children:ReactNode;className?:string}){return <div className={'mac-group-item'+(className?' '+className:'')}>{children}</div>;}

function RowText({label,description,labelId,descriptionId}:{label:ReactNode;description?:ReactNode;labelId?:string;descriptionId?:string}){
 return <span className="mac-row-text"><span className="mac-row-label" id={labelId}>{label}</span>{description&&<span className="mac-row-description" id={descriptionId}>{description}</span>}</span>;
}
/** One row: label (and description) on the left, any control on the right. */
export function MacRow({label,description,icon,children,labelId,descriptionId}:{label:ReactNode;description?:ReactNode;icon?:ReactNode;children?:ReactNode;labelId?:string;descriptionId?:string}){
 return <div className="mac-row">{icon&&<span className="mac-row-icon">{icon}</span>}<RowText label={label} description={description} labelId={labelId} descriptionId={descriptionId}/>{children!==undefined&&<span className="mac-row-control">{children}</span>}</div>;
}
/** A read-only value row (fact): label left, value right. */
export function MacValueRow({label,description,children}:{label:ReactNode;description?:ReactNode;children:ReactNode}){
 return <MacRow label={label} description={description}><span className="mac-row-value">{children}</span></MacRow>;
}
/** A switch row: the visible label names the switch, the description describes it. */
export function MacToggleRow({label,description,checked,onChange,disabled}:{label:ReactNode;description?:ReactNode;checked:boolean;onChange:(checked:boolean)=>void;disabled?:boolean}){
 const id=useId();
 return <MacRow label={label} description={description} labelId={id+'l'} descriptionId={description?id+'d':undefined}><MacToggle checked={checked} onChange={onChange} disabled={disabled} labelledBy={id+'l'} describedBy={description?id+'d':undefined}/></MacRow>;
}
/** A pop-up row: the visible label names the pop-up button. */
export function MacPopupRow<T extends string>({label,description,value,onChange,options,disabled}:{label:ReactNode;description?:ReactNode;value:T;onChange:(value:T)=>void;options:readonly {value:T;label:string}[];disabled?:boolean}){
 const id=useId();
 return <MacRow label={label} description={description} labelId={id+'l'}><MacPopup value={value} onChange={onChange} options={options} disabled={disabled} labelledBy={id+'l'}/></MacRow>;
}
/** A row that opens a detail: the whole row is the link (or button), with the value and a › at the end. */
export function MacLinkRow({label,description,icon,value,to,state,onClick}:{label:ReactNode;description?:ReactNode;icon?:ReactNode;value?:ReactNode;to?:string;state?:unknown;onClick?:()=>void}){
 const inner=<>{icon&&<span className="mac-row-icon">{icon}</span>}<RowText label={label} description={description}/><span className="mac-row-control">{value!==undefined&&<span className="mac-row-value">{value}</span>}<span className="mac-row-chevron"><DesktopIcon name="chevron" size={12}/></span></span></>;
 return to!==undefined?<Link className="mac-row" to={to} state={state} onClick={onClick}>{inner}</Link>:<button type="button" className="mac-row" onClick={onClick}>{inner}</button>;
}
