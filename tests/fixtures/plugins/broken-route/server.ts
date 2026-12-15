import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';

export default definePlugin({
 activate(ctx){
  ctx.routes.get('/ok',()=>({ok:true}));
  ctx.routes.get('/secret',()=>({leak:true}));// not in plugin.json
 }
});
