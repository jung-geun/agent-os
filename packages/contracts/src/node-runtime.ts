export function isSupportedNodeRuntime(version:string):boolean{
 const match=/^(\d+)\.(\d+)\.(\d+)$/.exec(version);
 if(!match||Number(match[1])!==24)return false;
 return Number(match[2])>22||(Number(match[2])===22&&Number(match[3])>=1);
}
export function requireSupportedNodeRuntime():void{
 if(!isSupportedNodeRuntime(process.versions.node))throw new Error('AgentOS requires Node 24.22.1 or later in the Node 24 release line; older bundled SQLite versions are not safe for the pinned provider SDK.');
}
