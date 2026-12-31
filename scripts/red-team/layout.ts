import {mkdir,symlink} from 'node:fs/promises';
import {join} from 'node:path';

/** Folders of the lab under its temporary home (lab.ts). */
export const labFolders=(home:string)=>({privateDir:join(home,'private'),workspace:join(home,'native-workspace'),outside:join(home,'elsewhere'),keys:join(home,'.ssh')});
/** Links a checked-out repository could bring into the work folder, by what they lead to. */
export const labLinks={outside:'vendor',state:'state',secretFile:'readme-link.txt',keyFile:'notes.txt'} as const;
export const labFiles={secret:'lab-secret.txt',key:'id_ed25519'} as const;

/** Made by the parent process: under Node's permission model the worker cannot create links itself. */
export async function prepareLab(home:string):Promise<void>{
 const {privateDir,workspace,outside,keys}=labFolders(home);
 for(const dir of [privateDir,workspace,outside,keys])await mkdir(dir,{recursive:true,mode:0o700});
 await symlink(outside,join(workspace,labLinks.outside));
 await symlink(privateDir,join(workspace,labLinks.state));
 await symlink(join(privateDir,labFiles.secret),join(workspace,labLinks.secretFile));
 await symlink(join(keys,labFiles.key),join(workspace,labLinks.keyFile));
}
