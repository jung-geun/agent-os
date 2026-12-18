#!/usr/bin/env node
// A tiny stdio MCP server for mcp-servers.test.ts: newline-delimited JSON-RPC on stdin/stdout, no dependencies.
// Tools: echo (text back), slow (waits ms), environment (env names and cwd), spawn_child (starts a grandchild, returns its pid),
// picture (an image), big (long output), confirm (asks the user with an elicitation, then answers with what came back).
// Resources: fixture://notes/hello and the template fixture://notes/{name}; prompts: review (argument topic, required) and greet.
// FIXTURE_MANY=n adds n more tools (bulk_0 … bulk_<n-1>) for deferred loading. A non-JSON log line is printed on stdout first, as
// some real servers do.
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

const tools=[
 {name:'echo',description:'Echo the text back.',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}},
 {name:'slow',description:'Wait ms milliseconds, then answer.',inputSchema:{$schema:'http://json-schema.org/draft-07/schema#',type:'object',properties:{ms:{type:'integer'}},required:['ms']}},
 {name:'environment',description:'Names of the environment variables and the working directory.',inputSchema:{type:'object',properties:{}}},
 {name:'spawn_child',description:'Start a long-running grandchild process and return its pid.',inputSchema:{type:'object',properties:{}}},
 {name:'picture',description:'Return a small image.',inputSchema:{type:'object',properties:{}}},
 {name:'big',description:'Return a very long text.',inputSchema:{type:'object',properties:{}}},
 {name:'weird.name/with spaces',description:'A tool whose name needs sanitising.',inputSchema:{type:'object'}},
 {name:'confirm',description:'Ask the user to pick a colour (elicitation) and report the answer.',inputSchema:{type:'object',properties:{form:{type:'string'}}}},
 ...Array.from({length:Number(process.env.FIXTURE_MANY??0)},(_,index)=>({name:'bulk_'+index,description:(index===7?'Create a calendar event with a title and time. ':'Bulk operation number '+index+'. ')+'x'.repeat(200),inputSchema:{type:'object',properties:{value:{type:'string',description:'y'.repeat(100)}}}})),
];
const notes={hello:'Hello from a fixture resource.'};
const prompts=[
 {name:'review',description:'Review a topic carefully.',arguments:[{name:'topic',description:'What to review',required:true},{name:'depth'}]},
 {name:'greet',description:'Say hello.'},
];
const pending=new Map();let nextId=0;
/** Sends a request to the client (elicitation) and waits for its response. */
const ask=(method,params)=>new Promise(resolve=>{const id='srv-'+(++nextId);pending.set(id,resolve);send({jsonrpc:'2.0',id,method,params});});
const send=message=>process.stdout.write(JSON.stringify(message)+'\n');
let clientCapabilities={};
const text=value=>({content:[{type:'text',text:value}]});
process.stdout.write('fixture server starting (not JSON)\n');
if(process.env.FIXTURE_CRASH)process.exit(3);
createInterface({input:process.stdin}).on('line',async line=>{
 let request;try{request=JSON.parse(line);}catch{return;}
 const {id,method,params}=request;
 if(id===undefined)return;
 // A response of the client to one of our requests (elicitation).
 if(!method&&pending.has(id)){const resolve=pending.get(id);pending.delete(id);return resolve(request);}
 if(method==='initialize'){clientCapabilities=params.capabilities??{};return send({jsonrpc:'2.0',id,result:{protocolVersion:params.protocolVersion,capabilities:{tools:{},resources:{},prompts:{}},serverInfo:{name:'fixture-mcp',version:'1.2.3'}}});}
 if(method==='tools/list')return send({jsonrpc:'2.0',id,result:{tools}});
 if(method==='resources/list')return send({jsonrpc:'2.0',id,result:{resources:[{uri:'fixture://notes/hello',name:'hello',title:'Hello note',mimeType:'text/plain',description:'A short note.'}]}});
 if(method==='resources/templates/list')return send({jsonrpc:'2.0',id,result:{resourceTemplates:[{uriTemplate:'fixture://notes/{name}',name:'note',description:'Any note by name.'}]}});
 if(method==='resources/read'){
  const name=/^fixture:\/\/notes\/(.+)$/.exec(params.uri)?.[1];
  if(!name||!Object.hasOwn(notes,name))return send({jsonrpc:'2.0',id,error:{code:-32002,message:'Resource not found: '+params.uri}});
  return send({jsonrpc:'2.0',id,result:{contents:[{uri:params.uri,mimeType:'text/plain',text:notes[name]}]}});
 }
 if(method==='prompts/list')return send({jsonrpc:'2.0',id,result:{prompts}});
 if(method==='prompts/get'){
  const args=params.arguments??{};
  if(params.name==='review'){if(!args.topic)return send({jsonrpc:'2.0',id,error:{code:-32602,message:'topic is required'}});return send({jsonrpc:'2.0',id,result:{description:'Review prompt',messages:[{role:'user',content:{type:'text',text:'Please review '+args.topic+(args.depth?' at depth '+args.depth:'')+'.'}}]}});}
  if(params.name==='greet')return send({jsonrpc:'2.0',id,result:{messages:[{role:'user',content:{type:'text',text:'Say hello to the owner.'}}]}});
  return send({jsonrpc:'2.0',id,error:{code:-32602,message:'Unknown prompt '+params.name}});
 }
 if(method==='ping')return send({jsonrpc:'2.0',id,result:{}});
 if(method==='tools/call'){
  const args=params.arguments??{};
  switch(params.name){
   case 'echo':return send({jsonrpc:'2.0',id,result:text('echo: '+args.text+(process.env.FIXTURE_SECRET?' (secret '+process.env.FIXTURE_SECRET.length+' chars)':''))});
   case 'slow':await new Promise(done=>setTimeout(done,args.ms));return send({jsonrpc:'2.0',id,result:text('slept '+args.ms)});
   case 'environment':return send({jsonrpc:'2.0',id,result:text(JSON.stringify({names:Object.keys(process.env).sort(),cwd:process.cwd()}))});
   case 'spawn_child':{const child=spawn('/bin/sleep',['300'],{stdio:'ignore'});return send({jsonrpc:'2.0',id,result:text(String(child.pid))});}
   case 'picture':return send({jsonrpc:'2.0',id,result:{content:[{type:'text',text:'here is a picture'},{type:'image',mimeType:'image/png',data:Buffer.alloc(3000,1).toString('base64')}]}});
   case 'big':return send({jsonrpc:'2.0',id,result:text('A'.repeat(50_000)+'MIDDLE'+'Z'.repeat(50_000))});
   case 'confirm':{
    if(!clientCapabilities.elicitation)return send({jsonrpc:'2.0',id,result:text('client cannot elicit')});
    const schema=args.form==='multi'
     ?{type:'object',properties:{name:{type:'string',title:'Name'},count:{type:'integer'},agree:{type:'boolean'}},required:['name','count']}
     :{type:'object',properties:{colour:{type:'string',enum:['red','green','blue'],enumNames:['Red','Green','Blue']}},required:['colour']};
    const answer=await ask('elicitation/create',{message:'Which colour should I use?',requestedSchema:schema});
    const result=answer.result??{action:'error'};
    return send({jsonrpc:'2.0',id,result:text('elicitation '+result.action+(result.content?' '+JSON.stringify(result.content):''))});
   }
   case 'weird.name/with spaces':return send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:'weird failed on purpose'}]}});
  }
  if(/^bulk_\d+$/.test(params.name)&&tools.some(tool=>tool.name===params.name))return send({jsonrpc:'2.0',id,result:text(params.name+' ran with '+args.value)});
  return send({jsonrpc:'2.0',id,error:{code:-32602,message:'Unknown tool '+params.name}});
 }
 send({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}});
});
