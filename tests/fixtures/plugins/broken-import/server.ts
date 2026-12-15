import {definePlugin} from '../../../../apps/control/src/plugin-host.ts';

if(process.env.AGENTOS_PLUGIN_FIXTURE_IMPORT!=='ok')throw new Error('import 실패 (fixture)');
export default definePlugin({});
