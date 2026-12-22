import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {expect,it} from 'vitest';
import {ApiAccountUsage} from '../../apps/web/src/api-account-usage.tsx';
import {usageOverview} from '../../apps/control/src/native-model-overview.ts';

const row={key:'id-a',requests:2,failed:0,input:100,output:25,cacheRead:10,cacheWrite:5,cost:0.12,unpriced:0};
function html(connectionId:string,rows:object[]){
 const client=new QueryClient();
 client.setQueryData(['native-agent','api-account-usage','24h',new Date().getTimezoneOffset()],rows);
 return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(ApiAccountUsage,{connectionId})));
}
it('isolates API usage by connection id and distinguishes estimated cost from credit balance',()=>{
 const text=html('id-a',[{...row,key:'id-b',cost:29},row]);
 expect(text).toContain('140 토큰');expect(text).toContain('$0.12');expect(text).not.toContain('$29');
 expect(text).toContain('크레딧 잔액과는 다를 수 있습니다');
 expect(html('missing',[row])).toContain('기록된 사용량 없음');
 expect(html('id-a',[{...row,unpriced:2,cost:0}])).toContain('추정 비용 확인 불가');
 expect(html('id-a',[{...row,unpriced:1}])).toContain('단가 미확인 1');
});
it('reports connection type without using the account priority',()=>{
 const con=(id:string,methodId:string)=>({id,methodId,providerId:'openai',status:'configured',models:[{id:'test-model'}]});
 const groups=usageOverview([con('api','import-api_key'),con('sub','import-oauth'),con('local','no-auth')]);
 expect(Object.fromEntries(groups.providers.flatMap(group=>group.accounts.map(item=>[item.connectionId,item.connectionKind])))).toEqual({api:'api',sub:'subscription',local:'local'});
});
