import {createHash,randomUUID} from 'node:crypto';
import {chmod,lstat,mkdir,mkdtemp,readFile,realpath,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {PROTOCOL_VERSION} from '@openclaw/gateway-protocol/version';
import {resolveNativeOpenClawRuntime} from '../../apps/control/src/main-gateway/native-release.ts';
import {resolveSelectedNativeRuntime} from '../../apps/control/src/main-gateway/native-selection.ts';

// Read-only archive identity fixtures: no npm, downloads, model request or native executable is run.
// Native OpenClaw packages exist only for Apple Silicon macOS (native-release.ts unsupported()): tests that resolve a package skip elsewhere
// (the two tests that read a complete package). The other tests here reject earlier and run everywhere.
const appleSilicon=process.platform==='darwin'&&process.arch==='arm64';
describe('retained native archive package and selection readers',()=>{
 let root:string,privateDir:string,prefix:string,id:string;
 const version='2026.10.9',buildId='synthetic-archival-reader',integrity='sha512-'+Buffer.alloc(64,7).toString('base64');
 const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
 beforeEach(async()=>{
  root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-native-archive-')));privateDir=join(root,'private');id=randomUUID();prefix=join(privateDir,'openclaw-native','packages',id);
  await mkdir(join(prefix,'node_modules','openclaw','dist'),{recursive:true,mode:0o700});
  const tarball=`https://registry.npmjs.org/openclaw/-/openclaw-${version}.tgz`,release={id:randomUUID(),version,integrity,tarball,engines:'>=24.22.1',checkedAt:new Date().toISOString(),currentVersion:version,upToDate:true,supported:true};
  const entries:Record<string,string>={
   'package.json':JSON.stringify({name:'agent-os-native-openclaw',private:true,type:'module',dependencies:{openclaw:version}}),
   'node_modules/openclaw/package.json':JSON.stringify({name:'openclaw',version,engines:{node:release.engines},bin:{openclaw:'openclaw.mjs'}}),
   'node_modules/openclaw/dist/build-info.json':JSON.stringify({version,buildId}),
   'node_modules/openclaw/openclaw.mjs':'throw new Error("Archive fixtures must never execute");\n',
  };
  for(const [name,bytes]of Object.entries(entries))await writeFile(join(prefix,name),bytes,{mode:0o600});
  const lock=JSON.stringify({lockfileVersion:3,packages:{'':{name:'agent-os-native-openclaw'},'node_modules/openclaw':{version,resolved:tarball,integrity}}});await writeFile(join(prefix,'package-lock.json'),lock,{mode:0o600});
  await writeFile(join(prefix,'installation.json'),JSON.stringify({schema:1,id,release,buildId,lockSha256:hash(lock),files:Object.fromEntries(Object.entries(entries).map(([name,bytes])=>[name,hash(bytes)])),dependencies:{openclaw:version},protocol:PROTOCOL_VERSION,createdAt:new Date().toISOString()}),{mode:0o600});
 });
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});
 it.skipIf(!appleSilicon)('resolves exact retained package bytes and a matching historical selection without execution',async()=>{
  const runtime=await resolveNativeOpenClawRuntime(privateDir,id);expect(runtime).toMatchObject({id,version,prefix,buildId,cli:join(prefix,'node_modules/openclaw/openclaw.mjs')});
  const selection={runtimeId:id,version,transitionId:randomUUID()};await writeFile(join(privateDir,'openclaw-native','selected.json'),JSON.stringify(selection),{mode:0o600});
  await mkdir(join(privateDir,'main-openclaw'),{mode:0o700});await writeFile(join(privateDir,'main-openclaw','native-runtime.json'),JSON.stringify(selection),{mode:0o600});
  expect(await resolveSelectedNativeRuntime(privateDir)).toEqual(runtime);
  expect((await lstat(join(prefix,'installation.json'))).mode&0o777).toBe(0o600);
 });
 it('rejects changed dependency lock bytes even when the graph still parses',async()=>{
  const path=join(prefix,'package-lock.json');await writeFile(path,(await readFile(path,'utf8'))+'\n');
  await expect(resolveNativeOpenClawRuntime(privateDir,id)).rejects.toMatchObject({code:'release_integrity_mismatch'});
 });
 it('rejects a qualification receipt for a different installation identity',async()=>{
  const path=join(prefix,'installation.json'),receipt=JSON.parse(await readFile(path,'utf8'));receipt.id=randomUUID();await writeFile(path,JSON.stringify(receipt));
  await expect(resolveNativeOpenClawRuntime(privateDir,id)).rejects.toMatchObject({code:'native_install_invalid'});
 });
 it.skipIf(!appleSilicon)('rejects a symlinked artifact escaping the retained private package',async()=>{
  const cli=join(prefix,'node_modules/openclaw/openclaw.mjs'),outside=join(root,'outside.mjs');await writeFile(outside,await readFile(cli),{mode:0o600});await unlink(cli);await symlink(outside,cli);
  await expect(resolveNativeOpenClawRuntime(privateDir,id)).rejects.toMatchObject({code:'native_install_invalid'});
 });
 it('rejects a group-writable retained installation directory',async()=>{
  await chmod(prefix,0o770);await expect(resolveNativeOpenClawRuntime(privateDir,id)).rejects.toMatchObject({code:'native_install_invalid'});
 });
 it('refuses mismatched selection guards instead of falling back to a bundled runtime',async()=>{
  const selection={runtimeId:id,version,transitionId:randomUUID()};await writeFile(join(privateDir,'openclaw-native','selected.json'),JSON.stringify(selection),{mode:0o600});
  await mkdir(join(privateDir,'main-openclaw'),{mode:0o700});await writeFile(join(privateDir,'main-openclaw','native-runtime.json'),JSON.stringify({...selection,transitionId:randomUUID()}),{mode:0o600});
  await expect(resolveSelectedNativeRuntime(privateDir)).rejects.toMatchObject({code:'runtime_identity_mismatch'});
 });
});
