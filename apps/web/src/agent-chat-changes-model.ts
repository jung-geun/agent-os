import {z} from 'zod';

/**
 * The changes panel's data (GET /api/native-agent/sessions/:id/changes, apps/control/src/session-changes.ts): the files this
 * conversation's agents changed with write_file/edit_file as unified diffs from their checkpoints, and the repository's git diff.
 */
export const ChangeStatus=z.enum(['added','modified','deleted','unchanged','unknown','skipped']);
export type ChangeStatus=z.infer<typeof ChangeStatus>;
export const ChangedFileDiff=z.looseObject({path:z.string(),display:z.string(),status:ChangeStatus.catch('unknown'),added:z.number(),removed:z.number(),diff:z.string(),truncated:z.boolean(),note:z.string().optional(),runs:z.number().catch(0)});
export type ChangedFileDiff=z.infer<typeof ChangedFileDiff>;
export const GitFile=z.looseObject({path:z.string(),added:z.number(),removed:z.number(),binary:z.boolean()});
export const SessionChanges=z.looseObject({
 agent:z.looseObject({files:z.array(ChangedFileDiff),note:z.string(),truncated:z.boolean().catch(false)}),
 git:z.looseObject({repo:z.string().nullable(),label:z.string(),files:z.array(GitFile),added:z.number(),removed:z.number(),patch:z.string(),truncated:z.boolean(),error:z.string().optional()}),
});
export type SessionChanges=z.infer<typeof SessionChanges>;

export const statusLabels:Record<ChangeStatus,string>={added:'새 파일',modified:'수정',deleted:'삭제',unchanged:'변화 없음',unknown:'기록 없음',skipped:'기록 안 됨'};
/** Lines of a diff the panel draws at most (a longer diff says how much it left out). */
export const diffLineLimit=4000;

export type DiffLineKind='add'|'del'|'hunk'|'meta'|'context';
export interface DiffLine {kind:DiffLineKind;text:string}
/** A unified diff as lines with their kind, for colouring (file headers and `\ No newline` are meta). */
export function diffLines(text:string,limit=diffLineLimit):{lines:DiffLine[];hidden:number}{
 const all=text?text.split('\n'):[];
 const lines=all.slice(0,limit).map((line):DiffLine=>{
  if(line.startsWith('+++ ')||line.startsWith('--- ')||line.startsWith('diff --git ')||line.startsWith('index ')||line.startsWith('new file mode')||line.startsWith('deleted file mode')||line.startsWith('similarity index')||line.startsWith('rename ')||line.startsWith('Binary files ')||line.startsWith('\\'))return {kind:'meta',text:line};
  if(line.startsWith('@@'))return {kind:'hunk',text:line};
  if(line.startsWith('+'))return {kind:'add',text:line};
  if(line.startsWith('-'))return {kind:'del',text:line};
  return {kind:'context',text:line};
 });
 return {lines,hidden:Math.max(0,all.length-limit)};
}
/** Git quotes non-ASCII path bytes as octal and escapes tabs, quotes and backslashes. */
export function gitPath(value:string){
 if(!value.startsWith('"')||!value.endsWith('"'))return value;
 return value.slice(1,-1).replace(/(?:\\[0-7]{3})+|\\(.)/g,(raw,escaped:string|undefined)=>escaped===undefined
  ?new TextDecoder().decode(Uint8Array.from(raw.match(/[0-7]{3}/g)!,byte=>parseInt(byte,8)))
  :({n:'\n',t:'\t',r:'\r',b:'\b',f:'\f',v:'\v',a:'\x07'}[escaped]??escaped));
}
/** Prefer the destination file header: unlike a split on spaces, it also works for paths containing " b/". */
export function splitPatch(patch:string):{path:string;text:string}[]{
 if(!patch.trim())return [];
 return patch.split(/(?=^diff --git )/m).filter(part=>part.startsWith('diff --git ')).map(part=>{
  const header=part.split(/^@@/m,1)[0]!,to=/^\+\+\+ (.+?)(?:\t.*)?$/m.exec(header)?.[1],from=/^--- (.+?)(?:\t.*)?$/m.exec(header)?.[1];
  const rename=/^rename to (.+)$/m.exec(header)?.[1];
  const path=rename?gitPath(rename):gitPath((to&&to!=='/dev/null'?to:from)??/^diff --git .+? ("?b\/.+)$/m.exec(header)?.[1]??'?').replace(/^[ab]\//,'');
  return {path,text:part.replace(/\n$/,'')};
 });
}
