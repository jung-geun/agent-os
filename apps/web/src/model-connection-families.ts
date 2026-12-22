import {geminiTransportName} from '@agent-os/contracts/model-catalog';
import {featuredProviderIds,providerTitle} from './provider-account-kinds.ts';

export function connectionFamilyId(providerId:string):string {
 return geminiTransportName(providerId)?'google':providerId;
}

/** Group only for display. Keep every account and catalog entry under its original provider ID. */
export function connectionFamilies<P extends {id:string;label:string;chat:boolean},C extends {providerId:string}>(providers:readonly P[],connections:readonly C[]){
 const groups=new Map<string,{id:string;label:string;providers:P[];connections:C[]}>();
 function group(providerId:string,label:string){
  const id=connectionFamilyId(providerId);
  let family=groups.get(id);
  if(!family){family={id,label:id==='google'?'Gemini':providerTitle({id,label}),providers:[],connections:[]};groups.set(id,family);}
  return family;
 }
 for(const provider of providers)if(provider.chat)group(provider.id,provider.label).providers.push(provider);
 for(const connection of connections)group(connection.providerId,connection.providerId).connections.push(connection);
 const rank=(id:string)=>{const index=featuredProviderIds.indexOf(id);return index<0?featuredProviderIds.length:index;};
 return [...groups.values()].sort((a,b)=>rank(a.id)-rank(b.id)||a.label.localeCompare(b.label));
}

export function familyTabTarget(key:string,index:number,count:number):number|undefined {
 if(key==='Home')return 0;
 if(key==='End')return count-1;
 if(key==='ArrowRight')return (index+1)%count;
 if(key==='ArrowLeft')return (index+count-1)%count;
}
