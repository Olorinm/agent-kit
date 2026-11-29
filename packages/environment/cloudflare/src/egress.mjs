/** The Anthropic Messages API as a guest may use it, on the official host and on an operator's own endpoint. */
const anthropicPath=(path,method)=>method==='POST'&&['/v1/messages','/v1/messages/count_tokens'].includes(path)||method==='GET'&&/^\/v1\/models(?:\/[^/]+)?$/.test(path);
/** Reviewed model endpoints. The trusted product selects services per environment; adding one is a source change. */
const rules=new Map([
 ['openai',(u,method)=>{
  if(u.hostname==='chatgpt.com') {
   // Native Codex discovers the signed-in workspace's model backend before inference.
   if(method==='GET'&&['/backend-api/wham/accounts/check','/backend-api/api/codex/accounts/check'].includes(u.pathname))return true;
   return ['GET','POST'].includes(method)&&/^\/backend-api\/codex(?:\/|$)/.test(u.pathname);
  }
  if(u.hostname==='api.openai.com')return method==='POST'&&['/v1/responses','/v1/responses/compact'].includes(u.pathname)||method==='GET'&&u.pathname==='/v1/models';
  if(u.hostname==='auth.openai.com')return method==='POST'&&u.pathname==='/oauth/token'&&!u.search;
  return false;
 }],
 ['anthropic',(u,method)=>{
  // Inference, token counting and model discovery only. Files, batches, admin and OAuth remain denied.
  return u.hostname==='api.anthropic.com'&&anthropicPath(u.pathname,method);
 }],
 ['google',(u,method,held)=>{
  if(u.hostname!=='generativelanguage.googleapis.com')return false;
  // The gateway holds the key (`modelCredentials.google`): the whole Gemini API on this host, any path and method.
  // Every request leaves under the owner's key and the guest's own credentials are removed, so whatever it sends,
  // uploaded files included, stays in the owner's own project.
  if(held)return true;
  // The guest holds the key: streamed inference only, the one request Antigravity (`agy`) makes for a turn with a
  // Gemini API key (`modelProvider: "gemini"`). The gateway cannot tell whose key a request carries, so a guest that
  // is talked into it could use someone else's key; with files, caches or tuning admitted it could put the owner's
  // files into that person's project. Model listing and every other method stay closed for the same reason.
  return method==='POST'&&/^\/v1beta\/models\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}:streamGenerateContent$/.test(u.pathname);
 }],
 ['deepseek',(u,method,held)=>{
  if (!held || u.hostname !== 'api.deepseek.com') return false;
  if (u.pathname === '/models') return method === 'GET';
  if (u.pathname === '/anthropic/v1/messages') return method === 'POST';
  if (u.pathname === '/anthropic/v1/files') return method === 'GET' || method === 'POST';
  return (method === 'GET' || method === 'DELETE') && /^\/anthropic\/v1\/files\/[A-Za-z0-9_-]+$/.test(u.pathname);
 }],
 ['google-account',(u,method)=>{
  // Antigravity (`agy`) signed in with a Google account. The sign-in file is in the guest, so the gateway cannot tell
  // whose token a request carries: only what a turn needs is admitted. Code Assist calls on the two backends the
  // CLI uses, the renewal of its access token, and the lookup of the account it is signed in as. Telemetry, Drive,
  // the consent pages and every other Google host stay closed.
  if(['daily-cloudcode-pa.googleapis.com','cloudcode-pa.googleapis.com'].includes(u.hostname))return method==='POST'&&/^\/v1internal:[A-Za-z]{1,64}$/.test(u.pathname);
  if(u.hostname==='oauth2.googleapis.com')return method==='POST'&&u.pathname==='/token'&&!u.search;
  if(u.hostname==='www.googleapis.com')return method==='GET'&&u.pathname==='/oauth2/v2/userinfo';
  return false;
 }],
]);
export const MODEL_SERVICES=Object.freeze([...rules.keys()]);
export const DEFAULT_MODEL_SERVICES=Object.freeze(['openai','google','google-account']);
/** Both Google sign-in methods belong to Antigravity. Older clients and stored selections can name either one.
 * @param {readonly string[]} [selected] */
export function effectiveModelServices(selected = DEFAULT_MODEL_SERVICES) {
 const gemini = selected.includes('google'), account = selected.includes('google-account');
 if (gemini === account) return selected;
 return [...selected, gemini ? 'google-account' : 'google'];
}
/** @returns {string[] | undefined} */
export function modelServices(value) {
 if(value===undefined)return undefined;
 if(!Array.isArray(value)||value.length>8||new Set(value).size!==value.length||value.some(name=>!MODEL_SERVICES.includes(name)))throw new Error('invalid_model_services');
 return value;
}
/** Services whose requests name their account, so an environment can be held to its own. */
export const ACCOUNT_SERVICES=Object.freeze(['openai']);
/** Services whose real credentials can be held and injected by the gateway outside the sandbox. */
export const CREDENTIAL_SERVICES=Object.freeze(['openai','anthropic','google','deepseek','github']);

/** Authenticated Git smart HTTP and the official gh API, enabled by a credential selection in this environment. */
export function githubDestination(u, method) {
 if (u.protocol !== 'https:' || u.username || u.password || u.port || /%2f|%5c|%2e|\\/i.test(u.pathname)) return false;
 if (u.hostname === 'api.github.com') return ['GET','HEAD','POST','PATCH','PUT','DELETE'].includes(method);
 if (u.hostname === 'uploads.github.com') return method === 'POST' && /^\/repos\/[\w.-]+\/[\w.-]+\/releases\/\d+\/assets$/.test(u.pathname);
 if (u.hostname !== 'github.com') return false;
 const endpoint = /^\/[\w.-]+\/[\w.-]+\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(u.pathname)?.[1];
 if (endpoint === 'info/refs') return method === 'GET' && /^\?service=git-(upload|receive)-pack$/.test(u.search);
 return Boolean(endpoint) && method === 'POST' && !u.search;
}
/** @returns {Record<string,string[]> | undefined} An empty object removes a stored selection. */
export function modelAccounts(value) {
 if(value===undefined)return undefined;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([name,ids])=>!ACCOUNT_SERVICES.includes(name)||!Array.isArray(ids)||!ids.length||ids.length>8||new Set(ids).size!==ids.length||ids.some(id=>typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id))))throw new Error('invalid_model_accounts');
 return value;
}
/** @returns {Record<string,string> | undefined} An empty object removes a stored selection. */
export function modelCredentials(value) {
 if(value===undefined)return undefined;
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.entries(value).some(([name,id])=>!CREDENTIAL_SERVICES.includes(name)||typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id)))throw new Error('invalid_model_credentials');
 return value;
}
/**
 * Read-only GitHub content beside Git and the API: release assets, source archives, raw files and Actions logs and
 * artifacts, with the signed locations GitHub redirects them to. Admitted with a GitHub credential, sent without it: a public
 * file needs none and a signed location carries its own.
 */
export function githubDownload(u, method) {
 if (u.protocol !== 'https:' || u.username || u.password || u.port || !['GET','HEAD'].includes(method) || /%2f|%5c|%2e|\\/i.test(u.pathname)) return false;
 if (u.hostname === 'github.com') return !u.search && /^\/[\w.-]+\/[\w.-]+\/(releases\/download|releases\/latest\/download|archive|tarball|zipball)\/./.test(u.pathname);
 if (u.hostname === 'raw.githubusercontent.com') return !u.search && /^\/[\w.-]+\/[\w.-]+\/./.test(u.pathname);
 if (u.hostname === 'codeload.github.com') return /^\/[\w.-]+\/[\w.-]+\/(legacy\.)?(tar\.gz|zip)\/./.test(u.pathname);
 if (['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(u.hostname)) return /^\/github-production-release-asset[\w-]*\/./.test(u.pathname);
 if (u.hostname === 'results-receiver.actions.githubusercontent.com') return /^\/rest\/runs\/[\w-]+\/logs$/.test(u.pathname);
 // The storage accounts GitHub lists for Actions results, 0 to 19. Another name of the shape could be anyone's.
 if (/^productionresultssa(?:\d|1\d)\.blob\.core\.windows\.net$/.test(u.hostname)) return u.pathname.startsWith('/actions-results/');
 return false;
}
const RULED_DOMAINS = ['anthropic.com','openai.com','chatgpt.com','googleapis.com','google.com','deepseek.com','github.com','githubusercontent.com',
 'npmjs.org','pypi.org','pythonhosted.org','debian.org','windows.net'];
/**
 * An operator's own Anthropic-compatible endpoint, as it is stored with the credential sent to it: `https://host`
 * with an optional path prefix, in one spelling. Undefined for anything else.
 * @param {unknown} value @returns {string | undefined}
 */
export function endpointBase(value) {
 if (typeof value !== 'string' || value.length > 512 || /[?#\s]/.test(value)) return undefined;
 let u; try { u = new URL(value); } catch { return undefined; }
 if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash || u.href.replace(/\/+$/, '') !== value.replace(/\/+$/, '')) return undefined;
 if (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(u.hostname)) return undefined;
 // Not a host this policy has rules of its own for: there another rule could admit a request this key is then added to.
 if (RULED_DOMAINS.some(domain => u.hostname === domain || u.hostname.endsWith('.' + domain))) return undefined;
 const path = u.pathname.replace(/\/+$/, '');
 return /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/.test(path) ? u.origin + path : undefined;
}
/** Whether a request is one of the Messages API calls on the operator's endpoint. @param {URL} u */
export function anthropicEndpoint(u, method, base) {
 const root = endpointBase(base);
 if (!root || u.protocol !== 'https:' || u.username || u.password || u.port) return false;
 const { origin, pathname } = new URL(root), prefix = pathname === '/' ? '' : pathname;
 return u.origin === origin && u.pathname.startsWith(prefix + '/') && anthropicPath(u.pathname.slice(prefix.length), method);
}
/** Decodes an unverified JWT payload segment as UTF-8 JSON, or undefined when malformed. */
export function jwtPayload(token) {
 const match=/^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(token??'');
 if(!match)return undefined;
 try {
  const bytes=Uint8Array.from(atob(match[1].replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
  const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:undefined;
 } catch {return undefined;}
}
/**
 * The account a ChatGPT access token names. The signature is not checked here: the provider refuses a token it did
 * not sign, so a token naming an admitted account is that account's or useless.
 */
function tokenAccount(authorization) {
 const raw=typeof authorization==='string'&&authorization.startsWith('Bearer ')?authorization.slice(7):'';
 const account=jwtPayload(raw)?.['https://api.openai.com/auth']?.chatgpt_account_id;
 return typeof account==='string'?account:undefined;
}
/**
 * Why a request to an admitted destination is refused for an environment held to its model accounts; undefined when
 * it is not. Destination rules alone let the guest send data to someone else's account at the same provider.
 * OpenAI: the ChatGPT backend needs an access token of a listed account. The API host authenticates with keys that
 * name no account, so it is closed. Token refresh stores nothing and stays open.
 * @param {string} url @param {Headers} headers @param {Record<string,string[]>} [accounts]
 */
export function accountRefusal(url, headers, accounts) {
 const allowed=accounts&&Object.hasOwn(accounts,'openai')?accounts.openai:undefined;
 if(!allowed)return undefined;
 const host=new URL(url).hostname;
 if(host==='api.openai.com')return 'model_api_key_not_allowed';
 if(host!=='chatgpt.com')return undefined;
 const account=tokenAccount(headers.get('authorization'));
 if(!account)return 'model_account_required';
 // The backend also reads the account from this header; it may not name another one either.
 const named=headers.get('chatgpt-account-id');
 return allowed.includes(account)&&(named===null||allowed.includes(named))?undefined:'model_account_not_allowed';
}
/**
 * The guest cannot widen this list. Redirects must pass through the policy again.
 * @param {string} url @param {string} method @param {readonly string[]} [services] @param {Record<string,string>} [credentials]
 * @param {Record<string,string>} [endpoints] Per service, the operator's own endpoint its held credential is for.
 */
export function allowEgress(url, method, services = DEFAULT_MODEL_SERVICES, credentials = undefined, endpoints = undefined) {
 const u=new URL(url);
 if(['deb.debian.org','security.debian.org'].includes(u.hostname)&&['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!u.port&&!u.search&&['GET','HEAD'].includes(method)&&/^\/(debian|debian-security)\//.test(u.pathname)&&!/%2f|%5c|%2e|\\/i.test(u.pathname))return true;
 // npm asks for a scoped package's metadata with the slash of its name encoded (`/@scope%2fname`): the one encoded
 // path this policy admits, read-only like the rest of the registry.
 if(u.protocol==='https:'&&u.hostname==='registry.npmjs.org'&&!u.username&&!u.password&&(!u.port||u.port==='443')&&!u.search&&['GET','HEAD'].includes(method)
  &&/^\/@[a-z0-9~-][a-z0-9._~-]*%2f[a-z0-9~-][a-z0-9._~-]*$/i.test(u.pathname))return true;
 if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443'||/%2f|%5c|%2e|\\/i.test(u.pathname))return false;
 if(credentials && Object.hasOwn(credentials, 'github') && (githubDestination(u, method) || githubDownload(u, method))) return true;
 // A held Anthropic credential for the operator's own endpoint is sent there and nowhere else.
 if(endpoints && Object.hasOwn(endpoints, 'anthropic')) {
  if(u.hostname==='api.anthropic.com')return false;
  if(credentials && Object.hasOwn(credentials, 'anthropic') && services.includes('anthropic') && anthropicEndpoint(u, method, endpoints.anthropic))return true;
 }
 // When the gateway holds and refreshes OpenAI credentials itself, the guest has no reason to call auth.openai.com.
 if(credentials&&Object.hasOwn(credentials,'openai')&&u.hostname==='auth.openai.com')return false;
 if(effectiveModelServices(services).some(name=>rules.get(name)?.(u,method,Boolean(credentials&&Object.hasOwn(credentials,name)))))return true;
 // Bootstrap package fetches. Publishing and arbitrary destinations remain denied.
 if (u.hostname === 'storage.googleapis.com' && ['GET', 'HEAD'].includes(method) && !u.search)
  return ['/antigravity-public/antigravity-cli/1.5.15-5514532022517760/linux-x64/cli_linux_x64.tar.gz',
   '/antigravity-public/antigravity-cli/1.5.15-5514532022517760/linux-arm/cli_linux_arm64.tar.gz'].includes(u.pathname);
 if(u.hostname==='registry.npmjs.org')return ['GET','HEAD'].includes(method)&&!u.search;
 // Python packages, read-only: the index and the files it points to.
 if(u.hostname==='pypi.org')return ['GET','HEAD'].includes(method)&&!u.search&&/^\/(simple|pypi)\/./.test(u.pathname);
 if(u.hostname==='files.pythonhosted.org')return ['GET','HEAD'].includes(method)&&!u.search&&u.pathname.startsWith('/packages/');
 return false;
}
