import type {StudioSlides} from '@agent-os/contracts/studio';
import {parseMarkdown,type Block} from './agent-chat-model.ts';
import {chartColors,type ChartData} from './studio-chart.tsx';
import {contentTypes,coreProperties,corePart,coreRelation,officeRels,officeTypes,relationships,textRuns} from './studio-export-docx.ts';
import {spreadsheetXlsx} from './studio-export-xlsx.ts';
import {inkOn,type Slide} from './studio-render.tsx';
import {addressOf,type Sheet} from './studio-sheet-edit.ts';
import {xmlHead,xmlText} from './studio-xml.ts';
import {writeZip} from './studio-zip.ts';

/*
 * Slides as PPTX (docs/artifacts.md): our own small writer. Texts and shapes stay editable, charts are real charts with their numbers in an
 * embedded sheet, speaker notes are kept. No macro, action, link or external relationship is ever written.
 */
type Element=Slide['elements'][number];
interface Picture {file:string;size:{width:number;height:number}|null}
/** Turns a picture PowerPoint does not show (WebP, SVG) into PNG bytes; null when that is not possible. */
export type Rasterize=(source:string)=>Promise<Uint8Array|null>;
const base64=(text:string)=>Uint8Array.from(atob(text),char=>char.charCodeAt(0));
const main='http://schemas.openxmlformats.org/drawingml/2006/main',presentation='http://schemas.openxmlformats.org/presentationml/2006/main',spaces=`xmlns:a="${main}" xmlns:r="${officeRels}" xmlns:p="${presentation}"`;
const chartSpace='http://schemas.openxmlformats.org/drawingml/2006/chart';
const rgb=(color:string)=>{const hex=color.slice(1),full=hex.length===3?[...hex].map(char=>char+char).join(''):hex;return full.slice(0,6).toUpperCase();};
const solid=(color:string)=>{const alpha=color.length===9?Math.round(parseInt(color.slice(7),16)/255*100_000):100_000;return `<a:solidFill><a:srgbClr val="${rgb(color)}"${alpha<100_000?`><a:alpha val="${alpha}"/></a:srgbClr>`:'/>'}</a:solidFill>`;};
/** A slide is 720 pixels, 7.5 inches, high. */
const points=(pixels:number)=>Math.round(Math.max(1,Math.min(4_000,pixels*.75))*100);

const runXml=(text:string,size:number,color:string,{bold,italic,code}:{bold?:boolean;italic?:boolean;code?:boolean})=>text.split('\n').map((line,index)=>(index?'<a:br/>':'')+(line?`<a:r><a:rPr lang="ko-KR" sz="${size}"${bold?' b="1"':''}${italic?' i="1"':''} dirty="0">${solid(color)}${code?'<a:latin typeface="Consolas"/>':''}</a:rPr><a:t>${xmlText(line)}</a:t></a:r>`:'')).join('');
const headings=[1.75,1.4,1.2,1] as const;
function paragraphs(blocks:readonly Block[],pixels:number,color:string,align:string|undefined,title:number):string{
 const side=align==='center'?' algn="ctr"':align==='right'?' algn="r"':'';
 const line=(inner:string,properties='',extra='')=>`<a:p><a:pPr${side}${properties}>${extra||'<a:buNone/>'}</a:pPr>${inner}</a:p>`;
 const runs=(items:Parameters<typeof textRuns>[0],size=pixels,marks={})=>textRuns(items,marks).map(run=>runXml(run.text,points(size),color,run.marks)).join('');
 return blocks.flatMap(block=>{
  switch(block.type){
   case 'heading':return [line(runs(block.inline,pixels*(block.level===1?title:headings[block.level-1]!),{bold:true}))];
   case 'paragraph':return [line(runs(block.inline))];
   case 'quote':return [line(runs(block.inline,pixels,{italic:true}))];
   case 'list':return block.items.map(item=>line(runs(item),' marL="342900" indent="-342900"',block.ordered?'<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod"/>':'<a:buFont typeface="Arial"/><a:buChar char="•"/>'));
   case 'code':return [line(runXml(block.text,points(pixels*.9),color,{code:true}))];
   case 'table':return [block.header,...block.rows].map((row,index)=>line(row.map(cell=>runs(cell,pixels,index?{}:{bold:true})).join(runXml('  |  ',points(pixels),color,{}))));
   case 'rule':return [line(runXml('———',points(pixels),color,{}))];
  }
 }).join('')||'<a:p><a:endParaRPr lang="ko-KR"/></a:p>';
}

function chartXml(chart:ChartData):string{
 const columns=chart.series.length,rows=chart.categories.length,scatter=chart.type==='scatter',numeric=scatter&&chart.categories.every(value=>value.trim()!==''&&Number.isFinite(Number(value)));
 const letter=(column:number)=>addressOf(0,column).slice(0,-1),range=(column:number)=>`Data!$${letter(column)}$2:$${letter(column)}$${rows+1}`;
 const texts=(tag:string)=>`<c:${tag}><c:strRef><c:f>${range(0)}</c:f><c:strCache><c:ptCount val="${rows}"/>${chart.categories.map((value,index)=>`<c:pt idx="${index}"><c:v>${xmlText(value)}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:${tag}>`;
 const numbers=(tag:string,values:readonly (number|null)[],column:number)=>`<c:${tag}><c:numRef><c:f>${range(column)}</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${rows}"/>${values.map((value,index)=>value === null?'':`<c:pt idx="${index}"><c:v>${value}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:${tag}>`;
 const paint=(index:number)=>solid(chartColors[index%chartColors.length]!),series=chart.series.slice(0,chart.type==='pie'?1:columns).map((item,index)=>{
  const head=`<c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:strRef><c:f>Data!$${letter(index+1)}$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xmlText(item.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>`;
  if(scatter)return `<c:ser>${head}<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="7"/><c:spPr>${paint(index)}</c:spPr></c:marker>${numeric?numbers('xVal',chart.categories.map(Number),0):texts('xVal')}${numbers('yVal',item.values,index+1)}<c:smooth val="0"/></c:ser>`;
  const look=chart.type==='line'?`<c:spPr><a:ln w="28575" cap="rnd">${paint(index)}</a:ln></c:spPr><c:marker><c:symbol val="none"/></c:marker>`:chart.type==='pie'?chart.categories.map((_,at)=>`<c:dPt><c:idx val="${at}"/><c:bubble3D val="0"/><c:spPr>${paint(at)}</c:spPr></c:dPt>`).join(''):`<c:spPr>${paint(index)}</c:spPr>`+(chart.type==='bar'?'<c:invertIfNegative val="0"/>':'');
  return `<c:ser>${head}${look}${texts('cat')}${numbers('val',item.values,index+1)}${chart.type==='line'?'<c:smooth val="0"/>':''}</c:ser>`;
 }).join('');
 const axes='<c:axId val="111"/><c:axId val="222"/>',grouping='<c:grouping val="standard"/><c:varyColors val="0"/>';
 const plot=chart.type==='bar'?`<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${series}<c:gapWidth val="60"/>${axes}</c:barChart>`:chart.type==='line'?`<c:lineChart>${grouping}${series}<c:marker val="1"/>${axes}</c:lineChart>`:chart.type==='area'?`<c:areaChart>${grouping}${series}${axes}</c:areaChart>`:chart.type==='pie'?`<c:pieChart><c:varyColors val="1"/>${series}<c:firstSliceAng val="0"/></c:pieChart>`:`<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>${series}${axes}</c:scatterChart>`;
 const axis=(tag:string,id:number,cross:number,position:string,rest='')=>`<c:${tag}><c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="${position}"/>${position==='l'?'<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="D5DBE1"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>':''}<c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cross}"/><c:crosses val="autoZero"/>${rest}</c:${tag}>`;
 const title=chart.title?`<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr lang="ko-KR" sz="1400"/><a:t>${xmlText(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`:'';
 return xmlHead+`<c:chartSpace xmlns:c="${chartSpace}" xmlns:a="${main}" xmlns:r="${officeRels}"><c:roundedCorners val="0"/><c:chart>${title}<c:autoTitleDeleted val="${title?0:1}"/><c:plotArea><c:layout/>${plot}${chart.type==='pie'?'':(scatter?axis('valAx',111,222,'b'):axis('catAx',111,222,'b','<c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/>'))+axis('valAx',222,111,'l')}</c:plotArea><c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend><c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`;
}
function chartSheet(chart:ChartData):Uint8Array{
 const cells:Sheet['cells']={},numeric=chart.type==='scatter'&&chart.categories.every(value=>value.trim()!==''&&Number.isFinite(Number(value)));
 chart.categories.forEach((value,row)=>{cells[addressOf(row+1,0)]={value:numeric?Number(value):value};});
 chart.series.forEach((series,column)=>{cells[addressOf(0,column+1)]={value:series.name};series.values.forEach((value,row)=>{if(value !== null)cells[addressOf(row+1,column+1)]={value};});});
 return spreadsheetXlsx({sheets:[{name:'Data',cells}]},'Data');
}

const group='<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const theme=(name:string)=>xmlHead+`<a:theme xmlns:a="${main}" name="${name}"><a:themeElements><a:clrScheme name="AgentOS"><a:dk1><a:srgbClr val="1D2733"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="46586B"/></a:dk2><a:lt2><a:srgbClr val="EDF1F5"/></a:lt2>${chartColors.slice(0,6).map((color,index)=>`<a:accent${index+1}><a:srgbClr val="${rgb(color)}"/></a:accent${index+1}>`).join('')}<a:hlink><a:srgbClr val="1F5FA8"/></a:hlink><a:folHlink><a:srgbClr val="6B4FA0"/></a:folHlink></a:clrScheme><a:fontScheme name="AgentOS">${['majorFont','minorFont'].map(font=>`<a:${font}><a:latin typeface="Calibri"/><a:ea typeface="맑은 고딕"/><a:cs typeface=""/></a:${font}>`).join('')}</a:fontScheme><a:fmtScheme name="AgentOS"><a:fillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${[6350,12700,19050].map(width=>`<a:ln w="${width}"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`).join('')}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;
const colorMap='<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>',white='<p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>';

export async function slidesPptx(deck:StudioSlides,title:string,rasterize:Rasterize):Promise<{bytes:Uint8Array<ArrayBuffer>;notes:string[]}>{
 const [width,height]=deck.aspect==='4:3'?[9_144_000,6_858_000]:[12_192_000,6_858_000],pixel=height/720;
 const files:(readonly [string,string|Uint8Array])[]=[],types:(readonly [string,string])[]=[],kinds=new Set<string>(),pictures=new Map<string,Picture|null>(),problems=new Set<string>();
 let charts=0,noted=0;
 const picture=async(source:string):Promise<Picture|null>=>{
  const known=pictures.get(source);if(known !== undefined)return known;
  const match=/^data:image\/([a-z+]+);base64,(.*)$/s.exec(source)!,direct=match[1]==='png'||match[1]==='jpeg'||match[1]==='gif',bytes=direct?base64(match[2]!):await rasterize(source).catch(()=>null),extension=direct?match[1]!:'png';
  const made=bytes?{file:'image'+(pictures.size+1)+'.'+extension,size:imageSize(bytes)}:null;
  if(bytes&&made){files.push(['ppt/media/'+made.file,bytes]);kinds.add(extension);}else problems.add('바꿀 수 없는 그림은 대체 글로 넣었습니다.');
  pictures.set(source,made);
  return made;
 };
 for(const [index,slide] of deck.slides.entries()){
  const links:[string,string,string][]=[['rId1','slideLayout','../slideLayouts/slideLayout1.xml']],ink=inkOn(slide.background);
  const link=(type:string,target:string)=>{const id='rId'+(links.length+1);links.push([id,type,target]);return id;};
  let shapes='',id=1;
  const box=(element:Element)=>`<a:off x="${Math.round(element.x/100*width)}" y="${Math.round(element.y/100*height)}"/><a:ext cx="${Math.round(element.w/100*width)}" cy="${Math.round(element.h/100*height)}"/>`;
  const name=(element:Element,label:string,alt='')=>`<p:cNvPr id="${++id}" name="${label} ${id-1}"${alt?` descr="${xmlText(alt)}"`:''}/>`;
  const textBox=(element:Element,blocks:readonly Block[],size:number,color:string,align?:string)=>`<p:sp><p:nvSpPr>${name(element,'글')}<p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>${box(element)}</a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs(blocks,size,color,align,slide.layout==='title'?2.2:slide.layout==='section'?2:1.75)}</p:txBody></p:sp>`;
  for(const element of slide.elements){
   if(element.type==='markdown')shapes+=textBox(element,parseMarkdown(element.text,{emphasis:true}),element.fontSize??26,element.color??ink,element.align);
   else if(element.type==='image'){
    const found=await picture(element.src);
    if(!found)shapes+=textBox(element,[{type:'paragraph',inline:[{type:'text',text:'[그림: '+(element.alt||'설명 없음')+']'}]}],20,ink);
    else{
     // Fitted into its box without being stretched, as the viewer shows it.
     const ratio=found.size&&found.size.height?found.size.width/found.size.height:null,w=element.w/100*width,h=element.h/100*height,cx=ratio?Math.min(w,h*ratio):w,cy=ratio?Math.min(h,w/ratio):h;
     shapes+=`<p:pic><p:nvPicPr>${name(element,'그림',element.alt??'')}<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="${link('image','../media/'+found.file)}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${Math.round(element.x/100*width+(w-cx)/2)}" y="${Math.round(element.y/100*height+(h-cy)/2)}"/><a:ext cx="${Math.round(cx)}" cy="${Math.round(cy)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`;
    }
   }
   else if(element.type==='chart'){
    const number=++charts,file='chart'+number+'.xml';
    files.push(['ppt/charts/'+file,chartXml(element.chart)],['ppt/charts/_rels/'+file+'.rels',relationships([['rId1','package','../embeddings/sheet'+number+'.xlsx']])],['ppt/embeddings/sheet'+number+'.xlsx',chartSheet(element.chart)]);
    types.push(['ppt/charts/'+file,officeTypes+'drawingml.chart+xml']);kinds.add('xlsx');
    shapes+=`<p:graphicFrame><p:nvGraphicFramePr>${name(element,'차트',element.chart.title??'')}<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm>${box(element)}</p:xfrm><a:graphic><a:graphicData uri="${chartSpace}"><c:chart xmlns:c="${chartSpace}" r:id="${link('chart','../charts/'+file)}"/></a:graphicData></a:graphic></p:graphicFrame>`;
   }
   else{
    const line=element.shape==='line'||element.shape==='arrow',stroke=element.stroke??(line?element.fill??ink:undefined),fill=element.fill??(element.stroke?undefined:'#dfe7f0'),border=stroke?`<a:ln w="${Math.round(3*pixel)}">${solid(stroke)}${element.shape==='arrow'?'<a:tailEnd type="triangle"/>':''}</a:ln>`:'<a:ln><a:noFill/></a:ln>';
    if(line)shapes+=`<p:cxnSp><p:nvCxnSpPr>${name(element,'선',element.text??'')}<p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm>${box(element)}</a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom>${border}</p:spPr></p:cxnSp>`;
    else shapes+=`<p:sp><p:nvSpPr>${name(element,'도형')}<p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm>${box(element)}</a:xfrm><a:prstGeom prst="${element.shape==='rounded'?'roundRect':element.shape}"><a:avLst/></a:prstGeom>${fill?solid(fill):'<a:noFill/>'}${border}</p:spPr><p:txBody><a:bodyPr lIns="45720" tIns="45720" rIns="45720" bIns="45720" anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/>${runXml(element.text??'',points(22),element.fill?inkOn(element.fill):element.stroke?ink:inkOn('#dfe7f0'),{})}</a:p></p:txBody></p:sp>`;
   }
  }
  const number=index+1,part='ppt/slides/slide'+number+'.xml';
  if(slide.notes?.trim()){
   const file='notesSlide'+(++noted)+'.xml';link('notesSlide','../notesSlides/'+file);
   files.push(['ppt/notesSlides/'+file,xmlHead+`<p:notes ${spaces}><p:cSld><p:spTree>${group}<p:sp><p:nvSpPr><p:cNvPr id="2" name="슬라이드"/><p:cNvSpPr><a:spLocks noGrp="1" noRot="1" noChangeAspect="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="메모"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${paragraphs(parseMarkdown(slide.notes,{emphasis:true}),16,'#1d2733',undefined,1.2)}</p:txBody></p:sp></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>`],['ppt/notesSlides/_rels/'+file+'.rels',relationships([['rId1','notesMaster','../notesMasters/notesMaster1.xml'],['rId2','slide','../slides/slide'+number+'.xml']])]);
   types.push(['ppt/notesSlides/'+file,officeTypes+'presentationml.notesSlide+xml']);
  }
  files.push([part,xmlHead+`<p:sld ${spaces}><p:cSld>${slide.background?`<p:bg><p:bgPr>${solid(slide.background)}<a:effectLst/></p:bgPr></p:bg>`:''}<p:spTree>${group}${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`],['ppt/slides/_rels/slide'+number+'.xml.rels',relationships(links)]);
  types.push([part,officeTypes+'presentationml.slide+xml']);
 }
 const kind=officeTypes+'presentationml.',count=deck.slides.length,placeholder=(id:number,name:string,type:string,x:number,y:number,w:number,h:number,text:boolean)=>`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="${type}"${text?' idx="1"':''}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>${text?'<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="ko-KR"/></a:p></p:txBody>':''}</p:sp>`;
 const head:(readonly [string,string])[]=[
  ['[Content_Types].xml',contentTypes([['ppt/presentation.xml',kind+'presentation.main+xml'],['ppt/slideMasters/slideMaster1.xml',kind+'slideMaster+xml'],['ppt/slideLayouts/slideLayout1.xml',kind+'slideLayout+xml'],['ppt/theme/theme1.xml',officeTypes+'theme+xml'],...noted?[['ppt/notesMasters/notesMaster1.xml',kind+'notesMaster+xml'],['ppt/theme/theme2.xml',officeTypes+'theme+xml']] as const:[],...types,corePart],[...kinds].map(extension=>[extension,extension==='xlsx'?officeTypes+'spreadsheetml.sheet':'image/'+extension]))],
  ['_rels/.rels',relationships([['rId1','officeDocument','ppt/presentation.xml'],coreRelation])],
  ['docProps/core.xml',coreProperties(title)],
  ['ppt/presentation.xml',xmlHead+`<p:presentation ${spaces}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>${noted?'<p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst>':''}<p:sldIdLst>${deck.slides.map((_,index)=>`<p:sldId id="${256+index}" r:id="rId${index+10}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${width}" cy="${height}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`],
  ['ppt/_rels/presentation.xml.rels',relationships([['rId1','slideMaster','slideMasters/slideMaster1.xml'],...noted?[['rId2','notesMaster','notesMasters/notesMaster1.xml'] as const]:[],['rId3','theme','theme/theme1.xml'],...Array.from({length:count},(_,index)=>['rId'+(index+10),'slide','slides/slide'+(index+1)+'.xml'] as const)])],
  ['ppt/slideMasters/slideMaster1.xml',xmlHead+`<p:sldMaster ${spaces}><p:cSld>${white}<p:spTree>${group}</p:spTree></p:cSld>${colorMap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`],
  ['ppt/slideMasters/_rels/slideMaster1.xml.rels',relationships([['rId1','slideLayout','../slideLayouts/slideLayout1.xml'],['rId2','theme','../theme/theme1.xml']])],
  ['ppt/slideLayouts/slideLayout1.xml',xmlHead+`<p:sldLayout ${spaces} type="blank" preserve="1"><p:cSld name="빈 화면"><p:spTree>${group}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`],
  ['ppt/slideLayouts/_rels/slideLayout1.xml.rels',relationships([['rId1','slideMaster','../slideMasters/slideMaster1.xml']])],
  ['ppt/theme/theme1.xml',theme('AgentOS')],
  ...noted?[['ppt/notesMasters/notesMaster1.xml',xmlHead+`<p:notesMaster ${spaces}><p:cSld>${white}<p:spTree>${group}${placeholder(2,'슬라이드','sldImg',685800,1143000,5486400,3086100,false)}${placeholder(3,'메모','body',685800,4400550,5486400,3600450,true)}</p:spTree></p:cSld>${colorMap}</p:notesMaster>`],['ppt/notesMasters/_rels/notesMaster1.xml.rels',relationships([['rId1','theme','../theme/theme2.xml']])],['ppt/theme/theme2.xml',theme('AgentOS Notes')]] as const:[],
 ];
 return {bytes:writeZip([...head,...files]),notes:[...problems]};
}

/** Pixel size from a PNG, GIF or JPEG header, or null. */
export function imageSize(bytes:Uint8Array):{width:number;height:number}|null{
 const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
 if(bytes.length>24&&view.getUint32(0)===0x89504e47)return {width:view.getUint32(16),height:view.getUint32(20)};
 if(bytes.length>10&&view.getUint32(0)===0x47494638)return {width:view.getUint16(6,true),height:view.getUint16(8,true)};
 if(bytes.length>4&&view.getUint16(0)===0xffd8)for(let at=2;at+9<bytes.length;){
  if(bytes[at]!==0xff)return null;
  const mark=bytes[at+1]!;
  if(mark>=0xc0&&mark<=0xcf&&![0xc4,0xc8,0xcc].includes(mark))return {width:view.getUint16(at+7),height:view.getUint16(at+5)};
  at+=2+view.getUint16(at+2);
 }
 return null;
}
