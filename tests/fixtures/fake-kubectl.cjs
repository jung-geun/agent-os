#!/usr/bin/env node
/* Fake kubectl: never contacts anything. `cluster` answers the commands Control sends and records them in FAKE_KUBECTL_LOG. */
const fs=require('node:fs');
const args=process.argv.slice(2);
const isContexts=JSON.stringify(args)===JSON.stringify(['config','get-contexts','-o','name']);
const scenario=process.env.FAKE_KUBECTL_CASE;
if(scenario!=='cluster'){
 if(!isContexts) process.exit(91);
 switch(scenario){
  case 'empty': break;
  case 'contexts': process.stdout.write('local-k3s\nremote cluster\n'); break;
  case 'invalid': process.stdout.write('valid\ninvalid\u001bname\n'); break;
  case 'many': process.stdout.write(Array.from({length:257},(_,i)=>'context-'+i).join('\n')); break;
  case 'large': process.stdout.write('x'.repeat(128*1024)); break;
  case 'failure': process.stderr.write('sensitive test diagnostic'); process.exitCode=1; break;
  case 'slow': setTimeout(()=>{},10000); break;
  default: process.exitCode=92;
 }
 return;
}
if(isContexts){process.stdout.write('local-k3s\n');return;}
if(args[0]!=='--context=local-k3s'||args[1]!=='--request-timeout=5s') process.exit(93);
const rest=args.slice(2).filter(arg=>!arg.startsWith('--namespace='));
const [verb,resource]=rest;
const write=rows=>process.stdout.write(rows.map(row=>row.join('\t')+'\n').join(''));
const record=()=>{if(process.env.FAKE_KUBECTL_LOG)fs.appendFileSync(process.env.FAKE_KUBECTL_LOG,JSON.stringify({args,stdin:verb==='delete'?fs.readFileSync(0,'utf8'):''})+'\n');};
record();
if(rest.some(arg=>/secret|configmap|^view$/i.test(arg))) process.exit(94);
if(verb==='top'){
 if(process.env.FAKE_KUBECTL_METRICS==='none'){process.stderr.write('Metrics API not available');process.exit(1);}
 process.stdout.write(resource==='node'?'node-a   250m   12%   512Mi   40%\n':'web-1   5m   20Mi\n');
}else if(verb==='get'&&resource.includes('/')){
 write([['uid-1',process.env.FAKE_KUBECTL_VERSION_FILE?fs.readFileSync(process.env.FAKE_KUBECTL_VERSION_FILE,'utf8'):'7']]);
}else if(verb==='get'){
 const data={
  nodes:[['node-a','True']],namespaces:[['default','Active']],
  events:[['web-1.abc','Warning','BackOff','3','2026-01-01T00:00:00Z'],['web-1.def','Normal','free text token=hunter2','<no value>','bad']],
  deployment:[['web','True','2','2']],statefulset:[],daemonset:[],job:[],cronjob:[['nightly','false','','']],
  pod:[['web-1','Running','CrashLoopBackOff ',''],['web-2','Running','','']],
 }[resource];
 if(!data) process.exit(95);
 write(data);
}else if(verb==='logs'){
 process.stdout.write('started\npassword=hunter2 ok\nAuthorization: Bearer abc.def\nblob QWxhZGRpbjpvcGVuIHNlc2FtZSBhbmQgbW9yZSBkYXRh\n');
}else if(verb==='patch'||verb==='delete'){
 if(process.env.FAKE_KUBECTL_WRITE==='fail'){process.stderr.write('sensitive test diagnostic');process.exit(1);}
}else process.exit(96);
