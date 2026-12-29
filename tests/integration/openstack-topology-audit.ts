/*
 * The fake API answers of 설정 › 원격 VM with one OpenStack account, for the window audit and openstack-topology-browser.test.ts. The
 * topology is built by the real builder from the fake rows (openstack-topology-fixtures.ts).
 */
import {buildTopology} from '../../apps/control/src/remote-vm-topology.ts';
import {topologyRows} from './openstack-topology-fixtures.ts';

export const TOPOLOGY_ACCOUNT='00000000-0000-4000-8000-0000000000aa';
export function topologyAnswer(method:string,pathname:string):{body:unknown;status?:number}|null{
 if(method!=='GET')return null;
 if(pathname==='/api/remote-vm/accounts')return {body:{accounts:[{id:TOPOLOGY_ACCOUNT,provider:'openstack',label:'tarsus-openstack',createdAt:'2026-12-20T10:00:00.000Z',updatedAt:'2026-12-20T10:00:00.000Z',
  settings:{authUrl:'https://keystone.example.com:5000/v3',method:'password',username:'fake-user',projectName:'tarsus-project'},secrets:{password:{set:true,ref:null},applicationCredentialSecret:{set:false,ref:null}},maxCreated:5,created:0,lastTest:null}],
  providers:[{id:'openstack',label:'OpenStack'}],defaultMaxCreated:5,billingWarning:'클라우드 VM은 과금됩니다.'}};
 if(pathname==='/api/remote-vm/accounts/'+TOPOLOGY_ACCOUNT+'/vms')return {body:{vms:[],created:0,maxCreated:5}};
 if(pathname==='/api/remote-vm/accounts/'+TOPOLOGY_ACCOUNT+'/topology')return {body:buildTopology({...topologyRows(),warnings:['서버 이름 일부는 정책 때문에 보이지 않을 수 있습니다.']},Date.parse('2026-12-20T11:00:00.000Z'))};
 return null;
}
