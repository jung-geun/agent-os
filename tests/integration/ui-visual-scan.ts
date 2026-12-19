/**
 * Runs in the page (page.evaluate(visualScan, selectors)): what a contrast number misses in a dark theme, read from computed styles.
 *  - box: an element whose own fill is light (luminance > .4, mostly opaque) and large (> 2000px²): a light panel, card or field.
 *  - border: a visible light border (luminance > .45) on a side at least 40px long: a light divider or outline.
 *  - shadow: a box-shadow or outline in a light colour (not a focus ring).
 *  - svg: an SVG shape filled or stroked light (luminance > .75) over an area, or drawn in a colour that nearly vanishes into the
 *    background behind it (contrast < 1.35, e.g. a dark icon on a dark panel).
 *  - inverted: a mostly opaque fill darker than the fill behind it while that one is light (luminance > .3): a dark card on a light
 *    panel, the mixed tones of a half-dark window.
 *  - surface: not a defect but data: every mostly opaque fill over 20000px², to compare a window's tones (sidebar, page, cards).
 * Each entry names the element (tag.class path), the colour and its box. Used by ui-shots.test.ts and, with UI_AUDIT_SHOTS, by
 * ui-window-audit.test.ts (report.json "visual").
 */
export interface VisualEntry {kind:'box'|'border'|'shadow'|'svg'|'inverted'|'surface';element:string;color:string;rect:string;detail?:string}
export function visualScan(selectors:string[]):VisualEntry[]{
 const parse=(value:string)=>{const parts=value.match(/-?[\d.]+/g)?.map(Number)??[0,0,0,0];const scale=value.startsWith('color(')?255:1;if(value==='transparent'||value==='none'||!parts.length)return {r:0,g:0,b:0,a:0};return {r:parts[0]!*scale,g:parts[1]!*scale,b:parts[2]!*scale,a:parts.length>3?parts[3]!:1};};
 const lum=(c:{r:number;g:number;b:number})=>{const f=(v:number)=>{v=Math.max(0,Math.min(255,v))/255;return v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4;};return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);};
 const name=(node:Element)=>{const parts:string[]=[];for(let at:Element|null=node;at&&parts.length<3&&at!==document.body;at=at.parentElement){const classes=typeof at.className==='string'?at.className.trim().split(/\s+/).filter(Boolean).slice(0,2):[];parts.unshift(at.tagName.toLowerCase()+(classes.length?'.'+classes.join('.'):''));}return parts.join(' > ');};
 // The fill behind a node: its ancestors' fills blended from the page's base up (the base is the dark --bg when nothing is opaque).
 const behind=(node:Element|null)=>{const layers:{r:number;g:number;b:number;a:number}[]=[];for(let at=node;at;at=at.parentElement){const c=parse(getComputedStyle(at).backgroundColor);if(c.a>0)layers.push(c);if(c.a>=0.999)break;}let base={r:18,g:20,b:23,a:1};for(const layer of layers.reverse())base={r:layer.r*layer.a+base.r*(1-layer.a),g:layer.g*layer.a+base.g*(1-layer.a),b:layer.b*layer.a+base.b*(1-layer.a),a:1};return base;};
 const visible=(node:Element)=>{if(node.closest('[hidden],[aria-hidden="true"]:not(svg),dialog:not([open]),[popover]:not(:popover-open)'))return false;const style=getComputedStyle(node);if(style.visibility==='hidden'||style.display==='none'||Number(style.opacity)<0.3)return false;const rect=node.getBoundingClientRect();return rect.width>0&&rect.height>0;};
 const box=(rect:DOMRect)=>`${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}×${Math.round(rect.height)}`;
 const out:VisualEntry[]=[],seen=new Set<string>();
 const add=(entry:VisualEntry)=>{const key=entry.kind+entry.element+entry.color;if(seen.has(key))return;seen.add(key);out.push(entry);};
 const roots=selectors.flatMap(selector=>[...document.querySelectorAll(selector)]);
 for(const root of roots)for(const node of [root,...root.querySelectorAll('*')]){
  if(!visible(node))continue;
  const style=getComputedStyle(node),rect=node.getBoundingClientRect(),area=rect.width*rect.height;
  const fill=parse(style.backgroundColor);
  if(node instanceof SVGElement){
   if(!(node instanceof SVGGeometryElement)||node.closest('defs,mask,clipPath,pattern'))continue;
   const back=behind(node.closest('svg')?.parentElement??null);
   for(const [paint,value,opacity] of [['fill',style.fill,Number(style.fillOpacity)],['stroke',style.stroke,Number(style.strokeOpacity)]] as const){
    if(!value||value==='none'||value.startsWith('url('))continue;
    const c=parse(value);if(c.a*opacity<0.25)continue;
    if(paint==='stroke'&&parseFloat(style.strokeWidth)<=0)continue;
    const l=lum(c),b=lum(back),ratio=(Math.max(l,b)+0.05)/(Math.min(l,b)+0.05);
    if(l>0.75&&(paint==='stroke'||area>300))add({kind:'svg',element:name(node),color:`${paint} ${value}`,rect:box(rect),detail:'light paint'});
    else if(ratio<1.35&&area>60)add({kind:'svg',element:name(node),color:`${paint} ${value}`,rect:box(rect),detail:`vanishes ${ratio.toFixed(2)}:1 on rgb(${Math.round(back.r)},${Math.round(back.g)},${Math.round(back.b)})`});
   }
   continue;
  }
  if(fill.a>=0.85&&area>20000)add({kind:'surface',element:name(node),color:style.backgroundColor,rect:box(rect)});
  if(fill.a>=0.6&&area>2000&&lum(fill)>0.4)add({kind:'box',element:name(node),color:style.backgroundColor,rect:box(rect)});
  if(fill.a>=0.85&&area>2000){const back=behind(node.parentElement);if(lum(back)>0.3&&lum(fill)<lum(back)*0.5)add({kind:'inverted',element:name(node),color:style.backgroundColor,rect:box(rect),detail:`on rgb(${Math.round(back.r)},${Math.round(back.g)},${Math.round(back.b)})`});}
  if(style.backgroundImage!=='none'&&/gradient/.test(style.backgroundImage)&&area>2000){const stops=[...style.backgroundImage.matchAll(/(rgba?|color)\([^)]*\)/g)].map(match=>parse(match[0]));if(stops.some(stop=>stop.a>=0.6&&lum(stop)>0.45))add({kind:'box',element:name(node),color:style.backgroundImage.slice(0,90),rect:box(rect),detail:'light gradient'});}
  for(const side of ['Top','Right','Bottom','Left'] as const){
   const width=parseFloat(style.getPropertyValue(`border-${side.toLowerCase()}-width`));if(!width||style.getPropertyValue(`border-${side.toLowerCase()}-style`)==='none')continue;
   const length=side==='Top'||side==='Bottom'?rect.width:rect.height;if(length<40)continue;
   const c=parse(style.getPropertyValue(`border-${side.toLowerCase()}-color`));if(c.a<0.5)continue;
   if(lum(c)>0.45){add({kind:'border',element:name(node),color:style.getPropertyValue(`border-${side.toLowerCase()}-color`),rect:box(rect),detail:side.toLowerCase()});break;}
  }
  if(style.boxShadow!=='none'&&!node.matches(':focus,:focus-visible,:focus-within')){const colors=[...style.boxShadow.matchAll(/(rgba?|color)\([^)]*\)/g)].map(match=>parse(match[0]));if(colors.some(c=>c.a>=0.3&&lum(c)>0.6))add({kind:'shadow',element:name(node),color:style.boxShadow.slice(0,90),rect:box(rect)});}
 }
 return out;
}
