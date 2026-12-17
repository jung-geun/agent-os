import type {TaskConnection,TaskProcess} from '@agent-os/contracts/task-manager';

/** Pure helpers of the 작업 관리자 window (task-manager.tsx): filtering, sorting, tree view, histories and labels. */
export type TaskTab='cpu'|'memory'|'gpu'|'disk'|'network'|'connections'|'monitor'|'history';
export const taskTabs:{key:TaskTab;label:string;group:'process'|'other'}[]=[
 {key:'cpu',label:'CPU',group:'process'},{key:'memory',label:'메모리',group:'process'},{key:'gpu',label:'GPU',group:'other'},
 {key:'disk',label:'디스크',group:'process'},{key:'network',label:'네트워크',group:'process'},{key:'connections',label:'연결',group:'other'},
 {key:'monitor',label:'모니터',group:'other'},{key:'history',label:'기록',group:'other'},
];
export type ProcessScope='all'|'mine'|'agentos';
export const processScopes:{key:ProcessScope;label:string}[]=[{key:'all',label:'전체'},{key:'mine',label:'내 프로세스'},{key:'agentos',label:'AgentOS'}];
export type SortDirection='ascending'|'descending';
export interface SortState {key:string;direction:SortDirection}

const stateNames:Record<string,string>={R:'실행 중',S:'대기',I:'유휴',T:'정지',t:'추적 정지',Z:'좀비',U:'디스크 대기',D:'디스크 대기',X:'종료',W:'페이징',P:'파킹','?':'알 수 없음'};
/** ps/proc state letters → a short Korean label (the first letter decides; flags such as s, +, < are ignored). */
export function stateLabel(state:string){return stateNames[state[0]??'?']??state;}

export function filterProcesses(rows:readonly TaskProcess[],scope:ProcessScope,query:string):TaskProcess[]{
 const needle=query.trim().toLocaleLowerCase('ko-KR');
 return rows.filter(row=>(scope==='all'||(scope==='mine'?row.mine:row.agentos))&&(!needle||row.name.toLocaleLowerCase('ko-KR').includes(needle)||String(row.pid)===needle||String(row.pid).startsWith(needle)||(row.user??'').toLocaleLowerCase('ko-KR').includes(needle)||row.command.toLocaleLowerCase('ko-KR').includes(needle)));
}
export function processValue(row:TaskProcess,key:string):number|string|null{
 switch(key){
  case 'name':return row.name;case 'pid':return row.pid;case 'ppid':return row.ppid;case 'user':return row.user;case 'cpu':return row.cpuPercent;
  case 'cpuTime':return row.cpuTimeSeconds;case 'rss':return row.rssBytes;case 'threads':return row.threads;case 'state':return row.state;
  case 'started':return row.startedAt;case 'command':return row.command;
  case 'read':return row.disk?.readBytesPerSecond??null;case 'write':return row.disk?.writtenBytesPerSecond??null;
  case 'rx':return row.network?.receivedBytesPerSecond??null;case 'tx':return row.network?.sentBytesPerSecond??null;
  default:return null;
 }
}
/** Unavailable values sort last in both directions; ties break on PID. */
export function compareProcesses(sort:SortState){
 return (a:TaskProcess,b:TaskProcess)=>{
  const left=processValue(a,sort.key),right=processValue(b,sort.key);
  if(left==null)return right==null?a.pid-b.pid:1;
  if(right==null)return -1;
  const order=typeof left==='number'&&typeof right==='number'?left-right:String(left).localeCompare(String(right),'ko-KR',{numeric:true});
  return (sort.direction==='ascending'?order:-order)||a.pid-b.pid;
 };
}
export interface TreeRow {row:TaskProcess;depth:number;hasChildren:boolean}
/** Parent/child tree of the visible rows (a row whose parent is filtered out becomes a root); siblings follow the current sort. */
export function processTree(rows:readonly TaskProcess[],sort:SortState,collapsed:ReadonlySet<number>=new Set()):TreeRow[]{
 const present=new Set(rows.map(row=>row.pid)),children=new Map<number,TaskProcess[]>(),roots:TaskProcess[]=[];
 for(const row of rows){
  if(row.ppid!==row.pid&&present.has(row.ppid)){const list=children.get(row.ppid)??[];list.push(row);children.set(row.ppid,list);}
  else roots.push(row);
 }
 const compare=compareProcesses(sort),result:TreeRow[]=[],seen=new Set<number>();
 const visit=(row:TaskProcess,depth:number)=>{
  if(seen.has(row.pid))return;seen.add(row.pid);
  const kids=(children.get(row.pid)??[]).sort(compare);
  result.push({row,depth,hasChildren:kids.length>0});
  if(!collapsed.has(row.pid))for(const kid of kids)visit(kid,depth+1);
 };
 for(const root of roots.sort(compare))visit(root,0);
 return result;
}

/** Columns a sample may not know at all (macOS ps has no thread count): hidden when no row has a value, instead of a column of dashes. */
const optionalColumns=new Set(['threads']);
export function processColumnsFor(keys:readonly string[],rows:readonly TaskProcess[]):string[]{
 return keys.filter(key=>!optionalColumns.has(key)||!rows.length||rows.some(row=>processValue(row,key)!==null));
}

/** Per-process samples kept in the browser for the inspector's mini graphs (identity-checked, at most `limit` points). */
export interface ProcessSample {at:number;cpu:number|null;rss:number|null}
export function appendProcessHistory(history:ReadonlyMap<string,ProcessSample[]>,rows:readonly TaskProcess[],at:number,limit=90):Map<string,ProcessSample[]>{
 const next=new Map<string,ProcessSample[]>();
 for(const row of rows){
  const key=row.pid+':'+row.startIdentity,previous=history.get(key)??[];
  next.set(key,previous.at(-1)?.at===at?previous:[...previous,{at,cpu:row.cpuPercent,rss:row.rssBytes}].slice(-limit));
 }
 return next;
}
export interface RateSample {at:number;values:(number|null)[]}
export function appendRates(history:readonly RateSample[],sample:RateSample,limit=180):RateSample[]{
 if(history.at(-1)?.at===sample.at)return [...history];
 return [...history,sample].slice(-limit);
}

export function connectionText(row:TaskConnection){return [row.process??'',String(row.pid??''),row.localAddress,String(row.localPort??''),row.remoteAddress??'',String(row.remotePort??''),row.state??'',row.protocol].join(' ').toLocaleLowerCase('ko-KR');}
export function endpoint(address:string|null,port:number|null){
 if(address===null)return '—';
 const host=address.includes(':')&&address!=='*'?'['+address+']':address;
 return host+':'+(port===null?'*':port);
}
export interface ListeningGroup {key:string;pid:number|null;process:string;ports:{protocol:'tcp'|'udp';address:string;port:number|null}[]}
/** Open ports grouped by process (the same port on IPv4 and IPv6 appears once per address). */
export function listeningByProcess(rows:readonly TaskConnection[]):ListeningGroup[]{
 const groups=new Map<string,ListeningGroup>();
 for(const row of rows){
  if(!row.listening)continue;
  const key=(row.pid??'?')+':'+(row.process??'');
  const group=groups.get(key)??{key,pid:row.pid,process:row.process??'알 수 없음',ports:[]};
  if(!group.ports.some(port=>port.protocol===row.protocol&&port.address===row.localAddress&&port.port===row.localPort))group.ports.push({protocol:row.protocol,address:row.localAddress,port:row.localPort});
  groups.set(key,group);
 }
 return [...groups.values()].map(group=>({...group,ports:group.ports.sort((a,b)=>(a.port??0)-(b.port??0))})).sort((a,b)=>(a.ports[0]?.port??0)-(b.ports[0]?.port??0));
}
export const scopeLabels:Record<string,string>={loopback:'루프백',private:'사설',['link-local']:'링크 로컬',multicast:'멀티캐스트',unspecified:'미지정',shared:'공유(CGNAT)',public:'공인'};

const numbers=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
export function formatBytes(value:number|null|undefined){
 if(value==null||!Number.isFinite(value))return '—';
 if(value<1024)return numbers.format(value)+' B';
 const units=['KB','MB','GB','TB'];let size=value/1024,index=0;
 while(size>=1024&&index<units.length-1){size/=1024;index++;}
 return numbers.format(size)+' '+units[index];
}
export const formatRate=(value:number|null|undefined)=>value==null?'—':formatBytes(value)+'/s';
export const formatPercent=(value:number|null|undefined)=>value==null?'—':numbers.format(value)+'%';
export const formatNumber=(value:number|null|undefined)=>value==null?'—':numbers.format(value);
export function formatCpuTime(value:number|null){
 if(value==null)return '—';
 const tenths=Math.floor(value*10),hours=Math.floor(tenths/36000),minutes=Math.floor(tenths%36000/600),seconds=(tenths%600/10).toFixed(1).padStart(4,'0');
 return (hours>0?hours+':'+String(minutes).padStart(2,'0'):String(minutes))+':'+seconds;
}
export function formatTime(value:number|null|undefined,withDate=true){
 if(value==null)return '—';
 return new Date(value).toLocaleString('ko-KR',withDate?{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}:{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
}
/** Splits the launch form's argument box: one argument per line, empty lines dropped (no shell-style quoting). */
export function parseArgumentLines(text:string){return text.split(/\r?\n/).filter(line=>line.length>0);}
