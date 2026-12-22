import {isValidElement,type ReactNode} from 'react';
import type {StudioWhiteboard} from '@agent-os/contracts/studio';
import {boardLayout,textWidth} from './studio-board.ts';
import {ChartDrawing,chartHeight,chartValues,chartWidth,colorOf,short,type ChartData} from './studio-chart.tsx';
import {BoardDrawing,inkOn} from './studio-render.tsx';
import {xmlText} from './studio-xml.ts';

/*
 * Charts and whiteboards as SVG files (docs/artifacts.md), from the same elements the console draws. Only the listed shapes and attributes
 * are written, every value goes through xmlText, and a reference may only point inside the file: no script, style, link, image or handler.
 */
const tags=new Set(['g','path','rect','circle','ellipse','line','polyline','polygon','text','tspan','defs','marker']);
const names:Readonly<Record<string,string>>={strokeWidth:'stroke-width',strokeOpacity:'stroke-opacity',strokeLinecap:'stroke-linecap',strokeLinejoin:'stroke-linejoin',fillOpacity:'fill-opacity',fontSize:'font-size',fontWeight:'font-weight',textAnchor:'text-anchor',markerEnd:'marker-end',
 ...Object.fromEntries(['x','y','x1','x2','y1','y2','cx','cy','r','rx','ry','dx','dy','width','height','d','points','fill','stroke','transform','id','viewBox','refX','refY','markerWidth','markerHeight','orient'].map(name=>[name,name]))};
type Props=Readonly<Record<string,unknown>>&{children?:ReactNode};
/** The SVG markup of elements made by components without hooks. `special` may draw a tag itself (or drop it with ''). */
export function svgMarkup(node:ReactNode,special:Readonly<Record<string,(props:Props)=>string>>={}):string{
 if(node === null||node === undefined||typeof node==='boolean')return '';
 if(typeof node==='string'||typeof node==='number'||typeof node==='bigint')return xmlText(String(node));
 if(Array.isArray(node))return node.map(item=>svgMarkup(item as ReactNode,special)).join('');
 if(!isValidElement(node))return '';
 const props=node.props as Props,{type}=node;
 if(typeof type==='function')return svgMarkup((type as (props:Props)=>ReactNode)(props),special);
 if(typeof type!=='string')return svgMarkup(props.children,special);
 if(Object.hasOwn(special,type))return special[type]!(props);
 if(!tags.has(type))return '';
 const attributes=Object.entries(props).flatMap(([key,value])=>{
  if(!Object.hasOwn(names,key)||typeof value!=='string'&&typeof value!=='number')return [];
  const text=String(value);
  return /url\s*\(/i.test(text)&&!/^url\(#[\w-]+\)$/.test(text)?[]:[' '+names[key]+'="'+xmlText(text)+'"'];
 }).join('');
 const inner=svgMarkup(props.children,special);
 return '<'+type+attributes+(inner?'>'+inner+'</'+type+'>':'/>');
}
const ink='#1d2733',font='system-ui, -apple-system, &quot;Malgun Gothic&quot;, sans-serif';
const file=(box:{x:number;y:number;w:number;h:number},inner:string,size:{w:number;h:number}=box)=>`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box.x} ${box.y} ${box.w} ${box.h}" width="${Math.round(size.w)}" height="${Math.round(size.h)}" color="${ink}" font-family="${font}"><rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="#ffffff"/>${inner}</svg>\n`;

export function chartSvg(chart:ChartData):string{
 const values=chartValues(chart),title=chart.title?34:8;
 // The names under the chart, wrapped to its width.
 let x=12,row=0;
 const legend=chart.type==='pie'?[]:chart.series.map((series,index)=>{const label=short(series.name,60),width=textWidth(label,12)+34;if(x+width>chartWidth-12&&x>12){x=12;row++;}const at={label,index,x,row};x+=width;return at;});
 const foot=legend.length?(row+1)*20+8:8,inner=values.length&&chart.categories.length?svgMarkup(ChartDrawing({chart,path:'',values})):`<text x="${chartWidth/2}" y="${chartHeight/2}" text-anchor="middle" font-size="14" fill="currentColor">그릴 값이 없습니다.</text>`;
 return file({x:0,y:0,w:chartWidth,h:title+chartHeight+foot},(chart.title?`<text x="${chartWidth/2}" y="23" text-anchor="middle" font-size="16" font-weight="600" fill="currentColor">${xmlText(short(chart.title,60))}</text>`:'')+`<g transform="translate(0 ${title})">${inner}</g>`
  +legend.map(item=>`<rect x="${item.x}" y="${title+chartHeight+item.row*20}" width="11" height="11" rx="2" fill="${colorOf(item.index)}"/><text x="${item.x+16}" y="${title+chartHeight+item.row*20+10}" font-size="12" fill="currentColor">${xmlText(item.label)}</text>`).join(''));
}

/** Lines of a text that fit a width, by estimated letter widths. */
export function wrapText(text:string,width:number,size:number):string[]{
 return text.split('\n').flatMap(paragraph=>{
  const lines:string[]=[];let line='';
  for(const word of paragraph.split(/(?<=\s)/)){
   if(line&&textWidth(line+word.trimEnd(),size)>width){lines.push(line.trimEnd());line='';}
   if(textWidth(word.trimEnd(),size)<=width){line+=word;continue;}
   for(const char of word){if(line&&textWidth(line+char,size)>width){lines.push(line);line='';}line+=char;}
  }
  return [...lines,line.trimEnd()];
 });
}
const most=20_000;
/** The whole board on white with a margin. Texts in shapes become plain SVG text, wrapped to the shape. */
export function boardSvg(board:StudioWhiteboard):{svg:string;width:number;height:number}{
 const layout=boardLayout(board),{bounds}=layout,box={x:bounds.x-24,y:bounds.y-24,w:Math.max(1,bounds.w)+48,h:Math.max(1,bounds.h)+48},scale=Math.min(1,most/box.w,most/box.h);
 const inner=svgMarkup(BoardDrawing({board,layout,marker:'arrow'}),{
  // The one HTML box the console draws: the text of a shape or note.
  foreignObject:props=>{
   const {x,y,width,height}=props as unknown as {x:number;y:number;width:number;height:number},item=board.elements.find(one=>(one.type==='shape'||one.type==='note')&&one.x===x&&one.y===y&&one.w===width&&one.h===height&&!!one.text&&textIn(props.children)===one.text);
   if(!item||item.type!=='shape'&&item.type!=='note')return '';
   const note=item.type==='note',size=14,step=19,lines=wrapText(item.text!,Math.max(size,width-16),size).slice(0,Math.max(1,Math.floor((height-8)/step))),color=inkOn(note?item.color??'#ffe58a':item.fill??'#e6eef8'),from=note?y+6+size:y+height/2-(lines.length-1)*step/2+size*.36;
   return `<text font-size="${size}" fill="${color}"${note?'':' text-anchor="middle"'}>${lines.map((line,index)=>`<tspan x="${note?x+8:x+width/2}" y="${(from+index*step).toFixed(1)}">${xmlText(line)}</tspan>`).join('')}</text>`;
  },
 }).replace(' orient="auto-start-reverse"',' orient="auto"').replace('fill="context-stroke"','fill="'+ink+'"');
 return {svg:file(box,inner,{w:box.w*scale,h:box.h*scale}),width:box.w*scale,height:box.h*scale};
}
function textIn(node:ReactNode):string{return typeof node==='string'?node:Array.isArray(node)?node.map(item=>textIn(item as ReactNode)).join(''):isValidElement(node)?textIn((node.props as Props).children):'';}
