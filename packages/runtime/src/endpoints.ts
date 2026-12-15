import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { z } from 'zod';
import { assertPublicEndpointAddresses } from '@agent-os/contracts/public-network';
import { ModelBinaryPaths } from './policy.ts';
export const OwnerEndpointBinding=z.object({id:z.uuid(),kind:z.literal('openai-compatible'),endpoint:z.url().refine(value=>{
 const url=new URL(value);return url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&!isIP(url.hostname)&&/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)&&!/(?:^|\.)(localhost|local|internal|test|invalid)$/.test(url.hostname)&&!/%2f|%5c|\.\./i.test(url.pathname);
},'A public HTTPS endpoint is required'),credentialRef:z.string(),binaries:ModelBinaryPaths}).strict().refine(value=>value.credentialRef===`endpoint-${value.id}-api-key`,'Endpoint must use its own private credential reference');
export type OwnerEndpointBinding=z.infer<typeof OwnerEndpointBinding>;
export const ProviderName=z.string().regex(/^agent-os-(?:anthropic|openai|endpoint-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
export async function qualifyEndpoint(binding:OwnerEndpointBinding):Promise<string[]>{
 const url=new URL(OwnerEndpointBinding.parse(binding).endpoint);
 const addresses=[...new Set((await lookup(url.hostname,{all:true,verbatim:true})).map(result=>result.address))].sort();
 assertPublicEndpointAddresses(addresses);
 return addresses;
}
