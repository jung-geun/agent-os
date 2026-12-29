// This is not the console sidebar: no previews, saved transcripts, attachments, or event payloads
// leave this projection. Check the entire session for foreign ingress, not just the newest event.
export const foreignNavigationEvent=(e:string)=>`(${e}.type IN ('run.queued','run.steered','run.merged')
 AND (json_extract(${e}.payload,'$.origin') IS NOT NULL OR (json_extract(${e}.payload,'$.requester.kind') IS NOT NULL
  AND NOT (json_extract(${e}.payload,'$.requester.kind')='owner' OR (json_extract(${e}.payload,'$.requester.kind')='orchestrator'
   AND coalesce(json_extract(${e}.payload,'$.requester.on.kind'),'')='owner')))))`;
export const ownerNavigationEligible = (archived=false)=>`s.channel='console' AND s.external_ref IS NULL ${archived?'':'AND s.archived_at IS NULL'}
 AND s.pipeline_foreign_ingress=0 AND s.title NOT LIKE '🔌 %' AND s.title NOT LIKE 'API · %'
 AND NOT EXISTS (SELECT 1 FROM native_runs r WHERE r.session_id=s.id AND r.idempotency_key LIKE 'mcp:%')
 AND NOT EXISTS (SELECT 1 FROM project_sessions ps WHERE ps.session_id=s.id AND ps.origin_id IS NOT NULL)
 AND NOT EXISTS (SELECT 1 FROM native_events e WHERE e.session_id=s.id AND ${foreignNavigationEvent('e')})`;
