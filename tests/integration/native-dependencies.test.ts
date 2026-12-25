import {mkdtemp,realpath,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {it,expect} from 'vitest';
import {dependencyEnvironment,dependencyRoot} from '../../apps/control/src/native-dependencies.ts';

it('uses one store across runs and never accepts a symlink in its place',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'aos-d-')));
 try{
  const first=await dependencyEnvironment(home),root=dependencyRoot(home);
  expect(await dependencyEnvironment(home)).toEqual(first);
  expect(first).toEqual({PNPM_CONFIG_STORE_DIR:join(root,'pnpm'),PNPM_CONFIG_PACKAGE_IMPORT_METHOD:'auto',npm_config_cache:join(root,'npm'),UV_CACHE_DIR:join(root,'uv'),UV_LINK_MODE:process.platform==='darwin'?'clone':'hardlink'});
  await rm(root,{recursive:true});await symlink(home,root);
  await expect(dependencyEnvironment(home)).rejects.toThrow('Unsafe');
 }finally{await rm(home,{recursive:true,force:true});}
});
