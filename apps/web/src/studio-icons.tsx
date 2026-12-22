import type {ButtonHTMLAttributes,ReactNode} from 'react';
import type {StudioKind} from '@agent-os/contracts/studio';

/* Line icons of the artifact windows, drawn like the console's own (24×24, currentColor). */
const kinds:Readonly<Record<StudioKind,ReactNode>>={
 web:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M6 6.5h.01M8.5 6.5h.01"/></>,
 code:<path d="m8 7-5 5 5 5m8-10 5 5-5 5M13.5 5l-3 14"/>,
 document:<><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6m-6 4h6"/></>,
 slides:<><rect x="3" y="4" width="18" height="12" rx="1.5"/><path d="M12 16v4m-4 0h8M7 12V9m4 3V7m4 5v-2"/></>,
 spreadsheet:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9.5h18M3 15h18M9 4v16M15 4v16"/></>,
 design:<><circle cx="12" cy="12" r="9"/><circle cx="9" cy="8.5" r="1"/><circle cx="15" cy="8.5" r="1"/><circle cx="7.5" cy="13" r="1"/><path d="M12 21c-2-2 0-3.500 2-3.500h3c2 0 4-2 4-5.500"/></>,
 data:<><path d="M4 20V4m0 16h16"/><path d="M8 16v-4m4 4V8m4 8v-6"/></>,
 whiteboard:<><rect x="3" y="4" width="8" height="6" rx="1"/><rect x="14" y="14" width="7" height="6" rx="1"/><path d="M7 10v7h7m-2.500-2.500L14 17l-2.500 2.500"/></>,
};
const tools={
 pick:<path d="M4 4h4M4 4v4m16-4h-4m4 0v4M4 20v-4m0 4h4m2-10 9 3.500-4 1.500-1.500 4z"/>,
 ask:<path d="M4 5h16v11h-8l-4 4v-4H4zM9 9.500h6M9 12.500h4"/>,
 versions:<><circle cx="12" cy="12" r="8.500"/><path d="M12 7v5l3.500 2"/></>,
 copy:<><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></>,
 download:<path d="M12 3v12m-5-5 5 5 5-5M4 19v2h16v-2"/>,
 reload:<path d="M20 11a8 8 0 1 0-1.500 6M20 5v6h-6"/>,
 fullscreen:<path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5"/>,
 pin:<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3zM12 14v7"/>,
 archive:<><rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v11h14V9M10 13h4"/></>,
 trash:<path d="M4 6h16M9 6V4h6v2M6 6l1 15h10l1-15M10 10v7m4-7v7"/>,
 edit:<><path d="M12 5H5v14h14v-7"/><path d="m10 14 1-3.500 7.500-7.500 2.500 2.500L13.500 13z"/></>,
 share:<path d="M5 12v8h14v-8M12 15V3m-4.500 4.500L12 3l4.500 4.500"/>,
 people:<><circle cx="9" cy="8.5" r="3.5"/><path d="M3 19.5c.5-3.500 3-5.500 6-5.500s5.500 2 6 5.500M16 5.500a3.200 3.200 0 0 1 0 6.200M17.500 14.300c2 .600 3.200 2.400 3.500 5.200"/></>,
 undo:<path d="M8 5 4 9l4 4M4 9h10a5.500 5.500 0 0 1 0 11H9"/>,
 redo:<path d="m16 5 4 4-4 4m4-4H10a5.500 5.500 0 0 0 0 11h5"/>,
 rename:<path d="m5 16-1 4 4-1L19 8l-3-3zM14 7l3 3"/>,
} as const;
export type StudioTool=keyof typeof tools;
const Icon=({size,children}:{size:number;children:ReactNode})=><svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.700" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{children}</svg>;
export const StudioKindIcon=({kind,size=18}:{kind:StudioKind;size?:number})=><Icon size={size}>{kinds[kind]}</Icon>;
export function StudioToolButton({tool,label,pressed,className,...rest}:{tool:StudioTool;label:string;pressed?:boolean}&Omit<ButtonHTMLAttributes<HTMLButtonElement>,'children'|'aria-label'>){
 return <button type="button" className={'mac-icon-button'+(className?' '+className:'')} aria-label={label} title={label} aria-pressed={pressed} {...rest}><Icon size={17}>{tools[tool]}</Icon></button>;
}
export const StudioToolIcon=({tool,size=15}:{tool:StudioTool;size?:number})=><Icon size={size}>{tools[tool]}</Icon>;
