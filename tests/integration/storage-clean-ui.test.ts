import {fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,type ViteDevServer} from 'vite';
import {chromium,type Browser} from 'playwright';
import {beforeAll,afterAll,it,expect} from 'vitest';
import {storageFixtures} from './storage-clean-fixtures.ts';
import {answer} from './ui-window-audit-fixtures.ts';
const root=fileURLToPath(new URL('../..',import.meta.url)),url='/api/housekeeping/storage';
let server:ViteDevServer,browser:Browser,base:string;
beforeAll(async()=>{
 browser=await chromium.launch({channel:'chrome'}).catch(()=>chromium.launch());
 server=await createServer({root,configFile:false,logLevel:'error',cacheDir:join(tmpdir(),'storage-ui-vite'),server:{host:'127.0.0.1',port:0,fs:{allow:[root]},hmr:false,watch:null},optimizeDeps:{entries:['tests/integration/ui-window-audit-harness.ts']}});
 await server.listen();base=server.resolvedUrls!.local[0]!;
},120_000);
afterAll(async()=>{await browser?.close();await server?.close();});
it.each([390,1100])('%dpx: preview, explicit selection, cancellation, result and restoration',async width=>{
 const {view,preview,entry}=storageFixtures(Date.now()),p=await browser.newPage({viewport:{width,height:900}});
 view.budget={at:Date.now(),used:12*1024**3,limit:10*1024**3,exceeded:true,areas:[{name:'worktrees',bytes:8*1024**3,ageDays:3,policy:'완료된 워크트리 정리'}]};
 const worktrees={limit:8,repos:[{repo:'/owner/project',busy:2,free:1,kept:[{path:'/home/worktrees/project/1a2b',branch:'agentos/x',why:'git이 모르는, 다시 만들 수 없는 파일이 있습니다.',files:['.env']}],unmanaged:[{path:'/private/tmp/ag-old',branch:'old'}]}]};
 const applying=Promise.withResolvers<void>(),cancelled=Promise.withResolvers<void>(),calls:string[]=[];
 await p.route(u=>u.pathname==='/audit.html',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module" src="/tests/integration/ui-window-audit-harness.ts"></script>'}));
 await p.route(u=>u.pathname.startsWith('/api/'),async r=>{
  const req=r.request(),u=new URL(req.url());let data:unknown;
  if(u.pathname===url)data=view;
  else if(u.pathname===url+'/worktrees'){
   if(req.method()==='PUT'){expect(req.postDataJSON()).toEqual({limit:4});calls.push('limit');worktrees.limit=4;}
   data=worktrees;
  }else if(u.pathname===url+'/preview'){expect(req.postDataJSON().areas).toContain('worktree');calls.push('preview');data=preview;}
  else if(u.pathname===url+'/apply'){
   expect(req.postDataJSON()).toEqual({previewId:preview.id,ids:['worktree-1']});calls.push('apply');
   view.progress={state:'cleaning',done:0,total:1,bytes:0,current:'워크트리'};applying.resolve();await cancelled.promise;
   view.progress={state:'idle',done:0,total:0,bytes:0,current:null};entry.cancelled=true;view.history=[entry];data=entry;
  }else if(u.pathname===url+'/cancel'){calls.push('cancel');cancelled.resolve();data={cancelled:true};}
  else if(u.pathname===url+'/restore'){
   expect(req.postDataJSON()).toEqual({entry:entry.id,item:'worktree-1'});calls.push('restore');entry.items[0]!.status='restored';data=entry.items[0];
  }else if(u.pathname==='/api/owner/session')data={csrfToken:'fake'};
  else data=answer(req.method(),u.pathname,u.searchParams)?.body??{};
  return r.fulfill({json:data});
 });
 try{
  await p.goto(base+`audit.html?path=/agent-settings/housekeeping&width=${width}&height=900`);
  const pane=p.getByRole('region',{name:'AgentOS 저장 공간'});
  await pane.getByRole('alert').getByText('저장 공간 예산 초과',{exact:false}).waitFor();
  await pane.getByText('영역별 사용량',{exact:true}).click();
  const row=pane.getByRole('row').filter({hasText:'worktrees'});
  await row.getByText('8.00 GiB').waitFor();await row.getByText('3일').waitFor();await row.getByText('완료된 워크트리 정리').waitFor();
  await pane.getByText('영역별 사용량',{exact:true}).click();
  await pane.getByText('작업 폴더 · 사용 중 2 · 비어 있음 1 · 남김 1 · 직접 만든 것 1').click();
  await pane.getByText('남긴 폴더 (1)').click();await pane.getByText('다시 만들 수 없는 파일이 있습니다. .env',{exact:false}).waitFor();
  await pane.getByText('직접 만든 폴더 (1)').click();await pane.getByText('/private/tmp/ag-old · old').waitFor();
  await pane.getByLabel('저장소마다 남겨 둘 폴더 수').fill('4');await pane.getByRole('button',{name:'폴더 수 저장'}).click();
  await expect.poll(()=>calls.splice(0)).toEqual(['limit']);
  expect(await pane.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  if(process.env.STORAGE_SHOTS)await pane.screenshot({path:join(process.env.STORAGE_SHOTS,'worktrees-'+width+'.png')});
  await pane.getByRole('button',{name:'정리 미리보기'}).click();
  await pane.getByText('추정 상한 3.00 GiB',{exact:false}).waitFor();
  await pane.getByText('보호 항목 (1)',{exact:true}).click();await pane.getByText('볼트와 대화 첨부는 보호합니다.').waitFor();
  expect(await pane.getByRole('checkbox',{name:/오래된 의존성/}).isChecked()).toBe(false);
  await pane.getByRole('checkbox',{name:/완료된 격리 워크트리/}).check();
  await pane.getByRole('button',{name:'선택 항목 정리 (1건)'}).click();expect(calls).toEqual(['preview']);
  await pane.getByRole('button',{name:'정리 확인 (1건)'}).click();await applying.promise;
  await pane.getByRole('progressbar',{name:'저장 공간 작업 진행'}).waitFor();await pane.getByRole('button',{name:'정리 취소'}).click();
  await pane.getByText('12.00 GiB → 12.00 GiB').first().waitFor();await pane.getByText('변화 0 B · 중단됨',{exact:false}).first().waitFor();
  await pane.getByText('저장 공간 정리 이력 (1)',{exact:true}).click();await pane.getByRole('button',{name:'워크트리 복원'}).click();
  await pane.getByText('워크트리를 복원했습니다.').waitFor();expect(calls).toEqual(['preview','apply','cancel','restore']);
  expect(await pane.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 }finally{cancelled.resolve();await p.close();}
},90_000);
