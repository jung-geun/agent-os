import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';
import {fixtureEvents} from '../_events.ts';

export default definePlugin({
 activate(ctx){
  ctx.routes.get('/status',()=>({ok:true}));
  ctx.onClose(()=>{fixtureEvents().push('broken-throw:close');});
  throw new Error('boom: 초기화 실패');
 }
});
