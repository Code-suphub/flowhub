// Search business controller. React owns markup and element events.
window.createFlowHubSearchController = function(root, publish, integration = {}) {
let disposed = false;
const cleanups = [], handlers = {};
const q = root.querySelector('#q'), resultsEl = root.querySelector('#results');
let resultPointerPosition = null;
let externalActivation = null, activationSession = 0;
const resultInputMode = (mode) => { root.dataset.resultInput = mode; };
const bind = (target, name, callback) => {
  if (target === document || target === window) {
    target.addEventListener(name, callback);
    cleanups.push(() => target.removeEventListener(name, callback));
  } else handlers[target === q ? 'input:' + name : 'results:' + name] = callback;
};
const subscribe = (method, callback) => {
  const off = window.weborg[method]?.((...args) => { if (!disposed) return callback(...args); });
  if (typeof off === 'function') cleanups.push(off);
};
let updateState = null, statusText = '', launcherPinned = false;


let scopeOrder = ["all"];
const clipboardKinds = ["all", "text", "image", "file"];
const CLIPBOARD_PAGE_SIZE = 30;
const PLUGIN_PAGE_SIZE = 30;
const APP_PAGE_SIZE = 12;
const DEFAULT_SCOPE_SHORTCUTS = { all: "Shift+1", clipboard: "Shift+2", app: "Shift+3", web: "Shift+4", memo: "Shift+5" };

const state = { config: null, plugins: [], webResults: [], webHasMore: true, webLoading: false, query: "", index: 0, scope: "all", clipboardKind: "all", clipboardResults: [], clipboardHasMore: true, clipboardLoading: false, clipboardLoadedQuery: null, appResults: [], appHasMore: true, appLoading: false, appLoadedQuery: null, appLoadedLimit: 0, memoResults: [], memoHasMore: true, memoLoading: false, memoLoadedQuery: null, twofaResults: [], twofaHasMore: true, twofaLoading: false, twofaLoadedQuery: null, webLoadedQuery: null, usageSections: { frequent: [], recent: [] }, usageLoadedScope: null, emptyResults: { clipboard: [], app: [], web: [], memo: [], twofa: [] }, editingClipboard: null, dnsResult: null, dnsIpResults: {}, cloudflareResult: null,  ipResult: null, proxyResult: null };
let clipboardSearchToken = 0;
let appSearchToken = 0;
let appIconSearchToken = 0;
let appCatalogRevision = 0, appCatalogDirty = false, appCatalogRefreshing = false;
let webSearchToken = 0;
let memoSearchToken = 0;
let twofaSearchToken = 0;
let twofaLoadedAsAccounts = false;
let emptyTwofaAccounts = [];
let usageSearchToken = 0;
let allScopeRefreshToken = 0;
let dnsSearchToken = 0;
const dnsIpCache = new Map();
let ipSearchToken = 0;
let proxySearchToken = 0;
let clipboardSearchTimer = null;
let scopeTabHeld = false;
let scopeTabUsedWithArrow = false;
let scopeTabTapOffset = 1;
let initialized = false;
let startupAttempt = null;
let startupError = "";
let pendingConfig;
let pluginRefreshRevision = 0;
let registeredSearchPlugins = new Set();
let sourceErrors = {};
const SEARCH_REQUEST_TIMEOUT_MS = 8000;
let searchInputComposing = false;
let searchCompositionEndedAt = -Infinity;
let actionStatusTimer = null;
let dnsSearchTimer = null;
let ipSearchTimer = null;
let proxySearchTimer = null;
let inputRenderFrame = null;
let webInputSearchFrame = null;
let webIconTimer = null;
let activationFocusFrame = null;
let showUncachedWebIcons = false;
const loadedWebIcons = new Set();
const failedWebIcons = new Set();

function renderVersion(update) { updateState = update; render({preserveScroll:true}); }



function normalizeUrl(url) {
  const v = String(url || "").trim();
  if (/^https?:\/\//i.test(v)) return v;
  if (/^[a-z0-9.-]+\.[a-z]{2,}([/:?#].*)?$/i.test(v)) return `https://${v}`;
  return "";
}

function calculateExpression(input) {
  const source = String(input || "").replace(/\s+/g, "");
  if (!source || !/[+\-*/%]/.test(source) || !/^[0-9+\-*/%().]+$/.test(source)) return null;
  let cursor = 0;
  const peek = () => source[cursor] || "";
  const consume = () => source[cursor++];
  const parsePrimary = () => {
    if (peek() === "(") {
      consume();
      const value = parseAddSub();
      if (consume() !== ")") throw new Error("括号不匹配");
      return value;
    }
    const start = cursor;
    while (/[0-9.]/.test(peek())) consume();
    if (start === cursor) throw new Error("缺少数字");
    const value = Number(source.slice(start, cursor));
    if (!Number.isFinite(value)) throw new Error("数字无效");
    return value;
  };
  const parseUnary = () => {
    if (peek() === "+") { consume(); return parseUnary(); }
    if (peek() === "-") { consume(); return -parseUnary(); }
    return parsePrimary();
  };
  const parseMulDiv = () => {
    let value = parseUnary();
    while (/[*/%]/.test(peek())) {
      const operator = consume();
      const right = parseUnary();
      if ((operator === "/" || operator === "%") && right === 0) throw new Error("不能除以零");
      value = operator === "*" ? value * right : operator === "/" ? value / right : value % right;
    }
    return value;
  };
  const parseAddSub = () => {
    let value = parseMulDiv();
    while (/[+\-]/.test(peek())) {
      const operator = consume();
      const right = parseMulDiv();
      value = operator === "+" ? value + right : value - right;
    }
    return value;
  };
  try {
    const value = parseAddSub();
    if (cursor !== source.length || !Number.isFinite(value)) return null;
    const rounded = Number(value.toPrecision(12));
    return Number.isInteger(rounded) ? String(rounded) : String(rounded);
  } catch {
    return null;
  }
}

function calculationSuggestion() {
  const expression = state.query.trim();
  const result = calculateExpression(expression);
  return result === null ? null : { type: "calculation", expression, result, id: `calculation:${expression}` };
}

function formatTimestamp(value, unit) {
  const raw = BigInt(value);
  const milliseconds = unit === "s" ? raw * 1000n : unit === "ms" ? raw : unit === "us" ? raw / 1000n : raw / 1000000n;
  const numericMilliseconds = Number(milliseconds);
  if (!Number.isFinite(numericMilliseconds)) return null;
  const date = new Date(numericMilliseconds);
  const year = date.getUTCFullYear();
  if (date.getTime() < Date.UTC(2000, 0, 1) || date.getTime() > Date.UTC(2100, 0, 1) || year < 2000 || year > 2100) return null;
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  }).formatToParts(date).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function timestampSuggestion() {
  const expression = state.query.trim();
  if (!/^(?:\d{10}|\d{13}|\d{16}|\d{19})$/.test(expression)) return null;
  const unit = expression.length === 10 ? "s" : expression.length === 13 ? "ms" : expression.length === 16 ? "us" : "ns";
  const result = formatTimestamp(expression, unit);
  return result ? { type: "timestamp", expression, result, unit, id: `timestamp:${expression}` } : null;
}

function decodeBase64Url(value) {
  const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const bytes = Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function jwtSuggestion() {
  const expression = state.query.trim();
  if (expression.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(expression)) return null;
  try {
    const header = JSON.parse(decodeBase64Url(expression.split(".")[0]));
    const payload = JSON.parse(decodeBase64Url(expression.split(".")[1]));
    if (!header || typeof header !== "object" || !payload || typeof payload !== "object") return null;
    return { type: "jwt", expression, result: JSON.stringify({ header, payload }, null, 2), header, payload, id: `jwt:${expression}` };
  } catch {
    return null;
  }
}

function ipSuggestion() {
  const expression = state.query.trim();
  const address = expression.replace(/^ip\s+/i, "").trim();
  if (!address || /^ip$/i.test(expression)) return null;
  const ipv4 = address.split(".").length === 4
    && address.split(".").every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  const ipv6Segments = address.split(":");
  const ipv6NonEmpty = ipv6Segments.filter(Boolean);
  const ipv6Compressed = address.includes("::");
  const ipv6 = address.includes(":")
    && /^[0-9a-f:]+$/i.test(address)
    && address.length <= 45
    && (address.match(/::/g) || []).length <= 1
    && ipv6NonEmpty.length <= 8
    && (ipv6Compressed ? ipv6NonEmpty.length < 8 : ipv6Segments.length === 8)
    && ipv6NonEmpty.every((segment) => segment.length <= 4);
  if (!ipv4 && !ipv6) return null;
  const details = state.ipResult?.address === address ? state.ipResult : null;
  return { type: "ip", expression, address, result: address, details, id: `ip:${address}` };
}

function isPrivateIp(address) {
  const value = String(address || "").toLowerCase();
  if (value === "::1" || value === "localhost" || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe80:") || value.startsWith("ff")) return true;
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) return false;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 127
    || (parts[0] === 169 && parts[1] === 254)
    || parts[0] >= 224;
}

function proxySuggestion() {
  const expression = state.query.trim();
  if (!/^(?:代理|代理信息|proxy|proxy\s+info)$/i.test(expression)) return null;
  return { type: "proxy", expression, details: state.proxyResult, result: "代理信息", id: "proxy-info" };
}

function dnsSuggestion() {
  const expression = state.query.trim();
  if (!/^dns\s+/i.test(expression)) return null;
  const input = expression.replace(/^dns\s+/i, "").trim();
  if (!input) return null;
  let hostname = input;
  try {
    hostname = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`).hostname;
  } catch {
    return null;
  }
  if (!hostname || !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(hostname)) return null;
  const resolved = state.dnsResult?.hostname === hostname ? state.dnsResult : null;
  return { type: "dns", expression, hostname, result: hostname, answers: resolved?.answers || [], id: `dns:${hostname}` };
}

function dnsSuggestions() {
  const base = dnsSuggestion();
  if (!base) return [];
  const records = base.answers || [];
  return [
    ["IPv4", 1],
    ["IPv6", 28],
    ["CNAME", 5]
  ].map(([family, type]) => {
    const addresses = records.filter((answer) => Number(answer.type) === type);
    return {
      ...base,
      family,
      answers: addresses,
      id: `dns:${base.hostname}:${family}`
    };
  });
}

function dnsRecordType(value) {
  return ({ 1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT", 28: "AAAA" })[Number(value)] || String(value || "?");
}

function dnsIpGeoEnabled() {
  return pluginEnabled("tools") && state.config?.plugins?.tools?.settings?.dnsIpGeo !== false;
}

function cloudflareSuggestion() {
  const base = dnsSuggestion();
  if (!base) return null;
  const records = state.dnsResult?.hostname === base.hostname ? state.dnsResult.answers || [] : [];
  const cnameEvidence = records
    .filter((answer) => Number(answer.type) === 5 && /cloudflare|cdnjs|workers.dev/i.test(String(answer.data || "")))
    .map((answer) => String(answer.data || ""));
  const details = state.cloudflareResult?.hostname === base.hostname ? state.cloudflareResult : null;
  return { ...base, type: "cloudflare", details, cnameEvidence, id: `cloudflare:${base.hostname}` };
}

function dnsPublicAddresses(answers) {
  return [...new Set((answers || [])
    .filter((answer) => [1, 28].includes(Number(answer.type)) && answer.data && !isPrivateIp(answer.data))
    .map((answer) => String(answer.data).trim()))].slice(0, 2);
}

async function enrichDnsIpResults(hostname, answers, token) {
  if (!dnsIpGeoEnabled() || typeof window.weborg?.lookupIp !== "function") return;
  const addresses = dnsPublicAddresses(answers);
  if (!addresses.length) return;
  const pending = [];
  const next = { ...state.dnsIpResults };
  for (const address of addresses) {
    const cached = dnsIpCache.get(address);
    if (cached && cached.expiresAt > Date.now()) {
      next[address] = cached.details;
      continue;
    }
    pending.push(window.weborg.lookupIp(address)
      .then((details) => {
        const value = details || { error: "查询失败" };
        dnsIpCache.set(address, { details: value, expiresAt: Date.now() + 10 * 60 * 1000 });
        return [address, value];
      })
      .catch(() => {
        const value = { error: "查询失败" };
        dnsIpCache.set(address, { details: value, expiresAt: Date.now() + 30 * 1000 });
        return [address, value];
      }));
  }
  if (!pending.length) {
    if (token === dnsSearchToken && state.dnsResult?.hostname === hostname) {
      state.dnsIpResults = next;
      render();
    }
    return;
  }
  const results = await Promise.all(pending);
  if (token !== dnsSearchToken || state.dnsResult?.hostname !== hostname) return;
  for (const [address, details] of results) next[address] = details;
  state.dnsIpResults = next;
  render();
}

const toolEnabled = key => pluginEnabled("tools") && !["clipboard","memo"].includes(state.scope)
  && !(key === 'commandHistory' && document.documentElement.dataset.weborgReadonly === 'true')
  && state.config?.plugins?.tools?.settings?.[key] !== false;
// 参数模板与命令历史要点回搜索框重新执行，走和输入框一样的事件路径。
function applyQuery(text) {
  const value = String(text ?? "");
  if (!q || q.value === value) return;
  q.value = value;
  handlers['input:input']();
}
function toolContext() {
  return {query:state.query, queryNow:()=>state.query, api:window.weborg,
    enabled:toolEnabled, setQuery:applyQuery,
    render:()=>render({preserveScroll:true}), copy:copyText, status:showActionStatus};
}
for (const [id, suggestions] of [
  ["dns",dnsSuggestions], ["cloudflare",()=>[cloudflareSuggestion()]],
  ["proxy",()=>[proxySuggestion()]],
  ["timestamp",()=>[timestampSuggestion()]], ["jwt",()=>[jwtSuggestion()]],
  ["ip",()=>[ipSuggestion()]], ["calculator",()=>[calculationSuggestion()]]
]) window.FlowHubTools.register({id,suggestions});
function toolSuggestions() {
  return window.FlowHubTools.suggestions(toolContext()).filter(Boolean);
}
function portableQueryCommand(item) {
  if (item.type === "dns") return `dig +time=2 +tries=1 '${item.hostname}' ${item.family === "IPv4" ? "A" : item.family === "IPv6" ? "AAAA" : "CNAME"}`;
  if (item.type === "ip") return `curl --fail --connect-timeout 3 --max-time 8 'https://ipapi.co/${item.address}/json/'`;
  return null;
}

async function copyText(text) {
  if (document.documentElement.dataset.weborgReadonly === "true") throw new Error("浏览器预览不能修改剪贴板");
  if (typeof window.weborg?.copyText === "function") {
    await window.weborg.copyText(String(text));
    return;
  }
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(String(text));
      return;
    } catch {}
  }
  const textarea = document.createElement("textarea");
  textarea.value = String(text);
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("复制失败");
}

function showActionStatus(message) {
  clearTimeout(actionStatusTimer); statusText = String(message || ''); render({preserveScroll:true});
  actionStatusTimer = setTimeout(() => {statusText = ''; render({preserveScroll:true});}, 2400);
}

function webAddSuggestion(pages, url) {
  if (pages.some((page) => normalizeUrl(page.url) === url)) return null;
  return {
    type: "web-add",
    pluginId: "web",
    title: `添加网页：${url}`,
    url,
    id: `add-web:${url}`,
    usageKey: `add-web:${url}`
  };
}
const noteOf = (n) => String(n?.note || "").trim();



function deferUncachedWebIcons(delay = 260) {
  showUncachedWebIcons = false;
  clearTimeout(webIconTimer);
  webIconTimer = setTimeout(() => {
    showUncachedWebIcons = true;
    render({ preserveScroll: true });
  }, delay);
}
function setConfig(config) {
  const scopeModeChanged = state.scope !== "all"
    && (state.config?.core?.searchScopeMode === "priority") !== (config?.core?.searchScopeMode === "priority");
  if (scopeModeChanged || configuredSearchOrder(state.config).join() !== configuredSearchOrder(config).join()) {
    allResultKeys = null;
    allInitialResults = [];
    state.index = 0;
  }
  if (scopeModeChanged) allScopeRefreshToken += 1;
  state.config = config;
}

function eventMatchesShortcut(event, shortcut) {
  return window.FlowHubShortcuts.matches(event, shortcut);
}

function scopeForShortcut(event) {
  const configured = { ...DEFAULT_SCOPE_SHORTCUTS, ...(state.config?.core?.scopeShortcuts || {}) };
  return Object.entries(configured).find(([scope, shortcut]) => scopeOrder.includes(scope) && eventMatchesShortcut(event, shortcut))?.[0] || "";
}
function pathText(page) {
  if (typeof page?.path === "string") return page.path;
  if (page?.breadcrumb) return String(page.breadcrumb);
  return (page?.path || []).map((x) => x.title).join(" / ");
}
function pageMatches() {
  return state.webResults;
}

function formatBytes(bytes) {
  const size = Number(bytes || 0);
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function clipboardMatches() {
  return state.clipboardResults
    .filter(record=>state.scope!=='clipboard' || (state.clipboardSource==null || String(record.sourceName || '').trim()===state.clipboardSource) && (!state.clipboardPinnedOnly || Boolean(record.pinnedAt)))
    .filter((record) => {
      if (state.scope !== "clipboard" || state.clipboardKind === "all") return true;
      if (state.clipboardKind === "image") return record.kind === "image" || record.fileType === "image";
      if (state.clipboardKind === "file") return record.kind === "file" && record.fileType !== "image";
      return record.kind === state.clipboardKind;
    })
    .map((record) => ({ ...record, type: "clipboard" }));
}

function appMatches() {
  return state.appResults.map((application) => ({ ...application, type: "app" }));
}

function memoMatches() {
  return state.memoResults.map((memo) => ({ ...memo, type: "memo" }));
}

function joinedSearchQuery(query) {
  const word = query.trim();
  if (!/[’‘＇']/.test(word) || !/^[a-z]+(?:[’‘＇'][a-z]+)*[’‘＇']?$/i.test(word)) return "";
  return word.replace(/[’‘＇']/g, "");
}

const joinedSearches = new Map();
async function searchResultPage(id, request, isCurrent) {
  const {query, offset, kind, source, pinnedOnly, includeMailAccounts} = request;
  const search = query => withDeadline(() => window.weborg.pluginSearch(id, {...request, query}));
  const joined = joinedSearchQuery(query);
  if (!joined) return search(query);

  // Keep literal matches, and paginate the same lookup that produced page one.
  const key = JSON.stringify([query, kind, source, pinnedOnly, includeMailAccounts]);
  if (offset) return search(joinedSearches.get(id) === key ? joined : query);
  const results = await search(query);
  if (!isCurrent()) return results;
  if (results?.length) {
    joinedSearches.delete(id);
    return results;
  }
  const alternate = await search(joined);
  if (isCurrent()) joinedSearches.set(id, key);
  return alternate;
}

function withoutExpiredMailboxCode(entry, now) {
  if (entry.mailAccount && entry.mailCodeId && entry.expiresAt <= now) {
    return { ...entry, mailCodeId: null, receivedAt: null, expiresAt: null };
  }
  return entry;
}

function activeTwofaRecords(records = []) {
  const now = Date.now();
  return records.filter((entry) => entry.mailAccount || entry.source !== "mail" || entry.expiresAt > now)
    .map(entry => withoutExpiredMailboxCode(entry, now));
}

function twofaMatches() {
  if (!pluginEnabled("twofa")) return [];
  const now = Date.now();
  return (state.twofaResults || []).filter(entry => state.scope === "twofa" || !entry.mailAccount).map(entry => ({
    ...withoutExpiredMailboxCode(entry, now),
    type: "twofa", pluginId: "twofa"
  }));
}

function restoreEmptyTwofa() {
  twofaLoadedAsAccounts = state.scope === "twofa";
  state.twofaResults = activeTwofaRecords(twofaLoadedAsAccounts ? emptyTwofaAccounts : state.emptyResults.twofa);
  state.twofaHasMore = state.twofaResults.length >= (twofaLoadedAsAccounts ? PLUGIN_PAGE_SIZE : 12);
}

function usesUnfilteredClipboard() {
  return state.scope !== "clipboard" || (state.clipboardKind === "all"
    && state.clipboardSource == null && !state.clipboardPinnedOnly);
}

function restoreEmptySearchResults() {
  for (const source of ["app", "web", "memo"]) {
    state[source + "Results"] = state.emptyResults[source].slice();
    state[source + "LoadedQuery"] = state.query;
  }
  state.appLoadedLimit = state.appResults.length;
  state.appHasMore = state.appLoadedLimit >= (state.scope === "app" ? APP_PAGE_SIZE : 3);
  state.webHasMore = state.webResults.length >= 12;
  state.memoHasMore = state.memoResults.length >= 12;

  // The recent clipboard cache is unfiltered. Fetch a new first page when
  // a clipboard filter is active, and never paginate from that cached offset.
  const unfiltered = usesUnfilteredClipboard();
  state.clipboardResults = unfiltered ? state.emptyResults.clipboard.slice() : [];
  state.clipboardLoadedQuery = unfiltered ? state.query : null;
  state.clipboardHasMore = unfiltered && state.clipboardResults.length === CLIPBOARD_PAGE_SIZE;
  restoreEmptyTwofa();
  state.twofaLoadedQuery = state.query;
}



function usageKey(item) {
  return `${item.type}:${item.usageKey || item.id || item.path || item.url || item.title}`;
}

function usageMatches() {
  if (state.query.trim() || state.scope === "clipboard") return [];
  const entries = [];
  for (const section of ["frequent", "recent"]) {
    const seen = new Set();
    const sectionItems = [...(state.usageSections?.[section] || [])];
    for (const item of sectionItems) {
      if (item.type === "app" && !pluginEnabled("app")) continue;
      if (item.type === "page" && !pluginEnabled("web")) continue;
      if (state.scope === "app" && item.type !== "app") continue;
      if (state.scope === "web" && item.type !== "page") continue;
      const key = usageKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ ...item, usageSection: section });
    }
  }
  return entries;
}

function withoutUsageDuplicates(items, usedItems) {
  const used = new Set(usedItems.map(usageKey));
  return items.filter((item) => !used.has(usageKey(item)));
}

let allResultKeys = null;
let allInitialResults = [];
let allPaging = false;
let allPagingOwner = null;
const resultKey = (item) => `${item.type || item.kind}:${item.id || item.path || item.url || item.title}`;
const resultSlotKey = (item) => item.usageSection ? `usage:${item.usageSection}:${resultKey(item)}` : resultKey(item);
const resultObjectKey = (slot) => slot.replace(/^usage:(?:frequent|recent):/, "");
const combinedSources = ["clipboard", "app", "web", "memo", "twofa"];
function scopePriorityEnabled() {
  return combinedSources.includes(state.scope) && state.config?.core?.searchScopeMode === "priority";
}
function prioritizesScope() {
  return scopePriorityEnabled() && Boolean(state.query.trim());
}
function combinedResults() {
  return state.scope === "all" || prioritizesScope();
}
function awaitingSource(id) {
  return state[id + "LoadedQuery"] !== state.query && (!prioritizesScope() || !sourceErrors[id]);
}
function configuredSearchOrder(config) {
  const hasTwofa = Boolean(config?.plugins?.twofa)
    || (Array.isArray(state.plugins) && state.plugins.some((plugin) => plugin.id === "twofa"));
  const defaults = config?.core?.webBeforeClipboard === false
    ? ["app", "clipboard", "web", "memo"] : ["app", "web", "clipboard", "memo"];
  if (hasTwofa) defaults.push("twofa");
  const saved = config?.core?.searchResultOrder;
  return [...new Set([...(Array.isArray(saved) ? saved : []), ...defaults])]
    .filter(id => defaults.includes(id));
}
function orderedSources(groups) {
  return configuredSearchOrder(state.config).flatMap(id => groups[id] || []);
}
function orderedAllSources(groups) {
  const order = ["clipboard", "app", "web", "memo", "twofa"];
  return order.flatMap(id => groups[id] || []);
}
function sourceMatches() {
  return {
    app: pluginEnabled("app") ? appMatches() : [],
    web: pluginEnabled("web") ? pageMatches().map(page => ({ ...page, type: "page" })) : [],
    clipboard: pluginEnabled("clipboard") ? clipboardMatches() : [],
    memo: pluginEnabled("memo") ? memoMatches() : [],
    twofa: pluginEnabled("twofa") && typeof twofaMatches === "function" ? twofaMatches() : []
  };
}
function priorityMatches() {
  const groups = sourceMatches();
  for (const id of combinedSources) {
    if (state[id + "LoadedQuery"] !== state.query) groups[id] = [];
  }
  if (twofaLoadedAsAccounts !== (state.scope === "twofa")) groups.twofa = [];
  if (state.scope === "web" && pluginEnabled("web")) {
    const url = window.FlowHubUrl?.webLink(state.query);
    const open = url ? [{type:"web", title:"打开网页", url}] : [];
    const add = url ? webAddSuggestion(groups.web, url) : null;
    groups.web = [...open, ...toolSuggestions(), ...(add ? [add] : []), ...groups.web];
  }
  if (state.scope === "app") groups.app = [...groups.app, ...toolSuggestions()];
  return {
    primary: groups[state.scope] || [],
    secondary: awaitingSource(state.scope) ? []
      : configuredSearchOrder(state.config).filter(id => id !== state.scope).map(id => groups[id])
  };
}
function allCandidates() {
  if (prioritizesScope()) {
    const {primary, secondary} = priorityMatches();
    return [...primary, ...secondary.flat()];
  }
  const groups = sourceMatches();
  return state.query.trim() ? orderedSources(groups) : orderedAllSources(groups);
}
function allHasMore() {
  const shown = new Set(allResultKeys ? allResultKeys.map(resultObjectKey) : matches().map(resultKey));
  return allCandidates().some(item => !shown.has(resultKey(item)))
    || combinedSources.some(id => pluginEnabled(id) && state[id + "HasMore"]);
}
async function loadMoreAll() {
  if (allPaging || !combinedResults()) return;
  // Do not page old-query data while the debounced first page is pending.
  if (combinedSources.some(id => pluginEnabled(id) && awaitingSource(id))) return;
  if (!allResultKeys) { allInitialResults = matches(); allResultKeys = allInitialResults.map(resultSlotKey); }
  const token = allScopeRefreshToken;
  const owner = {};
  allPagingOwner = owner;
  const shown = new Set(allResultKeys.map(resultObjectKey));
  allPaging = true;
  try {
    let candidates = allCandidates();
    let next = candidates.filter(item => !shown.has(resultKey(item)));
    if (!next.length) {
      const hasNext = id => pluginEnabled(id) && state[id + "HasMore"];
      await Promise.allSettled([
        hasNext("clipboard") ? refreshClipboard({ append: true, deferRender: true }) : null,
        hasNext("app") ? refreshApps({ append: true, deferRender: true }) : null,
        hasNext("web") ? refreshWeb({ append: true, deferRender: true }) : null,
        hasNext("memo") ? refreshMemos({ append: true, deferRender: true }) : null,
        hasNext("twofa") ? refreshTwofa({ append: true, deferRender: true }) : null
      ]);
      if (token !== allScopeRefreshToken || !combinedResults()) return;
      candidates = allCandidates();
      next = candidates.filter(item => !shown.has(resultKey(item)));
    }
    for (const item of next.slice(0, 12)) {
      const key = resultKey(item);
      if (!shown.has(key)) { allResultKeys.push(key); shown.add(key); }
    }
    if (prioritizesScope()) {
      const selected = allResultKeys[state.index];
      allResultKeys = [...new Set(candidates.map(resultKey).filter(key => shown.has(key)))];
      const selectedIndex = allResultKeys.indexOf(selected);
      if (selectedIndex >= 0) state.index = selectedIndex;
    }
  } finally {
    if (allPagingOwner === owner) { allPaging = false; allPagingOwner = null; }
    if (token === allScopeRefreshToken && combinedResults()) render({ preserveScroll: true });
  }
}

function matches() {
  if (combinedResults() && allResultKeys) {
    const candidates = allCandidates();
    const items = prioritizesScope() ? candidates : [...allInitialResults, ...usageMatches(), ...toolSuggestions(), ...candidates];
    const pool = new Map(items.map(item => [resultSlotKey(item), item]));
    return allResultKeys.map(key => pool.get(key)).filter(Boolean);
  }
  if (prioritizesScope()) {
    const {primary, secondary} = priorityMatches();
    const primaryRows = primary.slice(0, secondary.some(items => items.length) ? 6 : 12);
    const otherRows = secondary.flatMap(items => items.slice(0, primaryRows.length ? 3 : 6));
    return [...primaryRows, ...otherRows].slice(0, 12);
  }
  if (state.scope === "clipboard") return pluginEnabled("clipboard") ? clipboardMatches() : [];
  if (state.scope === "memo") return pluginEnabled("memo") ? memoMatches() : [];
  const tools = toolSuggestions();
  const webEnabled = pluginEnabled("web");
  const pages = webEnabled ? pageMatches().map((page) => ({ ...page, type: "page" })) : [];
  const url = webEnabled && (state.scope === "web" || state.scope === "all") && state.query
    ? window.FlowHubUrl?.webLink(state.query) : "";
  const openWeb = url ? { type: "web", title: "打开网页", url } : null;
  const addWeb = url ? webAddSuggestion(pages, url) : null;
  const clips = state.scope === "all" && pluginEnabled("clipboard") ? clipboardMatches() : [];
  const apps = pluginEnabled("app") ? appMatches() : [];
  const memos = pluginEnabled("memo") ? memoMatches() : [];
  const usages = usageMatches();
  if (state.scope === "web") {
    if (!state.query.trim()) return [...usages, ...withoutUsageDuplicates(pages, usages)];
    return [...(openWeb ? [openWeb] : []), ...tools, ...(addWeb ? [addWeb] : []), ...pages];
  }
  if (state.scope === "clipboard") return clips;
  if (state.scope === "app") {
    if (!state.query.trim()) return [...usages, ...withoutUsageDuplicates(apps, usages)];
    return tools.length ? [...tools, ...apps] : apps;
  }
  if (state.scope === "memo") return memos;
  if (state.scope === "twofa") return typeof twofaMatches === "function" ? twofaMatches() : [];
  if (!state.query.trim()) {
    const regularLimit = usages.length ? 4 : 6;
    const visibleUsages = ["frequent", "recent"].flatMap(section => usages.filter(item => item.usageSection === section).slice(0, 4));
    return [...visibleUsages, ...orderedAllSources({
      app: withoutUsageDuplicates(apps, visibleUsages).slice(0, 3),
      web: withoutUsageDuplicates(pages, visibleUsages).slice(0, regularLimit),
      clipboard: clips.slice(0, regularLimit), memo: memos.slice(0, 4), twofa: typeof twofaMatches === "function" ? twofaMatches().slice(0, 4) : []
    }).slice(0, Math.max(4, 12-visibleUsages.length))];
  }
  const appResults = state.query.trim() ? apps.slice(0, 3) : [];
  const memoResults = state.query.trim() ? memos.slice(0, 4) : [];
  const twofaResults = state.query.trim() && typeof twofaMatches === "function" ? twofaMatches().slice(0, 4) : [];
  const regularLimit = appResults.length || memoResults.length ? 3 : 6;
  return [...(openWeb ? [openWeb] : []), ...tools, ...(addWeb ? [addWeb] : []), ...orderedSources({
    app: appResults, web: pages.slice(0, regularLimit), clipboard: clips.slice(0, regularLimit), memo: memoResults, twofa: twofaResults
  })].slice(0, 12);
}

function moveVertical(items, offset) {
  if (!items.length) return;
  const groups=[];
  for(let start=0;start<items.length && items[start].usageSection;) {
    let end=start+1;
    while(end<items.length && items[end].usageSection===items[start].usageSection)end++;
    groups.push({start,end});start=end;
  }
  const current=groups.findIndex(group=>state.index>=group.start && state.index<group.end);
  if(current>=0) {
    const group=groups[current];
    if(!Number.isInteger(state.usageColumn))state.usageColumn=state.index-group.start;
    const target=groups[current+offset];
    if(target)state.index=target.start+Math.min(state.usageColumn,target.end-target.start-1);
    else if(offset>0 && group.end<items.length)state.index=group.end;
    return;
  }
  const last=groups.at(-1);
  if(offset<0 && last && state.index===last.end) {
    const column=Number.isInteger(state.usageColumn)?state.usageColumn:0;
    state.index=last.start+Math.min(column,last.end-last.start-1);
    return;
  }
  state.index = Math.max(0, Math.min(items.length - 1, state.index + offset));
}

// 剪贴板高频操作：粘贴（原格式）、纯文本粘贴、置顶、编辑副本。
// 置顶与编辑都改数据库，完成后重新取第一页；粘贴会隐藏窗口，不再刷新。
function clipboardAction(action, item, extra = {}) {
  if (document.documentElement.dataset.weborgReadonly === "true") {
    const reason = "浏览器预览不能修改剪贴板";
    showActionStatus(reason);
    return Promise.resolve({ ok: false, reason });
  }
  return Promise.resolve(window.weborg?.pluginAction("clipboard", action, { id: Number(item.id ?? item), ...extra }))
    .then((result) => {
      if (result?.ok === false && !result.cancelled) showActionStatus(result.reason || "操作失败");
      else if (result?.pasted === false) showActionStatus(result.pasteReason || "已复制，请在目标窗口手动粘贴");
      return result;
    })
    .catch((error) => {
      showActionStatus(error?.message || String(error || "操作失败"));
      return { ok: false };
    });
}

function pasteClipboardPlain(item) {
  if (!["text", "file"].includes(item.kind)) return showActionStatus("图片记录没有可粘贴的文本");
  return clipboardAction("plain", item);
}

function requestClipboardDelete(item) {
  if (document.documentElement.dataset.weborgReadonly === 'true') return showActionStatus('浏览器预览不能删除剪贴板记录');
  if (state.deletingClipboard?.busy) return;
  state.deletingClipboard = {id:Number(item.id),busy:false,error:''};
  render({preserveScroll:true});
}
function cancelClipboardDelete() {
  if (state.deletingClipboard?.busy) return;
  state.deletingClipboard = null;
  render({preserveScroll:true});
}
async function confirmClipboardDelete() {
  const pending = state.deletingClipboard;
  if (!pending || pending.busy) return;
  pending.busy = true; pending.error = ''; render({preserveScroll:true});
  const result = await clipboardAction('delete',pending.id,{confirmed:true});
  if (result?.ok === false) {
    pending.busy = false; pending.error = result.reason || '删除失败，请重试';
    render({preserveScroll:true}); return;
  }
  state.deletingClipboard = null;
  showActionStatus('已删除剪贴板历史记录');
  await refreshClipboard();
}

function toggleClipboardPin(item) {
  const pinned = !item.pinnedAt;
  return clipboardAction("pin", item, { pinned }).then((result) => {
    if (result?.ok === false) return result;
    showActionStatus(pinned ? "已置顶，过期清理不会删除" : "已取消置顶");
    return refreshClipboard();
  });
}

function startClipboardEdit(item) {
  if (item.kind !== "text") return showActionStatus("只有文本记录可以编辑副本");
  state.editingClipboard = { id: Number(item.id), text: String(item.content || "") };
  render({ preserveScroll: true });
  requestAnimationFrame(() => resultsEl.querySelector(".clipboard-editor")?.focus());
  return undefined;
}

function cancelClipboardEdit() {
  if (!state.editingClipboard) return;
  state.editingClipboard = null;
  render({ preserveScroll: true });
  returnToSearch();
}

function saveClipboardEdit() {
  const editing = state.editingClipboard;
  if (!editing) return Promise.resolve();
  const editor = resultsEl.querySelector(".clipboard-editor");
  const text = editor ? editor.value : editing.text;
  if (!text.trim()) {
    showActionStatus("编辑后的内容不能为空");
    editor?.focus();
    return Promise.resolve();
  }
  return clipboardAction("edit", editing.id, { content: text }).then((result) => {
    if (result?.ok === false) return result;
    state.editingClipboard = null;
    showActionStatus("已保存为新的文本记录，原记录保留");
    return refreshClipboard();
  });
}



function runResultAction(action, item) {
  if (action === "open") return choose(item);
  if (action === "open-link") {
    if (state.editingClipboard || state.deletingClipboard || document.documentElement.dataset.weborgReadonly === "true") return;
    const url = window.FlowHubUrl.clipboardLink(item);
    if (url) return activateTarget("web", { url }, item);
    return;
  }
  if (['copy','copy-query'].includes(action))rememberQuery(item);
  if (action === "edit" && item.type === "page") {
    const url = normalizeUrl(item.url);
    if (url && typeof window.weborg?.openSettings === "function") return window.weborg.openSettings({ initialUrl: url });
    return;
  }
  if (action === "copy-query") {
    const text = portableQueryCommand(item);
    if (!text) return showActionStatus("这条结果没有可复制的命令");
    return copyText(text).then(() => showActionStatus("查询命令已复制")).catch(() => showActionStatus("复制失败"));
  }
  if (action !== "copy") return undefined;
  if (item.type === "twofa") return activateVerificationCode(item, false);
  const text = item.type === "page" || item.type === "web" || item.type === "web-add"
    ? normalizeUrl(item.url)
    : item.type === "app" ? String(item.path || "")
    : item.type === "memo" ? String(item.content || "")
    : item.type === "clipboard" ? item.kind === "file" ? (item.fileNames || []).join("\n") : String(item.content || "")
    : String(item.result || "");
  if (!text) return showActionStatus("没有可复制的内容");
  const message = item.type === "app" ? "路径已复制" : item.type === "web" ? "链接已复制" : "已复制";
  return copyText(text).then(() => showActionStatus(message)).catch(() => showActionStatus("复制失败"));
}

// Resolve against current data, never against a row index captured before a
// background refresh. This also distinguishes the frequent and recent slots.
const actionIdentity = item => JSON.stringify([item.type,item.id ?? null,item.path ?? null,item.url ?? null,item.usageSection ?? null]);
function executeAction(key, kind, action) {
  if (disposed || externalActivation || state.editingClipboard || state.deletingClipboard || document.documentElement.dataset.weborgReadonly === 'true') return;
  const item = matches().find(item => actionIdentity(item) === key);
  if (!item) return;
  if (kind === 'clipboard') {
    if (item.type !== 'clipboard') return;
    const actions = {pin:toggleClipboardPin,plain:pasteClipboardPlain,edit:startClipboardEdit,note:requestClipboardNote,delete:requestClipboardDelete};
    if (Object.hasOwn(actions,action)) void Promise.resolve(actions[action](item)).catch(error=>showActionStatus(error?.message || '操作失败'));
  } else if (kind === 'result' && ['open','open-link','copy','copy-query','edit'].includes(action)) {
    void Promise.resolve(runResultAction(action,item)).catch(error=>showActionStatus(error?.message || '操作失败'));
  }
}

const resultWindow = new window.FlowHubResultWindow();
let windowedResults = false;
let windowRenderFrame = 0, usageRevealFrame = 0;
let pageResumeFrame = 0, pageIntent = null, pageScrollOwner = null;
const searchSources = {
  clipboard: { refresh: refreshClipboard, invalidate: () => { clipboardSearchToken++; } },
  app: { refresh: refreshApps, invalidate: () => { appSearchToken++; appIconSearchToken++; } },
  web: { refresh: refreshWeb, invalidate: () => { webSearchToken++; } },
  memo: { refresh: refreshMemos, invalidate: () => { memoSearchToken++; } },
  twofa: { refresh: refreshTwofa, invalidate: () => { twofaSearchToken++; } }
};
const pageSources = Object.keys(searchSources);
const pageIntentKey = () => JSON.stringify([activationSession,state.scope,state.query,state.clipboardKind,state.clipboardSource,state.clipboardPinnedOnly,prioritizesScope()]);
function nearResultsEnd() {
  return resultsEl.scrollHeight-resultsEl.scrollTop-resultsEl.clientHeight<160;
}
function resumeResultsPage() {
  if (!pageIntent) return;
  const key=pageIntentKey();
  if (disposed || externalActivation || document.hidden || pageIntent!==key || !nearResultsEnd()) {pageIntent=null;return;}
  if (pageScrollOwner?.key===key || allPaging) return;
  const source=state.scope;
  const combined=combinedResults();
  const hasMore=combined?allHasMore():state[source+'HasMore'];
  if (!hasMore) {pageIntent=null;return;}
  // Keep one scroll intent while a fresh first page is pending. The React
  // commit that publishes it retries against the new list geometry.
  const pending=combined
    ? combinedSources.some(id=>pluginEnabled(id) && (state[id+'Loading'] || awaitingSource(id)))
    : state[source+'Loading'] || state[source+'LoadedQuery']!==state.query;
  if (pending) return;
  pageIntent=null;
  const owner={key};pageScrollOwner=owner;
  const task=combined?loadMoreAll():searchSources[source]?.refresh({append:true});
  void Promise.resolve(task).finally(()=>{if(pageScrollOwner===owner)pageScrollOwner=null;});
}
function requestResultsPage() {
  if (!state.config || disposed || externalActivation || !nearResultsEnd()) {pageIntent=null;return;}
  const key=pageIntentKey();
  // Repeated wheel/scroll events fulfill the same in-flight page request.
  if (pageScrollOwner?.key===key || allPaging) return;
  pageIntent=key;
  resumeResultsPage();
}
function resultsCommitted() {
  if (!pageIntent || pageResumeFrame) return;
  pageResumeFrame=requestAnimationFrame(()=>{pageResumeFrame=0;resumeResultsPage();});
}
function render(options = {}) {
  if (window.flowhubSearchTiming) return window.flowhubSearchTiming.render(() => renderSnapshot(options), {deferCommit:true});
  return renderSnapshot(options);
}
function renderSnapshot(options = {}) {
  if (disposed || externalActivation) return;
  const timing = {run:window.flowhubSearchTiming?.capture(),startedAt:performance.now()};
  if (!options.preserveScroll && resultsEl.scrollTop) resultsEl.scrollTop = 0;
  const items = state.config ? options.items ?? matches() : [];
  state.index = Math.max(0, Math.min(state.index, items.length - 1));
  windowedResults = items.length > 80;
  const plan = windowedResults ? resultWindow.plan(items, resultKey, resultsEl.scrollTop, resultsEl.clientHeight, options.targetIndex) : null;
  const paging = combinedResults() ? {loading:allPaging,hasMore:state.config && allHasMore()} : {loading:state[state.scope+'Loading'],hasMore:state[state.scope+'HasMore']};
  publish({state:{...state,scopePriorityEnabled:scopePriorityEnabled(),joinedQuery:joinedSearchQuery(state.query)},items,plan,paging,statusText,startupError,sourceErrors,updateState,launcherPinned,showUncachedWebIcons,loadedWebIcons,failedWebIcons,timing});
  if (options.targetIndex != null) requestAnimationFrame(() => {
    if (disposed || externalActivation) return;
    if (plan) resultsEl.scrollTop = plan.targetTop;
    resultsEl.querySelector('.result[data-i="'+state.index+'"]')?.scrollIntoView({block:'nearest'});
  });
}


// 操作焦点顺序：F6 先进入清除按钮（有搜索内容时），再进入当前结果的操作按钮，
// 走过最后一个回到搜索框；⇧F6 反向进入。按钮之间也可以直接用 Tab。
function focusResultAction(direction = 1) {
  const previewVisible=root.querySelector('.search-workbench')?.dataset.previewOpen==='true';
  const inlineActions = [...(previewVisible?root.querySelectorAll('.search-preview-actions .tool-action'):[]),...root.querySelectorAll('.search-footer .tool-action'),...root.querySelectorAll('.search-recovery .tool-action'),...resultsEl.querySelectorAll(".result.active .tool-action:not(.result-preview-button)")].filter(button=>!button.disabled);
  const resultActions = inlineActions;
  const selected = matches()[state.index];
  const current = typeof document.activeElement === "undefined" ? null : document.activeElement;
  const clear = root.querySelector('.search-clear');
  if (clear && current === q && direction > 0) { clear.focus(); return; }
  if (clear && current === clear && direction < 0) { returnToSearch(); return; }
  const hasMenu = selected && ["app","page","web","web-add","memo","twofa","calculation","timestamp","jwt","dns","ip","clipboard"].includes(selected.type);
  const leavingInline = direction>0 && inlineActions.length>0 && inlineActions.indexOf(current)===inlineActions.length-1;
  if (hasMenu && (!inlineActions.length || leavingInline)) {
    const row = resultsEl.querySelector(".result.active");
    if (row) {
      resultsEl.dispatchEvent(new CustomEvent("flowhub:open-action-menu", { detail: { index: Number(row.dataset.i) } }));
      return;
    }
  }
  const actions = resultActions.filter((button) => !button.disabled);
  if (!actions.length) {
    const row = resultsEl.querySelector(".result.active");
    if (row && hasMenu) resultsEl.dispatchEvent(new CustomEvent("flowhub:open-action-menu", { detail: { index: Number(row.dataset.i) } }));
    else if (clear && current !== clear) clear.focus();
    else returnToSearch();
    return;
  }
  const index = actions.indexOf(current);
  if (index < 0) {
    (direction > 0 ? actions[0] : actions[actions.length - 1]).focus();
    return;
  }
  const next = index + direction;
  if (next < 0 && clear) { clear.focus(); return; }
  if (next < 0 || next >= actions.length) { returnToSearch(); return; }
  actions[next].focus();
}

// 底部快捷键说明只列当前真的能用的操作：范围、选中结果类型和剪贴板插件状态
// 都会改变可用项，避免显示未实现或当前不可用的快捷键。
function updateKeyboardHint() {}
function revealActiveResult() { render({preserveScroll:true,targetIndex:state.index}); }
function revealUsageTile(items) {
  const strip = resultsEl.querySelector(`.usage-tile[data-i="${state.index}"]`)?.parentElement;
  // Keep the highlight responsive to each key even when React batches snapshots.
  strip?.querySelector('.usage-selection')?.style.setProperty('--fh-usage-column', state.usageColumn);
  render({preserveScroll:true,items});
  if (usageRevealFrame) return;
  const scope = state.scope;
  usageRevealFrame = requestAnimationFrame(() => {
    usageRevealFrame = 0;
    if (disposed || externalActivation || state.scope !== scope || state.query || q.value) return;
    const tile = resultsEl.querySelector(`.usage-tile[data-i="${state.index}"]`);
    const strip = tile?.parentElement;
    if (!strip) return;
    const outsideStrip = tile.offsetLeft < strip.scrollLeft || tile.offsetLeft + tile.offsetWidth > strip.scrollLeft + strip.clientWidth;
    const bounds = tile.getBoundingClientRect();
    const viewport = resultsEl.getBoundingClientRect();
    if (outsideStrip || bounds.top < viewport.top || bounds.bottom > viewport.bottom) {
      tile.scrollIntoView({block:'nearest',inline:'nearest'});
    }
  });
}
function selectResult(index, {reveal = false} = {}) {
  if (disposed || externalActivation || state.editingClipboard || state.deletingClipboard) return;
  const items=matches();
  if (!Number.isInteger(index) || index<0 || index>=items.length) return;
  state.index=index;
  if(items[index].usageSection) {
    let start=index;
    while(start>0 && items[start-1].usageSection===items[index].usageSection)start--;
    state.usageColumn=index-start;
  }
  resultInputMode('pointer');
  render({preserveScroll:true,...(reveal ? {targetIndex:index} : {})});
}
function previewEvent(mode) {
  return root.dispatchEvent(new CustomEvent('flowhub:preview',{detail:mode,cancelable:true}));
}


function rememberQuery(item) {
  if(disposed || document.documentElement.dataset.weborgReadonly==='true' || state.config?.core?.searchHistoryEnabled===false || ['jwt','twofa','json','web'].includes(item?.type))return;
  if(item?.toolId && !toolEnabled('commandHistory'))return;
  try {integration.onQueryUsed?.({query:state.query,scope:state.scope,clipboardKind:state.scope==='clipboard'?state.clipboardKind:'all',clipboardSource:state.scope==='clipboard'?state.clipboardSource ?? null:null,clipboardPinnedOnly:state.scope==='clipboard' && state.clipboardPinnedOnly===true});}catch{}
}
function activateVerificationCode(item, paste) {
  if (item.mailAccount && (!item.mailCodeId || item.expiresAt <= Date.now())) return showActionStatus(item.credentialsMissing?'请先在验证码插件中更新邮箱授权码':"等待验证码");
  return Promise.resolve(window.weborg.pluginAction("twofa", "activate", { id: item.mailCodeId || item.id, title: item.title, source: item.source, paste }))
    .then((result) => {
      if (result?.pasted === true) { showActionStatus("验证码已粘贴"); return; }
      if (result?.copied === true) {
        showActionStatus(result.pasteReason || (item.source === "mail" ? "邮件验证码已复制" : "验证码已复制"));
        return;
      }
      if (!result?.code) throw new Error("获取验证码失败");
      return copyText(result.code).then(() => showActionStatus(`已复制 ${result.name || item.title} 的验证码`));
    })
    .catch((error) => showActionStatus(error.message || "获取验证码失败"));
}

function choose(page) {
  if (externalActivation) return externalActivation.promise;
  if (page?.type === "web") {
    const url = window.FlowHubUrl.webLink(page.url);
    if (url) return activateTarget("web", { url }, page);
    return;
  }
  rememberQuery(page);
  if (page?.toolId) { Promise.resolve(window.FlowHubTools.choose(page,toolContext())).catch(error=>showActionStatus(error.message||"操作失败")); return; }
  if (page?.type === "twofa") {
    return activateVerificationCode(page, true);
  }
  if (["calculation", "timestamp", "jwt"].includes(page?.type)) {
    void copyText(page.result)
      .then(() => showActionStatus("已复制"))
      .catch(() => showActionStatus("复制失败"));
    return;
  }
  if (page?.type === "ip") {
    const lookupIp = window.weborg?.lookupIp;
    const formatDetails = (details) => {
      if (details?.private) return `${page.address}\n私有地址，无法查询公网归属地`;
      if (details?.error) return `${page.address}\nIP 归属地查询失败`;
      return [
        `IP: ${page.address}`,
        details?.version && `版本: ${details.version}`,
        [details?.city, details?.region, details?.country_name].filter(Boolean).length ? `位置: ${[details.city, details.region, details.country_name].filter(Boolean).join(" · ")}` : null,
        details?.org && `组织: ${details.org}`,
        details?.asn && `ASN: ${details.asn}`,
        details?.timezone && `时区: ${details.timezone}`
      ].filter(Boolean).join("\n");
    };
    if (isPrivateIp(page.address)) {
      void copyText(formatDetails({ private: true })).then(() => showActionStatus("私有 IP 信息已复制")).catch(() => showActionStatus("复制失败"));
      return;
    }
    if (page.details && !page.details.error) {
      void copyText(formatDetails(page.details)).then(() => showActionStatus("IP 归属地已复制")).catch(() => showActionStatus("复制失败"));
      return;
    }
    if (typeof lookupIp !== "function") {
      void copyText(page.address).then(() => showActionStatus("IP 地址已复制")).catch(() => showActionStatus("复制失败"));
      return;
    }
    void lookupIp(page.address)
      .then((details) => copyText(formatDetails(details)))
      .then(() => showActionStatus("IP 归属地已复制"))
      .catch(() => showActionStatus("IP 查询失败"));
    return;
  }
  if (page?.type === "cloudflare") {
    const inspectCloudflare = window.weborg?.inspectCloudflare;
    if (typeof inspectCloudflare !== "function") {
      showActionStatus("Cloudflare 检测不可用");
      return;
    }
    void inspectCloudflare(page.hostname)
      .then((details) => {
        if (state.query.trim() === page.expression) {
          state.cloudflareResult = { hostname: page.hostname, ...details };
          render();
        }
        showActionStatus(details?.challenge ? "检测到 Cloudflare 拦截或挑战" : "Cloudflare 检测完成");
      })
      .catch(() => showActionStatus("Cloudflare 检测失败"));
    return;
  }
  if (page?.type === "proxy") {
    const lookupProxy = window.weborg?.lookupProxy;
    if (typeof lookupProxy !== "function") {
      showActionStatus("代理检测不可用");
      return;
    }
    void lookupProxy().then((details) => {
      const endpoint = (name, entry) => `${name}: ${entry?.enabled && entry.host ? `${entry.host}:${entry.port || ""}` : "未启用"}`;
      const text = [endpoint("HTTP", details?.http), endpoint("HTTPS", details?.https), endpoint("SOCKS", details?.socks), details?.egressIp && `出口 IP: ${details.egressIp}`, details?.node?.remoteAddress && `当前连接节点: ${details.node.nodeName || "未知"} (${details.node.remoteAddress})`].filter(Boolean).join("\n");
      return copyText(text);
    }).then(() => showActionStatus("代理信息已复制")).catch(() => showActionStatus("代理检测失败"));
    return;
  }
  if (page?.type === "dns") {
    const lookupDns = window.weborg?.lookupDns;
    if (typeof lookupDns !== "function") {
      showActionStatus("DNS 查询不可用");
      return;
    }
    void lookupDns(page.hostname)
      .then((response) => {
        const allAnswers = Array.isArray(response?.Answer) ? response.Answer : [];
        const familyType = page.family === "CNAME" ? 5 : page.family === "IPv6" ? 28 : page.family === "IPv4" ? 1 : null;
        const familyAnswers = familyType
          ? allAnswers.filter((answer) => Number(answer.type) === familyType)
          : allAnswers;
        const text = familyAnswers.length
          ? familyAnswers.map((answer) => `${answer.name || page.hostname} ${dnsRecordType(answer.type)} ${answer.data || ""}`.trim()).join("\n")
          : `${page.hostname} · ${page.family || "DNS"}\n无 DNS 记录`;
        return copyText(text);
      })
      .then(() => showActionStatus("DNS 结果已复制"))
      .catch(() => showActionStatus("DNS 查询失败"));
    return;
  }
  if (page?.type === "web-add") {
    void window.weborg?.openSettings({ initialUrl: normalizeUrl(page.url) });
    return;
  }
  const pluginId = page?.pluginId || (page?.type === "clipboard" ? "clipboard" : page?.type === "app" ? "app" : page?.type === "memo" ? "memo" : "web");
  if (["clipboard", "memo"].includes(pluginId) && document.documentElement.dataset.weborgReadonly === "true") return;
  const usage = pluginId === "app"
    ? { type: "app", title: page.title, path: page.path }
    : { type: "page", id: page.id || page.usageKey, title: page.title, breadcrumb: pathText(page), icon: page.icon || "" };
  const payload = {
    id: page.id,
    path: page.path,
    url: normalizeUrl(page.url),
    content: page.content,
    usage
  };
  return activateTarget(pluginId, payload, page);
}

function activateTarget(pluginId, payload, item) {
  if (externalActivation) return externalActivation.promise;
  const session=activationSession;
  const activation=["web","app"].includes(pluginId)?{key:resultSlotKey(item)}:null;
  if (activation) externalActivation=activation;
  const reportFailure=message=>{if (!disposed && session===activationSession) showActionStatus(message);};
  const promise=Promise.resolve().then(() => {
    if (typeof window.weborg?.pluginAction !== "function") throw new Error("当前环境无法执行打开操作");
    return window.weborg.pluginAction(pluginId, "activate", payload);
  }).then(result => {
    if (result?.ok === false && !result.cancelled) reportFailure(result.reason || "操作失败");
    else if (result?.pasted === false) reportFailure(result.pasteReason || "已复制，请在目标窗口手动粘贴");
    return result;
  }).catch(error => {
    reportFailure(error?.message || String(error || "操作失败"));
  }).finally(() => {
    if (activation && externalActivation===activation) {
      externalActivation=null;
      const index=matches().findIndex(item=>resultSlotKey(item)===activation.key);
      if (index>=0) state.index=index;
      render({preserveScroll:true});
    }
  });
  if (activation) activation.promise=promise;
  return promise;
}

function queueDnsLookup() {
  clearTimeout(dnsSearchTimer);
  const token = ++dnsSearchToken;
  state.dnsResult = null;
  state.dnsIpResults = {};
  state.cloudflareResult = null;
  const suggestion = dnsSuggestion();
  if (!suggestion || typeof window.weborg?.lookupDns !== "function") return;
  dnsSearchTimer = setTimeout(async () => {
    try {
      const response = await window.weborg.lookupDns(suggestion.hostname);
      if (token !== dnsSearchToken || state.query.trim() !== suggestion.expression) return;
      state.dnsResult = {
        hostname: suggestion.hostname,
        answers: Array.isArray(response?.Answer) ? response.Answer : []
      };
      render();
      void enrichDnsIpResults(suggestion.hostname, state.dnsResult.answers, token);
    } catch {
      if (token === dnsSearchToken) {
        state.dnsResult = { hostname: suggestion.hostname, answers: [] };
        render();
      }
    }
  }, 220);
}

function queueIpLookup() {
  clearTimeout(ipSearchTimer);
  const token = ++ipSearchToken;
  state.ipResult = null;
  const suggestion = ipSuggestion();
  if (!suggestion || isPrivateIp(suggestion.address) || typeof window.weborg?.lookupIp !== "function") {
    if (suggestion && isPrivateIp(suggestion.address)) {
      state.ipResult = { address: suggestion.address, private: true };
    }
    return;
  }
  ipSearchTimer = setTimeout(async () => {
    try {
      const details = await window.weborg.lookupIp(suggestion.address);
      if (token !== ipSearchToken || state.query.trim() !== suggestion.expression) return;
      state.ipResult = { address: suggestion.address, ...details };
      render();
    } catch {
      if (token === ipSearchToken) {
        state.ipResult = { address: suggestion.address, error: "查询失败" };
        render();
      }
    }
  }, 260);
}

function queueProxyLookup() {
  clearTimeout(proxySearchTimer);
  const token = ++proxySearchToken;
  state.proxyResult = null;
  const suggestion = proxySuggestion();
  if (!suggestion || typeof window.weborg?.lookupProxy !== "function") return;
  proxySearchTimer = setTimeout(async () => {
    try {
      const details = await window.weborg.lookupProxy();
      if (token !== proxySearchToken || state.query.trim() !== suggestion.expression) return;
      state.proxyResult = details || { error: "检测失败" };
      render();
    } catch {
      if (token === proxySearchToken) {
        state.proxyResult = { error: "检测失败" };
        render();
      }
    }
  }, 220);
}

function renderPluginScopes(plugins) {
  state.plugins = plugins.filter(plugin => plugin.enabled && plugin.available &&
    (!plugin.searchable || Object.hasOwn(searchSources, plugin.id)) &&
    (!plugin.requiresInstallation || registeredSearchPlugins.has(plugin.id)))
    .sort((a, b) => a.order - b.order);
  scopeOrder = ["all", ...state.plugins.filter(plugin => plugin.searchable).map(plugin => plugin.id)];
  if (!scopeOrder.includes(state.scope)) state.scope = "all";
}

function errorMessage(error) {
  return error?.message || (typeof error === "string" && error) || "未知错误";
}

function setSourceError(id, message = "") {
  if ((sourceErrors[id] || "") === message) return false;
  const next = { ...sourceErrors };
  if (message) next[id] = message;
  else delete next[id];
  sourceErrors = next;
  return true;
}

async function withDeadline(run) {
  let timer;
  try {
    return await Promise.race([
      run(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("请求超时")), SEARCH_REQUEST_TIMEOUT_MS); })
    ]);
  } finally { clearTimeout(timer); }
}

function clearUnregisteredSearchSource(id) {
  invalidateSourcePaging(id, true);
  state[id + "Results"] = [];
  state[id + "LoadedQuery"] = null;
  state.emptyResults[id] = [];
  joinedSearches.delete(id);
  setSourceError(id);
  if (id === "app") state.appLoadedLimit = 0;
  if (id === "twofa") {
    emptyTwofaAccounts = [];
    twofaLoadedAsAccounts = false;
  }
}

async function refreshPluginRegistration(plugins, revision, { live = false } = {}) {
  const candidates = plugins.filter(plugin => plugin.requiresInstallation && plugin.enabled &&
    plugin.available && plugin.searchable && Object.hasOwn(searchSources, plugin.id));
  let registered = new Set();
  try {
    if (candidates.length) {
      const entries = await withDeadline(() => window.weborg.listLauncherPlugins());
      if (!Array.isArray(entries)) throw new Error("插件登记格式无效");
      const installed = new Set(entries.filter(plugin => plugin.searchable === true).map(plugin => plugin.id));
      registered = new Set(candidates.filter(plugin => installed.has(plugin.id)).map(plugin => plugin.id));
    }
  } catch (error) {
    if (disposed || revision !== pluginRefreshRevision) return;
    if (setSourceError("registration", errorMessage(error))) render({ preserveScroll: true });
    return;
  }
  if (disposed || revision !== pluginRefreshRevision) return;
  const errorCleared = setSourceError("registration");
  const previous = registeredSearchPlugins;
  const removed = [...previous].filter(id => !registered.has(id));
  const changed = removed.length > 0 || [...registered].some(id => !previous.has(id));
  if (changed) {
    registeredSearchPlugins = registered;
    for (const id of removed) clearUnregisteredSearchSource(id);
    renderPluginScopes(plugins);
    allResultKeys = null;
    allInitialResults = [];
    if (allPaging) {
      allScopeRefreshToken += 1;
      allPaging = false;
      allPagingOwner = null;
    }
  }
  if (changed || errorCleared) render({ preserveScroll: true });
  await Promise.all([...registered].map(id => {
    if (state[id + "Loading"]) return;
    if (live || !previous.has(id) || state[id + "LoadedQuery"] !== state.query || sourceErrors[id]) {
      return searchSources[id].refresh({ live: live && previous.has(id) });
    }
  }));
}

async function reloadPluginScopes({ live = false } = {}) {
  const revision = ++pluginRefreshRevision;
  try {
    const plugins = await withDeadline(() => window.weborg.listPlugins());
    if (disposed || revision !== pluginRefreshRevision) return false;
    setSourceError("plugins");
    renderPluginScopes(plugins);
    void refreshPluginRegistration(plugins, revision, { live });
  } catch (error) {
    if (disposed || revision !== pluginRefreshRevision) return false;
    setSourceError("plugins", errorMessage(error));
  }
  render({ preserveScroll: true });
  return true;
}

function pluginEnabled(id) {
  return state.plugins.some((plugin) => plugin.id === id && plugin.enabled && plugin.available);
}

function invalidateSourcePaging(id, resetPaging) {
  searchSources[id].invalidate();
  state[id + "Loading"] = false;
  if (resetPaging) state[id + "HasMore"] = false;
}

function invalidateClipboardPaging({ resetPaging = true } = {}) {
  invalidateSourcePaging("clipboard", resetPaging);
}

function invalidatePluginPaging({ resetPaging = true } = {}) {
  for (const id of pageSources) {
    if (id !== "clipboard") invalidateSourcePaging(id, resetPaging);
  }
}

function setScope(scope) {
  previewEvent('reset');
  window.flowhubSearchTiming?.begin("scope");
  allResultKeys = null;
  allScopeRefreshToken += 1;
  invalidateClipboardPaging({ resetPaging: false });
  invalidatePluginPaging({ resetPaging: false });
  if(state.scope!==scope && (state.scope==='clipboard' || scope==='clipboard')){state.clipboardResults=[];state.clipboardLoadedQuery=null;}
  state.scope = scope;
  const priority = prioritizesScope();
  if ((combinedResults() || scope === "twofa") && twofaLoadedAsAccounts !== (scope === "twofa")) {
    if (state.query.trim()) {
      state.twofaResults = [];
      state.twofaHasMore = false;
    } else restoreEmptyTwofa();
    state.twofaLoadedQuery = null;
  }
  state.usageColumn = null;
  window.FlowHubTools.queryChanged(toolContext());
  state.index = 0;
  renderKeyboardHint();
  render();
  // Scope switches should be instant when the current query is already cached.
  // Only refresh the active scope when its data is stale; this avoids spawning
  // several IPC calls (and native icon scans) for every Tab press.
  if (priority) {
    refreshPrioritySources();
  } else if (scope === "all") {
    const stale = (pluginEnabled("clipboard") && state.clipboardLoadedQuery !== state.query)
      || (pluginEnabled("app") && state.appLoadedQuery !== state.query)
      || (pluginEnabled("web") && state.webLoadedQuery !== state.query)
      || (pluginEnabled("memo") && state.memoLoadedQuery !== state.query);
    if (stale) void refreshAllScopes();
    else if (state.twofaLoadedQuery !== state.query) void refreshTwofa();
  } else if (scope === "clipboard") {
    if (state.clipboardLoadedQuery !== state.query && !state.clipboardLoading) void refreshClipboard();
  }
  if (scope === "app" && !priority) {
    if (!state.appLoading && (state.appLoadedQuery !== state.query || (scope === "app" && state.appLoadedLimit < APP_PAGE_SIZE))) void refreshApps();
    else if (state.appResults.some(item => !item.iconUrl)) void hydrateAppIcons(state.appResults, appIconSearchToken);
  }
  if (scope === "web" && !priority) {
    if (state.webLoadedQuery !== state.query) void refreshWeb();
  }
  if (scope === "memo" && !priority) {
    if (state.memoLoadedQuery !== state.query) void refreshMemos();
  }
  if (scope === "twofa" && !priority) {
    if (state.twofaLoadedQuery !== state.query) void refreshTwofa();
  }
  q?.focus({ preventScroll: true });
}

function moveScope(offset) {
  const current = Math.max(0, scopeOrder.indexOf(state.scope));
  setScope(scopeOrder[(current + offset + scopeOrder.length) % scopeOrder.length]);
}

function renderKeyboardHint() {}

function setClipboardKind(kind) {
  if (!clipboardKinds.includes(kind)) return;
  setClipboardFilters({kind});
  q?.focus({preventScroll:true});
}
function setClipboardFilters(filters) {
  if(state.editingClipboard || state.deletingClipboard || document.querySelector('.clipboard-note-dialog'))return;
  if('source' in filters && filters.source!==null && (typeof filters.source!=='string' || filters.source.length>512))return;
  previewEvent('reset');
  invalidateClipboardPaging();
  if(clipboardKinds.includes(filters.kind))state.clipboardKind=filters.kind;
  if('source' in filters)state.clipboardSource=filters.source===null?null:filters.source.trim();
  if('pinnedOnly' in filters)state.clipboardPinnedOnly=filters.pinnedOnly===true;
  state.clipboardResults=[];state.clipboardLoadedQuery=null;
  allResultKeys=null;allInitialResults=[];
  allScopeRefreshToken += 1;
  state.index = 0;
  render();
  void refreshClipboard();
}
function requestClipboardNote(item) {
  if(disposed || externalActivation || state.editingClipboard || state.deletingClipboard || document.documentElement.dataset.weborgReadonly==='true' || item?.type!=='clipboard')return;
  const id=Number(item.id);if(!Number.isSafeInteger(id) || id<=0)return;
  root.dispatchEvent(new CustomEvent('flowhub:clipboard-note',{detail:{id,note:String(item.note || ''),summary:String(item.kind==='text'?item.content:(item.fileNames || []).join('、') || '图片记录').slice(0,100).replace(/\s+/g,' ')}}));
}

// 应用宿主推送的设置变更
subscribe("onConfig", async (cfg) => {
  if (!initialized) {
    pendingConfig = cfg;
    return;
  }
  setConfig(cfg);
  window.FlowHubTools.queryChanged(toolContext());
  if (!await reloadPluginScopes()) return;
  renderKeyboardHint();
  // Refresh stale scopes without discarding the cached first pages.
  if (prioritizesScope()) {
    refreshPrioritySources();
  } else if (state.scope === "all") {
    const stale = ["clipboard", "app", "web", "memo"].some(id =>
      pluginEnabled(id) && !state[id + "Loading"] &&
      (state[id + "LoadedQuery"] !== state.query || sourceErrors[id]));
    if (stale) void refreshAllScopes();
  } else {
    if (state.clipboardLoadedQuery !== state.query && !state.clipboardLoading) void refreshClipboard();
    if (state.appLoadedQuery !== state.query && !state.appLoading) void refreshApps();
    if (state.webLoadedQuery !== state.query && !state.webLoading) void refreshWeb();
    if (state.memoLoadedQuery !== state.query && !state.memoLoading) void refreshMemos();
  }
});

function returnToSearch() {
  previewEvent('dismiss-actions');
  scopeTabHeld = false;
  scopeTabUsedWithArrow = false;
  q.focus({ preventScroll: true });
  q.select();
}
function requestCommands() {
  if(disposed || externalActivation || !state.config || state.editingClipboard || state.deletingClipboard || document.querySelector('[role="dialog"]'))return;
  root.dispatchEvent(new CustomEvent('flowhub:commands'));
}
function requestQueryHistory() {
  if(disposed || externalActivation || !state.config || state.editingClipboard || state.deletingClipboard || document.querySelector('[role="dialog"]'))return;
  root.dispatchEvent(new CustomEvent('flowhub:query-history'));
}
function recallQuery(entry) {
  if(disposed || externalActivation || state.editingClipboard || state.deletingClipboard || typeof entry?.query!=='string' || !entry.query.trim() || entry.query.length>256)return;
  state.scope=scopeOrder.includes(entry.scope)?entry.scope:'all';
  state.clipboardKind=['all','text','image','file'].includes(entry.clipboardKind)?entry.clipboardKind:'all';
  state.clipboardSource=state.scope==='clipboard' && typeof entry.clipboardSource==='string' && entry.clipboardSource.length<=512?entry.clipboardSource.trim():null;
  state.clipboardPinnedOnly=state.scope==='clipboard' && entry.clipboardPinnedOnly===true;
  // Recall changes the entire search context. Until its results arrive, old
  // rows must not be executable by a quick second Enter or double-click.
  for(const source of ['clipboard','app','web','memo','twofa']) {state[source+'Results']=[];state[source+'LoadedQuery']=null;}
  q.value=entry.query;
  handlers['input:input']?.();
  if(state.scope!=='web')queueClipboardRefresh(0);
  render();
  q.focus({preventScroll:true});q.setSelectionRange(q.value.length,q.value.length);
}


bind(document, "keydown", (e) => {
  // The searchable action dialog owns input, navigation and Escape. Its portal
  // is outside the search root; launcher shortcuts must not reach through it.
  if (document.querySelector('.fh-command-dialog')) return;
  if (document.querySelector('.clipboard-note-dialog,.clipboard-source-popup[data-open]')) return;
  // 组合输入期间不抢焦点：IME 的按键交给输入法，F6 也在之后才处理。
  const justCommittedComposition = e.key === "Enter" && performance.now() - searchCompositionEndedAt < 80;
  if (searchInputComposing || window.FlowHubShortcuts.isComposingKey(e) || justCommittedComposition) return;
  if (externalActivation && e.key!=="Escape") {e.preventDefault();return;}
  // The shared Dialog owns Escape, Enter and its focus trap while confirming.
  if (state.deletingClipboard) return;
  // 编辑副本时键盘归编辑框：Esc 取消、⌘↩ 保存，其余按键交给当前聚焦的控件，
  // 不再触发搜索导航、范围快捷键或隐藏窗口。
  if (state.editingClipboard) {
    if (e.key === "Escape") { e.preventDefault(); cancelClipboardEdit(); return; }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void saveClipboardEdit(); return; }
    return;
  }
  if (window.FlowHubShortcuts?.matches(e,'CommandOrControl+Shift+P')) {e.preventDefault();if(!e.repeat)requestCommands();return;}
  if (window.FlowHubShortcuts?.matches(e,'CommandOrControl+Shift+H')) {e.preventDefault();if(!e.repeat)requestQueryHistory();return;}
  if (e.key === "F6") { e.preventDefault(); focusResultAction(e.shiftKey ? -1 : 1); return; }
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === 'KeyI' || e.key.toLowerCase() === 'i')) {
    if(['app','page','web','web-add','clipboard','memo','twofa'].includes(matches()[state.index]?.type)) {e.preventDefault();if(!e.repeat)previewEvent('toggle');}
    return;
  }
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === 'KeyY' || e.key.toLowerCase() === 'y')) {
    const current = matches()[state.index];
    if (current?.type === 'clipboard' && (current.kind === 'image' || (current.kind === 'file' && current.fileType === 'image'))) {
      e.preventDefault();
      if (!e.repeat) root.dispatchEvent(new CustomEvent('flowhub:image-preview'));
    }
    return;
  }
  // 清除按钮使用原生 Enter/Space 激活；Tab 和 Escape 返回搜索框。
  if (e.target.closest?.('.search-clear') && ["Tab", "Escape"].includes(e.key)) {
    e.preventDefault(); returnToSearch(); return;
  }
  if (e.target.closest?.(".tool-action") && ["Enter"," ","Tab"].includes(e.key)) return;
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === "KeyK" || e.key.toLowerCase() === "k")) {
    e.preventDefault();
    returnToSearch();
    return;
  }
  if (e.key === "Escape") {
    e.preventDefault();
    if (!previewEvent('close')) return;
    // 焦点在结果操作栏里时先回到搜索框，再按一次才隐藏窗口。
    if (resultsEl.contains(document.activeElement) || document.activeElement?.closest('.search-preview,.search-footer')) { returnToSearch(); return; }
    if (window.weborg?.hideMain) void window.weborg.hideMain();
    else window.close();
    return;
  }
  const shortcutScope = scopeForShortcut(e);
  if (shortcutScope) {
    setScope(shortcutScope);
    e.preventDefault();
    return;
  }
  if (e.key === "Tab") {
    // 焦点已经在结果操作栏里：交给浏览器的顺序，Tab 不再切换范围。
    if (resultsEl.contains(document.activeElement) || document.activeElement?.closest('.search-preview,.search-footer')) return;
    e.preventDefault();
    if (!scopeTabHeld) {
      scopeTabHeld = true;
      scopeTabUsedWithArrow = false;
      scopeTabTapOffset = e.shiftKey ? -1 : 1;
    }
    q?.focus({ preventScroll: true });
    return;
  }
  if (scopeTabHeld && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    scopeTabUsedWithArrow = true;
    moveScope(e.key === "ArrowRight" ? 1 : -1);
    e.preventDefault();
    return;
  }
  const active = document.activeElement;
  const horizontal = (e.key === "ArrowLeft" || e.key === "ArrowRight") &&
    !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
  if (horizontal && state.scope === "clipboard") {
    const emptySearch = active === q && q.value === "" && state.query === "";
    const leavingPreview = e.key === "ArrowLeft" && active?.classList.contains("search-preview-body") &&
      window.getSelection()?.isCollapsed !== false;
    if ((emptySearch || leavingPreview) && matches()[state.index]?.kind === "text") {
      const mode = e.key === "ArrowRight" ? "open-text" : "close-text";
      if (e.repeat || !previewEvent(mode)) e.preventDefault();
      return;
    }
  }
  if (active !== q) return;
  const m = matches();
  // 剪贴板高频操作的快捷键：⌘D 置顶/取消置顶、⌘E 编辑副本、⇧↩ 纯文本粘贴。
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === "KeyD" || e.key.toLowerCase() === "d")) {
    const selected = m[state.index];
    if (selected?.type === "clipboard") { e.preventDefault(); void toggleClipboardPin(selected); }
    return;
  }
  if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === "KeyE" || e.key.toLowerCase() === "e")) {
    const selected = m[state.index];
    if (selected?.type === "clipboard") { e.preventDefault(); startClipboardEdit(selected); }
    return;
  }
  if (e.altKey && ["Backspace", "Delete"].includes(e.key)) {
    const selected = m[state.index];
    if (selected?.type === "clipboard" && document.documentElement.dataset.weborgReadonly !== "true") {
      requestClipboardDelete(selected);
      e.preventDefault();
      return;
    }
  }
  if (horizontal && q.value === "" && state.query === "" && m[state.index]?.usageSection) {
    const section=m[state.index].usageSection;
    let start=state.index,end=state.index+1;
    while(start>0 && m[start-1].usageSection===section)start--;
    while(end<m.length && m[end].usageSection===section)end++;
    const previous=state.index;
    state.index=Math.max(start,Math.min(end-1,state.index+(e.key==="ArrowRight"?1:-1)));
    state.usageColumn=state.index-start;
    resultInputMode("keyboard");
    if(state.index!==previous)revealUsageTile(m);
    e.preventDefault();return;
  }
  if (e.key === "ArrowDown") { resultInputMode("keyboard");moveVertical(m, 1); revealActiveResult(); if(state.index===m.length-1)requestResultsPage(); e.preventDefault(); }
  else if (e.key === "ArrowUp") { resultInputMode("keyboard");moveVertical(m, -1); revealActiveResult(); e.preventDefault(); }
  else if (e.key === "Enter") {
    const p = m[state.index];
    if (p) {
      if (e.shiftKey && p.type === "clipboard") { e.preventDefault(); void pasteClipboardPlain(p); }
      else choose(p);
    }
  }
});

bind(document, "keyup", (e) => {
  if (document.querySelector('.fh-command-dialog')) {scopeTabHeld=false;scopeTabUsedWithArrow=false;return;}
  if (e.key !== "Tab" || !scopeTabHeld) return;
  e.preventDefault();
  if (!scopeTabUsedWithArrow) moveScope(scopeTabTapOffset);
  scopeTabHeld = false;
  scopeTabUsedWithArrow = false;
  q?.focus({ preventScroll: true });
});

bind(window, "blur", () => {
  scopeTabHeld = false;
  scopeTabUsedWithArrow = false;
});

async function refreshClipboard({ append = false, deferRender = false, preserveSelection = false } = {}) {
  if (!pluginEnabled("clipboard") || (!["all", "clipboard"].includes(state.scope) && !prioritizesScope())) return;
  if (append && (state.clipboardLoading || !state.clipboardHasMore)) return;
  const token = ++clipboardSearchToken;
  const offset = append ? state.clipboardResults.length : 0;
  state.clipboardLoading = true;
  let targetIndex;
  if (!append) state.clipboardHasMore = true;
  if (append && !deferRender) render({ preserveScroll: true });
  try {
    const request={query:state.query,kind:state.scope==='clipboard'?state.clipboardKind:'all',source:state.scope==='clipboard'?state.clipboardSource ?? null:null,pinnedOnly:state.scope==='clipboard' && state.clipboardPinnedOnly===true,limit:CLIPBOARD_PAGE_SIZE,offset};
    const search = () => searchResultPage("clipboard", request, () => token === clipboardSearchToken);
    const records = await (window.flowhubSearchTiming ? window.flowhubSearchTiming.query("clipboard", search) : search());
    if (token !== clipboardSearchToken) return;
    setSourceError("clipboard");
    window.flowhubSearchTiming?.applied();
    const selected = preserveSelection ? matches()[state.index] : null;
    const selectedKey = selected ? resultSlotKey(selected) : null;
    const nextRecords = records || [];
    state.clipboardResults = append
      ? [...state.clipboardResults, ...nextRecords.filter((record) => !state.clipboardResults.some((current) => current.id === record.id))]
      : nextRecords;
    if (!state.query.trim() && !append && usesUnfilteredClipboard()) state.emptyResults.clipboard = nextRecords.slice();
    state.clipboardLoadedQuery = state.query;
    state.clipboardHasMore = nextRecords.length === CLIPBOARD_PAGE_SIZE;
    if (preserveSelection) {
      // Apply fresh ordering and retain the selected record, not its former row.
      allResultKeys = null;
      allInitialResults = [];
      const nextIndex = selectedKey ? matches().findIndex(item => resultSlotKey(item) === selectedKey) : -1;
      if (state.index !== Math.max(0, nextIndex)) targetIndex = Math.max(0, nextIndex);
      state.index = nextIndex >= 0 ? nextIndex : 0;
    }
    void hydrateClipboardAssets(nextRecords, token);
  } catch (error) {
    if (token === clipboardSearchToken) {
      if (!append) state.clipboardResults = [];
      state.clipboardHasMore = false;
      setSourceError("clipboard", errorMessage(error));
    }
  } finally {
    if (token === clipboardSearchToken) {
      state.clipboardLoading = false;
      if (!deferRender) render({ preserveScroll: true, targetIndex });
    }
  }
}

async function hydrateClipboardAssets(records, token) {
  if (!window.weborg?.loadClipboardAssets) return;
  const imageRecords = (records || []).filter((record) => record.kind === "image").slice(0, 6);
  const fileRecords = (records || []).filter((record) => record.kind === "file");
  const ids = [...imageRecords, ...fileRecords]
    .map((record) => Number(record.id))
    .filter(Number.isFinite);
  if (!ids.length) return;
  const assets = await window.weborg.loadClipboardAssets(ids).catch(() => ({}));
  if (token !== clipboardSearchToken) return;
  let changed = false;
  state.clipboardResults = state.clipboardResults.map((record) => {
    const asset = assets?.[String(record.id)];
    if (!asset || (!asset.imageUrl && !asset.fileIconUrl)) return record;
    changed = true;
    return { ...record, ...asset };
  });
  // Assets can arrive after the user scrolls or switches scopes. Never reset
  // their position for a background thumbnail/icon update.
  if (changed) render({ preserveScroll: true });
}

async function refreshApps({ append = false, deferRender = false, background = false, prefetch = false } = {}) {
  if (!pluginEnabled("app") || (!["all", "app"].includes(state.scope) && !prioritizesScope())) return;
  if (append && (state.appLoading || !state.appHasMore)) return;
  const token = ++appSearchToken;
  if (!append) appIconSearchToken += 1;
  const iconToken = appIconSearchToken;
  // Native app results include PNG data URLs; keep the first transfer small and
  // let the existing scroll pagination fetch the rest on demand.
  const pageSize = state.scope === "app" || prefetch ? APP_PAGE_SIZE : 3;
  const limit = background ? Math.max(pageSize, state.appResults.length) : pageSize;
  const offset = append ? state.appResults.length : 0;
  // Keep pagination responsive: metadata arrives first, native icons are filled in
  // asynchronously for the visible page.
  const includeIcons = false;
  state.appLoading = true;
  if (!append) state.appHasMore = true;
  if (append && !deferRender) render({ preserveScroll: true });
  try {
    const isCurrent = () => token === appSearchToken;
    const request = () => background ? applicationPages(state.query, limit, isCurrent)
      : searchResultPage("app", { query: state.query, limit, offset, includeIcons }, isCurrent);
    const applications = await (window.flowhubSearchTiming ? window.flowhubSearchTiming.query("app", request) : request());
    if (token !== appSearchToken) return;
    setSourceError("app");
    window.flowhubSearchTiming?.applied();
    const next = applications || [];
    const selected = background && matches()[state.index];
    const selectedKey = selected && resultSlotKey(selected);
    const existing = new Set(state.appResults.map((item) => item.path || item.id));
    state.appResults = append ? [...state.appResults, ...next.filter((item) => !existing.has(item.path || item.id))] : next;
    if (!state.query.trim() && !append) state.emptyResults.app = next.slice();
    const sameLoadedQuery = state.appLoadedQuery === state.query;
    state.appLoadedQuery = state.query;
    state.appLoadedLimit = append && sameLoadedQuery ? Math.max(state.appLoadedLimit, offset + limit) : limit;
    state.appHasMore = next.length === limit;
    if (selectedKey) {
      const index = matches().findIndex(item => resultSlotKey(item) === selectedKey);
      if (index >= 0) state.index = index;
    }
    void hydrateAppIcons(next, iconToken);
  } catch (error) {
    if (background) throw error;
    if (token === appSearchToken) {
      if (!append) state.appResults = [];
      state.appHasMore = false;
      setSourceError("app", errorMessage(error));
    }
  } finally {
    if (token === appSearchToken) {
      state.appLoading = false;
      if (!deferRender) render({ preserveScroll: append || background });
    }
  }
}

async function applicationPages(query, limit, isCurrent = () => true) {
  const applications = [];
  while (applications.length < limit) {
    // Native IPC caps each response at 100 rows; reconcile as many pages as
    // were already loaded rather than collapsing a scrolled list to page one.
    const count = Math.min(100, limit - applications.length);
    const next = await searchResultPage("app", { query, limit: count, offset: applications.length, includeIcons: false }, isCurrent);
    applications.push(...(next || []));
    if (!next || next.length < count) break;
  }
  return applications;
}

async function refreshApplicationCatalog() {
  if (!initialized || appCatalogRefreshing || !appCatalogDirty || !pluginEnabled("app")) return;
  appCatalogRefreshing = true;
  try {
    while (appCatalogDirty && !disposed) {
      appCatalogDirty = false;
      const revision = appCatalogRevision;
      const limit = state.scope === "app" && !state.query.trim() ? Math.max(APP_PAGE_SIZE, state.appResults.length) : APP_PAGE_SIZE;
      const applications = await applicationPages("", limit);
      if (disposed || revision !== appCatalogRevision) continue;
      // Refresh the next-show cache even while another scope/query is active.
      // Keep the existing rows visible until this replacement is ready.
      state.emptyResults.app = (applications || []).slice(0, APP_PAGE_SIZE);
      state.appLoadedQuery = null;
      if (!["all", "app"].includes(state.scope) && !prioritizesScope()) continue;
      const query = state.query, scope = state.scope;
      const selected = matches()[state.index];
      const selectedKey = selected && resultSlotKey(selected);
      allResultKeys = null;
      allInitialResults = [];
      allScopeRefreshToken += 1;
      if (query.trim()) {
        await refreshApps({ deferRender: true, background: true });
      } else {
        ++appSearchToken;
        state.appLoading = false;
        state.appResults = (applications || []).slice();
        state.appLoadedQuery = "";
        state.appLoadedLimit = limit;
        state.appHasMore = state.appResults.length === limit;
        void hydrateAppIcons(state.appResults, ++appIconSearchToken);
      }
      if (disposed || revision !== appCatalogRevision || query !== state.query || scope !== state.scope) continue;
      const selectedIndex = selectedKey ? matches().findIndex(item => resultSlotKey(item) === selectedKey) : -1;
      if (!query.trim() && selectedIndex >= 0) state.index = selectedIndex;
      render({ preserveScroll: true });
    }
  } catch {
    // Preserve cached content on an IPC failure and retry on the next show.
    appCatalogDirty = true;
  } finally { appCatalogRefreshing = false; }
}

async function hydrateAppIcons(applications, token) {
  await new Promise((resolve) => setTimeout(resolve, 90));
  if (token !== appIconSearchToken) return;
  const paths = (applications || []).filter(application => !application.iconUrl).map((application) => application.path).filter(Boolean);
  if (!paths.length || !window.weborg?.loadAppIcons) return;
  try {
    const icons = await window.weborg.loadAppIcons(paths);
    if (token !== appIconSearchToken) return;
    const update = (application) => {
      const iconUrl = icons?.[application.path];
      return iconUrl ? { ...application, iconUrl } : application;
    };
    state.appResults = state.appResults.map(update);
    state.emptyResults.app = state.emptyResults.app.map(update);
    render({ preserveScroll: true });
  } catch {}
}

async function refreshWeb({ append = false, deferRender = false } = {}) {
  if (!pluginEnabled("web") || (!["all", "web"].includes(state.scope) && !prioritizesScope())) return;
  if (append && (state.webLoading || !state.webHasMore)) return;
  const token = ++webSearchToken;
  const limit = state.scope === "web" ? PLUGIN_PAGE_SIZE : 12;
  const offset = append ? state.webResults.length : 0;
  state.webLoading = true;
  if (!append) state.webHasMore = true;
  if (append && !deferRender) render({ preserveScroll: true });
  try {
    const search = () => searchResultPage("web", { query: state.query, limit, offset }, () => token === webSearchToken);
    const pages = await (window.flowhubSearchTiming ? window.flowhubSearchTiming.query("web", search) : search());
    if (token !== webSearchToken) return;
    setSourceError("web");
    window.flowhubSearchTiming?.applied();
    const next = pages || [];
    const existing = new Set(state.webResults.map((item) => item.id || item.url));
    state.webResults = append ? [...state.webResults, ...next.filter((item) => !existing.has(item.id || item.url))] : next;
    if (!state.query.trim() && !append) state.emptyResults.web = next.slice();
    state.webLoadedQuery = state.query;
    state.webHasMore = next.length === limit;
  } catch (error) {
    if (token === webSearchToken) {
      if (!append) state.webResults = [];
      state.webHasMore = false;
      setSourceError("web", errorMessage(error));
    }
  } finally {
    if (token === webSearchToken) {
      state.webLoading = false;
      if (!deferRender) render({ preserveScroll: append });
    }
  }
}

async function refreshMemos({ append = false, deferRender = false } = {}) {
  if (!pluginEnabled("memo") || (!["all", "memo"].includes(state.scope) && !prioritizesScope())) return;
  if (append && (state.memoLoading || !state.memoHasMore)) return;
  const token = ++memoSearchToken;
  const limit = state.scope === "memo" ? PLUGIN_PAGE_SIZE : 12;
  const offset = append ? state.memoResults.length : 0;
  state.memoLoading = true;
  if (!append) state.memoHasMore = true;
  if (append && !deferRender) render({ preserveScroll: true });
  try {
    const search = () => searchResultPage("memo", { query: state.query, limit, offset }, () => token === memoSearchToken);
    const memos = await (window.flowhubSearchTiming ? window.flowhubSearchTiming.query("memo", search) : search());
    if (token !== memoSearchToken) return;
    setSourceError("memo");
    window.flowhubSearchTiming?.applied();
    const next = memos || [];
    const existing = new Set(state.memoResults.map((item) => item.id));
    state.memoResults = append ? [...state.memoResults, ...next.filter((item) => !existing.has(item.id))] : next;
    if (!state.query.trim() && !append) state.emptyResults.memo = next.slice();
    state.memoLoadedQuery = state.query;
    state.memoHasMore = next.length === limit;
  } catch (error) {
    if (token === memoSearchToken) {
      if (!append) state.memoResults = [];
      state.memoHasMore = false;
      setSourceError("memo", errorMessage(error));
    }
  } finally {
    if (token === memoSearchToken) {
      state.memoLoading = false;
      if (!deferRender) render({ preserveScroll: append });
    }
  }
}

async function refreshTwofa({ append = false, deferRender = false, live = false } = {}) {
  if (!pluginEnabled("twofa") || (!["all", "twofa"].includes(state.scope) && !prioritizesScope())) return;
  if (append && (state.twofaLoading || !state.twofaHasMore)) return;
  const includeMailAccounts = state.scope === "twofa";
  if (live && (state.twofaLoading || (!includeMailAccounts && state.twofaResults.length > PLUGIN_PAGE_SIZE))) return;
  const token = ++twofaSearchToken;
  const limit = includeMailAccounts ? PLUGIN_PAGE_SIZE : 12;
  const offset = append ? state.twofaResults.length : 0;
  state.twofaLoading = true;
  if (!append && !live) state.twofaHasMore = true;
  if (append && !deferRender) render({ preserveScroll: true });
  let changed = !live;
  try {
    const records = await searchResultPage("twofa", { query: state.query, limit, offset, ...(includeMailAccounts ? { includeMailAccounts: true } : {}) }, () => token === twofaSearchToken);
    if (token !== twofaSearchToken) return;
    const next = activeTwofaRecords(records || []);
    if (includeMailAccounts && !append && !state.query.trim()) emptyTwofaAccounts = next;
    const selected = live && includeMailAccounts ? twofaMatches()[state.index]?.id : null;
    const keepTail = live && includeMailAccounts && next.length === limit && state.twofaResults.length > limit;
    const existing = new Set((append ? state.twofaResults : next).map(item => item.id));
    const updated = append ? [...activeTwofaRecords(state.twofaResults), ...next.filter(item => !existing.has(item.id))]
      : keepTail ? [...next, ...state.twofaResults.slice(limit).filter(item => !existing.has(item.id))] : next;
    if (live) changed = state.twofaResults.length !== updated.length || updated.some((item, index) => {
      const previous = state.twofaResults[index];
      return item.id !== previous?.id || item.mailCodeId !== previous?.mailCodeId || item.mailHistoryKey !== previous?.mailHistoryKey || Boolean(item.credentialsMissing)!==Boolean(previous?.credentialsMissing);
    });
    changed = setSourceError("twofa") || changed;
    state.twofaResults = updated;
    if (selected != null) {
      const index = twofaMatches().findIndex((item) => item.id === selected);
      if (index >= 0) state.index = index;
    }
    state.twofaLoadedQuery = state.query;
    twofaLoadedAsAccounts = includeMailAccounts;
    if (!keepTail) state.twofaHasMore = next.length === limit;
  } catch (error) {
    if (token === twofaSearchToken) {
      if (!append && !live) state.twofaResults = [];
      state.twofaHasMore = false;
      changed = setSourceError("twofa", errorMessage(error)) || changed;
    }
  } finally {
    if (token === twofaSearchToken) {
      state.twofaLoading = false;
      if (!deferRender && changed) render({ preserveScroll: append || live });
      // An unchanged live response skips React rendering but still releases
      // a page request that was waiting for this source to finish.
      else if (!deferRender) resultsCommitted();
    }
  }
}

async function refreshUsage({ preservePages = false, startup = false } = {}) {
  if (state.scope === "clipboard" || state.query.trim()) return;
  const token = ++usageSearchToken;
  try {
    // Keep one complete usage snapshot and filter it client-side per scope.
    // This prevents a database/icon lookup on every Tab-based scope switch.
    const sections = await withDeadline(() => window.weborg.searchUsage("all"));
    if (token !== usageSearchToken || state.scope === "clipboard" || state.query.trim()) return;
    const previousSlots = preservePages && allResultKeys ? usageMatches().map(resultSlotKey) : null;
    state.usageSections = sections || { frequent: [], recent: [] };
    state.usageLoadedScope = "all";
    if (previousSlots) {
      const slots = usageMatches().map(resultSlotKey);
      if (slots.length === previousSlots.length && slots.every((slot, index) => slot === previousSlots[index])) {
        render({ preserveScroll: true });
        return;
      }
    }
    allResultKeys = null;
    if (!startup || allPaging) allScopeRefreshToken += 1;
    allPaging = false;
    allPagingOwner = null;
    render();
  } catch {}
}

async function refreshAllScopes({ prefetchApps = false } = {}) {
  if (state.scope !== "all") return;
  const token = ++allScopeRefreshToken;
  const query = state.query;
  let queued = false;
  const publish = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (token === allScopeRefreshToken && state.scope === "all" && state.query === query) render({ preserveScroll: true });
    });
  };
  await Promise.allSettled([
    refreshClipboard({ deferRender: true }),
    refreshApps({ deferRender: true, prefetch: prefetchApps }),
    refreshWeb({ deferRender: true }),
    refreshMemos({ deferRender: true }),
    refreshTwofa({ deferRender: true })
  ].map(task => task.finally(publish)));
  if (token !== allScopeRefreshToken || state.scope !== "all" || state.query !== query) return;
  render({ preserveScroll: true });
}

function refreshPrioritySources() {
  for (const id of combinedSources) {
    const stale = state[id + "LoadedQuery"] !== state.query || sourceErrors[id]
      || (id === "twofa" && twofaLoadedAsAccounts !== (state.scope === "twofa"));
    if (pluginEnabled(id) && !state[id + "Loading"] && stale) {
      void searchSources[id].refresh();
    }
  }
}

function queueClipboardRefresh(delay = 180, refreshEmpty = false) {
  clearTimeout(clipboardSearchTimer);
  const timingRun = window.flowhubSearchTiming?.capture();
  clipboardSearchTimer = setTimeout(() => {
    window.flowhubSearchTiming?.dispatch(timingRun);
    if (!state.query.trim() && !refreshEmpty) {
      if (state.scope === "clipboard") {
        if (state.clipboardLoadedQuery !== state.query && !state.clipboardLoading) void refreshClipboard();
      } else void refreshUsage({ preservePages: true });
      return;
    }
    if (refreshEmpty) {
      void refreshClipboard({ preserveSelection: true });
      return;
    }
    if (state.scope === "all") void refreshAllScopes();
    else if (prioritizesScope()) refreshPrioritySources();
    else {
      void refreshClipboard();
      void refreshApps();
      void refreshWeb();
      void refreshMemos();
      void refreshTwofa();
    }
    // Nonempty searches do not display usage cards; usage events refresh their cache.
  }, delay);
}

function queueWebInputSearch() {
  if (webInputSearchFrame) return;
  webInputSearchFrame = requestAnimationFrame(() => {
    webInputSearchFrame = null;
    window.flowhubSearchTiming?.dispatch(window.flowhubSearchTiming.capture());
    void refreshWeb();
  });
}

bind(q, "compositionstart", () => {
  searchInputComposing = true;
});
bind(q, "compositionend", () => {
  searchInputComposing = false;
  searchCompositionEndedAt = performance.now();
});
bind(q, "input", () => {
  previewEvent('reset');
  window.flowhubSearchTiming?.begin("input");
  state.editingClipboard = null;
  allResultKeys = null;
  allScopeRefreshToken += 1;
  invalidateClipboardPaging();
  invalidatePluginPaging();
  state.query = q.value;
  state.usageColumn = null;
  window.FlowHubTools.queryChanged(toolContext());
  queueDnsLookup();
  queueIpLookup();
  queueProxyLookup();
  if (!state.query.trim()) restoreEmptySearchResults();
  state.index = 0;
  const dedicatedWebSearch = state.scope === "web" && !prioritizesScope();
  if ((!dedicatedWebSearch || !state.query.trim()) && !inputRenderFrame) {
    inputRenderFrame = requestAnimationFrame(() => {
      inputRenderFrame = null;
      render();
    });
  }
  deferUncachedWebIcons();
  if (dedicatedWebSearch && state.query.trim()) {
    clearTimeout(clipboardSearchTimer);
    queueWebInputSearch();
  } else {
    queueClipboardRefresh();
  }
});
bind(resultsEl, "load", (event) => {
  const icon = event.target.closest?.("img[data-web-icon]");
  if (icon?.dataset.webIcon) loadedWebIcons.add(icon.dataset.webIcon);
}, true);
bind(resultsEl, "error", (event) => {
  const icon = event.target.closest?.("img[data-web-icon]");
  if (icon?.dataset.webIcon) failedWebIcons.add(icon.dataset.webIcon);
}, true);
bind(resultsEl, "scroll", () => {
  if (windowedResults && !windowRenderFrame) windowRenderFrame = requestAnimationFrame(() => { windowRenderFrame = 0; render({ preserveScroll: true }); });
  requestResultsPage();
});
// At the physical bottom a downward gesture may not emit another scroll event.
// Observe intent without cancelling the browser's normal wheel handling.
bind(resultsEl, "wheel", event => {if(event.deltaY>0)requestResultsPage();});

// A captured cold WKWebView sequence was mouseup -> mousedown, with no click.
// Navigation is reversible: activate on primary press instead of waiting for
// synthesized click. Keep click for keyboard/assistive activation; dedupe it.
function activateScopeControl(button) {
  if (button.dataset.scope) {
    if (state.scope !== button.dataset.scope) setScope(button.dataset.scope);
    else q?.focus({ preventScroll: true });
  } else if (button.dataset.clipboardKind) {
    if (state.clipboardKind !== button.dataset.clipboardKind) setClipboardKind(button.dataset.clipboardKind);
    else q?.focus({ preventScroll: true });
  }
}
function preserveSearchFocus(event) {
  const button = event.target.closest("[data-scope], [data-clipboard-kind]");
  if (event.button !== 0 || !button) return;
  event.preventDefault();
  activateScopeControl(button);
}


subscribe("onClipboardUpdated", () => {
  state.clipboardSourceRevision=(state.clipboardSourceRevision || 0)+1;
  invalidateClipboardPaging();
  state.clipboardLoadedQuery = null;
  allScopeRefreshToken += 1;
  queueClipboardRefresh(80, true);
});
subscribe("onUsageUpdated", () => { void refreshUsage(); });
subscribe("onApplicationsUpdated", () => {
  appCatalogRevision += 1;
  appCatalogDirty = true;
  ++appSearchToken;
  ++appIconSearchToken;
  state.appLoading = false;
  state.appLoadedQuery = null;
  void refreshApplicationCatalog();
});
// Selection is separate from execution. Looking at a result must never open
// an application or paste into the previously active application.
bind(resultsEl, "mousedown", (e) => {
  if(e.button !== 0 || e.target.closest('button,input,textarea,select,a,[contenteditable="true"]')) return;
  if(e.target.closest('.result')) e.preventDefault();
});
bind(resultsEl, "click", (e) => {
  const resultAction = e.target.closest("[data-result-action]");
  if (resultAction) {
    e.preventDefault(); e.stopPropagation();
    const { resultKey, resultIndex, resultAction: action } = resultAction.dataset;
    if (resultKey) executeAction(resultKey, "result", action);
    else {
      const item = matches()[Number(resultIndex)];
      if (item) void Promise.resolve(runResultAction(action, item));
    }
    return;
  }
  const clipAction = e.target.closest("[data-clipboard-action]");
  if (clipAction) {
    e.preventDefault(); e.stopPropagation();
    const item = state.clipboardResults.find(record => Number(record.id) === Number(clipAction.dataset.clipboardId));
    if (!item) return;
    const action = clipAction.dataset.clipboardAction;
    if(action === 'pin') void toggleClipboardPin(item);
    if(action === 'plain') void pasteClipboardPlain(item);
    if(action === 'edit') startClipboardEdit(item);
    if(action === 'note')requestClipboardNote({...item,type:'clipboard'});
    if(action === 'delete') requestClipboardDelete(item);
    if(action === 'edit-save') void saveClipboardEdit();
    if(action === 'edit-cancel') cancelClipboardEdit();
    return;
  }
  const action = e.target.closest('[data-tool-action]');
  if(action) {
    e.preventDefault(); e.stopPropagation();
    Promise.resolve(window.FlowHubTools.action(action.dataset.toolId,action.dataset.toolAction,action,toolContext())).catch(error=>showActionStatus(error.message||'操作失败'));
    return;
  }
  if(e.target.closest('button,input,textarea,select,a,[contenteditable="true"]')) return;
  const row = e.target.closest('.result');
  if(row && !externalActivation && !state.editingClipboard && !state.deletingClipboard) {
    selectResult(Number(row.dataset.i));
    q?.focus({preventScroll:true});
    previewEvent('selection');
  }
});
bind(resultsEl, 'dblclick', (e) => {
  if(e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || state.editingClipboard || state.deletingClipboard) return;
  if(e.target.closest('button,input,textarea,select,a,[contenteditable="true"]')) return;
  const row = e.target.closest('.result'), item = row && matches()[Number(row.dataset.i)];
  if(item) {e.preventDefault();choose(item);}
});
// Hover changes only the visual affordance. The selected result and preview
// stay put until an explicit click or keyboard navigation.
bind(resultsEl, 'mousemove', (e) => {
  if(externalActivation) return;
  const moved = resultPointerPosition && (e.clientX !== resultPointerPosition.x || e.clientY !== resultPointerPosition.y);
  resultPointerPosition = {x:e.clientX,y:e.clientY};
  if(root.dataset.resultInput !== 'keyboard' || moved) resultInputMode('pointer');
});

function cancelActivationFocus() {
  if (activationFocusFrame !== null) cancelAnimationFrame(activationFocusFrame);
  activationFocusFrame = null;
}
function focusSearch() {
  cancelActivationFocus();
  if (disposed || state.deletingClipboard || state.editingClipboard) return;
  q?.focus({preventScroll:true});
  if (!searchInputComposing) q?.select();
}
function restoreLauncherFocus() {
  if (disposed || document.hidden || !document.hasFocus()) return;
  const active = document.activeElement;
  const noteEditor=document.querySelector('.clipboard-note-dialog textarea');
  if(noteEditor){if(!active?.closest('.clipboard-note-dialog'))noteEditor.focus({preventScroll:true});return;}
  if (state.deletingClipboard) {
    if (!active?.closest('[role="dialog"]')) document.querySelector('[role="dialog"] button:not(:disabled)')?.focus({preventScroll:true});
    return;
  }
  if (state.editingClipboard) {
    if (!resultsEl.contains(active)) resultsEl.querySelector('.clipboard-editor')?.focus({preventScroll:true});
    return;
  }
  // Re-entering a key window must not select new typing, interrupt IME, or
  // take focus away from a menu, action button or another editable control.
  if (active === q || active?.closest('input,textarea,select,button,a[href],[contenteditable="true"],[role="dialog"],[role="menu"],.search-preview')) return;
  q?.focus({preventScroll:true});
}
function focusSearchAfterWindowActivation() {
  cancelActivationFocus();
  restoreLauncherFocus();
  activationFocusFrame = requestAnimationFrame(() => {
    activationFocusFrame = null;
    restoreLauncherFocus();
  });
}
function prepareForShow() {
  cancelActivationFocus();
  activationSession+=1;
  externalActivation=null;
  // Switching apps can hide the launcher while a draft or confirmation is
  // open. Resetting its query would unmount the editor but retain the edit
  // guard, leaving a visible launcher that cannot accept search input.
  if (state.editingClipboard || state.deletingClipboard || document.querySelector('.clipboard-note-dialog')) {
    restoreLauncherFocus();
    return;
  }
  previewEvent('reset');
  resultPointerPosition = null;
  resultInputMode("keyboard");
  state.usageColumn = null;
  void window.refreshSearchTiming?.();
  window.flowhubSearchTiming?.reset();
  allResultKeys = null;
  allInitialResults = [];
  allScopeRefreshToken += 1;
  clearTimeout(clipboardSearchTimer);
  if (q) q.value = "";
  state.query = "";
  window.FlowHubTools.queryChanged(toolContext());
  state.index = 0;
  clearTimeout(dnsSearchTimer);
  clearTimeout(proxySearchTimer);
  dnsSearchToken += 1;
  proxySearchToken += 1;
  state.dnsResult = null;
  state.proxyResult = null;
  clearTimeout(dnsSearchTimer);
  dnsSearchToken += 1;
  state.dnsResult = null;
  invalidateClipboardPaging({ resetPaging: false });
  invalidatePluginPaging({ resetPaging: false });
  restoreEmptySearchResults();
  resultsEl.scrollTop = 0;
  render();
  focusSearch();
  // Events can arrive while another scope is active, or just before this show
  // cancels its debounce. Paint the cache first, then reconcile with storage.
  state.clipboardLoadedQuery = null;
  void refreshClipboard();
  if (initialized) void reloadPluginScopes({ live: true });
  void refreshApplicationCatalog();
}
window.focusSearch = focusSearch;
window.restoreLauncherFocus = restoreLauncherFocus;
window.prepareForShow = prepareForShow;
bind(window, "focus", focusSearchAfterWindowActivation);
bind(window, "blur", cancelActivationFocus);
bind(document, "visibilitychange", () => {
  if (!document.hidden) focusSearchAfterWindowActivation();
  else cancelActivationFocus();
});
const twofaTimer = window.setInterval(() => {
  if (initialized && !document.hidden && document.hasFocus() && state.scope === "twofa") void refreshTwofa({live:true});
}, 2500);
cleanups.push(() => window.clearInterval(twofaTimer));
subscribe("onUpdateState", renderVersion);

// 初始加载
// Native data/index reads must not gate the first editable frame.
focusSearch();
async function initialize() {
  let stage = "读取配置";
  let plugins;
  try {
    const cfg = await withDeadline(() => window.weborg.getConfig());
    if (disposed) return;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("配置格式无效");
    stage = "读取搜索来源";
    plugins = await withDeadline(() => window.weborg.listPlugins());
    if (disposed) return;
    renderPluginScopes(plugins);
    setConfig(pendingConfig ?? cfg);
    pendingConfig = undefined;
  } catch (error) {
    const prefix = stage + "失败";
    const detail = errorMessage(error);
    startupError = detail.startsWith(prefix) ? detail : prefix + "：" + detail;
    render();
    return;
  }
  initialized = true;
  window.FlowHubTools.queryChanged(toolContext());
  clearTimeout(clipboardSearchTimer);
  const firstPages = refreshAllScopes({ prefetchApps: !state.query.trim() });
  const registration = refreshPluginRegistration(plugins, ++pluginRefreshRevision);
  const usage = refreshUsage({ startup: true });
  void withDeadline(() => window.weborg.getUpdateState()).then(update => {
    if (!disposed && !updateState) renderVersion(update);
  }).catch(() => {});
  render();
  void refreshApplicationCatalog();
  deferUncachedWebIcons(320);
  restoreLauncherFocus();
  await Promise.all([firstPages, registration, usage]);
}

function retryStartup() {
  if (disposed || initialized) return Promise.resolve();
  if (startupAttempt) return startupAttempt;
  startupError = "";
  startupAttempt = initialize().finally(() => { startupAttempt = null; });
  render();
  return startupAttempt;
}
const ready = retryStartup();

// Explicit native-only QA bridge. Reports contain counts/lengths, never values,
// URLs, commands, clipboard content or native process identities.
const diagnosticBridge = {
  ready,
  checkpoint() {
    const query = q.value, scope = state.scope;
    return () => { if (!disposed) { applyQuery(query); setScope(scope); } };
  },
  setQuery: applyQuery, setScope, refreshAll: refreshAllScopes, loadMore: loadMoreAll,
  hasTool: id => matches().some(item => item.toolId === id),
  resultsElement: () => resultsEl,
  inspect({details = false} = {}) {
    const sources = ['clipboard','app','web','memo','twofa'];
    const items = matches();
    return {
      initialized: initialized && !disposed,
      loading: sources.some(id => state[id+'Loading']), paging: allPaging,
      loaded: items.length, hasMore: initialized && allHasMore(),
      rows: resultsEl.querySelectorAll('.result').length,
      htmlChars: details ? resultsEl.outerHTML.length : undefined,
      sizes: details ? items.slice(0,120).map(item => ({type:item.type,content:String(item.content||'').length,
        preview:String(item.content||'').split('\n').slice(0,2).join('\n').length,
        description:String(item.description||'').length,title:String(item.title||'').length,
        icon:String(item.iconUrl||item.imageUrl||'').length})) : undefined,
      queriesCurrent: sources.map(id => ({source:id,current:state[id+'LoadedQuery']===state.query,
        hasMore:state[id+'HasMore'],count:state[id+'Results'].length}))
    };
  }
};
if (window.__TAURI__?.core?.invoke) window.FlowHubSearchDiagnostics = diagnosticBridge;

// Synthetic harness only: fixture owns the adapter and native access is absent.
// No state, records, keys, or native diagnostic bridge cross this boundary.
const fixture = !window.__TAURI__ && window.FlowHubSearchFixture?.api === window.weborg
  ? window.FlowHubSearchFixture : null;
if (fixture) {
  const refreshers = {clipboard:refreshClipboard,app:refreshApps,web:refreshWeb,memo:refreshMemos,twofa:refreshTwofa};
  const fixtureBridge = Object.freeze({
    ready,
    async reset() {
      await ready;
      if (disposed || !initialized) throw new Error('fixture-not-ready');
      clearTimeout(clipboardSearchTimer);
      invalidateClipboardPaging(); invalidatePluginPaging(); ++allScopeRefreshToken;
      allResultKeys = null; allInitialResults = []; allPaging = false;
      state.query = ''; q.value = ''; state.scope = 'all'; state.index = 0;
      state.editingClipboard = null;
      for (const id of Object.keys(refreshers)) {
        state[id+'Results'] = []; state.emptyResults[id] = [];
        state[id+'LoadedQuery'] = null; state[id+'HasMore'] = true;
      }
      window.FlowHubTools.queryChanged(toolContext());
      await refreshAllScopes();
    },
    select(index) {
      state.index = Math.max(0, Math.min(matches().length-1, Number(index) || 0));
      revealActiveResult();
    },
    reopen: prepareForShow,
    async loadMore() {
      if (combinedResults()) await loadMoreAll();
      else await refreshers[state.scope]?.({append:true});
    },
    inspect() {
      const items = matches();
      return {initialized:initialized && !disposed,scope:state.scope,
        loading:Object.keys(refreshers).some(id=>state[id+'Loading']) || allPaging,
        loaded:items.length,unique:new Set(items.map(resultKey)).size,
        hasMore:combinedResults()?allHasMore():Boolean(state[state.scope+'HasMore'])};
    }
  });
  fixture.connect(fixtureBridge);
  cleanups.push(() => fixture.disconnect(fixtureBridge));
}


if (window.weborg.getLauncherPinned) window.weborg.getLauncherPinned().then(value => {launcherPinned=value;render({preserveScroll:true});}).catch(()=>{});
return { ready, retryStartup, handlers, state, resultWindow, render, resultsCommitted, returnToSearch, executeAction, requestCommands, requestQueryHistory, recallQuery, setScope, setClipboardKind, setClipboardFilters, refreshClipboard:()=>refreshClipboard({preserveSelection:true}), selectResult, preserveSearchFocus, activateScopeControl, confirmClipboardDelete, cancelClipboardDelete,
  togglePin: async () => {try {launcherPinned=await window.weborg.setLauncherPinned(!launcherPinned);render({preserveScroll:true});return true;} catch(error){showActionStatus(error.message);return false;}},
  dispose() {
    disposed=true; cleanups.forEach(fn=>fn());
    cancelActivationFocus();
    invalidateClipboardPaging(); invalidatePluginPaging(); ++allScopeRefreshToken; ++usageSearchToken; ++dnsSearchToken; ++ipSearchToken; ++proxySearchToken;
    [clipboardSearchTimer,dnsSearchTimer,ipSearchTimer,proxySearchTimer,actionStatusTimer,webIconTimer].forEach(clearTimeout);
    [inputRenderFrame,webInputSearchFrame,windowRenderFrame,pageResumeFrame,usageRevealFrame].forEach(cancelAnimationFrame);
    pageIntent=null;
    window.FlowHubTools.queryChanged({...toolContext(),enabled:()=>false,query:''});
    for (const id of ['dns','cloudflare','proxy','timestamp','jwt','ip','calculator']) window.FlowHubTools.unregister(id);
    if(window.focusSearch===focusSearch) delete window.focusSearch;
    if(window.restoreLauncherFocus===restoreLauncherFocus) delete window.restoreLauncherFocus;
    if(window.prepareForShow===prepareForShow) delete window.prepareForShow;
    if(window.FlowHubSearchDiagnostics===diagnosticBridge) delete window.FlowHubSearchDiagnostics;
  }
};
};
