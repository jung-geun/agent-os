import {withPipelineAnswerChannel} from './dev-pipeline.ts';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import type {NativeQuestionQueueService} from './native-question-queue.ts';

/*
 * The agent TUI (`agentos tui`, scripts/agentos-cli/tui-agent.ts) answers question and confirmation cards the way the web cards do:
 * POST /api/cli/questions/answer takes the same body as /api/native-agent/questions/answer ({items:[{askId,answer|values}]}) and goes to
 * the same question queue (native-question-queue.ts: who may answer, too-late answers, "항상 허용" scopes). Only the route differs:
 * the owner CLI token on the loopback (cli-routes.ts authorizeCli) instead of the owner's web session. No new event: the queue emits
 * the run.question "answered" every surface already reads. Agents never reach it (agent-route-policy.ts: deny).
 */

export interface CliQuestionDeps {
 /** cli-routes.ts's check: loopback, no browser or proxy headers, the current CLI token. */
 local:(request:FastifyRequest)=>void;
 questions:Pick<NativeQuestionQueueService,'answer'>;
}

export function registerCliQuestionRoutes(app:FastifyInstance,deps:CliQuestionDeps){
 app.post('/api/cli/questions/answer',async(request,reply)=>{
  deps.local(request);
  const results=await withPipelineAnswerChannel('cli',()=>deps.questions.answer(request.body));
  // As the web route: every item refused as too late (409) makes the whole request 409; otherwise 200 with a result per item.
  if(results.length&&results.every(item=>!item.ok&&item.status===409))reply.code(409);
  return {results};
 });
}
