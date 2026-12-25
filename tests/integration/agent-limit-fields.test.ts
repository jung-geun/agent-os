import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {expect,it} from 'vitest';
import {SettingRow,type SettingItem} from '../../apps/web/src/agentos-settings-page.tsx';
import {agentLimitRanges} from '../../apps/control/src/native-limits.ts';
it('renders six bounded fields with actual owner values, not recommendations',()=>{
 const values={childrenPerRun:117,activeAgents:36,concurrentMainRuns:11,perAccount:7,backgroundJobs:5,heavyCommandSlots:2};const item:SettingItem={key:'agent.limits',group:'',description:'',values:'JSON',value:values,readable:true,canChange:true,reason:null,needsConfirm:false,appliesAt:null};
 const html=renderToStaticMarkup(createElement(SettingRow,{item,state:{busy:null,saved:null,errors:{},save:async()=>true}}));expect(html).not.toContain('<textarea');expect(html.match(/type="number"/g)).toHaveLength(6);
 for(const key of Object.keys(values) as (keyof typeof values)[]){const field=html.match(new RegExp('<input[^>]+id="limit-'+key+'"[^>]*>'))![0];expect(field).toContain('min="'+agentLimitRanges[key].min+'"');expect(field).toContain('max="'+agentLimitRanges[key].max+'"');expect(field).toContain('value="'+values[key]+'"');}
});
