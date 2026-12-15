import {chmodSync,mkdirSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {tightenOwnDirs} from '../../scripts/services.ts';

/*
 * Ubuntu's umask 002 left ~/.config/systemd/user group-writable; OpenClaw's `gateway install` then refused with
 * "[unsafe-permissions] … is group/world-writable" (OpenStack, 2026-12-14). AgentOS tightens its own folders when it writes its
 * unit, and the OpenClaw model step does the same before installing the gateway.
 */
let root='';
afterEach(()=>{if(root)rmSync(root,{recursive:true,force:true});});
it('removes group/other write from the unit folder and its parents up to ~/.config, not recursively',async()=>{
 root=mkdtempSync(join(tmpdir(),'aos-perm-'));
 const config=join(root,'.config'),user=join(config,'systemd','user'),other=join(config,'other');
 mkdirSync(user,{recursive:true});mkdirSync(other);
 for(const dir of [config,join(config,'systemd'),user,other])chmodSync(dir,0o775);
 await tightenOwnDirs(user,config);
 for(const dir of [config,join(config,'systemd'),user])expect(statSync(dir).mode&0o777).toBe(0o755);
 expect(statSync(other).mode&0o777).toBe(0o775);
});
