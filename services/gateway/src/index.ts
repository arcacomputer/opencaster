/** Fixed-origin, bounded gateway. Custody secrets stay in the user's wallet;
 * this worker accepts public queries or signed wire bytes.
 */
import { handleMediaRequest, type MediaEnv } from './media';
import { APP_ORIGIN } from '@opencaster/client-core/appOrigins';
import { readLimited, ReadAbortedError, SizeLimitError } from '@opencaster/client-core/boundedRead';
import { normalizeHypersnapEnsName } from '@opencaster/client-core/ensName';
import { API_LIMITS, CAST_HASH, CHANNEL_ID, PAGE_CURSOR, WALLET_ADDRESS, validDecimalCursor, validPageToken, validSearchQuery } from '@opencaster/client-core/apiRules';
import { handleAnalyticsEvents, recordRequestMetric, type AnalyticsEnv } from './analytics';
import { fetchUpstream, InvalidUpstreamResponseError, parseUpstreamObject, resolveProxyUpstream, resolveReadFallback, validTimelineCursor, type UpstreamConfig } from './upstream';
import { withShareUrl } from './sharing';
import { handleShareImage } from './shareImages';
import { blocksCast, blocksFid, filterModeratedContent, ModerationFilterError, normalizeFid, resolveModeration, type ModerationPolicy } from './moderation';
export { MediaUploadQuota } from './media';
export interface Env extends MediaEnv, AnalyticsEnv {
  ASSETS: { fetch(request: Request): Promise<Response> };
  HYPERSNAP_AGGREGATE_CACHE?: string;
  CLIENT_RATE_LIMIT?: string;
  CLIENT_RATE_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

const CANONICAL_ORIGIN = APP_ORIGIN;
const LEGACY_HOST = 'quorum.arca.computer';
const STATIC_ASSET_PATHS = new Set([
  '/index.html', '/favicon.ico', '/robots.txt', '/sitemap.xml',
  '/manifest.json', '/manifest.webmanifest', '/opencaster-symbol.svg',
  '/opencaster-social-v1.png', '/opencaster-social-v1.svg',
  '/opencaster-social-v2.png', '/opencaster-social-v2.svg',
  '/quorum-symbol.svg', '/unknown-dark.png', '/unknown-light.png',
  '/InterVariable.ttf', '/Sen-VariableFont_wght.ttf', '/THIRD_PARTY_DEPENDENCY_LICENSES.txt',
]);
const MAX_MESSAGE_BYTES = 65_536;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;
const PRIMARY_READ_TIMEOUT_MS = 4_000;
const AGGREGATE_LOOKUP_MS = 200;
const SUBMISSION_UNKNOWN = 'Submission status is unknown. Check your profile or signer state before trying again.';

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; font-src 'self'; connect-src 'self' wss://relay.walletconnect.org wss://relay.walletconnect.com https://verify.walletconnect.org https://verify.walletconnect.com; frame-src https://verify.walletconnect.org https://verify.walletconnect.com https://platform.twitter.com https://www.youtube-nocookie.com https://player.vimeo.com https://open.spotify.com; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), publickey-credentials-create=(self), publickey-credentials-get=(self)',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function secure(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  // Browser data responses and wallet HTML are never cached. The explicit
  // aggregate edge cache below stores a separate, sanitized copy only.
  if (headers.get('Content-Type')?.includes('text/html')) headers.set('Cache-Control', 'no-store');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(value: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  return secure(new Response(JSON.stringify(value), { status, headers }));
}

function validatedJson(bytes: Uint8Array<ArrayBuffer>): Response {
  return secure(new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } }));
}

function failure(status: number, code: string, message: string): Response {
  return json({ code, message }, status);
}

type Rule = (value: string) => boolean;
type QueryRules = Record<string, Rule>;
const integer = (max: number, min = 1): Rule => value => /^\d{1,16}$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= min && Number(value) <= max;
const fid = integer(Number.MAX_SAFE_INTEGER);
const fidList = (max: number): Rule => value => { const fids = value.split(','); return fids.length <= max && new Set(fids).size === fids.length && fids.every(fid); };
const address: Rule = value => WALLET_ADDRESS.test(value);
const hash: Rule = value => CAST_HASH.test(value);
const username: Rule = value => /^[a-zA-Z0-9_.-]{1,128}$/.test(value);
const ensName: Rule = value => { try { return normalizeHypersnapEnsName(value).name === value; } catch { return false; } };
const channel: Rule = value => CHANNEL_ID.test(value);
const searchQuery: Rule = validSearchQuery;
const cursor: Rule = value => PAGE_CURSOR.test(value);
const pageLimit = integer(API_LIMITS.page);
const pagination: QueryRules = { limit: pageLimit, cursor };
const followPagination: QueryRules = { limit: pageLimit, cursor: validDecimalCursor };
const reactionType: Rule = value => value === 'Like' || value === 'Recast';
const reactionPageToken: Rule = validPageToken;
const castHistoryPageToken: Rule = value => { try { return reactionPageToken(value) && btoa(atob(value)) === value; } catch { return false; } };

interface Endpoint { required?: string[]; query: QueryRules; validate?: (params: URLSearchParams) => boolean }
const READ_ENDPOINTS: Record<string, Endpoint> = {
  '/v1/info': { query: {} },
  '/v1/fidByName': { required: ['name', 'type'], query: { name: ensName, type: value => value === 'ens' || value === 'basename' }, validate: params => normalizeHypersnapEnsName(params.get('name')!).type === params.get('type') },
  '/v1/castsByFid': { required: ['fid', 'pageSize', 'reverse'], query: { fid: integer(0xffffffff), pageSize: value => value === '250', reverse: value => value === 'true', pageToken: castHistoryPageToken } },
  '/v1/signersByFid': { required: ['fid'], query: { fid, pageSize: integer(1000), pageToken: cursor, 'requesterFids[0]': fid } },
  '/v1/onChainIdRegistryEventByAddress': { required: ['address'], query: { address } },
  '/v1/linkById': { required: ['fid', 'link_type', 'target_fid'], query: { fid, link_type: value => value === 'follow', target_fid: fid } },
  '/v1/reactionById': { required: ['fid', 'reaction_type', 'target_fid', 'target_hash'], query: { fid, reaction_type: reactionType, target_fid: fid, target_hash: hash } },
  '/v1/reactionsByFid': { required: ['fid', 'reaction_type', 'pageSize', 'reverse'], query: { fid, reaction_type: reactionType, pageSize: pageLimit, pageToken: reactionPageToken, reverse: value => value === 'true' || value === 'false' } },
  '/v1/reactionsByCast': { required: ['target_fid', 'target_hash', 'reaction_type', 'pageSize', 'reverse'], query: { target_fid: fid, target_hash: hash, reaction_type: reactionType, pageSize: integer(API_LIMITS.castReactions), pageToken: reactionPageToken, reverse: value => value === 'true' } },
  '/v2/farcaster/user': { required: ['fid'], query: { fid } },
  '/v2/farcaster/user/bulk': { required: ['fids'], query: { fids: fidList(API_LIMITS.bulkUsers) } },
  '/v2/farcaster/user/by-username': { required: ['username'], query: { username } },
  '/v2/farcaster/user/search': { required: ['q'], query: { q: searchQuery, limit: pageLimit } },
  '/v2/farcaster/user/custody-address': { required: ['custody_address'], query: { custody_address: address } },
  '/v2/farcaster/user/followers': { required: ['fid'], query: { ...followPagination, fid } },
  '/v2/farcaster/user/following': { required: ['fid'], query: { ...followPagination, fid } },
  '/v2/farcaster/feed/trending': { query: { ...pagination, time_window: value => ['1h', '6h', '12h', '24h', '7d'].includes(value) } },
  '/v2/farcaster/feed/following': { required: ['fid'], query: { ...pagination, fid } },
  '/v2/farcaster/feed/user/casts': { required: ['fid'], query: { ...pagination, fid: integer(0xffffffff) }, validate: params => !params.has('cursor') || validTimelineCursor(params.get('cursor')!, params.get('fid')!) },
  '/v2/farcaster/feed/channels': { required: ['channel_ids'], query: { ...pagination, channel_ids: channel } },
  '/v2/farcaster/cast': { required: ['identifier'], query: { identifier: hash, type: value => value === 'hash', fid } },
  '/v2/farcaster/cast/search': { required: ['q'], query: { q: searchQuery, limit: pageLimit } },
  '/v2/farcaster/cast/conversation': { required: ['identifier', 'type'], query: { identifier: hash, type: value => value === 'hash', reply_depth: integer(3, 0) } },
  '/v2/farcaster/notifications': { required: ['fid'], query: { ...pagination, fid } },
  '/v2/farcaster/channel': { required: ['id', 'type'], query: { id: channel, type: value => value === 'id' } },
  '/v2/farcaster/channel/all': { query: pagination },
  '/v2/farcaster/channel/trending': { query: { limit: pageLimit } },
  '/v2/farcaster/channel/search': { required: ['q'], query: { q: searchQuery, limit: pageLimit } },
  '/v2/farcaster/following/suggested': { required: ['fid', 'limit'], query: { fid, limit: integer(API_LIMITS.suggestedUsers) } },
  '/v2/farcaster/channel/members': { required: ['channel_id', 'limit'], query: { channel_id: channel, limit: integer(API_LIMITS.channelMembers), cursor: followPagination.cursor } },
  '/v2/farcaster/cast/quotes': { required: ['identifier', 'type', 'limit'], query: { identifier: hash, type: value => value === 'hash', limit: integer(API_LIMITS.castQuotes) } },
};

// Global reads whose responses never depend on the viewer. They are shared at
// the edge for a short TTL; every other read and the write path stay uncached.
const EDGE_CACHE_TTL_SECONDS: Record<string, number> = {
  '/v1/info': 15,
  '/v2/farcaster/feed/trending': 30,
  '/v2/farcaster/channel/trending': 60,
  '/v2/farcaster/channel/all': 60,
  '/v2/farcaster/channel': 60,
};

function validQuery(params: URLSearchParams, endpoint: Endpoint): boolean {
  const seen = new Set<string>();
  for (const [name, value] of params) {
    const rule = endpoint.query[name];
    if (seen.has(name) || !rule || !rule(value)) return false;
    seen.add(name);
  }
  return (endpoint.required ?? []).every(name => seen.has(name)) && (!endpoint.validate || endpoint.validate(params));
}

const MODERATION_EXEMPT_PATHS = new Set([
  '/v1/info', '/v1/signersByFid', '/v1/onChainIdRegistryEventByAddress', '/v1/fidByName',
]);
const SINGLE_USER_PATHS = new Set(['/v2/farcaster/user', '/v2/farcaster/user/by-username', '/v2/farcaster/user/custody-address']);
const contentUnavailable = () => failure(403, 'content_unavailable', 'This content is unavailable on Opencaster.');

function queryBlocked(path: string, params: URLSearchParams, policy: ModerationPolicy): boolean {
  if (MODERATION_EXEMPT_PATHS.has(path) || SINGLE_USER_PATHS.has(path)) return false;
  return ['fid', 'target_fid'].some(key => params.has(key) && blocksFid(policy, params.get(key)))
    || ['identifier', 'target_hash'].some(key => params.has(key) && blocksCast(policy, params.get(key)));
}

function moderatedRead(bytes: Uint8Array<ArrayBuffer>, value: Record<string, unknown>, path: string, policy: ModerationPolicy): Response {
  if (MODERATION_EXEMPT_PATHS.has(path)) return validatedJson(bytes);
  if (SINGLE_USER_PATHS.has(path) && value.user && typeof value.user === 'object' && !Array.isArray(value.user)) {
    const user = value.user as Record<string, unknown>;
    if (blocksFid(policy, user.fid)) {
      const fid = normalizeFid(user.fid);
      const custody = typeof user.custody_address === 'string' && /^0x[a-f0-9]{40}$/i.test(user.custody_address) ? user.custody_address : undefined;
      if (!fid || !custody) return contentUnavailable();
      return json({ user: {
        fid, custody_address: custody, username: '', display_name: 'Unavailable on Opencaster',
        profile: { bio: { text: '' } }, follower_count: 0, following_count: 0,
      } });
    }
  }
  let filtered: ReturnType<typeof filterModeratedContent>;
  try { filtered = filterModeratedContent(value, policy); }
  catch (error) {
    if (error instanceof ModerationFilterError) throw new InvalidUpstreamResponseError();
    throw error;
  }
  if (filtered.rootRemoved || (path === '/v1/castsByFid' && filtered.removedNativeMessages > 0)) return contentUnavailable();
  return json(filtered.value);
}

class RetryableReadError extends Error {}

/** Abort fetch AND body work even if a transport ignores its signal. The race
 * owns late rejections; stream cancellation itself must never hold the caller. */
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  let abort!: () => void;
  const deadline = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new Error('Node deadline exceeded'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
  try { return await Promise.race([deadline, Promise.resolve().then(() => {
    if (signal.aborted) throw new Error('Node deadline exceeded');
    return work();
  })]); }
  finally { signal.removeEventListener('abort', abort); }
}

function discardResponse(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

/** Cache streams do not share fetch's abort signal; the shared reader cancels
 * them on abort without waiting for an optional cache backend. */
async function readUpstreamBody(body: ReadableStream<Uint8Array> | null, limit: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  try { return await readLimited(body, limit, { signal, onMissing: 'empty' }); }
  catch (error) { throw error instanceof ReadAbortedError ? new InvalidUpstreamResponseError() : error; }
}

export interface WorkerExecutionContext { waitUntil(promise: Promise<unknown>): void }
interface AggregateCache {
  match(key: Request): Promise<Response | undefined>;
  put(key: Request, response: Response): Promise<void>;
}

/** A finite allowlist, not a general proxy cache. Validation must run first.
 * Cache identity contains only the upstream origin and public query fields;
 * browser headers and the origin credential never enter it. */
function aggregateCache(request: Request, url: URL, path: string, config: UpstreamConfig, ctx?: WorkerExecutionContext): { cache: AggregateCache; key: Request } | undefined {
  if (request.method !== 'GET' || url.searchParams.has('cursor')
    || request.headers.has('Authorization') || request.headers.has('Cookie')
    || !EDGE_CACHE_TTL_SECONDS[path]
    || !ctx || typeof ctx.waitUntil !== 'function') return;
  try {
    const cache = typeof caches === 'undefined' ? undefined : (caches as CacheStorage & { default?: AggregateCache }).default;
    if (!cache || typeof cache.match !== 'function' || typeof cache.put !== 'function') return;
    const key = new URL('/__opencaster_aggregate/v2', url.origin);
    key.searchParams.set('upstream', config.origin);
    key.searchParams.set('path', path);
    // Normalize finite numeric parameters so padded limits cannot grow cache
    // cardinality. Omitted defaults stay distinct from explicitly set limits.
    if (url.searchParams.has('limit')) key.searchParams.set('limit', String(Number(url.searchParams.get('limit'))));
    if (url.searchParams.has('time_window')) key.searchParams.set('time_window', url.searchParams.get('time_window')!);
    if (url.searchParams.has('id')) key.searchParams.set('id', url.searchParams.get('id')!);
    if (url.searchParams.has('type')) key.searchParams.set('type', url.searchParams.get('type')!);
    return { cache, key: new Request(key.href, { method: 'GET' }) };
  } catch { return; }
}

function publicAggregate(value: Record<string, unknown>, path: string): boolean {
  if ('error' in value || 'errors' in value || 'code' in value) return false;
  if (path === '/v1/info') return true;
  if (path === '/v2/farcaster/channel') return !!value.channel && typeof value.channel === 'object' && !Array.isArray(value.channel);
  return Array.isArray(value[path === '/v2/farcaster/feed/trending' ? 'casts' : 'channels']);
}

/** One budget covers lookup AND validation. A late lookup still owns a stream
 * and must discard it, even after the caller has fallen back to the node. */
async function cachedAggregate(aggregate: { cache: AggregateCache; key: Request }, path: string, config: UpstreamConfig, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (signal.aborted) return;
  const controller = new AbortController();
  const discard = (response?: Response) => { void response?.body?.cancel().catch(() => undefined); };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  const deadline = new Promise<undefined>(resolve => {
    abort = () => { controller.abort(); resolve(undefined); };
    signal.addEventListener('abort', abort, { once: true });
    timeout = setTimeout(abort, AGGREGATE_LOOKUP_MS);
  });
  const lookup = Promise.resolve().then(async () => {
    const cached = await aggregate.cache.match(aggregate.key);
    if (controller.signal.aborted || !cached || cached.status !== 200
      || !cached.headers.get('Content-Type')?.toLowerCase().includes('application/json')
      || cached.headers.has('Set-Cookie') || cached.headers.has('Vary')
      || /\b(?:private|no-store|no-cache)\b/i.test(cached.headers.get('Cache-Control') ?? '')) {
      discard(cached); return;
    }
    const bytes = await readUpstreamBody(cached.body, MAX_RESPONSE_BYTES, controller.signal);
    const value = parseUpstreamObject(bytes, config);
    if (!controller.signal.aborted && publicAggregate(value, path)) return bytes;
  }).catch(() => undefined); // Includes rejections arriving after the deadline.
  try { return await Promise.race([lookup, deadline]); }
  finally { clearTimeout(timeout); signal.removeEventListener('abort', abort); }
}

interface UpstreamErrorRule {
  status: number;
  route(path: string, isWrite: boolean): boolean;
  body(value: object): boolean;
  response: [status: number, code: string, message: string];
}

const nodeMessage = (...messages: string[]) => (value: object) =>
  'message' in value && typeof value.message === 'string' && messages.includes(value.message);
/** Hypersnap's v1 HTTP adapter reports every gRPC error as HTTP 400. */
const v1Error = (error: string, detail: RegExp) => (value: object) =>
  'error' in value && value.error === error
  && 'error_detail' in value && typeof value.error_detail === 'string' && detail.test(value.error_detail);
const exactPath = (expected: string) => (path: string) => path === expected;

/** Optional node indexes return 503 with these exact source-defined messages.
 * Preserve that capability boundary without forwarding raw errors or making a
 * disabled index look like an empty successful feed. */
const OPTIONAL_INDEXES: { route(path: string): boolean; messages: string[]; text: string }[] = [
  { route: exactPath('/v2/farcaster/cast/search'), messages: ['Search indexing not available', 'Search feature disabled'], text: 'Cast search is not enabled on this Hypersnap node.' },
  { route: path => path.startsWith('/v2/farcaster/channel'), messages: ['Channels indexing not enabled'], text: 'The channel index is not enabled on this Hypersnap node.' },
  { route: exactPath('/v2/farcaster/feed/channels'), messages: ['Channel feed service not available'], text: 'Channel feeds are not enabled on this Hypersnap node.' },
  { route: exactPath('/v2/farcaster/following/suggested'), messages: ['Social graph indexing not enabled'], text: 'Suggested profiles are unavailable on this Hypersnap node.' },
  { route: exactPath('/v2/farcaster/notifications'), messages: ['Hub query service not available'], text: 'Recent activity is unavailable on this Hypersnap node.' },
];

/** Recognized upstream error shapes, checked in order. Only these exact shapes
 * are translated; raw upstream text is never forwarded, and anything else falls
 * through to the generic status mapping. */
const UPSTREAM_ERROR_RULES: UpstreamErrorRule[] = [
  { status: 404, route: exactPath('/v2/farcaster/cast'), body: nodeMessage('Cast not found'), response: [404, 'cast_not_found', 'This cast was not found on Hypersnap.'] },
  { status: 404, route: exactPath('/v2/farcaster/channel'), body: nodeMessage('Channel not found'), response: [404, 'channel_not_found', 'This channel was not found on Hypersnap.'] },
  ...OPTIONAL_INDEXES.map(({ route, messages, text }): UpstreamErrorRule => (
    { status: 503, route, body: nodeMessage(...messages), response: [503, 'feature_unavailable', text] })),
  // The v1 adapter wraps bad_request.rate_limited in HTTP 400. Recognize only
  // the verified submit error shape.
  { status: 400, route: (_path, isWrite) => isWrite,
    body: v1Error('Failed to submit message', /^status: InvalidArgument, message: "bad_request\.rate_limited\/rate limit exceeded for FID \d+",/),
    response: [429, 'rate_limited', 'Hypersnap is limiting new approvals or messages. Wait at least one minute before trying again.'] },
  // A missing indexed ENS/Basename proof has this exact native v1 shape.
  // Storage, validation and transport failures do not mean an unlinked name.
  { status: 400, route: exactPath('/v1/fidByName'),
    body: v1Error('Failed to get fid by name', /^status: NotFound, message: "username proof not found", details: \[\](?:, metadata: MetadataMap \{ headers: \{\} \})?$/),
    response: [404, 'ens_name_not_found', 'This ENS name is not linked to an account on this Hypersnap node. Try your username or FID.'] },
  // Only this exact NotFound result means an absent follow; network,
  // validation, and storage failures must never appear as "not following".
  { status: 400, route: exactPath('/v1/linkById'), body: v1Error('Failed to get link', /^status: NotFound,/),
    response: [404, 'follow_not_found', 'This follow relationship does not exist.'] },
  // Do not turn storage failures, bad input, or unrelated NotFound errors into
  // a false "not liked" state.
  { status: 400, route: exactPath('/v1/reactionById'),
    body: v1Error('Failed to get reaction', /^status: NotFound, message: "cast not found", details: \[\](?:, metadata: MetadataMap \{ headers: \{\} \})?$/),
    response: [404, 'reaction_not_found', 'This reaction does not exist.'] },
];

function upstreamErrorRules(path: string, status: number, isWrite: boolean): UpstreamErrorRule[] {
  return UPSTREAM_ERROR_RULES.filter(rule => rule.status === status && rule.route(path, isWrite));
}

function translateUpstreamError(rules: UpstreamErrorRule[], value: unknown): Response | undefined {
  if (!value || typeof value !== 'object') return;
  const rule = rules.find(candidate => candidate.body(value));
  return rule && failure(...rule.response);
}

async function proxy(request: Request, url: URL, env: Env, ctx?: WorkerExecutionContext): Promise<Response> {
  // The path never controls the destination host. Encoded path separators,
  // alternate authorities, duplicate query keys and unknown fields are rejected.
  if (url.pathname.includes('%') || url.pathname.includes('\\')) return failure(400, 'invalid_path', 'Invalid API path.');
  const path = url.pathname.slice('/api'.length);
  const isWrite = path === '/v1/submitMessage';
  const endpoint = READ_ENDPOINTS[path];
  if (!endpoint && !isWrite) return failure(404, 'not_found', 'This API route is unavailable.');
  if (request.method !== (isWrite ? 'POST' : 'GET')) return failure(405, 'method_not_allowed', 'This method is unavailable.');
  const origin = request.headers.get('Origin');
  if ((origin && origin !== url.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site') return failure(403, 'origin_denied', 'Cross-site API requests are unavailable.');
  if (isWrite ? url.search !== '' : !validQuery(url.searchParams, endpoint)) return failure(400, 'invalid_query', 'Invalid API query.');

  let moderation: ModerationPolicy | undefined;
  if (!isWrite) {
    const configured = resolveModeration(env);
    if (configured.status === 'invalid' && !MODERATION_EXEMPT_PATHS.has(path)) return failure(503, 'moderation_unavailable', 'The gateway is temporarily unavailable.');
    if (configured.status === 'enabled') {
      moderation = configured.policy;
      if (queryBlocked(path, url.searchParams, moderation)) return contentUnavailable();
    }
  }

  let config: UpstreamConfig;
  try { config = resolveProxyUpstream(env, path, request.method); }
  catch { return failure(503, 'upstream_configuration_unavailable', 'The Hypersnap gateway is temporarily unavailable.'); }

  let body: Uint8Array | undefined;
  if (isWrite) {
    if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') return failure(415, 'invalid_content_type', 'Submit a signed binary Farcaster message.');
    const declaredLength = request.headers.get('Content-Length');
    if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_MESSAGE_BYTES)) return failure(413, 'message_too_large', 'Signed message exceeds 64 KiB.');
    try {
      body = await readUpstreamBody(request.body, MAX_MESSAGE_BYTES);
    } catch {
      return failure(413, 'message_too_large', 'Signed message exceeds 64 KiB.');
    }
    if (!body.byteLength) return failure(400, 'empty_message', 'A signed message is required.');
  }

  // The optional cache budget is inside, not in addition to, the existing
  // 20-second node deadline. A stalled cache cannot extend that deadline.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const backup = !isWrite ? resolveReadFallback(env, config) : undefined;
  let selected: 'primary' | 'backup' = 'primary';
  const attributed = (response: Response) => {
    const headers = new Headers(response.headers);
    headers.set('X-Opencaster-Upstream', selected);
    return new Response(response.body, { status: response.status, headers });
  };
  const attempt = async (target: UpstreamConfig, retry: boolean): Promise<Response> => {
    const aggregate = aggregateCache(request, url, path, target, ctx);
    if (aggregate) {
      // Check the primary namespace first. The backup namespace is reached only
      // after a real primary failure, never as a substitute for a healthy node.
      const bytes = await bounded(controller.signal, () => cachedAggregate(aggregate, path, config, controller.signal));
      if (bytes) {
        if (!moderation) return validatedJson(bytes);
        return moderatedRead(bytes, parseUpstreamObject(bytes, config), path, moderation);
      }
    }
    const attemptController = new AbortController();
    const abort = () => attemptController.abort();
    controller.signal.addEventListener('abort', abort, { once: true });
    if (controller.signal.aborted) abort();
    const primaryTimeout = retry ? setTimeout(abort, PRIMARY_READ_TIMEOUT_MS) : undefined;
    let retryAllowed = retry;
    try {
      return await bounded(attemptController.signal, async () => {
        const headers = new Headers({ Accept: 'application/json' });
        if (isWrite) headers.set('Content-Type', 'application/octet-stream');
        let upstream: Response;
        try {
          upstream = await fetchUpstream(target, `${path}${url.search}`, {
            method: request.method, headers,
            body: body ? new Uint8Array(body).buffer : undefined,
            signal: attemptController.signal,
          });
        } catch { throw new RetryableReadError(); }
        if (attemptController.signal.aborted) { discardResponse(upstream); throw new RetryableReadError(); }
        // Once a nonretryable status is known, neither its body transport nor its
        // timeout can turn an auth denial, missing record or redirect into failover.
        retryAllowed = retry && (upstream.ok || (upstream.status >= 500 && upstream.status <= 599));
        if (retry && upstream.status >= 500 && upstream.status <= 599) {
          discardResponse(upstream); throw new RetryableReadError();
        }
        const readResponse = async (limit: number) => {
          try { return await readUpstreamBody(upstream.body, limit, attemptController.signal); }
          catch (error) {
            if (error instanceof SizeLimitError || error instanceof InvalidUpstreamResponseError) throw error;
            throw new RetryableReadError();
          }
        };
        if (!upstream.ok) {
          const rules = upstreamErrorRules(path, upstream.status, isWrite);
          if (rules.length && upstream.headers.get('Content-Type')?.includes('application/json')) {
            const value: unknown = JSON.parse(new TextDecoder().decode(await readResponse(4096)));
            const translated = translateUpstreamError(rules, value);
            if (translated) return translated;
          }
          discardResponse(upstream);
          const status = [400, 401, 403, 404, 409, 422, 429].includes(upstream.status) ? upstream.status : 502;
          const messages: Record<number, string> = {
            400: isWrite ? 'The node rejected this signed message. Check your signer and try again.' : 'The node rejected this request.',
            401: 'The node could not authenticate this signed message.',
            403: 'The node did not authorize this request.',
            404: 'This profile or cast was not found on the node.',
            409: 'The node reported a conflict. Refresh and try again.',
            422: 'The node could not validate this signed message.',
            429: 'The node is busy. Wait a moment before trying again.',
            502: isWrite ? SUBMISSION_UNKNOWN : 'The Hypersnap node is temporarily unavailable. Try again.',
          };
          return failure(status, status === 429 ? 'rate_limited' : isWrite && status >= 500 ? 'submission_unknown' : 'upstream_error', messages[status]);
        }
        if (!upstream.headers.get('Content-Type')?.toLowerCase().includes('application/json')) {
          discardResponse(upstream);
          return failure(502, isWrite ? 'submission_unknown' : 'invalid_response', isWrite ? SUBMISSION_UNKNOWN : 'The node returned an invalid response.');
        }
        const bytes = await readResponse(MAX_RESPONSE_BYTES);
        const value = parseUpstreamObject(bytes, config);
        const response = moderation ? moderatedRead(bytes, value, path, moderation) : validatedJson(bytes);
        // Only the authenticated gate can attest that its no-store header guards
        // transport authentication, not personalized data. Browser hints never count.
        const trustedAggregate = !!target.token && env.HYPERSNAP_AGGREGATE_CACHE === 'trusted-origin-v1'
          && upstream.headers.get('X-Opencaster-Aggregate-Cache') === 'public-aggregate-v1';
        if (aggregate && upstream.status === 200 && publicAggregate(value, path)
          && !upstream.headers.has('Set-Cookie') && !upstream.headers.has('Vary')
          && !/\b(?:private|no-cache)\b/i.test(upstream.headers.get('Cache-Control') ?? '')
          && (trustedAggregate || !/\bno-store\b/i.test(upstream.headers.get('Cache-Control') ?? ''))) {
          // Only validated JSON bytes are stored, never upstream headers. Keep
          // browsers no-store; only the Cache API copy has a route-specific TTL.
          const headers = new Headers(response.headers);
          headers.set('Cache-Control', `public, max-age=${EDGE_CACHE_TTL_SECONDS[path]}`);
          const stored = new Response(bytes, { status: 200, headers });
          try { ctx!.waitUntil(Promise.resolve().then(() => aggregate.cache.put(aggregate.key, stored)).catch(() => undefined)); }
          catch { /* Missing/disabled execution context cannot fail an API read. */ }
        }
        return response;
      });
    }
    catch (error) {
      if (retryAllowed && !controller.signal.aborted
        && (attemptController.signal.aborted || error instanceof RetryableReadError)) throw new RetryableReadError();
      if (error instanceof RetryableReadError) throw new Error('Node transport unavailable', { cause: error });
      throw error;
    } finally {
      clearTimeout(primaryTimeout);
      controller.signal.removeEventListener('abort', abort);
    }
  };
  try {
    return attributed(await bounded(controller.signal, async () => {
      try { return await attempt(config, !!backup); }
      catch (error) {
        if (!backup || !(error instanceof RetryableReadError) || controller.signal.aborted) throw error;
        selected = 'backup';
        return attempt(backup, false);
      }
    }));
  } catch (error) {
    if (isWrite) return attributed(failure(controller.signal.aborted ? 504 : 502, 'submission_unknown', SUBMISSION_UNKNOWN));
    if (controller.signal.aborted) return attributed(failure(504, 'timeout', 'The Hypersnap node took too long to respond. Try again.'));
    if (error instanceof InvalidUpstreamResponseError) return attributed(failure(502, 'invalid_response', 'The node returned an invalid response.'));
    if (error instanceof SizeLimitError) return attributed(failure(502, 'response_too_large', 'The node returned too much data. Try a smaller page.'));
    return attributed(failure(502, 'upstream_unavailable', 'The Hypersnap node is temporarily unavailable. Try again.'));
  } finally {
    clearTimeout(timeout);
  }
}

async function routeRequest(request: Request, env: Env, ctx?: WorkerExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.host === LEGACY_HOST) {
    const destination = new URL(CANONICAL_ORIGIN);
    destination.pathname = url.pathname; destination.search = url.search;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      // Redirecting a signed write changes its origin and can taint the browser
      // Origin header. Leave its body untouched and require a fresh connection.
      return json({ code: 'site_moved', message: `Opencaster has moved to ${CANONICAL_ORIGIN}. Reopen that site and reconnect before submitting.` }, 409, { Location: destination.href, Link: `<${CANONICAL_ORIGIN}>; rel="canonical"` });
    }
    const headers = new Headers({ Location: destination.href, 'Cache-Control': 'no-store' });
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    // Public images embedded in existing casts can cross the legacy host on
    // their way to the same content-addressed object on the canonical domain.
    if (url.pathname.startsWith('/media/')) headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return new Response(null, { status: 308, headers });
  }
  // Only the canonical HTTPS origin serves the client and its gateway. Keep
  // this check before assets, storage, previews, analytics and upstream work,
  // even if a future deployment accidentally attaches another hostname.
  if (url.origin !== CANONICAL_ORIGIN) return failure(421, 'unavailable_host', 'Open https://opencaster.org to use Opencaster.');
  if (env.CLIENT_RATE_LIMIT === 'enabled' && ['/api/', '/_share/', '/_analytics/'].some(prefix => url.pathname.startsWith(prefix))) {
    // Cloudflare supplies this IP. Use it only as a transient counter key,
    // never in application logs or analytics. Counters are local to each PoP.
    const ip = request.headers.get('CF-Connecting-IP');
    try {
      if (!env.CLIENT_RATE_LIMITER) throw new Error('Missing client rate limiter');
      const allowed = await env.CLIENT_RATE_LIMITER.limit({ key: ip && ip.length <= 128 ? ip : 'unknown' });
      if (!allowed.success) return json({ code: 'rate_limited', message: 'Too many requests. Wait 10 seconds before trying again.' }, 429, { 'Retry-After': '10' });
    } catch {
      // An enabled production limit must not silently disappear on failure.
      return json({ code: 'rate_limit_unavailable', message: 'Request protection is temporarily unavailable. Try again shortly.' }, 503, { 'Retry-After': '10' });
    }
  }
  if (url.pathname === '/_analytics/events') return secure(await handleAnalyticsEvents(request, env));
  if (url.pathname === '/_share' || url.pathname.startsWith('/_share/')) {
    const response = secure(await handleShareImage(request, env, ctx));
    response.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return response;
  }
  if (url.pathname === '/media' || url.pathname.startsWith('/media/')) return handleMediaRequest(request, env);
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return proxy(request, url, env, ctx);
  if (request.method !== 'GET' && request.method !== 'HEAD') return failure(405, 'method_not_allowed', 'This method is unavailable.');
  const response = secure(await withShareUrl(await env.ASSETS.fetch(request), url, request.method, env, request.signal));
  // The public card can also be embedded directly by link-preview services.
  if (['/opencaster-social-v1.png', '/opencaster-social-v1.svg', '/opencaster-social-v2.png', '/opencaster-social-v2.svg'].includes(url.pathname)) {
    response.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  }
  return cacheStaticAsset(url, response);
}

// Content-hashed bundles keep their existing immutable lifetime alongside sharing metadata.
function cacheStaticAsset(url: URL, response: Response): Response {
  if ((response.status !== 200 && response.status !== 304) || response.headers.get('Content-Type')?.includes('text/html')) return response;
  if (url.pathname.startsWith('/assets/')) response.headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  else if (/^\/[^/]+\.ttf$/.test(url.pathname)) response.headers.set('Cache-Control', 'public, max-age=86400');
  return response;
}

export async function handleRequest(request: Request, env: Env, ctx?: WorkerExecutionContext): Promise<Response> {
  const path = new URL(request.url).pathname;
  // Ingestion itself is excluded; a batch must not generate another event.
  if (path === '/_analytics/events') return routeRequest(request, env, ctx);
  const category = path === '/api' || path.startsWith('/api/') ? 'api'
    : path === '/media' || path.startsWith('/media/') ? 'media'
      // Profile names can contain dots, including ENS/Base names. Only known
      // static namespaces/files are assets; a suffix is not enough to tell.
      : path.startsWith('/assets/') || path.startsWith('/licenses/') || path.startsWith('/_share/') || path === '/_share' || STATIC_ASSET_PATHS.has(path) ? 'asset'
        : request.method === 'GET' || request.method === 'HEAD' ? 'page' : 'other';
  const started = Date.now();
  let status = 500;
  try {
    const response = await routeRequest(request, env, ctx);
    status = response.status;
    return response;
  } finally {
    // Store only a route family, status class, coarse dimensions and duration.
    // Never pass the URL, request/response body or an exception to telemetry.
    recordRequestMetric(env, request, status, Math.max(0, Date.now() - started), category);
  }
}

export default { fetch: handleRequest };
