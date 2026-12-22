import {geminiTransportName} from '@agent-os/contracts/model-catalog';
import {connectRoute,featuredProviderIds,providerTitle,type CatalogProviderLike} from './provider-account-kinds.ts';

export function connectionFamilyId(providerId:string):string {
 return geminiTransportName(providerId)?'google':providerId;
}
export interface ConnectionFamily<P,C>{id:string;label:string;/** Catalog entries AgentOS can connect. */providers:P[];/** Connected accounts only. */connections:C[]}

/**
 * The tiles of the AI provider screen. Every account and catalog entry keeps its original provider ID; the grouping is for display.
 * A disconnected connection is neither listed nor counted, and a catalog provider AgentOS cannot connect (connectRoute) makes no tile.
 */
export function connectionFamilies<P extends CatalogProviderLike&{chat:boolean},C extends {providerId:string;status:string}>(providers:readonly P[],connections:readonly C[]):ConnectionFamily<P,C>[]{
 const groups=new Map<string,ConnectionFamily<P,C>>();
 function group(providerId:string,label:string){
  const id=connectionFamilyId(providerId);
  let family=groups.get(id);
  if(!family){family={id,label:id==='google'?'Gemini':providerTitle({id,label}),providers:[],connections:[]};groups.set(id,family);}
  return family;
 }
 for(const provider of providers)if(connectRoute(provider))group(provider.id,provider.label).providers.push(provider);
 for(const connection of connections)if(connection.status==='configured')group(connection.providerId,providers.find(provider=>provider.id===connection.providerId)?.label??connection.providerId).connections.push(connection);
 const rank=(id:string)=>{const index=featuredProviderIds.indexOf(id);return index<0?featuredProviderIds.length:index;};
 return [...groups.values()].sort((a,b)=>rank(a.id)-rank(b.id)||a.label.localeCompare(b.label));
}
/** 등록된 프로바이더 (at least one connected account) and the ones that can be added. */
export function splitFamilies<P,C>(families:readonly ConnectionFamily<P,C>[]){
 return {registered:families.filter(family=>family.connections.length>0),addable:families.filter(family=>!family.connections.length)};
}

/** Where an arrow, Home or End key moves the focus in a grid of tiles with `columns` columns; undefined for any other key. */
export function tileTarget(key:string,index:number,count:number,columns=1):number|undefined {
 if(key==='Home')return 0;
 if(key==='End')return count-1;
 if(key==='ArrowRight')return (index+1)%count;
 if(key==='ArrowLeft')return (index+count-1)%count;
 if(key==='ArrowDown')return index+columns<count?index+columns:index;
 if(key==='ArrowUp')return index-columns>=0?index-columns:index;
}
/** Columns the browser laid the tiles out in: how many share the first tile's row. */
export const tileColumns=(tiles:readonly {offsetTop:number}[])=>Math.max(1,tiles.filter(tile=>tile.offsetTop===tiles[0]!.offsetTop).length);
