import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';

export default definePlugin({
 async activate(ctx){
  ctx.routes.get('/',()=>({ok:true}));
  await ctx.store.set('x','1');// fs.data is not declared: must throw and fail activation
 }
});
