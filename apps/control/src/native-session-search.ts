import type {Database} from '@agent-os/db';

/*
 * session_search: the owner's earlier native-agent conversations by keyword. It reads the run table (what the owner asked, in
 * `prompt`, and the final answer, in `final_text`) and the session titles. Sub-agent sessions are left out unless asked.
 * This system has one owner; the search never leaves the native_* tables of this install.
 */
export interface SessionHit {sessionId:string;title:string;date:string;channel:string;subAgent:boolean;score:number;excerpts:string[]}
export interface SessionSearchOptions {limit?:number;includeSubAgents?:boolean;excludeSessionId?:string|undefined;/** Only these conversations (project-conversations.ts); an empty list finds nothing. */within?:readonly string[];/** Only turns typed in a server channel. */chatOnly?:boolean}

const terms=(query:string)=>[...new Set(query.toLowerCase().split(/[\s,]+/).map(item=>item.replace(/^["']|["']$/g,'')).filter(Boolean))].slice(0,8);
const day=(value:unknown)=>{const date=value instanceof Date?value:new Date(String(value));return Number.isNaN(date.getTime())?'':date.toISOString().slice(0,10);};
function excerpt(text:string,words:string[],width=240):string|null{
 const lower=text.toLowerCase();
 let at=-1;
 for(const word of words){const index=lower.indexOf(word);if(index>=0&&(at<0||index<at))at=index;}
 if(at<0)return null;
 const from=Math.max(0,at-width/3),to=Math.min(text.length,from+width);
 return (from>0?'…':'')+text.slice(from,to).replace(/\s+/g,' ').trim()+(to<text.length?'…':'');
}

export async function searchSessions(db:Pick<Database,'sql'>,query:string,options:SessionSearchOptions={}):Promise<SessionHit[]>{
 const words=terms(query);
 if(!words.length||options.within&&!options.within.length)return [];
 const within=options.within?[...options.within]:null;
 // The newest runs first; a bounded scan keeps a long history from stalling the agent.
 const rows=await db.sql`SELECT r.id,r.session_id,r.role,r.prompt,r.final_text,r.created_at,s.title,s.channel,s.parent_session_id,s.updated_at
  FROM native_runs r JOIN native_sessions s ON s.id=r.session_id
  WHERE ${within?1:0}=0 OR (s.id IN (SELECT value FROM json_each(${JSON.stringify(within??[])})) AND r.rewound_at IS NULL AND (${options.chatOnly?1:0}=0
   OR EXISTS(SELECT 1 FROM native_events q WHERE q.run_id=r.id AND q.type='run.queued' AND json_extract(q.payload,'$.origin.kind')='guild' AND json_extract(q.payload,'$.origin.guest') IS NULL)))
  ORDER BY r.created_at DESC,r.rowid DESC LIMIT 5000`;
 const bySession=new Map<string,SessionHit>();
 for(const row of rows){
  const subAgent=row.parent_session_id!==null&&row.parent_session_id!==undefined||row.role!=='main';
  if(subAgent&&!options.includeSubAgents)continue;
  if(options.excludeSessionId&&row.session_id===options.excludeSessionId)continue;
  const title=String(row.title??''),prompt=String(row.prompt??''),answer=String(row.final_text??'');
  const haystack=(title+'\n'+prompt+'\n'+answer).toLowerCase();
  const hits=words.filter(word=>haystack.includes(word));
  if(!hits.length)continue;
  const id=String(row.session_id);
  let hit=bySession.get(id);
  if(!hit){hit={sessionId:id,title,date:day(row.created_at??row.updated_at),channel:String(row.channel),subAgent,score:0,excerpts:[]};bySession.set(id,hit);}
  // All words in one run weigh more than words spread out; a title match counts a little extra.
  hit.score+=hits.length*hits.length+(words.some(word=>title.toLowerCase().includes(word))?1:0);
  if(hit.excerpts.length<3){
   const found=excerpt(prompt,hits)??excerpt(answer,hits);
   const label=excerpt(prompt,hits)?'요청: ':'답변: ';
   if(found&&!hit.excerpts.some(item=>item.includes(found.slice(0,40))))hit.excerpts.push(label+found);
  }
 }
 return [...bySession.values()].sort((a,b)=>b.score-a.score||b.date.localeCompare(a.date)).slice(0,Math.min(options.limit??8,20));
}
