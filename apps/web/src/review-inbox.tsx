import {useQuery} from '@tanstack/react-query';
import {ReviewList,type ReviewItem} from '@agent-os/contracts/remote-watch';
import {api} from './api.ts';
import './review-inbox.css';

/** One PR or issue: what it is, why it waits, and the way to it. */
function Row({item}:{item:ReviewItem}){
 const what=(item.kind==='pr'?'PR':'이슈')+' #'+item.number;
 return <li className="review-item" data-state={item.state}>
  <a href={item.url} target="_blank" rel="noopener noreferrer" aria-label={`${what} ${item.title} (새 창)`}><span className="review-number">{what}</span> <span className="review-title">{item.title}</span></a>
  <p className="review-meta">{item.repository}{item.base?' → '+item.base:''}{item.updatedAt&&<> · <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time></>}</p>
  {item.reasons.length>0&&<p className="review-reasons">{item.reasons.join(' · ')}</p>}
 </li>;
}
export function ReviewLists({list}:{list:ReviewList}){
 const needed=list.items.filter(item=>item.state==='needed'),waiting=list.items.filter(item=>item.state==='waiting');
 return <>
  {list.failed.length>0&&<p className="review-failed" role="status">지금 읽지 못한 저장소: {list.failed.join(', ')}</p>}
  <h4>승인 필요 <em>{needed.length}</em></h4>
  {needed.length?<ul>{needed.map(item=><Row key={item.repository+item.kind+item.number} item={item}/>)}</ul>:<p className="review-none">지금 결정할 PR이나 이슈가 없습니다.</p>}
  {waiting.length>0&&<details><summary>대기 중 <em>{waiting.length}</em></summary><ul>{waiting.map(item=><Row key={item.repository+item.kind+item.number} item={item}/>)}</ul></details>}
 </>;
}
/** PRs and issues that may need the owner, beside the approvals and questions. Nothing is shown to people who may not read Git sources. */
export function ReviewInbox(){
 const query=useQuery({queryKey:['git-sources','review'],queryFn:async()=>ReviewList.parse(await api('/api/git-sources/review')),retry:false,refetchInterval:60_000,refetchIntervalInBackground:false});
 if(!query.data)return query.isError?<p className="review-failed" role="status">PR·이슈 목록을 불러오지 못했습니다.</p>:null;
 if(!query.data.items.length&&!query.data.failed.length)return null;
 return <section className="review-inbox" aria-label="확인할 PR·이슈"><ReviewLists list={query.data}/></section>;
}
