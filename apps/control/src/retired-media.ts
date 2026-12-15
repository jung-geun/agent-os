import {createHash} from 'node:crypto';
import {realpath} from 'node:fs/promises';
import {AppError} from '@agent-os/contracts';
import type {Database} from '@agent-os/db';
import {desktopDockerCommand} from '../../../packages/runtime/src/screen-docker.ts';

/** Read-only retirement fence: never revoke capture custody or infer stop from age. */
export async function assertRetiredMediaSettled(db:Database,config:{home:string;privateDir:string;dockerContext?:string}) {
 const [state]=await db.sql`SELECT
  EXISTS(SELECT 1 FROM voice_focus WHERE singleton AND state='idle' AND capture_obligation IS NULL AND lease_id IS NULL AND client_id IS NULL AND pending_client_id IS NULL)
  AND NOT EXISTS(SELECT 1 FROM voice_turns WHERE state IN ('transcribing','submitting'))
  AND NOT EXISTS(SELECT 1 FROM settings WHERE key='voice-restore-uncertain')
  AND NOT EXISTS(SELECT 1 FROM main_desktops WHERE desired<>'stopped' OR observed NOT IN ('unallocated','stopped') OR mode<>'paused' OR controller_client_id IS NOT NULL OR automation_grant IS NOT NULL OR lease_agent_id IS NOT NULL)
  AND NOT EXISTS(SELECT 1 FROM desktop_operations WHERE state='running' OR (state='uncertain' AND action IN ('desktop.file.import','desktop.file.upload') AND result->>'fileOperationSettled' IS DISTINCT FROM 'true' AND result->>'physicalStopConfirmed' IS DISTINCT FROM 'true'))
  AND NOT EXISTS(SELECT 1 FROM compute_reservations WHERE resource_kind='desktop' AND state='held') AS settled`;
 if(state?.settled!==true)throw new AppError('retired_media_unsettled','Retired microphone or Linux desktop obligations are unknown; original custody retained',409);
 const [allocated]=await db.sql`SELECT EXISTS(SELECT 1 FROM main_desktops WHERE generation>0 OR runtime_ref IS NOT NULL) AS present`;
 if(!allocated?.present)return;
 const hash=createHash('sha256').update(await realpath(config.home)).digest('hex').slice(0,8);
 const running=await desktopDockerCommand(['container','ls','--filter','label=ai.agent-os.desktop-id','--filter','label=ai.agent-os.home-hash='+hash,'--format','{{.ID}}'],undefined,{context:config.dockerContext});
 if(running.toString().trim())throw new AppError('retired_media_unsettled','Retired Linux desktop containers are still running; no process was stopped or adopted',409);
}
