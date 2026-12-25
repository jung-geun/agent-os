import {z} from 'zod';

export const automationApprovalChoices={enable:'켜기',delete:'삭제',trial:'한 번 시험 실행',refuse:'거절',revise:'수정 요청'} as const;
export const AutomationApprovalId=z.string().regex(/^a-[a-f0-9]{14}$/);
export const AutomationApprovalOperation=z.enum(['enable','change','delete']);
export type AutomationApprovalOperation=z.infer<typeof AutomationApprovalOperation>;
export const AutomationApprovalCard=z.object({id:AutomationApprovalId,automationId:z.uuid(),name:z.string(),operation:AutomationApprovalOperation,hash:z.string().regex(/^[a-f0-9]{64}$/),expiresAt:z.iso.datetime(),trialResult:z.string().max(3000).optional(),ownerOnly:z.boolean(),reviewUrl:z.url().optional(),details:z.string().max(60_000),next:z.array(z.iso.datetime()).max(3),perDay:z.number().int().nullable()}).strict();
export type AutomationApprovalCard=z.infer<typeof AutomationApprovalCard>;
export const AutomationApprovalDecision=z.object({decision:z.enum(['approve','trial','refuse','revise']),reason:z.string().trim().min(1).max(2000).optional(),hash:AutomationApprovalCard.shape.hash}).strict().refine(value=>!['refuse','revise'].includes(value.decision)||!!value.reason,{message:'이유나 수정할 내용을 적어 주세요.'});
export type AutomationApprovalDecision=z.infer<typeof AutomationApprovalDecision>;
export const AutomationApprovalResult=z.object({message:z.string(),waiting:z.boolean()}).strict();
export type AutomationApprovalResult=z.infer<typeof AutomationApprovalResult>;

export function automationApprovalHint(card:AutomationApprovalCard):string{
 return card.ownerOnly?'소유자만 결정할 수 있습니다. '+(card.reviewUrl?'소유자로 로그인하여 검토: '+card.reviewUrl:'자동화 또는 질문함에서 검토하세요.'):'관리자만 결정할 수 있습니다. 거절과 수정 요청에는 이유를 적어 주세요.';
}
