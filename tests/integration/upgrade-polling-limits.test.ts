import Fastify from 'fastify';
import {describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {registerRequestLimits,trustedProxy} from '../../apps/control/src/request-limits.ts';

/*
 * Upgrade 7a072782 froze the progress overlay on its first view. While an upgrade is busy every open desktop polls /api/upgrade
 * (then once a second), and the notification center polls four ordinary reads every 3 s (approval policy, scopes, grants, source
 * patches: 80/min). In the ordinary read budget of 120/min that is 140/min, so a 429 came within the first minute — during the drain.
 * /api/upgrade is a polling route now; this is one busy minute of a desktop, with the old 1 s rate to keep a margin.
 */
describe('request limits while an upgrade runs',()=>{
 it('keeps answering the upgrade status poll next to the notification center reads for a whole busy minute',async()=>{
  const app=Fastify({trustProxy:trustedProxy});
  await registerRequestLimits(app);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  const reads=['/api/host/approval-policy','/api/host/approval-scopes','/api/host/grants','/api/source-dev/patches'];
  for(const url of [...reads,'/api/upgrade'])app.get(url,async()=>({ok:true}));
  await app.ready();
  try{
   const answers:number[]=[];
   for(let second=0;second<60;second++){
    answers.push((await app.inject({method:'GET',url:'/api/upgrade'})).statusCode);
    if(second%3===0)for(const url of reads)answers.push((await app.inject({method:'GET',url:url+'?state=pending'})).statusCode);
   }
   expect(answers.length).toBe(60+80);
   expect(answers.filter(code=>code!==200)).toEqual([]);
  }finally{await app.close();}
 });
});
