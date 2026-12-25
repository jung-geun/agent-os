const reminder='Cloud resources: name tests tarsus-*, mark them for testing, and record source, scope, IDs and removal in cloud_resources.';
export const cloudCommand=(value:unknown)=>typeof value==='string'&&/\b(?:openstack|aws|gcloud|az|terraform|pulumi)\b[^\n;&|]*\b(?:create|delete|run-instances|terminate-instances|apply|destroy|up|allocate-address|release-address|deploy|provision|mb|rb)\b/i.test(value.replace(/\\\r?\n/g,' '));
export const cloudTool=(name:string)=>/(?:^|[_./-])(?:create|delete|provision|destroy|run_instances|terminate_instances)(?:$|[_./-])/i.test(name);
export function oneCloudReminder(){let shown=false;return (matched:boolean)=>{if(!matched||shown)return '';shown=true;return '\n'+reminder;};}
