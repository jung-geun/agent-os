import {useId,useState} from 'react';
import type {DockerHostResources} from '@agent-os/contracts/docker-host';

export type DockerResourceKind=keyof DockerHostResources;
const number=new Intl.NumberFormat('ko-KR',{maximumFractionDigits:1});
const labels:Record<DockerResourceKind,string>={images:'이미지',networks:'네트워크',volumes:'볼륨'};

export function DockerHostResourceTable({kind,resources}:{kind:DockerResourceKind;resources:DockerHostResources}){
 const [search,setSearch]=useState(''),id=useId(),items=resources[kind],query=search.trim().toLocaleLowerCase();
 const images=kind==='images'?resources.images?.filter(item=>[item.id,...item.tags,...item.digests,...item.containerNames].some(value=>value.toLocaleLowerCase().includes(query)))??[]:[];
 const networks=kind==='networks'?resources.networks?.filter(item=>[item.id,item.name,item.driver,item.scope,...item.subnets,...item.containerNames].some(value=>value.toLocaleLowerCase().includes(query)))??[]:[];
 const volumes=kind==='volumes'?resources.volumes?.filter(item=>[item.name,item.driver,item.scope,...item.containerNames].some(value=>value.toLocaleLowerCase().includes(query)))??[]:[];
 const count=kind==='images'?images.length:kind==='networks'?networks.length:volumes.length;
 return <section className="docker-resource-inventory" aria-label={'호스트 '+labels[kind]+' 관측'}>
  <p className="docker-help">선택한 엔진 전체의 {labels[kind]}를 표시합니다. 사용하지 않는 리소스 삭제는 ‘정리’ 탭에서 미리보기, 항목별 선택, 확인 문구 입력을 거쳐서만 수행합니다. 컨테이너 참조는 같은 표본의 실행 중·중지된 컨테이너에서 확인하며, 참조 없음이 안전한 삭제를 뜻하지 않습니다.</p>
  {items===null?<div className="docker-notice is-error" role="alert"><strong>{labels[kind]} 목록을 읽지 못했습니다.</strong><p>조회 실패·응답 한도·지원되지 않는 엔진 응답은 빈 목록으로 표시하지 않습니다. 엔진 연결을 확인하고 새로 고침하세요. 다른 리소스의 조회 결과는 계속 표시합니다.</p></div>:<>
   <label className="docker-resource-search" htmlFor={id}>{labels[kind]} 검색<input id={id} type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="이름, ID, 드라이버, 참조 컨테이너"/></label>
   <p className="docker-help">{count} / {items.length}개 · 볼륨 실제 사용량은 엔진이 보고할 때만 표시합니다. 이미지 크기를 합산한 값은 공유 레이어 때문에 실제 디스크 점유량과 다를 수 있습니다.</p>
   {!count?<p className="docker-empty">{items.length?'조건에 맞는 '+labels[kind]+'가 없습니다. 검색어를 변경하세요.':'이 엔진에 '+labels[kind]+'가 없습니다.'}</p>:<div className="docker-table-scroll" tabIndex={0} role="region" aria-label={'호스트 '+labels[kind]+' 목록'}><table className="docker-host-table docker-resource-table">
    <thead>{kind==='images'?<tr><th scope="col">태그 / 이미지 ID</th><th scope="col">크기 / 생성 시각</th><th scope="col">Digest</th><th scope="col">참조 컨테이너</th></tr>:kind==='networks'?<tr><th scope="col">이름 / ID</th><th scope="col">드라이버 / 범위</th><th scope="col">네트워크 구성</th><th scope="col">참조 컨테이너</th></tr>:<tr><th scope="col">볼륨 이름</th><th scope="col">드라이버 / 범위</th><th scope="col">사용량 / 생성 시각</th><th scope="col">참조 컨테이너</th></tr>}</thead>
    <tbody>
     {kind==='images'&&images.map(item=><tr key={item.id}><td>{item.tags.length?item.tags.map(tag=><code key={tag} className="docker-cell-secondary">{tag}</code>):'태그 없음'}<code className="docker-cell-secondary">{item.id}</code></td><td className="docker-numeric">{item.sizeBytes===null?'측정 불가':number.format(item.sizeBytes/1024**2)+' MiB'}<span className="docker-cell-secondary">{item.createdAt===null?'생성 시각 없음':new Date(item.createdAt).toLocaleString('ko-KR')}</span></td><td>{item.digests.length?item.digests.map(digest=><code key={digest} className="docker-cell-secondary">{digest}</code>):'없음'}</td><td>{item.containerNames.join(', ')||'이 표본에 참조 없음'}</td></tr>)}
     {kind==='networks'&&networks.map(item=><tr key={item.id}><td>{item.name}<code className="docker-cell-secondary">{item.id}</code></td><td>{item.driver||'확인 불가'}<span className="docker-cell-secondary">{item.scope||'범위 확인 불가'}</span></td><td>{item.subnets.join(', ')||'Subnet 없음'}<span className="docker-cell-secondary">{item.internal?'내부 전용':'내부 전용 아님'} · IPv6 {item.ipv6?'활성':'비활성'}</span></td><td>{item.containerNames.join(', ')||'이 표본에 참조 없음'}</td></tr>)}
     {kind==='volumes'&&volumes.map(item=><tr key={item.name}><td><code>{item.name}</code></td><td>{item.driver||'확인 불가'}<span className="docker-cell-secondary">{item.scope||'범위 확인 불가'}</span></td><td className="docker-numeric">{item.sizeBytes===null?'측정 불가':number.format(item.sizeBytes/1024**2)+' MiB'}<span className="docker-cell-secondary">{item.createdAt===null?'생성 시각 없음':new Date(item.createdAt).toLocaleString('ko-KR')}</span></td><td>{item.containerNames.join(', ')||'이 표본에 참조 없음'}</td></tr>)}
    </tbody>
   </table></div>}
  </>}
 </section>;
}
