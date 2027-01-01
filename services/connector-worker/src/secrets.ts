import type { ResolvedSecret } from "./types.js";
import {
  isOwnedSecretReference,
  messagingSecretOwner,
  type MessagingSecretBinding,
  type SecretOwner,
} from "../../../packages/core/src/secret-reference.js";

const MAX_SECRET_BYTES=16_384;
const MAX_SECRET_FIELDS=16;
const SECRET_REFERENCE=/^secret:\/\/[A-Za-z0-9][A-Za-z0-9._~:/-]*$/u;
const SECRET_FIELDS=new Set(["apiKey","accessToken","refreshToken","token","hmacKey","value","routeToken","jwt_secret","instance_id"]);

const DEFAULT_CACHE_TTL_MS=15_000;
const MAX_CACHE_TTL_MS=300_000;
const DEFAULT_CACHE_ENTRIES=512;

export type SecretResolveOptions={bypassCache?:boolean;signal?:AbortSignal};
export type SecretCacheOptions={ttlMs?:number;maxEntries?:number;now?:()=>number};
export interface SecretResolver{
  resolve(reference:string,owner:SecretOwner,options?:SecretResolveOptions):Promise<ResolvedSecret>;
  invalidate?(reference:string,owner?:SecretOwner):void;
}
export class SecretResolutionError extends Error{readonly retryable:boolean;constructor(message:string,retryable:boolean){super(message);this.name="SecretResolutionError";this.retryable=retryable}}

/** Create once per locked active binding. The provider's exact request only
 * confirms the reference. It never supplies the owner passed to the worker. */
export function bindMessagingSecretResolver(
  resolver: SecretResolver,
  binding: MessagingSecretBinding & { readonly signal?: AbortSignal },
) {
  const owner = messagingSecretOwner(binding);
  const { signal } = binding;
  return async (reference: string, request: Extract<SecretOwner, { kind: "exact" }>) => {
    if (
      !isPlainObject(request) ||
      Object.keys(request).length !== 2 ||
      !Object.hasOwn(request, "kind") ||
      request.kind !== "exact" ||
      !Object.hasOwn(request, "expectedReference") ||
      request.expectedReference !== reference ||
      !isOwnedSecretReference(reference, owner)
    ) {
      throw new SecretResolutionError("Secret request does not match the active messaging binding", false);
    }
    signal?.throwIfAborted();
    const secret = await resolver.resolve(reference, owner);
    signal?.throwIfAborted();
    return secret;
  };
}

export function isBotActionSecretReference(tenantId:string,kind:string,reference:string|undefined,actionKey:string){
  return Boolean(reference&&actionKey&&isOwnedSecretReference(reference,{kind:"bot-action",tenantId,actionKey,actionKind:kind}));
}
export class SidecarSecretResolver implements SecretResolver{
  private readonly baseUrl:URL;private readonly bearerToken:string;private readonly trustedExactReferences:Set<string>;
  private readonly ttlMs:number;private readonly maxEntries:number;private readonly now:()=>number;
  // Map order is recency order: the first key is always the least recently used.
  private readonly cache=new Map<string,{secret:ResolvedSecret;expiresAt:number}>();
  private readonly inFlight=new Map<string,Promise<ResolvedSecret>>();
  constructor(baseUrl:string,bearerToken:string,production=process.env.NODE_ENV==="production",trustedExactReferences:Iterable<string>=[],cache:SecretCacheOptions={}){
    this.baseUrl=sidecarUrl(baseUrl,production);this.bearerToken=bearerToken;this.trustedExactReferences=new Set(trustedExactReferences);
    this.ttlMs=cache.ttlMs??Number(process.env.SECRET_CACHE_TTL_MS??DEFAULT_CACHE_TTL_MS);this.maxEntries=cache.maxEntries??DEFAULT_CACHE_ENTRIES;this.now=cache.now??(()=>performance.now());
    if(!Number.isFinite(this.ttlMs)||this.ttlMs<0||this.ttlMs>MAX_CACHE_TTL_MS)throw new Error(`SECRET_CACHE_TTL_MS must be between 0 and ${MAX_CACHE_TTL_MS}`);
    if(!Number.isSafeInteger(this.maxEntries)||this.maxEntries<1)throw new Error("Secret cache size is invalid");
  }
  async resolve(reference:string,owner:SecretOwner,options:SecretResolveOptions={}):Promise<ResolvedSecret>{
    // Ownership and trust are checked on every call, before any cached or shared value is reachable.
    validateReference(reference);
    if(!isOwnedSecretReference(reference,owner))throw new SecretResolutionError("Secret reference is outside its owner namespace",false);
    if(owner.kind==="exact"&&!this.trustedExactReferences.has(owner.expectedReference))throw new SecretResolutionError("Secret reference is not in trusted worker configuration",false);
    // A caller's cancellation must never abort another caller's shared read.
    if(options.signal||options.bypassCache||this.ttlMs===0)return this.fetchSecret(reference,owner,options.signal);
    const key=cacheKey(reference,owner);
    const cached=this.readCache(key);if(cached)return {...cached};
    return {...await (this.inFlight.get(key)??this.load(key,reference,owner))};
  }
  /** Evict a secret the provider rejected. Without an owner, every owner's copy of the reference goes. */
  invalidate(reference:string,owner?:SecretOwner){
    if(owner){const key=cacheKey(reference,owner);this.cache.delete(key);this.inFlight.delete(key);return}
    const suffix=`\0${reference}`;
    for(const entries of [this.cache,this.inFlight])for(const key of entries.keys())if(key.endsWith(suffix))entries.delete(key);
  }
  private readCache(key:string){
    const entry=this.cache.get(key);if(!entry)return undefined;
    this.cache.delete(key);if(this.now()>=entry.expiresAt)return undefined;
    this.cache.set(key,entry);return entry.secret;
  }
  private load(key:string,reference:string,owner:SecretOwner){
    // Age counts from the request, not the reply, so a slow sidecar cannot extend a value's life.
    const expiresAt=this.now()+this.ttlMs;
    const flight:Promise<ResolvedSecret>=this.fetchSecret(reference,owner).then(secret=>{
      // An invalidated or superseded request may still answer its waiters but must not fill the cache.
      if(this.inFlight.get(key)===flight)this.store(key,secret,expiresAt);
      return secret;
    }).finally(()=>{if(this.inFlight.get(key)===flight)this.inFlight.delete(key)});
    this.inFlight.set(key,flight);return flight;
  }
  private store(key:string,secret:ResolvedSecret,expiresAt:number){
    const now=this.now();for(const [other,entry] of this.cache)if(now>=entry.expiresAt)this.cache.delete(other);
    if(now>=expiresAt)return;
    this.cache.delete(key);this.cache.set(key,{secret,expiresAt});
    if(this.cache.size>this.maxEntries)this.cache.delete(this.cache.keys().next().value!);
  }
  private async fetchSecret(reference:string,owner:SecretOwner,cancellation?:AbortSignal):Promise<ResolvedSecret>{
    const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),5_000);
    try{
      const signal=cancellation?AbortSignal.any([controller.signal,cancellation]):controller.signal;
      signal.throwIfAborted();
      const response=await fetch(new URL("/v1/resolve",this.baseUrl),{method:"POST",headers:{authorization:`Bearer ${this.bearerToken}`,"content-type":"application/json",accept:"application/json"},body:JSON.stringify({reference}),redirect:"error",signal});
      if(!response.ok){discardBody(response);throw new SecretResolutionError(`Secret resolver returned ${response.status}`,retryableStatus(response.status))}
      if((response.headers.get("content-type")??"").split(";",1)[0]!.trim().toLocaleLowerCase("en")!=="application/json"){discardBody(response);throw invalidSecret()}
      const declared=response.headers.get("content-length");
      if(declared!==null&&(!Number.isSafeInteger(Number(declared))||Number(declared)<0||Number(declared)>MAX_SECRET_BYTES)){discardBody(response);throw invalidSecret()}
      const bytes=await readBounded(response);
      signal.throwIfAborted();
      let value:unknown;
      try{value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)) as unknown}catch{throw invalidSecret()}
      return resolvedSecret(value,owner);
    }catch(error){if(error instanceof SecretResolutionError)throw error;throw new SecretResolutionError("Secret resolver timed out or the network was unavailable",true)}finally{clearTimeout(timeout)}
  }
}

function cacheKey(reference:string,owner:SecretOwner){return `${JSON.stringify(Object.entries(owner).sort(([a],[b])=>a<b?-1:1))}\0${reference}`}
// An unread body holds its keep-alive connection open until garbage collection.
function discardBody(response:Response){void response.body?.cancel().catch(()=>undefined)}

function sidecarUrl(value:string,production:boolean){
  let url:URL;try{url=new URL(value)}catch{throw new Error("Secret sidecar URL is invalid")}
  if((url.protocol!=="http:"&&url.protocol!=="https:")||url.username||url.password||url.search||url.hash||url.pathname!=="/")throw new Error("Secret sidecar URL is invalid");
  if(production&&url.protocol!=="https:")throw new Error("Secret sidecar must use HTTPS in production");
  return url;
}

function validateReference(reference:string){if(Buffer.byteLength(reference,"utf8")>512||!SECRET_REFERENCE.test(reference))throw new SecretResolutionError("Invalid secret reference",false)}
function retryableStatus(status:number){return status===408||status===425||status===429||status>=500}
function invalidSecret(){return new SecretResolutionError("Secret resolver returned an invalid value",false)}

function resolvedSecret(value:unknown,owner:SecretOwner):ResolvedSecret{
  if(!isPlainObject(value)||Object.keys(value).length>MAX_SECRET_FIELDS)throw invalidSecret();
  // Zammad provisioning shares this record; validate its purpose-specific field
  // but never return it to worker consumers.
  const provisioningField=owner.kind==="zammad"?(owner.purpose==="service"?"bootstrap_password":"key"):undefined;
  for(const [key,item] of Object.entries(value))if((!SECRET_FIELDS.has(key)&&key!==provisioningField&&!(owner.kind==="meta-connection"&&key==="registrationPin"))||typeof item!=="string"||!item||Buffer.byteLength(item,"utf8")>4_096||hasControl(item))throw invalidSecret();
  const result:ResolvedSecret={};
  for(const key of ["apiKey","accessToken","token","hmacKey","routeToken","value"] as const){const item=value[key];if(typeof item==="string")result[key]=item}
  if(owner.kind==="meta-connection"&&value.registrationPin!==undefined){if(typeof value.registrationPin!=="string"||!/^\d{6}$/u.test(value.registrationPin))throw invalidSecret();result.registrationPin=value.registrationPin}
  if(!Object.keys(result).length)throw invalidSecret();
  return result;
}

function isPlainObject(value:unknown):value is Record<string,unknown>{if(!value||typeof value!=="object"||Array.isArray(value))return false;const prototype=Object.getPrototypeOf(value);return prototype===Object.prototype||prototype===null}
function hasControl(value:string){return Array.from(value).some(character=>{const code=character.codePointAt(0)??0;return code<32||code===127})}

async function readBounded(response:Response){
  if(!response.body)throw invalidSecret();
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
  try{for(;;){const{done,value}=await reader.read();if(done)break;if(!value?.byteLength)continue;total+=value.byteLength;if(total>MAX_SECRET_BYTES){await reader.cancel().catch(()=>undefined);throw invalidSecret()}chunks.push(value)}}finally{reader.releaseLock()}
  if(!total)throw invalidSecret();
  const bytes=new Uint8Array(total);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength}return bytes;
}
