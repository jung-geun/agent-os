/*
 * Turn checkpoints (native-agent.ts): the answers a checkpoint question offers and how the next run reads the owner's choice.
 * Pure text; moved out of native-agent.ts, which re-exports checkpointAnswers, checkpointChoice and checkpointNote.
 */
/** The answers a checkpoint offers; the next run recognises them and tells the agent what the owner chose. */
export const checkpointAnswers={
 go:(turns:number)=>`계속 진행 (${turns}턴 더)`,
 stop:'여기서 멈추기',
 raise:(turns:number)=>`턴 한도를 ${turns}턴으로 늘리고 계속`,
 unlimited:'턴 제한 없이 계속',
};
export const goAnswer=/^계속 진행 \((\d+)턴 더\)$/,raiseAnswer=/^턴 한도를 (\d+)턴으로 늘리고 계속$/;
/**
 * The checkpoint choice in an answer. The web panel and Discord's buttons answer a question as "질문: …\n답변: <choice>" (their
 * answerText), so a checkpoint choice is read from that last line too, not only from a message that is the choice alone.
 */
export function checkpointChoice(answer:string):string{
 const text=answer.trim(),chosen=/^질문: [\s\S]*\n답변: ([^\n]+)$/.exec(text)?.[1]?.trim();
 return chosen&&(goAnswer.test(chosen)||raiseAnswer.test(chosen)||chosen===checkpointAnswers.unlimited||chosen===checkpointAnswers.stop)?chosen:text;
}
/** What the agent reads with the owner's answer to a checkpoint. */
export function checkpointNote(answer:string):string{
 const text=checkpointChoice(answer);
 if(goAnswer.test(text)||raiseAnswer.test(text)||text===checkpointAnswers.unlimited)return '\n\n[AgentOS] 작업 구간 한도에 도달해 잠시 멈췄고, 소유자가 계속하라고 답했습니다. 할 일 목록과 마지막 도구 결과를 확인하고 중단된 지점부터 이어서 진행하세요.';
 if(text===checkpointAnswers.stop)return '\n\n[AgentOS] 작업 구간 한도에 도달해 잠시 멈췄고, 소유자가 여기서 멈추라고 했습니다. 도구는 더 쓰지 말고 지금까지 한 일과 남은 일을 짧게 정리해 답하세요.';
 return '';
}
