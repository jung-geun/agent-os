import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {canonical} from '@agent-os/contracts/security';
import {desktopDockerCommand} from './screen-docker.ts';
const Digest = z.string().regex(/^(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}$/);
export const DesktopImageDigests = z.object({ gui: Digest, stream: Digest, egress: Digest }).strict();
export const DesktopSpec = z.object({ id: z.uuid(), generation: z.number().int().positive(), imageDigests: DesktopImageDigests }).strict();
export type DesktopSpec = z.infer<typeof DesktopSpec>;
export const RestoredDesktopMarker = DesktopSpec.extend({ backupId: z.uuid(), dataVolume: z.string().min(1), homeHash: z.string().regex(/^[a-f0-9]{8}$/) }).strict();
export type RestoredDesktopProof = z.infer<typeof RestoredDesktopMarker>;
export const DesktopRef = DesktopSpec.extend({ project: z.string().regex(/^agent-os-desktop-[a-f0-9-]{36}-[a-f0-9]{8}$/), containerIds: z.object({ gui: z.string().regex(/^[a-f0-9]{64}$/), stream: z.string().regex(/^[a-f0-9]{64}$/), egress: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), dataVolume: z.string().min(1) }).strict();
export type DesktopRef = z.infer<typeof DesktopRef>;
const Volume = z.object({ Name: z.string(), Driver: z.literal('local'), Scope: z.literal('local'), Options: z.record(z.string(), z.string()).nullable().optional(), Labels: z.record(z.string(), z.string()).nullable() });
function mismatch(message: string): never { throw new AppError('runtime_identity_mismatch', message, 409); }
const homeDigest = (home: string) => createHash('sha256').update(home).digest('hex').slice(0, 8);
export function desktopProject(id: string, homeHash: string): string {
 z.uuid().parse(id); z.string().regex(/^[a-f0-9]{8}$/).parse(homeHash);
 return `agent-os-desktop-${id}-${homeHash}`;
}
export function desktopVolumeNames(id: string, generation: number, homeHash: string): DesktopVolumes {
 const project = desktopProject(id, homeHash); z.number().int().positive().parse(generation);
 return { data: `${project}-data`, x11: `${project}-g${generation}-x11`, xauth: `${project}-g${generation}-xauth`, proxy: `${project}-g${generation}-proxy`, 'control-secrets': `${project}-g${generation}-control-secrets` };
}
export interface DesktopVolumes { data: string; x11: string; xauth: string; proxy: string; 'control-secrets': string }
/** Restored data is positively off only before any container adopts the exact new identity. Never allocates or stops a process. */
export async function assertRestoredDesktopStopped(options: {home:string;privateDir:string;dockerContext?:string}, input: DesktopSpec): Promise<RestoredDesktopProof> {
 const spec = DesktopSpec.parse(input), home = await realpath(options.home), directory = await lstat(options.privateDir);
 if (home !== resolve(options.home) || await realpath(options.privateDir) !== resolve(options.privateDir) || !directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) mismatch('Restored desktop private directory is unsafe');
 const path = join(options.privateDir, 'restore-desktop.json'), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
 let proof: RestoredDesktopProof;
 try {
  const before = await file.stat();
  if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 || (before.mode & 0o777) !== 0o600 || before.size > 8192 || await realpath(path) !== path) mismatch('Restored desktop proof must be an owner-only regular file');
  proof = RestoredDesktopMarker.parse(JSON.parse(await file.readFile('utf8')));
  const after = await file.stat(), current = await lstat(path);
  if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size || after.mtimeMs !== before.mtimeMs || current.ino !== before.ino || current.dev !== before.dev || current.isSymbolicLink()) mismatch('Restored desktop proof changed while reading');
 } finally { await file.close(); }
 const hash = homeDigest(home), project = desktopProject(spec.id, hash), volume = desktopVolumeNames(spec.id, spec.generation, hash).data;
 if (proof.id !== spec.id || proof.generation !== spec.generation || canonical(proof.imageDigests) !== canonical(spec.imageDigests) || proof.homeHash !== hash || proof.dataVolume !== volume) mismatch('Restored desktop proof belongs to another identity');
 const stored = z.array(Volume).length(1).parse(JSON.parse((await desktopDockerCommand(['volume', 'inspect', volume], undefined, { context: options.dockerContext })).toString()))[0]!;
 const labels = { 'ai.agent-os.restore': proof.backupId, 'ai.agent-os.desktop-id': spec.id, 'ai.agent-os.home-hash': hash, 'ai.agent-os.role': 'data', 'ai.agent-os.generation': 'persistent' };
 if (stored.Name !== volume || Object.keys(stored.Options ?? {}).length || Object.entries(labels).some(([key, value]) => stored.Labels?.[key] !== value)) mismatch('Restored desktop data volume ownership changed');
 for (const filters of [['label=com.docker.compose.project='+project], ['label=ai.agent-os.desktop-id='+spec.id, 'label=ai.agent-os.home-hash='+hash, 'label=ai.agent-os.generation='+spec.generation], ['volume='+volume]]) {
  const containers = await desktopDockerCommand(['container', 'ls', '--all', ...filters.flatMap(filter => ['--filter', filter]), '--format', '{{.ID}}'], undefined, { context: options.dockerContext });
  if (containers.toString().trim()) mismatch('Restored desktop identity or data volume already has containers; stop cannot be inferred');
 }
 return proof;
}
/** Archive-only inspection. No lifecycle, input, network or credential operations. */
export async function assertArchivedDesktopStopped(config:{home:string;dockerContext?:string},input:DesktopRef){
 const ref=DesktopRef.parse(input),hash=homeDigest(await realpath(config.home));
 if(ref.project!==desktopProject(ref.id,hash)||ref.dataVolume!==desktopVolumeNames(ref.id,ref.generation,hash).data)mismatch('Archived desktop belongs to another installation');
 const containers=z.array(z.object({Id:z.string(),State:z.object({Running:z.boolean()}),Config:z.object({Labels:z.record(z.string(),z.string())}),Mounts:z.array(z.object({Type:z.string(),Name:z.string().optional()}))})).length(3).parse(JSON.parse((await desktopDockerCommand(['inspect',...Object.values(ref.containerIds)],undefined,{context:config.dockerContext})).toString()));
 for(const [role,id]of Object.entries(ref.containerIds)){const container=containers.find(value=>value.Id===id),labels=container?.Config.Labels;if(!container||container.State.Running||labels?.['ai.agent-os.desktop-id']!==ref.id||labels?.['ai.agent-os.home-hash']!==hash||labels?.['ai.agent-os.generation']!==String(ref.generation)||labels?.['ai.agent-os.role']!==role)mismatch('Archived desktop physical stop or ownership is unconfirmed');if(role==='gui'&&!container.Mounts.some(mount=>mount.Type==='volume'&&mount.Name===ref.dataVolume))mismatch('Archived desktop data volume changed');}
 return ref;
}
