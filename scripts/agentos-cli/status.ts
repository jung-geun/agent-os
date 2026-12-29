import {activeMaintenanceMarker} from '../../apps/control/src/operator.ts';
import {join} from 'node:path';
import type {CliOverview} from '@agent-os/contracts/local-cli';
import {inspectGateway} from '@agent-os/runtime';
import {PrivateStore,loadConfig,readPrivateConfig} from '../../apps/control/src/config.ts';
import {gatewayConfiguration,lastSupervisorError} from '../services.ts';
import {supervisorImplementation,type SupervisorImplementation} from '../rust-supervisor.ts';
import {ControlClient,ControlError} from './client.ts';
import {serviceNames,serviceState,type ServiceName} from './doctor.ts';
import {readGenerations,type GenerationLine} from './zero-downtime.ts';

/*
 * What `agentos status` and the TUI home screen show: the services of this home (from their process records, read-only), Control's
 * health and, through the local CLI token, the agent/Discord/model/upgrade overview. Nothing here starts or stops anything.
 */

export interface ServiceLine {name:ServiceName|'gateway';running:boolean;pid:number|null;note:string|null;/** The supervisor only: which program runs. */implementation?:SupervisorImplementation}
export interface StatusSnapshot {
 home:string;port:number;at:string;
 services:ServiceLine[];
 paused:boolean;
 health:{ok:boolean;detail:string};
 overview:CliOverview|null;
 /** Why the overview is missing (no token, older Control, unreachable…). */
 overviewProblem:string|null;
 /** Control generations during a zero-downtime update (docs/zero-downtime-update.md); empty outside generation mode. */
 generations?:GenerationLine[];
}

export async function collectStatus(home:string,root:string,client?:ControlClient,options:{summary?:boolean}={}):Promise<StatusSnapshot>{
 const privateDir=join(home,'private');
 const port=await readPrivateConfig(home).then(value=>value.controlPort,()=>4310);
 const control=client??(await ControlClient.forHome(home).then(value=>value.client,()=>new ControlClient(port,null)));
 const services:ServiceLine[]=[];
 for(const name of serviceNames){
  const state=await serviceState(privateDir,name,root);
  // A running supervisor that keeps failing (e.g. no host bridge, so no Control) says why: its latest error from supervisor-state.json.
  const failing=name==='supervisor'&&state.alive&&!state.problem?await lastSupervisorError(new PrivateStore(privateDir)):undefined;
  services.push({name,running:state.alive,pid:state.alive?state.record?.pid??null:null,note:state.problem??(state.alive&&state.own===false?'다른 설치에서 시작됨':failing?'최근 오류 ('+failing.at+(failing.count>1?', '+failing.count+'회':'')+'): '+failing.message:null),...name==='supervisor'&&state.alive&&state.record?{implementation:supervisorImplementation(state.record.command)}:{}});
 }
 const gateway=await loadConfig(home).then(config=>inspectGateway(gatewayConfiguration(config)),()=>null).catch(()=>null);
 services.push({name:'gateway',running:gateway?.state==='running',pid:gateway?.state==='running'?gateway.pid??null:null,note:gateway?null:'확인 못 함'});
 const paused=Boolean(await activeMaintenanceMarker(new PrivateStore(privateDir)));
 const health=await control.health();
 let overview:CliOverview|null=null,overviewProblem:string|null=null;
 if(!health.ok)overviewProblem='Control이 응답하지 않습니다';
 else if(!control.hasToken)overviewProblem='CLI 토큰이 없습니다 (이전 버전의 Control이거나 아직 시작 중)';
 else try{overview=await control.overview(options);}catch(error){overviewProblem=error instanceof ControlError?error.message:'개요를 읽지 못했습니다';}
 const generations=await readGenerations(home).catch(()=>[]);
 return {home,port,at:new Date().toISOString(),services,paused,health:{ok:health.ok,detail:health.detail},overview,overviewProblem,generations};
}
