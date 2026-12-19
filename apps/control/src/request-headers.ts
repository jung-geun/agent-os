import type {FastifyRequest} from 'fastify';

/** A Fastify request's headers as a Fetch `Headers` (what auth.ownerPrincipal / requireOwnerMutation read); repeated values are appended. */
export function requestHeaders(request:FastifyRequest):Headers{
 const headers=new Headers();
 for(const [key,value]of Object.entries(request.headers)){if(Array.isArray(value))value.forEach(part=>headers.append(key,part));else if(value!==undefined)headers.set(key,value);}
 return headers;
}
