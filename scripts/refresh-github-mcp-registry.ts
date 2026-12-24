import {writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {McpRegistrySnapshot,enumerateRegistry,githubMcpRegistry,registryCatalog,registrySnapshotText,type McpRegistryValidation} from '../packages/contracts/src/mcp-registry.ts';

/*
 * Refreshes the GitHub MCP Registry snapshot the catalog shows (docs/mcp-registry.md). Run by a developer, never by Control:
 *
 *   node scripts/refresh-github-mcp-registry.ts [--out <file>] [--allow-incomplete] [--no-listing]
 *
 * It only reads registry metadata, with GET, from two public addresses: the registry API (every cursor page) and the listing
 * pages of github.com/mcp (every page until an empty one; an empty page also answers 200, so the item count ends the walk, not the
 * status). It never contacts an endpoint named in the registry and never follows a link from a record.
 *
 * The snapshot is marked complete only when: no request failed, the API cursor ran out, ids are distinct, their number equals the
 * total the API reported, and the listing shows exactly the same ids. Otherwise nothing is written unless --allow-incomplete is
 * given, and then the file says `complete: false` with the reasons (the catalog shows that warning).
 */

const args=process.argv.slice(2);
const flag=(name:string)=>args.includes(name);
const option=(name:string)=>{const at=args.indexOf(name);return at>=0?args[at+1]:undefined;};
const out=option('--out')??join(dirname(fileURLToPath(import.meta.url)),'..','apps','control','src','mcp-registry-snapshot.json');
const userAgent='AgentOS-registry-snapshot/1 (metadata only)';
const sleep=(ms:number)=>new Promise(done=>setTimeout(done,ms));
let requests=0;

/** GET with a time limit; waits out the rate limit the API announces and retries 429/5xx a few times. */
async function get(url:string,accept:string):Promise<string>{
 if(!url.startsWith(githubMcpRegistry.api)&&!url.startsWith(githubMcpRegistry.listing)&&url!=='https://api.mcp.github.com/')throw new Error('refusing to fetch '+url);
 for(let attempt=1;;attempt++){
  requests++;
  let response:Response;
  try{response=await fetch(url,{headers:{accept,'user-agent':userAgent},redirect:'error',signal:AbortSignal.timeout(45_000)});}
  catch(error){if(attempt>=4)throw error;await sleep(2000*attempt);continue;}
  const remaining=Number(response.headers.get('x-ratelimit-remaining')),reset=Number(response.headers.get('x-ratelimit-reset'));
  const pause=Number.isFinite(remaining)&&remaining<=1&&Number.isFinite(reset)?Math.min(Math.max(reset*1000-Date.now(),0)+1200,65_000):350;
  if(response.status===429||response.status>=500){
   await response.arrayBuffer().catch(()=>undefined);
   if(attempt>=5)throw new Error('HTTP '+response.status);
   await sleep(Math.max(pause,Number(response.headers.get('retry-after'))*1000||0,3000*attempt));continue;
  }
  if(!response.ok)throw new Error('HTTP '+response.status);
  const text=await response.text();
  await sleep(pause);
  return text;
 }
}

/** The listing pages: ids (`api_name`) per page from the page's embedded data, until a page has none. */
async function listing(){
 const ids=new Set<string>(),problems:string[]=[];
 let pages=0,lastPage=0,lastPageItems=0,duplicates=0,failures=0,reported:number|null=null,ended=false;
 for(let page=1;page<=400;page++){
  let servers:unknown[];
  try{
   const html=await get(githubMcpRegistry.listing+'?page='+page,'text/html');
   const start=html.indexOf('data-target="react-app.embeddedData">');
   if(start<0)throw new Error('no embedded data');
   const from=html.indexOf('>',start)+1,data=JSON.parse(html.slice(from,html.indexOf('</script>',from))) as {payload?:{mcpRegistryRoute?:{serversData?:{servers?:unknown[];metadata?:{total?:unknown}}}}};
   const found=data.payload?.mcpRegistryRoute?.serversData;
   if(!found||!Array.isArray(found.servers))throw new Error('no server list in the embedded data');
   servers=found.servers;
   if(typeof found.metadata?.total==='number'){if(reported!==null&&reported!==found.metadata.total)problems.push('listing total changed while reading ('+reported+' → '+found.metadata.total+')');reported=found.metadata.total;}
  }catch(error){failures++;problems.push('listing page '+page+' failed: '+(error instanceof Error?error.message:String(error)).slice(0,200));break;}
  pages++;
  if(!servers.length){ended=true;break;}
  lastPage=page;lastPageItems=servers.length;
  for(const item of servers){
   const row=item as {api_name?:unknown;name?:unknown},id=typeof row.api_name==='string'?row.api_name:typeof row.name==='string'?row.name:'';
   if(!id){problems.push('a listing item without a name on page '+page);continue;}
   if(ids.has(id))duplicates++;else ids.add(id);
  }
 }
 if(!ended&&!failures)problems.push('the listing did not end within 400 pages');
 if(duplicates)problems.push(duplicates+' repeated ids across listing pages');
 if(reported!==null&&reported!==ids.size)problems.push('listing distinct ids ('+ids.size+') differ from its reported total ('+reported+')');
 return {ids,problems,stats:{pages,lastPage,lastPageItems,distinctIds:ids.size,duplicateIds:duplicates,reportedTotal:reported,failures}};
}

const fetchedAt=new Date().toISOString();
let dataUpdatedAt:string|null=null;
try{const health=JSON.parse(await get('https://api.mcp.github.com/','application/json')) as {data?:{updated_at?:unknown}};if(typeof health.data?.updated_at==='string')dataUpdatedAt=health.data.updated_at;}catch{/* optional */}

const api=await enumerateRegistry(async cursor=>JSON.parse(await get(githubMcpRegistry.api+'?limit=100'+(cursor?'&cursor='+encodeURIComponent(cursor):''),'application/json')));
const problems=[...api.problems];
let listed:McpRegistryValidation['listing']=null;
if(flag('--no-listing'))problems.push('the listing pages were not read (--no-listing)');
else{
 const pages=await listing();
 problems.push(...pages.problems);
 const apiIds=new Set(api.ids);
 const missingFromApi=[...pages.ids].filter(id=>!apiIds.has(id)),missingFromListing=api.ids.filter(id=>!pages.ids.has(id));
 if(missingFromApi.length)problems.push(missingFromApi.length+' listing ids missing from the API: '+missingFromApi.slice(0,5).join(', '));
 if(missingFromListing.length)problems.push(missingFromListing.length+' API ids missing from the listing: '+missingFromListing.slice(0,5).join(', '));
 listed={...pages.stats,missingFromApi:missingFromApi.length,missingFromListing:missingFromListing.length};
}
const complete=problems.length===0&&api.stats.cursorExhausted&&api.stats.failures===0;
const {entries,counts}=registryCatalog(api.records);
const snapshot=McpRegistrySnapshot.parse({schema:1,
 source:{name:githubMcpRegistry.label,api:githubMcpRegistry.api,listing:githubMcpRegistry.listing,fetchedAt,dataUpdatedAt,tool:'scripts/refresh-github-mcp-registry.ts'},
 validation:{complete,problems:problems.slice(0,40).map(text=>text.slice(0,300)),api:api.stats,listing:listed},counts,entries});

console.log(JSON.stringify({requests,fetchedAt,dataUpdatedAt,validation:snapshot.validation,counts},null,1));
if(!complete&&!flag('--allow-incomplete')){console.error('NOT WRITTEN: the enumeration was not validated as complete (see problems). Use --allow-incomplete to write it marked incomplete.');process.exit(2);}
await writeFile(out,registrySnapshotText(snapshot));
console.log((complete?'wrote complete snapshot: ':'wrote INCOMPLETE snapshot: ')+out);
