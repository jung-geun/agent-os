import type {DesktopBounds,WindowRectangle} from './web-desktop-state.ts';

export const resizeEdges=['n','ne','e','se','s','sw','w','nw'] as const;
export type ResizeEdge=typeof resizeEdges[number];

/** Clamp moving edges while keeping each opposite edge fixed inside the stage inset. */
export function resizedRectangle(rectangle:WindowRectangle,edge:ResizeEdge,dx:number,dy:number,bounds:DesktopBounds):WindowRectangle{
 const right=rectangle.x+rectangle.width,bottom=rectangle.y+rectangle.height,minWidth=Math.min(340,bounds.width-16),minHeight=Math.min(260,bounds.height-16);
 let {x,y,width,height}=rectangle;
 if(edge.includes('w')){x=Math.min(right-minWidth,Math.max(8,rectangle.x+dx));width=right-x;}
 if(edge.includes('e'))width=Math.max(minWidth,Math.min(bounds.width-8,right+dx)-x);
 if(edge.includes('n')){y=Math.min(bottom-minHeight,Math.max(8,rectangle.y+dy));height=bottom-y;}
 if(edge.includes('s'))height=Math.max(minHeight,Math.min(bounds.height-8,bottom+dy)-y);
 return {x,y,width,height};
}
