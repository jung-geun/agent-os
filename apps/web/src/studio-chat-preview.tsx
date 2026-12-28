import {useQuery} from '@tanstack/react-query';
import {isStructuredKind,studioFramePath,StudioVersionContent,type StudioSavedEvent} from '@agent-os/contracts/studio';
import {api,noAutoRetry} from './api.ts';
import {studioFirstMode,studioPreview} from './studio-model.ts';
import {StudioFrame} from './studio-pick.tsx';
import {CodeView,Diagram,PlantUml,StructuredView,StudioMarkdown} from './studio-render.tsx';
import './studio.css';

/** Read-only owner preview of exactly the saved version, not the latest or a draft. */
export default function StudioChatPreview({saved}:{saved:StudioSavedEvent}){
 const {artifactId:id,version,kind,title}=saved;
 const content=useQuery({queryKey:['studio','chat-version',id,version],...noAutoRetry,gcTime:0,
  queryFn:async({signal})=>{
   const data=StudioVersionContent.parse(await api('/api/studio/artifacts/'+encodeURIComponent(id)+'/versions/'+version,undefined,'GET',signal));
   if(data.version!==version)throw new Error('저장된 버전과 응답이 일치하지 않습니다.');
   return data;
  },
 });
 if(content.isPending)return <p role="status">버전 {version}을 불러오는 중…</p>;
 if(content.isError)return <><p role="alert">이 버전을 미리 볼 수 없습니다. 삭제되었거나 열 수 없는 버전일 수 있습니다.</p><button type="button" onClick={()=>void content.refetch()}>다시 시도</button></>;
 const {entry,files}=content.data,source=files[entry]??'',preview=studioPreview(kind,entry);
 if(studioFirstMode(kind,entry)==='code')return <CodeView source={source} path={entry}/>;
 if(preview==='frame')return <StudioFrame src={studioFramePath(id,version)} title={title} picking={false} onPick={()=>{}} onError={()=>{}}/>;
 if(preview==='structured'&&isStructuredKind(kind))return <StructuredView kind={kind} source={source}/>;
 return <div className="studio-page"><div className="studio-paper">{preview==='markdown'?<StudioMarkdown text={source} path={entry}/>:preview==='mermaid'?<Diagram source={source} path={entry}/>:<PlantUml source={source} path={entry}/>}</div></div>;
}
