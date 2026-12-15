import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';

export default definePlugin({activate(ctx){ctx.routes.get('/api/core/ping',()=>({from:'plugin'}));}});
