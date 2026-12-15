const freshnessMs=15000;

/** Server timestamps share one clock. Client elapsed time is monotonic; wall-clock skew is irrelevant. */
export function metricSampleFresh(sampledAt:number,reportedAt:number,requestedAt:number,now=performance.now()):boolean{
 const serverAge=reportedAt-sampledAt,elapsed=now-requestedAt;
 // Include the full request round trip conservatively rather than trusting a delayed response as fresh.
 return Number.isFinite(serverAge)&&Number.isFinite(elapsed)&&serverAge>=0&&elapsed>=0&&serverAge+elapsed<=freshnessMs;
}

export function metricUptime(seconds:number):string {
 const days=Math.floor(seconds/86400),hours=Math.floor(seconds%86400/3600),minutes=Math.floor(seconds%3600/60);
 return (days?days+'일 ':'')+(hours?hours+'시간 ':'')+minutes+'분';
}
export function memoryPressureLabel(level:'normal'|'warning'|'critical'|null|undefined,fresh:boolean):string {
 if(!fresh)return '확인 불가 · 최신 표본 필요';
 return level==='normal'?'정상 · 녹색':level==='warning'?'경고 · 노란색':level==='critical'?'위험 · 빨간색':'측정 불가';
}
