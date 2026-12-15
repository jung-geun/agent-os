/*
 * A small force-directed layout for the Agent Vault graph (no dependency): many-body repulsion with a distance cutoff, springs along
 * the edges (stronger for heavier ones), a pull of each node towards the anchor of its cluster (one project), a gentle pull to the
 * middle and, for nodes with a size, a collision pass so big nodes (projects of the map) do not overlap. Cluster anchors are laid
 * out as a sunflower, biggest cluster in the middle. Positions are deterministic for the same graph, so a refresh does not reshuffle
 * the picture.
 */
export interface ForceNode {id:string;cluster:string;degree:number;size:number;x:number;y:number;vx:number;vy:number;fixed:boolean}
export interface ForceLink {source:number;target:number;weight:number}
export interface Simulation {
 nodes:ForceNode[];links:ForceLink[];alpha:number;
 /** One step; returns false once the layout has settled. */
 tick():boolean;
 /** Wake the layout up again (after a drag), with a little energy. */
 reheat(alpha?:number):void;
}

/** A seeded pseudo-random generator (mulberry32) so the same graph starts from the same positions. */
function seeded(seed:number){return ()=>{seed|=0;seed=seed+0x6d2b79f5|0;let t=Math.imul(seed^seed>>>15,1|seed);t=t+Math.imul(t^t>>>7,61|t)^t;return ((t^t>>>14)>>>0)/4294967296;};}
const hash=(text:string)=>{let value=2166136261;for(let index=0;index<text.length;index++){value^=text.charCodeAt(index);value=Math.imul(value,16777619);}return value>>>0;};
const golden=Math.PI*(3-Math.sqrt(5));

/** Anchors of the clusters: a sunflower (phyllotaxis) around the centre, the biggest cluster first, so many projects fill a disc. */
export function clusterAnchors(sizes:Map<string,number>,options:{width:number;height:number}):Map<string,{x:number;y:number}>{
 const {width,height}=options,cx=width/2,cy=height/2;
 const clusters=[...sizes].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([cluster])=>cluster);
 if(clusters.length<=1)return new Map(clusters.map(cluster=>[cluster,{x:cx,y:cy}]));
 const spread=Math.min(width,height)*0.4/Math.sqrt(clusters.length);
 return new Map(clusters.map((cluster,index)=>{const radius=spread*Math.sqrt(index+0.5),angle=index*golden;return [cluster,{x:cx+Math.cos(angle)*radius*width/Math.max(width,height)*1.15,y:cy+Math.sin(angle)*radius}];}));
}

export function createSimulation(input:{id:string;cluster:string;degree:number;size?:number}[],edges:{source:string;target:string;weight:number}[],options:{width:number;height:number;previous?:Map<string,{x:number;y:number}>;clusterPull?:number}):Simulation{
 const {width,height}=options,cx=width/2,cy=height/2;
 const sizes=new Map<string,number>();for(const node of input)sizes.set(node.cluster,(sizes.get(node.cluster)??0)+1);
 const anchor=clusterAnchors(sizes,{width,height});
 const radius=Math.min(width,height)*0.32;
 const random=seeded(hash(input.map(node=>node.id).join('|')));
 const nodes:ForceNode[]=input.map(node=>{
  const kept=options.previous?.get(node.id),home=anchor.get(node.cluster)!,spread=Math.min(radius*0.8,12+Math.sqrt(sizes.get(node.cluster)??1)*10);
  return {id:node.id,cluster:node.cluster,degree:node.degree,size:node.size??0,x:kept?.x??home.x+(random()-0.5)*spread,y:kept?.y??home.y+(random()-0.5)*spread,vx:0,vy:0,fixed:false};
 });
 const index=new Map(nodes.map((node,position)=>[node.id,position]));
 const links:ForceLink[]=edges.flatMap(edge=>{const source=index.get(edge.source),target=index.get(edge.target);return source===undefined||target===undefined||source===target?[]:[{source,target,weight:edge.weight}];});
 const count=nodes.length,sized=nodes.some(node=>node.size>0);
 // Fewer nodes: more room each. The cutoff keeps a step near-linear for sparse layouts.
 const spacing=Math.max(22,Math.min(90,Math.sqrt(width*height/Math.max(count,1))*0.5));
 const cutoff=spacing*4,cutoff2=cutoff*cutoff,pull=options.clusterPull??0.02;
 const simulation:Simulation={nodes,links,alpha:options.previous&&options.previous.size>0?0.35:1,
  tick(){
   if(simulation.alpha<0.01)return false;
   const alpha=simulation.alpha;
   // Repulsion, and for sized nodes a hard push apart when they overlap.
   for(let i=0;i<count;i++){
    const a=nodes[i]!;
    for(let j=i+1;j<count;j++){
     const b=nodes[j]!;let dx=b.x-a.x,dy=b.y-a.y,d2=dx*dx+dy*dy;
     const touch=sized?a.size+b.size+6:0;
     if(d2>cutoff2&&d2>touch*touch)continue;
     if(d2<0.01){dx=(random()-0.5);dy=(random()-0.5);d2=dx*dx+dy*dy+0.01;}
     let force=spacing*spacing*alpha/d2*0.8;
     if(touch>0){const distance=Math.sqrt(d2);if(distance<touch)force+=(touch-distance)/distance*0.5;}
     const fx=dx*force,fy=dy*force;
     a.vx-=fx;a.vy-=fy;b.vx+=fx;b.vy+=fy;
    }
   }
   // Springs.
   for(const link of links){
    const a=nodes[link.source]!,b=nodes[link.target]!;
    const dx=b.x-a.x,dy=b.y-a.y,distance=Math.sqrt(dx*dx+dy*dy)||1;
    const rest=spacing*(1.5-0.6*link.weight)+a.size+b.size,strength=0.06+0.2*link.weight;
    const force=(distance-rest)/distance*strength*alpha*0.5,fx=dx*force,fy=dy*force;
    const share=(a.degree+b.degree)||2,wa=(b.degree+1)/(share+2),wb=(a.degree+1)/(share+2);
    a.vx+=fx*wa*2;a.vy+=fy*wa*2;b.vx-=fx*wb*2;b.vy-=fy*wb*2;
   }
   // Cluster and centre gravity.
   for(const node of nodes){
    const home=anchor.get(node.cluster)!;
    node.vx+=(home.x-node.x)*pull*alpha+(cx-node.x)*0.004*alpha;
    node.vy+=(home.y-node.y)*pull*alpha+(cy-node.y)*0.004*alpha;
   }
   for(const node of nodes){
    if(node.fixed){node.vx=0;node.vy=0;continue;}
    node.vx*=0.6;node.vy*=0.6;
    const speed=Math.sqrt(node.vx*node.vx+node.vy*node.vy),limit=spacing*0.8;
    if(speed>limit){node.vx*=limit/speed;node.vy*=limit/speed;}
    node.x+=node.vx;node.y+=node.vy;
   }
   simulation.alpha*=0.97;
   return true;
  },
  reheat(value=0.3){simulation.alpha=Math.max(simulation.alpha,value);},
 };
 return simulation;
}

/** Runs the layout without drawing until it settles or the time budget is spent; true when it settled. */
export function settle(simulation:Simulation,budgetMs=220,maxTicks=320):boolean{
 const start=performance.now();
 for(let tick=0;tick<maxTicks;tick++){if(!simulation.tick())return true;if(performance.now()-start>budgetMs)return false;}
 return simulation.alpha<0.01;
}

/** The box around every node, for fitting the view. */
export function bounds(nodes:readonly {x:number;y:number;size?:number}[]){
 if(!nodes.length)return {minX:0,minY:0,maxX:1,maxY:1};
 let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity;
 for(const node of nodes){const pad=node.size??0;minX=Math.min(minX,node.x-pad);minY=Math.min(minY,node.y-pad);maxX=Math.max(maxX,node.x+pad);maxY=Math.max(maxY,node.y+pad);}
 return {minX,minY,maxX,maxY};
}

/** Width of a label in pixels at `fontSize`, roughly: wide (Hangul, CJK) letters count as one em, the rest about 0.58 em. */
export function labelWidth(text:string,fontSize=12){let width=0;for(const char of text)width+=/[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(char)?fontSize:fontSize*0.58;return width;}
/**
 * Which labels fit: candidates in priority order, each a box beside its node; a label is skipped when it would overlap one already
 * placed or leave the canvas. `forced` labels (hovered, opened, found) are always placed first.
 */
export function placeLabels(candidates:readonly {id:string;x:number;y:number;r:number;text:string;forced?:boolean}[],options:{width:number;height:number;budget:number;fontSize?:number}):Set<string>{
 const fontSize=options.fontSize??12,placed:{x0:number;y0:number;x1:number;y1:number}[]=[],shown=new Set<string>();
 const ordered=[...candidates.filter(item=>item.forced),...candidates.filter(item=>!item.forced)];
 let free=0;
 for(const item of ordered){
  if(!item.forced&&free>=options.budget)break;
  const w=labelWidth(item.text,fontSize),box={x0:item.x+item.r+3,y0:item.y-fontSize*0.7,x1:item.x+item.r+3+w,y1:item.y+fontSize*0.5};
  if(!item.forced){
   if(box.x0<0||box.x1>options.width||box.y0<0||box.y1>options.height)continue;
   if(placed.some(other=>box.x0<other.x1&&box.x1>other.x0&&box.y0<other.y1&&box.y1>other.y0))continue;
   free++;
  }
  placed.push(box);shown.add(item.id);
 }
 return shown;
}
