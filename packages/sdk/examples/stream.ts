// Runs one instruction on a remote AgentOS and shows its steps as they happen.
//   AGENTOS_URL=https://agentos.example.ts.net AGENTOS_API_TOKEN=… node --experimental-strip-types packages/sdk/examples/stream.ts "지시"
import {AgentOS} from '../src/index.ts';

const agentos=new AgentOS({baseUrl:process.env.AGENTOS_URL??'',token:process.env.AGENTOS_API_TOKEN??''});
const prompt=process.argv.slice(2).join(' ')||'안녕하세요라고 답해 줘';
const abort=new AbortController();
process.once('SIGINT',()=>abort.abort());

const stream=agentos.stream(prompt,{maxTurns:30,signal:abort.signal});
for await(const event of stream){
 if(event.type==='started')console.error('▶ 대화',event.sessionId);
 if(event.type==='tool.start')console.error('  ⚙',event.brief);
 if(event.type==='blocked')console.error('⏸',event.question);
}
const result=await stream.result;
if(result.ok)console.log(result.text);
else console.error(result.status+':',result.error);
process.exitCode=result.exitCode;
