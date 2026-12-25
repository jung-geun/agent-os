/** The journal has intent *and* a local successful exit. A mention, listing, mkdir -p, or shell script alone is not proof. */
export interface TempExec {session:string;command:string;summary:string;started:number;ended:number}
export interface TempProof {name:string;session:string;started:number;ended:number}
const creation=/^mkdir (?:-- )?((?:\/private)?\/tmp\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$/;
const mktemp=/^mktemp -d ((?:\/private)?\/tmp\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,110}?)(X{3,12})$/;
const folder='((?:/private)?/tmp/[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})';
// Only literal tokens; no shell expansion or arbitrary switches that could change the destination.
const literal='[A-Za-z0-9_./:@%+,=~-]+';
const copy=new RegExp('^cp (?:-R|-a|-cR|-Rc) (?:-- )?'+literal+' '+folder+'$');
const clone=new RegExp('^git clone (?:(?:--quiet|-q|--no-tags|--single-branch|--depth(?:=| )[0-9]+) )*(?:-- )?'+literal+' '+folder+'$');
const linked=new RegExp('^git worktree add (?:(?:--detach|--quiet|-q|-b '+literal+') )*(?:-- )?'+folder+'(?: '+literal+')?$');
export function tempProof(row:TempExec):TempProof|null{
 if(!Number.isFinite(row.started)||!Number.isFinite(row.ended)||row.ended<row.started||row.ended-row.started>900_000||!row.summary.endsWith('[exit code 0]'))return null;
 const cmd=row.command.trim(),lines=row.summary.split('\n');
 if(lines[0]!=='$ '+cmd)return null;
 const simple=creation.exec(cmd),template=mktemp.exec(cmd),result=lines[1];
 const path=simple?.[1]??copy.exec(cmd)?.[1]??clone.exec(cmd)?.[1]??linked.exec(cmd)?.[1]??(template&&result&&result.startsWith(template[1]!)&&
  result.length===template[1]!.length+template[2]!.length&&/^[A-Za-z0-9]+$/.test(result.slice(template[1]!.length))?result:null);
 return path?{name:path.slice(path.lastIndexOf('/')+1),session:row.session,started:row.started,ended:row.ended}:null;
}
