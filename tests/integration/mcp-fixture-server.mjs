#!/usr/bin/env node
// A tiny stdio MCP server for mcp-servers.test.ts: newline-delimited JSON-RPC on stdin/stdout, no dependencies.
// Tools: echo (text back), slow (waits ms), environment (env names and cwd), spawn_child (starts a grandchild, returns its pid),
// picture (an image), big (long output). A non-JSON log line is printed on stdout first, as some real servers do.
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
];
const send=message=>process.stdout.write(JSON.stringify(message)+'\n');
const text=value=>({content:[{type:'text',text:value}]});
process.stdout.write('fixture server starting (not JSON)\n');
if(process.env.FIXTURE_CRASH)process.exit(3);
createInterface({input:process.stdin}).on('line',async line=>{
 let request;try{request=JSON.parse(line);}catch{return;}
 const {id,method,params}=request;
 if(id===undefined)return;
 if(method==='initialize')return send({jsonrpc:'2.0',id,result:{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture-mcp',version:'1.2.3'}}});
 if(method==='tools/list')return send({jsonrpc:'2.0',id,result:{tools}});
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
   case 'weird.name/with spaces':return send({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:'weird failed on purpose'}]}});
  }
  return send({jsonrpc:'2.0',id,error:{code:-32602,message:'Unknown tool '+params.name}});
 }
 send({jsonrpc:'2.0',id,error:{code:-32601,message:'Method not found'}});
});
