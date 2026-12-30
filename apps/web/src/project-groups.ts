/** Keep the server order; repeat a category heading if its projects are not adjacent. */
export function groupProjects<T extends {category?:string|undefined;categoryKey?:string|undefined}>(projects:readonly T[]){
 const groups:{key:string;label:string|null;projects:T[]}[]=[];
 let previous:string|undefined;
 for(const project of projects){
  const label=project.category??null,key=label?'channel:'+(project.categoryKey??label):'other';
  if(key!==previous){groups.push({key:key+':'+groups.length,label,projects:[]});previous=key;}
  groups[groups.length-1]!.projects.push(project);
 }
 return groups;
}
