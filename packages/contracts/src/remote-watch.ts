import {z} from 'zod';

export const RemoteWatchList=z.object({items:z.array(z.object({
 id:z.string(),host:z.string(),repository:z.string(),provider:z.enum(['github','gitlab']),enabled:z.boolean(),connected:z.boolean(),
 lastCheckedAt:z.string().nullable(),nextCheckAt:z.string().nullable(),error:z.string().nullable(),open:z.number(),
}))});
export type RemoteWatchList=z.infer<typeof RemoteWatchList>;

/** Labels people and agents put on a PR or issue: it waits for the owner's decision, or for something else first. */
export const reviewLabels={decide:'needs-decision',wait:'waiting'} as const;
/** An open PR or issue the owner may have to look at: `needed` can be decided now, `waiting` cannot yet and says why. */
export const ReviewItem=z.object({
 kind:z.enum(['pr','issue']),repository:z.string(),number:z.number().int().positive(),title:z.string().max(200),base:z.string().max(200).nullable(),
 url:z.url(),state:z.enum(['needed','waiting']),reasons:z.array(z.string().max(100)).max(8),updatedAt:z.string().nullable(),
});
export type ReviewItem=z.infer<typeof ReviewItem>;
export const ReviewList=z.object({items:z.array(ReviewItem).max(300),/** Repositories not read now: what is shown of them may be old or missing. */failed:z.array(z.string())});
export type ReviewList=z.infer<typeof ReviewList>;
