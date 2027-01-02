import {useQuery} from '@tanstack/react-query';
import {api} from './api.ts';

const states = {
  disabled: '꺼짐', unavailable: '상태를 확인할 수 없음', offline: '실행 중인 노드가 확인되지 않음',
  'warming-up': '재시작 후 투표 대기 중', leader: '로컬 리더 임대 관측', 'no-local-lease': '유효한 로컬 임대 없음', halted: '선출 중단',
};
type Status = {state: keyof typeof states; clusterId?: string; nodeId?: string; token?: number | null;
  leaseRemainingMs?: number; members?: {id: string; weight: number}[]; reachable?: string[]; revoked?: string[]};

export function ClusterSettings() {
  const {data, isError, isPending} = useQuery({queryKey: ['cluster-stage1-status'],
    queryFn: () => api<Status>('/api/cluster/status'), refetchInterval: 1000});
  return <section className="collab-settings">
    <h2>클러스터 (실험 1단계)</h2>
    <p>기본 꺼짐. 원격 작업 실행과 DB 복제는 지원하지 않습니다. 표시되는 임대는 마지막 로컬 관측이며 실행 권한이 아닙니다.</p>
    <p><strong>{isError ? '상태 조회 실패' : isPending ? '확인 중…' : data ? states[data.state] : ''}</strong></p>
    {!isError && data?.nodeId && <>
      <p>클러스터 <code>{data.clusterId}</code> · 로컬 노드 <code>{data.nodeId}</code></p>
      {data.token != null && <p>관측 시점의 펜싱 토큰 {data.token} · 남은 임대 약 {data.leaseRemainingMs} ms</p>}
      <ul>{data.members?.map(node => <li key={node.id}><code>{node.id}</code> · 가중치 {node.weight} · {
        data.revoked?.includes(node.id) ? '로컬 철회' : node.id === data.nodeId ? '로컬' :
          data.reachable?.includes(node.id) ? '최근 응답' : '최근 응답 없음'}</li>)}</ul>
    </>}
    <p>가입 승인과 철회는 설치 소유자가 로컬 CLI에서 수행합니다.</p>
  </section>;
}
