import {randomUUID} from 'node:crypto';
import {approvalQuestion} from '../../apps/control/src/automation-approval.ts';

export const standingApprovalQuestion=()=>approvalQuestion({id:'a-abcdef12345678',automationId:randomUUID(),name:'일일 보고',ownerOnly:true,operation:'enable',hash:'a'.repeat(64),expiresAt:'2099-12-31T00:00:00Z',details:'실행 내용: 명령: printf review\n다음 실행: 내일',next:[],perDay:1,reviewUrl:'https://agentos.example/automations#a-abcdef12345678'});
