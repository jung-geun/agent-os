import {randomUUID} from 'node:crypto';
import type {Database} from '@agent-os/db';

/*
 * Which Google Chat messages were taken (table google_chat_inbox). Google sends an event again when the answer was lost, late or not
 * 2xx, so every message is claimed by its resource name first:
 *
 *   new   nobody handles it: the caller does, then calls done() (the agent has it) or release() (it could not be handed over)
 *   busy  another request holds the claim; the answer is 503, so Google asks again later
 *   done  handled before, also before a Control restart: acknowledged and ignored
 *
 * A claim whose Control died runs out after `leaseMs`; the repeat then takes it, and the run's idempotency key keeps the agent from
 * starting twice. Rows are dropped after `keepMs`, far longer than Google repeats an event.
 */
const leaseMs=60_000,keepMs=7*24*3600_000;
export type InboxClaim={state:'new';claim:string}|{state:'busy'}|{state:'done'};

export class GoogleChatInbox {
 constructor(readonly db:Database,readonly now:()=>number=Date.now){}
 async claim(name:string):Promise<InboxClaim>{
  const now=this.now(),claim=randomUUID();
  await this.db.sql`DELETE FROM google_chat_inbox WHERE received_at<${now-keepMs}`;
  const [taken]=await this.db.sql`INSERT INTO google_chat_inbox(message_name,received_at,claim,lease_until) VALUES(${name},${now},${claim},${now+leaseMs})
   ON CONFLICT(message_name) DO UPDATE SET claim=excluded.claim,lease_until=excluded.lease_until
   WHERE google_chat_inbox.done_at IS NULL AND google_chat_inbox.lease_until<=${now} RETURNING message_name`;
  if(taken)return {state:'new',claim};
  const [row]=await this.db.sql`SELECT done_at FROM google_chat_inbox WHERE message_name=${name}`;
  return {state:row&&row.done_at!==null?'done':'busy'};
 }
 async done(name:string,claim:string){await this.db.sql`UPDATE google_chat_inbox SET done_at=${this.now()},claim=NULL WHERE message_name=${name} AND claim=${claim}`;}
 async release(name:string,claim:string){await this.db.sql`DELETE FROM google_chat_inbox WHERE message_name=${name} AND claim=${claim} AND done_at IS NULL`;}
}
