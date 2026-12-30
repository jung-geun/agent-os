/** Keep the server order; repeat a category heading if its projects are not adjacent. */
export function groupProjects<T extends {category?:string|undefined;categoryKey?:string|undefined}>(projects:readonly T[]){
 const groups:{key:string;label:string|null;projects:T[]}[]=[];
 const occurrences=new Map<string,number>();
 let previous:string|undefined;
 for(const project of projects){
  const label=project.category??null,key=label?'channel:'+(project.categoryKey??label):'other';
  if(key!==previous){const count=occurrences.get(key)??0;occurrences.set(key,count+1);groups.push({key:key+':'+count,label,projects:[]});previous=key;}
  groups[groups.length-1]!.projects.push(project);
 }
 return groups;
}
