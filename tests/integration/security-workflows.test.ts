import {afterEach,expect,it} from 'vitest';
import {checkWorkflow,untrustedParts,type WorkflowContext} from '../../apps/control/src/security-workflows.ts';
import {workflowRules} from '../../apps/control/src/security-workflow-findings.ts';
import {securityEnv} from './security-fixtures.ts';

/* GitHub Actions rules of the 보안 점검: each with a bad and a good example. The files are only read. */
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const work of cleanup.splice(0).reverse())await work();});
const sha='0123456789abcdef0123456789abcdef01234567',hits=(text:string,context:Partial<WorkflowContext>={},path='.github/workflows/ci.yml')=>
 checkWorkflow({path,text},{owner:'someone',public:false,...context}).map(item=>item.severity+' '+item.rule+' '+item.what+' @'+item.line);
const flow=(on:string,body:string,top='permissions:\n  contents: read\n')=>'on: '+on+'\n'+top+'jobs:\n  a:\n    runs-on: ubuntu-latest\n'+body;

it('permissions: write-all and missing ones',()=>{
 expect(hits(flow('push','','permissions: write-all\n'))).toEqual(['high write-all workflow @2']);
 expect(hits(flow('push','    permissions: write-all\n'))).toEqual(['high write-all job a @7']);
 expect(hits(flow('push','',''))).toEqual(['medium no-permissions workflow @3']);
 expect(hits(flow('push','    permissions: {}\n',''))).toEqual([]);expect(hits(flow('push',''))).toEqual([]);
});
it('third-party actions need a commit; GitHub\'s own, local ones and the owner\'s do not',()=>{
 const steps='    steps:\n'+['actions/checkout@v4','./local','someone/tool@main','other/tool@v1','other/tool/sub@'+sha,'docker://alpine:3','docker://alpine@sha256:'+'a'.repeat(64)].map(uses=>'      - uses: '+uses+'\n').join('');
 expect(hits(flow('push',steps))).toEqual(['medium unpinned-action other/tool @11','medium unpinned-action docker://alpine @13']);
 expect(hits('on: push\npermissions: {}\njobs:\n  call:\n    uses: other/flows/.github/workflows/x.yml@main\n')).toEqual(['medium unpinned-action other/flows/.github/workflows/x.yml @5']);
});
it('pull_request_target with the pull request\'s code, with and without a guard; secrets a fork can reach',()=>{
 const checkout='    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: ${{ github.event.pull_request.head.sha }}\n',secret='      - run: deploy\n        env:\n          TOKEN: ${{ secrets.DEPLOY }}\n';
 expect(hits(flow('pull_request_target',checkout))).toEqual(['critical target-checkout a @8']);
 expect(hits(flow('[pull_request_target]',checkout+secret))).toEqual(['critical target-checkout a @8','high fork-secrets a @13']);
 expect(hits(flow('pull_request',checkout+secret))).toEqual([]);
 expect(hits(flow('pull_request_target','    if: github.event.pull_request.head.repo.full_name == github.repository\n'+checkout+secret))).toEqual(['medium target-checkout a @9']);
 expect(hits(flow('pull_request_target','    steps:\n      - uses: actions/checkout@v4\n'+secret.replace('DEPLOY','GITHUB_TOKEN')))).toEqual([]);
 expect(hits(flow('pull_request_target','    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: refs/pull/${{ github.event.number }}/merge\n'))).toEqual(['critical target-checkout a @8']);
 expect(hits('on: workflow_run\npermissions: {}\njobs:\n  a:\n    uses: ./x.yml\n    secrets: inherit\n')).toEqual(['medium fork-secrets a @6']);
});
it('text of strangers inside commands',()=>{
 expect(untrustedParts("github.event['issue']['title'] || github.event.commits[0].message")).toEqual(['github.event.issue.title','github.event.commits.*.message']);
 for(const fine of ['github.event.pull_request.number','github.event.repository.name','github.event.inputs.title','github.sha','github.event.pull_request.head.sha'])expect(untrustedParts(fine),fine).toEqual([]);
 const run='    steps:\n      - run: |\n          echo hi\n          echo "${{ github.event.issue.title }}"\n';
 expect(hits(flow('issues',run))).toEqual(['high script-injection a: github.event.issue.title @10']);
 expect(hits(flow('pull_request','    steps:\n      - run: echo ${{ github.head_ref }}\n'))).toEqual(['medium script-injection a: github.head_ref @8']);
 expect(hits(flow('issues','    steps:\n      - run: echo "$T"\n        env:\n          T: ${{ github.event.issue.title }}\n'))).toEqual([]);
 expect(hits(flow('issue_comment','    steps:\n      - uses: actions/github-script@v7\n        with:\n          script: x("${{ github.event.comment.body }}")\n'))).toEqual(['high script-injection a: github.event.comment.body @10']);
 expect(hits('name: x\nruns:\n  using: composite\n  steps:\n    - run: echo ${{ github.event.issue.body }}\n      shell: bash\n    - uses: other/x@v1\n',{},'tools/action.yml')).toEqual(['high script-injection action: github.event.issue.body @5','medium unpinned-action other/x @7']);
});
it('reads through anchors, and gives up on ones that never end',()=>{
 expect(hits('on: push\npermissions: {}\njobs:\n  a:\n    steps: &s\n      - uses: other/tool@v1\n  b:\n    steps: *s\n')).toEqual(['medium unpinned-action other/tool @6']);
 const grow=['a: &a ["$",x,x,x,x,x,x,x,x]',...'bcdefgh'.split('').map((name,index)=>name+': &'+name+' ['+Array(9).fill('*'+'abcdefg'[index]).join(',')+']')].join('\n');
 expect(()=>hits('on: pull_request_target\npermissions: {}\n'+grow+'\njobs:\n  z:\n    env: *h\n')).toThrow('너무 큽니다');
});
it('self-hosted runners matter on a public repository',()=>{
 const text=(on:string)=>'on: '+on+'\npermissions: {}\njobs:\n  a:\n    runs-on: [self-hosted, linux]\n    steps: []\n';
 expect(hits(text('pull_request'),{public:true})).toEqual(['high self-hosted a @5']);expect(hits(text('push'),{public:true})).toEqual(['medium self-hosted a @5']);
 expect(hits(text('push'),{public:null})).toEqual(['low self-hosted a @5']);expect(hits(text('push'))).toEqual([]);
});
it('a scan finds, groups, explains and later closes workflow findings; a broken file is not checked',async()=>{
 const e=await securityEnv();cleanup.push(e.close);
 const bad=(name:string)=>flow('push','    steps:\n      - uses: other/tool@v1\n').replace('  a:','  '+name+':');
 await e.write('.github/workflows/one.yml',bad('a'));await e.write('.github/workflows/two.yaml',bad('b'));await e.write('.github/workflows/broken.yml','on: [push\njobs: {');await e.write('.github/workflows/bomb.yml','a: &a [x,x]\nb: &b [*a,*a]\non: push\njobs: *b\n');
 const {id}=await e.service.add({path:e.root},'owner');let scan=await e.scan(id);
 expect(scan.covered.map(item=>item.path)).toEqual(['.github/workflows/one.yml','.github/workflows/two.yaml']);
 expect(scan.notChecked.map(item=>[item.path,item.kind])).toEqual([['.github/workflows/bomb.yml','workflow'],['.github/workflows/broken.yml','workflow']]);
 const only=async()=>(await e.service.detail(id)).findings;
 expect(await only()).toMatchObject([{kind:'workflow',severity:'medium',title:expect.stringContaining('other/tool'),evidence:'- uses: other/tool@v1',sources:['rule:unpinned-action'],fixAvailable:true,locations:[{path:'.github/workflows/one.yml',line:8},{path:'.github/workflows/two.yaml',line:8}]}]);
 await e.write('.github/workflows/one.yml',bad('a').replace('@v1','@'+sha));await e.write('.github/workflows/two.yaml','on: [');
 scan=await e.scan(id);expect(scan.changes?.fixed).toEqual([]);
 await e.write('.github/workflows/two.yaml',bad('b').replace('@v1','@'+sha));
 scan=await e.scan(id);expect(scan.changes?.fixed).toHaveLength(1);expect((await only())[0]!.state).toBe('fixed');
 for(const rule of Object.values(workflowRules)){expect(rule.explanation.length).toBeGreaterThan(20);expect(rule.fix.length).toBeGreaterThan(20);}
});
