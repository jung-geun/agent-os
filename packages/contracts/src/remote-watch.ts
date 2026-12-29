import {z} from 'zod';

export const RemoteWatchList=z.object({items:z.array(z.object({
 id:z.string(),host:z.string(),repository:z.string(),provider:z.enum(['github','gitlab']),enabled:z.boolean(),connected:z.boolean(),
 lastCheckedAt:z.string().nullable(),nextCheckAt:z.string().nullable(),error:z.string().nullable(),open:z.number(),
}))});
export type RemoteWatchList=z.infer<typeof RemoteWatchList>;
