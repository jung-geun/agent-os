import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';
import type {CustomCommandList} from './agent-chat-commands.ts';

const scopeLabels:Record<string,string>={global:'전역',project:'프로젝트',skill:'스킬'};
const originLabels:Record<string,string>={agentos:'AgentOS',claude:'Claude Code',codex:'Codex',skill:'스킬'};

/**
 * 명령 (Library tab): the user's slash commands, prompt templates and skills the chat's "/" list offers, read-only. The files stay where
 * they are (docs/custom-commands.md); edit them there and this list follows.
 */
export function CustomCommandsPanel(){
 const list=useQuery({queryKey:['native-agent','commands'],queryFn:()=>api<CustomCommandList>('/api/native-agent/commands'),retry:false});
 return <div>
  <p>채팅 입력창에서 <code>/이름 [인자]</code>로 부르는 명령입니다. 읽기 전용이며 파일은 표의 위치에서 고칩니다. <code>/skill:이름</code>은 스킬을 명시적으로 불러옵니다.</p>
  {list.isPending?<p role="status">명령 불러오는 중…</p>:list.error?<p role="alert">{list.error.message}</p>:<>
   {list.data.warnings.length>0&&<ul aria-label="경고">{list.data.warnings.map(item=><li key={item} className="muted">{item}</li>)}</ul>}
   {list.data.commands.length?<div className="table-scroll"><table className="table-stack-early"><thead><tr><th>명령</th><th>설명</th><th>범위 / 형식</th><th>파일 위치</th></tr></thead><tbody>
    {list.data.commands.map(item=><tr key={item.name+item.displayPath}>
     <td data-label="명령"><code>/{item.name}</code>{item.argumentHint&&<small> {item.argumentHint}</small>}</td>
     <td data-label="설명">{item.description}</td>
     <td className="nowrap" data-label="범위 / 형식">{scopeLabels[item.scope]??item.scope} · {originLabels[item.origin]??item.origin}</td>
     <td data-label="파일 위치"><code>{item.displayPath}</code></td>
    </tr>)}
   </tbody></table></div>:<p>등록된 명령이 없습니다. <code>.claude/commands/이름.md</code>, <code>.agents/commands/</code>, <code>.codex/prompts/</code> 또는 <code>&lt;home&gt;/commands/</code>에 Markdown 파일을 두세요.</p>}
  </>}
 </div>;
}
