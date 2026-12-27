/** Owner-only display grouping. The opaque key prevents equal names in different servers from being merged. */
export function groupProjects<T extends {category?:string|undefined;categoryKey?:string|undefined}>(projects:readonly T[]){
 const groups=new Map<string,{key:string;label:string|null;projects:T[]}>();
 for(const project of projects){
  const label=project.category??null,key=label?'channel:'+(project.categoryKey??label):'other';
  let group=groups.get(key);
  if(!group){group={key,label,projects:[]};groups.set(key,group);}
  group.projects.push(project);
 }
 return [...groups.values()].sort((a,b)=>a.label===null?Number(b.label!==null):b.label===null?-1:a.label.localeCompare(b.label)||a.key.localeCompare(b.key));
}
