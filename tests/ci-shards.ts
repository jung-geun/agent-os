import {readFileSync} from 'node:fs';
import {relative,sep} from 'node:path';
import {BaseSequencer,type TestSpecification} from 'vitest/node';

/*
 * Vitest's own --shard splits by file hash: measured on GitHub the eight parts ran 4.5 to 11 minutes. This splits the same file
 * list by measured seconds instead: longest first, each onto the part with the least work so far. Every file lands in exactly one
 * part whatever the numbers say, so stale timings cost balance, never coverage. A file that is not listed counts as DEFAULT_SECONDS.
 */
export const DEFAULT_SECONDS=4;

export function splitByTime(files:string[],count:number,seconds:Record<string,number>):string[][]{
 const parts=Array.from({length:count},()=>({total:0,files:[] as string[]}));
 const weight=(file:string)=>seconds[file]??DEFAULT_SECONDS;
 // Plain code-unit order for ties: every machine must compute the same split.
 for(const file of [...files].sort((a,b)=>weight(b)-weight(a)||(a<b?-1:a>b?1:0))){
  const part=parts.reduce((least,next)=>next.total<least.total?next:least);
  part.files.push(file);part.total+=weight(file);
 }
 return parts.map(part=>part.files);
}

export class TimedSequencer extends BaseSequencer{
 override async shard(specs:TestSpecification[]):Promise<TestSpecification[]>{
  const {shard,root}=this.ctx.config;
  const seconds=JSON.parse(readFileSync(new URL('./ci-timings.json',import.meta.url),'utf8')) as Record<string,number>;
  const name=(spec:TestSpecification)=>relative(root,spec.moduleId).split(sep).join('/');
  const mine=new Set(splitByTime([...new Set(specs.map(name))],shard!.count,seconds)[shard!.index-1]);
  return specs.filter(spec=>mine.has(name(spec)));
 }
}
