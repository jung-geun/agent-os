import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';

/*
 * The width rules of docs/ui-tokens.md "적응형 레이아웃", read from the stylesheets. Used by ui-adaptive-css.test.ts; run directly
 * (node tests/integration/ui-adaptive-css.ts) it prints the table of the files that still use old widths, for that document.
 */
/** Steps of a container's width, and of the screen's for the shell. One px apart: a rule uses one side of a step, not both. */
export const containerSteps=new Set(['max 359','max 479','max 719','max 999','min 360','min 480','min 720','min 1000']);
export const screenSteps=new Set(['max 479','max 719','max 983','min 480','min 720','min 984']);
/** What is laid out for the screen, not inside a window: the desktop, its bars and overlays, and the pages outside the desktop. */
export const shellFiles=new Set(['desktop.css','desktop-account-menu.css','desktop-applications.css','mobile-shell.css','responsive-shell.css','web-shell.css','menubar.css','update-indicator.css',
 'notification-center.css','screen-overlay.css','statusbar-agent.css','sign-in.css','viewer.css','style.css']);

/** Every width condition of a stylesheet: "max 719", "min 480". A strict or reversed comparison is read as the side it bounds. */
export function widthConditions(css:string):{container:string[];screen:string[]}{
 const out={container:[] as string[],screen:[] as string[]},text=css.replace(/\/\*[\s\S]*?\*\//g,'');
 for(const rule of text.matchAll(/@(media|container)([^{;]*)\{/g)){
  const into=rule[1]==='media'?out.screen:out.container,query=rule[2]!,feature='(?:(?:device-)?width|inline-size)',number='([\\d.]+(?:px|r?em|[a-z]+))';
  const add=(side:string,value:string)=>into.push(side+' '+value.replace(/px$/,''));
  for(const [,side,value] of query.matchAll(new RegExp('(max|min)-'+feature+'\\s*:\\s*'+number,'g')))add(side!,value!);
  for(const [,sign,value] of query.matchAll(new RegExp('(?<![-\\w])'+feature+'\\s*([<>]=?)\\s*'+number,'g')))add(sign![0]==='<'?'max':'min',value!);
  for(const [,value,sign] of query.matchAll(new RegExp(number+'\\s*([<>]=?)\\s*'+feature+'(?!\\w)','g')))add(sign![0]==='<'?'min':'max',value!);
  for(const [,value] of query.matchAll(new RegExp('(?<![-\\w])'+feature+'\\s*[:=]\\s*'+number,'g')))add('exact',value!);
 }
 return out;
}
export interface OldWidths {container:string[];screen:string[]}
/** The conditions a file may not have: a container width off the steps, a screen width inside a window, a shell's screen width off its steps. */
export function oldWidths(file:string,css:string):OldWidths{
 const {container,screen}=widthConditions(css),unique=(values:string[])=>[...new Set(values)].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
 return {container:unique(container.filter(value=>!containerSteps.has(value))),screen:unique(screen.filter(value=>!(shellFiles.has(file)&&screenSteps.has(value))))};
}
export function stylesheets(root:string):{file:string;css:string}[]{
 return readdirSync(root,{recursive:true,encoding:'utf8'}).filter(file=>file.endsWith('.css')).sort().map(file=>({file,css:readFileSync(join(root,file),'utf8')}));
}
/** The table between the markers in docs/ui-tokens.md: the one list of files allowed to keep old widths. */
export function readAllowed(doc:string):Map<string,OldWidths>{
 const body=doc.split('<!-- old-widths:start -->')[1]?.split('<!-- old-widths:end -->')[0]??'',list=(cell:string)=>cell.trim()==='-'?[]:cell.split(',').map(value=>value.trim()).filter(Boolean);
 return new Map([...body.matchAll(/^\| `([^`]+)` \|([^|]*)\|([^|]*)\|$/gm)].map(([,file,container,screen])=>[file!,{container:list(container!),screen:list(screen!)}]));
}
export function tableOf(sheets:readonly {file:string;css:string}[]):string{
 return sheets.flatMap(({file,css})=>{const old=oldWidths(file,css);return old.container.length+old.screen.length?[`| \`${file}\` | ${old.container.join(', ')||'-'} | ${old.screen.join(', ')||'-'} |`]:[];}).join('\n');
}
if(process.argv[1]?.endsWith('ui-adaptive-css.ts'))console.log(tableOf(stylesheets('apps/web/src')));
