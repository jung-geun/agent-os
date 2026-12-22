import {clip,textWidth,type Paint} from './text.ts';

// Only translate interface glyphs. Never transliterate paths, log messages, prompts or setting values.
const fallback:Record<string,string>={'▎':'|','–':'-','∞':'*','⏸':'=','⏳':'~','ℹ':'i','─':'-','│':'|','┊':'|','┌':'+','┐':'+','└':'+','┘':'+','╭':'+','╮':'+','╰':'+','╯':'+','⎿':'+','▶':'>','›':'>','❯':'>','█':'#','░':'-','▸':'>','▾':'v','●':'*','○':'o','·':'.','…':'~','✻':'*','↳':'+','→':'>','←':'<','↑':'^','↓':'v','✓':'+','✔':'+','✖':'x','✗':'x','⚠':'!','✅':'+','❌':'x','⛔':'x','—':'-','☑':'x','☐':'_','•':'*','∴':':','⎇':'+','🧠':'M','🛡':'!','✢':'*','✳':'*','✶':'*','✽':'*','⏹':'#','×':'x'};
export function ui(text:string){return process.env.AGENTOS_TUI_ASCII==='1'?text.replace(/[\uFE0E\uFE0F]/g,'').replace(/[^\x00-\x7f]/gu,ch=>fallback[ch]??ch):text;}
export function section(title:string,width:number,paint:Paint){
 const label=clip(title,width-4);
 return paint('bold',label)+'  '+paint('muted',ui('─').repeat(Math.max(0,width-textWidth(label)-2)));
}
export const pointer=(selected:boolean,paint:Paint)=>selected?paint('accent',ui('› ')):'  ';
