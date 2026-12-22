import type {StudioDocument} from '@agent-os/contracts/studio';
import {parseMarkdown,type Block,type Inline} from './agent-chat-model.ts';
import {xmlText} from './studio-xml.ts';

/*
 * A document as one HTML file (docs/artifacts.md): elements written here, every text escaped, no script, and a policy in the file that
 * lets it load nothing. The only addresses in it are http(s) links a reader may press.
 */
const inline=(items:readonly Inline[]):string=>items.map(item=>{
 switch(item.type){
  case 'text':return xmlText(item.text);
  case 'code':return '<code>'+xmlText(item.text)+'</code>';
  case 'strong':return '<strong>'+inline(item.children)+'</strong>';
  case 'em':return '<em>'+inline(item.children)+'</em>';
  case 'link':return /^https?:\/\//i.test(item.href)?'<a href="'+xmlText(item.href)+'" rel="noopener noreferrer nofollow">'+xmlText(item.text)+'</a>':xmlText(item.text);
 }
}).join('');
function blockHtml(block:Block):string{
 switch(block.type){
  case 'paragraph':return '<p>'+inline(block.inline)+'</p>';
  case 'heading':return `<h${block.level}>${inline(block.inline)}</h${block.level}>`;
  case 'list':{const tag=block.ordered?'ol':'ul';return `<${tag}>${block.items.map(item=>'<li>'+inline(item)+'</li>').join('')}</${tag}>`;}
  case 'quote':return '<blockquote>'+inline(block.inline)+'</blockquote>';
  case 'code':return '<pre><code>'+xmlText(block.text)+'</code></pre>';
  case 'rule':return '<hr>';
  case 'table':{
   const side=(index:number)=>block.align[index]?` class="${block.align[index]}"`:'',row=(cells:readonly (readonly Inline[])[],tag:'th'|'td')=>'<tr>'+cells.map((cell,index)=>`<${tag}${side(index)}>${inline(cell)}</${tag}>`).join('')+'</tr>';
   return '<table><thead>'+row(block.header,'th')+'</thead><tbody>'+block.rows.map(cells=>row(cells,'td')).join('')+'</tbody></table>';
  }
 }
}
const css='body{max-width:860px;margin:0 auto;padding:32px 20px;font:16px/1.7 system-ui,-apple-system,"Malgun Gothic",sans-serif;color:#1d2733;background:#fff;overflow-wrap:anywhere}p,blockquote{white-space:pre-wrap}h1,h2,h3,h4{line-height:1.35;margin:1.3em 0 .5em}blockquote{margin:0 0 1em;padding:.1em 1em;border-left:3px solid #a0a8b0}pre{overflow:auto;padding:12px;border-radius:8px;background:#f2f4f7;font-size:14px;line-height:1.5}code{font-family:ui-monospace,Consolas,monospace}table{border-collapse:collapse;margin:0 0 1em}th,td{padding:.4em .7em;border:1px solid #c5ccd3;text-align:left;vertical-align:top}th{background:#edf1f5}.center{text-align:center}.right{text-align:right}hr{border:0;border-top:1px solid #c5ccd3}';
export const documentHtml=(document:StudioDocument,title:string)=>'<!doctype html>\n<html lang="ko">\n<head>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;">\n<meta name="viewport" content="width=device-width,initial-scale=1">\n<meta name="referrer" content="no-referrer">\n<title>'
 +xmlText(title)+'</title>\n<style>'+css+'</style>\n</head>\n<body>\n'+document.blocks.flatMap(block=>parseMarkdown(block.text,{emphasis:true})).map(blockHtml).join('\n')+'\n</body>\n</html>\n';
