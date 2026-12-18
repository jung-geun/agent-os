// Reviews the working tree's diff with the AgentOS agent and prints a structured result (JSON).
//   git diff | AGENTOS_URL=… AGENTOS_API_TOKEN=… node --experimental-strip-types packages/sdk/examples/review-diff.ts
import {AgentOS} from '../src/index.ts';

type Review={summary:string;risk:number;findings:{file:string;line?:number;severity:'info'|'warning'|'error';message:string}[]};
const schema={
 type:'object',additionalProperties:false,required:['summary','risk','findings'],
 properties:{
  summary:{type:'string'},risk:{type:'integer',minimum:0,maximum:10},
  findings:{type:'array',items:{type:'object',additionalProperties:false,required:['file','severity','message'],
   properties:{file:{type:'string'},line:{type:'integer'},severity:{enum:['info','warning','error']},message:{type:'string'}}}},
 },
};

const chunks:Buffer[]=[];
for await(const chunk of process.stdin)chunks.push(chunk as Buffer);
const diff=Buffer.concat(chunks).toString('utf8').slice(0,24_000);
if(!diff.trim()){console.error('stdin으로 diff를 주세요: git diff | …');process.exit(2);}

const agentos=new AgentOS({baseUrl:process.env.AGENTOS_URL??'',token:process.env.AGENTOS_API_TOKEN??''});
const result=await agentos.exec<Review>('아래 diff를 코드 리뷰해 주세요. 버그·보안·회귀 위험을 찾고 위험도를 0~10으로 매기세요. 도구는 쓰지 말고 diff만 보고 답하세요.\n\n<diff>\n'+diff+'\n</diff>',
 {outputSchema:schema,maxTurns:5,mode:'plan'});
if(!result.ok){console.error(result.status+':',result.error,result.errors??'');process.exit(result.exitCode);}
console.log(JSON.stringify(result.output,null,2));
