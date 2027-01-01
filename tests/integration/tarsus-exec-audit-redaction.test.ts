import {readFile} from 'node:fs/promises';
import {expect,it} from 'vitest';

// Every exec path writes the command to the audit log through the redacting helper.
it('tarsus: exec audit entries never carry the raw command',async()=>{
 const source=await readFile(new URL('../../apps/control/src/native-agent-tools.ts',import.meta.url),'utf8');
 const audits=source.match(/audit\('native_agent\.exec',[^;]*/g)??[];
 expect(audits).toHaveLength(3);
 for(const call of audits)expect(call).toContain('command:auditCommand(input.command)');
 expect(source).toContain('hideSecrets(command,safety.knownSecrets()).text.slice(0,500)');
});
