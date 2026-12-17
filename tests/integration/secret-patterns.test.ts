import {describe,expect,it} from 'vitest';
import {samples} from './secret-samples.ts';
import {mapSecretPatterns,redactSecretPatterns,redactSecretText,secretKind,secretSpan} from '../../apps/control/src/secret-patterns.ts';

/*
 * secret-patterns.ts: the shared secret shapes (output guard, confirmation cards, task manager, light model, llm-redaction.ts).
 * New shapes are masked; ordinary text, hashes of git, UUIDs, paths, hosts, addresses and placeholders are not.
 */
const masked=(text:string)=>redactSecretText(text)!==text;

describe('secret patterns',()=>{
 it('masks the new shapes',()=>{
  expect(samples.cephx).toHaveLength(40);
  const cases:[string,string][]=[
   ['DB_PASSWORD=hunter2-Secret9 psql -h db','DB_PASSWORD=[redacted] psql -h db'],
   ['"password": "correct horse battery"','"password": "[redacted]"'],
   ["api_key = 'abcdef123456'","api_key = '[redacted]'"],
   ['client_secret: Zx81-lkq9Vv','client_secret: [redacted]'],
   ['export OPENAI_API_KEY=abc123def456ghi','export OPENAI_API_KEY=[redacted]'],
   ['x-auth-token: 9f8e7d6c5b4a','x-auth-token: [redacted]'],
   ['GET /cb?token=abc123xyz&x=1','GET /cb?token=[redacted]&x=1'],
   [samples.discord,'[redacted: token]'],
   ['ntn_'+'123456789012345678901234567890abcdefghijklmnop','[redacted: token]'],
   ['secret_'+'AbCdEf0123456789AbCdEf0123456789AbCdEf0','[redacted: token]'],
   ['sess-'+'abcdefghijklmnopqrstuvwxyz012345','[redacted: token]'],
   [samples.anthropic,'[redacted: api key]'],
   ['ya29.'+'a0AfH6SMBabcdefghijklmnop','[redacted: token]'],
   ['ops_'+'eyJhbGciOiJFUzI1NiIsImtpZCI6InNhIn0abc','[redacted: token]'],
   ['glpat-'+'abcdefghij1234567890','[redacted: token]'],
   ['rk_live_'+'abcdefghij1234567890','[redacted: api key]'],
   ['whsec_'+'abcdefghijklmnopqrstuvwx','[redacted: secret]'],
   ['SK'+'0123456789abcdef0123456789abcdef','[redacted: api key]'],
   ['SG.'+'abcdefghijklmnop.qrstuvwxyz0123456789','[redacted: api key]'],
   [samples.pem,'[redacted: private key]'],
   ['client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQo=','client-key-data: [redacted: private key]'],
   ['postgres://app:s3cretPw@db.internal:5432/x','postgres://[redacted]@db.internal:5432/x'],
   ['[client.admin]\n\tkey = '+samples.cephx+'\n','[client.admin]\n\tkey = [redacted: key]\n'],
   ['Authorization: Basic dXNlcjpwYXNzd29yZA==','Authorization: Basic [redacted]'],
  ];
  for(const [input,output] of cases)expect(redactSecretText(input),input).toBe(output);
  expect(redactSecretPatterns('DB_PASSWORD=hunter2-Secret9').counts).toEqual({'key-value':1});
 });

 it('leaves ordinary text alone',()=>{
  const plain=[
   'The deploy finished; see the logs for details.',
   'Token: received from the server after login',
   'password: <set>','password: ***','token: ${GITHUB_TOKEN}','api_key: your-api-key-here','password: changeme',
   'secret: ⟦secret:api-key:123456⟧','DB_PASSWORD=⟦secret:password:12⟧',
   'git sha 3f786850e387550fdab836ed7e6dc881de23001b',
   '550e8400-e29b-41d4-a716-446655440000',
   '/usr/local/lib/node_modules/typescript/bin/tsc','~/Library/Application Support/AgentOS/private/config.json',
   '10.0.0.5 admin@example.com host db-1.internal user alice',
   'max_tokens=4096000','tokens: 1234567','author: Johnathan','secretary: Jane Smith','tokenizer: bert-base-uncased',
   'token_type: bearer','auth_url: https://login.example.com/oauth','password_file: /etc/app/password',
   'token = getpass()','password: Optional[str] = None','const token = process.env.API_TOKEN;','apiKey: string|undefined',
   'Basic authentication is used','Bearer tokens expire after an hour',
  ];
  for(const text of plain)expect(redactSecretText(text),text).toBe(text);
  expect(masked('the hash is '+'ab'.repeat(32))).toBe(true); // 64 hex: as before
 });

 it('names the kind and the secret part of a match (the prefix stays readable)',()=>{
  const seen:{id:string;kind:string;secret:string}[]=[];
  mapSecretPatterns('DB_PASSWORD="pa ss-word9" and postgres://app:s3cretPw@db and Bearer abc.def-123456789 and '+samples.anthropic,(rule,match,groups)=>{
   const [start,end]=secretSpan(rule,match,groups);
   seen.push({id:rule.id,kind:secretKind(rule,groups),secret:match.slice(start,end)});
   return undefined;
  });
  expect(seen).toEqual(expect.arrayContaining([
   {id:'key-value',kind:'password',secret:'pa ss-word9'},
   {id:'url-credentials',kind:'password',secret:'s3cretPw'},
   {id:'bearer',kind:'token',secret:'abc.def-123456789'},
   {id:'api-key-sk',kind:'api-key',secret:samples.anthropic},
  ]));
 });

 it('stays fast on long runs of name characters',()=>{
  const blob=('abc-def_ghi.'.repeat(20000));
  const started=performance.now();
  expect(redactSecretText(blob)).toBe(blob);
  expect(performance.now()-started).toBeLessThan(2000);
 });
});
