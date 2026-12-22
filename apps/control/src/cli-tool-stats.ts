import type {Database} from '@agent-os/db';
import type {CliToolUsage} from '@agent-os/contracts/cli-models';

const journalWindow=500_000,page=5_000;
const stamp=(value:unknown)=>value instanceof Date?value.getTime():Date.parse(String(value));
const nameOf=(value:unknown)=>typeof value==='string'&&/^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(value)?value:'기타 도구';
interface Event {seq:number;at:number;key:string;start:boolean;name:unknown;failed:boolean;ms:number|null}

/** An indexed, bounded suffix of the journal; subsequent reads only fetch appended events. No tool arguments are read. */
export class CliToolStats {
 private cursor=0;
 private floor=0;
 private events:Event[]=[];
 private reading:Promise<void>|undefined;
 private checkedAt=-Infinity;
 constructor(private readonly db:Database){}
 private async sync(now:number){
  const [top]=await this.db.sql`SELECT coalesce(max(seq),0) AS top FROM native_events`;
  const end=Number(top?.top??0);
  if(end<this.cursor){this.events=[];this.cursor=0;}
  this.floor=Math.max(0,end-journalWindow);
  this.cursor=Math.max(this.floor,this.cursor);
  while(this.cursor<end){
   const rows:Record<string,unknown>[]=await this.db.sql`SELECT seq,run_id,type,created_at,json_extract(payload,'$.toolCallId') AS call_id,json_extract(payload,'$.name') AS name,json_extract(payload,'$.isError') AS failed,json_extract(payload,'$.durationMs') AS ms FROM native_events WHERE seq>${this.cursor} AND seq<=${end} AND type IN ('tool.start','tool.result') ORDER BY seq LIMIT ${page}`;
   for(const row of rows){
    const seq=Number(row.seq),at=stamp(row.created_at),start=row.type==='tool.start';
    if(!Number.isFinite(at))continue;
    this.events.push({seq,at,key:row.call_id?`${row.run_id}:${row.call_id}`:`seq:${seq}`,start,name:row.name,failed:row.failed===true||row.failed===1||row.failed==='true',ms:typeof row.ms==='number'&&Number.isFinite(row.ms)&&row.ms>=0?row.ms:null});
   }
   this.cursor=rows.length<page?end:Number(rows.at(-1)!.seq);
  }
  this.events=this.events.filter(e=>e.seq>this.floor);
  this.checkedAt=now;
 }
 async read(from:number,to:number,cacheMs=15_000):Promise<{tools:CliToolUsage[];toolsTruncated:boolean}>{
  if(to-this.checkedAt>=cacheMs){this.reading??=this.sync(to).finally(()=>{this.reading=undefined;});await this.reading;}
  const calls=new Map<string,{start?:Event;end?:Event}>();
  for(const event of this.events){
   if(event.at>to)continue;
   const call=calls.get(event.key)??{};
   if(event.start)call.start??=event;else call.end??=event;
   calls.set(event.key,call);
  }
  const tools=new Map<string,{calls:number;failed:number;totalMs:number;timed:number}>();let count=0;
  for(const {start,end} of calls.values()){
   if((start?.at??end?.at??-Infinity)<from)continue;
   const name=nameOf(start?.name??end?.name),row=tools.get(name)??{calls:0,failed:0,totalMs:0,timed:0};
   row.calls++;count++;
   if(end?.failed)row.failed++;
   const ms=end?.ms??(start&&end?Math.max(0,end.at-start.at):null);
   if(ms!==null){row.totalMs+=ms;row.timed++;}
   tools.set(name,row);
  }
  return {tools:[...tools].map(([name,{calls,failed,totalMs,timed}])=>({name,calls,failed,totalMs,averageMs:timed?totalMs/timed:null,share:100*calls/count})).sort((a,b)=>b.calls-a.calls||a.name.localeCompare(b.name)),toolsTruncated:this.floor>0&&from<=(this.events[0]?.at??to)};
 }
}
