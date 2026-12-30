// Tauri 适配层：保留现有页面和 window.weborg 接口，替换原生能力的实现。
if (!window.weborg && window.__TAURI__?.core?.invoke) {
  document.documentElement.dataset.weborgRuntime = "tauri";
  document.documentElement.dataset.weborgPage = location.pathname.includes("settings") ? "settings" : "search";
  const runtimeMode = document.getElementById("runtimeMode");
  if (runtimeMode) runtimeMode.textContent = "FlowHub";

  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const configListeners = new Set();
  const clipboardListeners = new Set();
  const applicationListeners = new Set();
  const usageListeners = new Set();
  const updateListeners = new Set();
  const webProbeListeners = new Set();
  let configCache = null;
  let webPageIndex = null;
  let pluginsPromise = null;
  const applicationIconCache = new Map();
  const applicationIconInflight = new Map();
  let applicationIconRevision = 0;

  function cloneValue(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function flattenPages(nodes, path = []) {
    return (nodes || []).flatMap((node) => {
      const nextPath = [...path, { id: node.id, title: node.title, icon: node.icon || "" }];
      const current = node.url ? [{ ...node, type: "page", path: nextPath, breadcrumb: nextPath.map((entry) => entry.title).join(" / ") }] : [];
      return [...current, ...flattenPages(node.children || [], nextPath)];
    });
  }

  async function ensureConfig() {
    if (!configCache) {
      const loaded = await invoke("get_config");
      // A save/config-location event may publish a newer snapshot in flight.
      if (!configCache) configCache = loaded;
    }
    return configCache;
  }

  async function getConfig() {
    return cloneValue(await ensureConfig());
  }

  async function indexedWebPages() {
    if (!webPageIndex) {
      await ensureConfig();
      if (!webPageIndex) webPageIndex = window.FlowHubWebSearch.createWebPageIndex(flattenPages(configCache.plugins?.web?.settings?.items || []));
    }
    return webPageIndex;
  }

  async function listPlugins() {
    if (!pluginsPromise) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      pluginsPromise = fetch("/plugins.json", { cache: "no-store", signal: controller.signal }).then(response => {
        if (!response.ok) throw new Error(`读取插件清单失败：${response.status}`);
        return response.json();
      }).then(plugins => {
        if (!Array.isArray(plugins)) throw new Error("插件清单格式无效");
        return plugins;
      }).catch(error => {
        pluginsPromise = null;
        throw error;
      }).finally(() => clearTimeout(timer));
    }
    const [plugins, config] = await Promise.all([pluginsPromise, ensureConfig()]);
    return plugins.map((plugin) => ({
      ...plugin,
      available: ["web", "clipboard", "app", "memo", "tools"].includes(plugin.id)
        || (plugin.requiresInstallation === true && plugin.searchable === true),
      enabled: config.plugins?.[plugin.id]?.enabled ?? plugin.defaultEnabled !== false
    }));
  }

  async function pluginSearch(id, request = {}) {
    const plugin = (await listPlugins()).find((entry) => entry.id === id);
    if (!plugin?.available) throw new Error(`当前版本暂不支持插件：${id}`);
    if (!plugin.enabled) throw new Error(`插件未启用：${id}`);
    const query = String(request.query || "").trim();
    const limit = Math.max(1, Number(request.limit) || 12);
    const offset = Math.max(0, Number(request.offset) || 0);
    if (id === "clipboard") {
      return invoke("search_clipboard", { query, kind: request.kind || "all", limit, offset, source:request.source ?? null, pinnedOnly:request.pinnedOnly===true });
    }
    if (id === "app") {
      return (await invoke("search_applications", { query, limit, offset, includeIcons: request.includeIcons !== false })).map((record) => ({ ...record, pluginId: id }));
    }
    if (id === "web") {
      const pages = await indexedWebPages();
      return pages.search(query, limit, offset)
        .map((record) => ({ ...record, pluginId: id }));
    }
    if (id === "memo") {
      const config = await getConfig();
      const configuredItems = config.plugins?.memo?.settings?.items;
      const items = Array.isArray(configuredItems) ? configuredItems : window.FlowHubMemoCatalog.cloneDefaults();
      return window.FlowHubMemoCatalog.rankMemos(items, query, limit, offset)
        .map((record) => ({ ...record, pluginId: id }));
    }
    if (plugin.requiresInstallation && plugin.searchable) {
      const params = id === "twofa"
        ? { query: query.replace(/^2fa(?:\s+|$)/i, "").trim(), limit, offset, includeMailAccounts: request.includeMailAccounts === true }
        : { query, limit, offset };
      return (await invoke("plugin_search_call", { id, method: "search", params }))
        .map((record) => ({ ...record, pluginId: id }));
    }
    return [];
  }

  async function loadAppIcons(paths = []) {
    const uniquePaths = [...new Set((paths || []).filter(Boolean))];
    if (!uniquePaths.length) return {};
    const missingPaths = uniquePaths.filter((path) => !applicationIconCache.has(path) && !applicationIconInflight.has(path));
    if (missingPaths.length) {
      const revision = applicationIconRevision;
      const request = invoke("load_application_icons", { paths: missingPaths }).catch(() => ({}));
      for (const path of missingPaths) {
        const pending = request
          .then((icons) => {
            const icon = icons?.[path] || "";
            if (icon && revision === applicationIconRevision) applicationIconCache.set(path, icon);
            return icon;
          })
          .finally(() => {
            if (applicationIconInflight.get(path) === pending) applicationIconInflight.delete(path);
          });
        applicationIconInflight.set(path, pending);
      }
    }
    const entries = await Promise.all(uniquePaths.map(async (path) => [path, applicationIconCache.get(path) || await applicationIconInflight.get(path) || ""]));
    return Object.fromEntries(entries.filter(([, icon]) => icon));
  }

  async function lookupDns(hostname) {
    const queries = await Promise.allSettled(["A", "AAAA"].map(async (type) => {
      const response = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=${type}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`DNS 查询失败：${response.status}`);
      return response.json();
    }));
    const answers = queries
      .filter((query) => query.status === "fulfilled")
      .flatMap((query) => query.value?.Answer || []);
    if (!answers.length && queries.every((query) => query.status !== "fulfilled")) throw new Error("DNS 查询失败");
    const unique = [...new Map(answers.map((answer) => [`${answer.name || ""}|${answer.type}|${answer.data || ""}`, answer])).values()];
    return { ...(queries.find((query) => query.status === "fulfilled")?.value || {}), Answer: unique };
  }

  async function lookupLocalIp(onProgress, options) {
    return window.FlowHubLookupPublicIp(onProgress, options);
  }

  function normalizeIpLocation(body) {
    return {
      ip: body?.ip || "",
      version: body?.version || body?.type || "",
      city: body?.city || "",
      region: body?.region || "",
      country_name: body?.country_name || body?.country || "",
      org: body?.org || body?.connection?.org || body?.connection?.isp || "",
      asn: body?.asn || body?.connection?.asn || "",
      timezone: typeof body?.timezone === "string" ? body.timezone : body?.timezone?.id || ""
    };
  }

  async function lookupIp(ip) {
    const address = String(ip || "").trim();
    if (!address) throw new Error("IP 地址为空");
    const encoded = encodeURIComponent(address);
    const providers = [
      `https://ipwho.is/${encoded}`,
      `https://ipapi.co/${encoded}/json/`
    ];
    let lastError = "IP 查询失败";
    for (const endpoint of providers) {
      try {
        const response = await fetch(endpoint, { cache: "no-store", signal: AbortSignal.timeout(6000) });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || body?.error || body?.success === false) {
          lastError = body?.reason || body?.message || `IP 查询失败：${response.status}`;
          continue;
        }
        return normalizeIpLocation(body);
      } catch (error) {
        lastError = error?.message || lastError;
      }
    }
    throw new Error(lastError);
  }

  async function inspectCloudflare(hostname) {
    return invoke("inspect_cloudflare", { hostname: String(hostname || "").trim() });
  }

  async function lookupProxy() {
    const config = await getConfig();
    const adapter = config?.plugins?.tools?.settings?.proxyAdapter || "auto";
    const details = await invoke("get_proxy_info", { adapter });
    try {
      const ip = await lookupLocalIp();
      return { ...details, egressIp: ip?.ipv4 || ip?.ipv6 || "" };
    } catch {
      return details;
    }
  }

  async function pluginAction(id, action, payload = {}) {
    if (id === "clipboard" && action === "activate") return invoke("activate_clipboard", { id: Number(payload.id) });
    if (id === "clipboard" && action === "plain") return invoke("paste_clipboard_text", { id: Number(payload.id) });
    if (id === "clipboard" && action === "pin") {
      return invoke("pin_clipboard", { id: Number(payload.id), pinned: payload.pinned === true });
    }
    if (id === "clipboard" && action === "edit") {
      return invoke("edit_clipboard", { id: Number(payload.id), content: String(payload.content ?? "") });
    }
    if (id === "clipboard" && ["menu", "delete"].includes(action)) {
      if (document.documentElement.dataset.weborgReadonly === 'true') return {ok:false,readonly:true,reason:'浏览器预览不能删除剪贴板记录'};
      if (payload.confirmed !== true) return {ok:false,cancelled:true,reason:'删除剪贴板记录需要明确确认'};
      if (!Number.isSafeInteger(Number(payload.id)) || Number(payload.id) <= 0) return {ok:false,reason:'剪贴板记录编号无效'};
      return invoke("delete_clipboard", { id: Number(payload.id) });
    }
    if (id === "twofa" && action === "activate") {
      const params = payload.source === "mail" ? { source: "mail", id: payload.id } : { name: payload.id || payload.title };
      return invoke("plugin_search_call", { id, method: "activate", params: { ...params, paste: payload.paste === true } });
    }
    if (action !== "activate") return { ok: false, reason: `插件 ${id} 不支持操作 ${action}` };
    const result = await invoke("activate_target", { pluginId: id, payload });
    if (result?.ok && ["app", "web"].includes(id)) usageListeners.forEach((listener) => listener());
    return result;
  }

  async function previewVerificationCode(item) {
    const params = item.source === "mail" ? { source: "mail", id: item.id } : { name: item.id || item.title };
    return invoke("plugin_search_call", { id: "twofa", method: "preview", params });
  }

  async function previewMailCodeHistory(accountId, currentCodeId) {
    return invoke("plugin_search_call", { id: "twofa", method: "mail_history", params: { accountId, currentCodeId } });
  }

  window.weborg = {
    getConfig,
    async saveConfig(config) {
      const result = await invoke("save_config", { config });
      if (result?.ok && result.config) {
        configCache = cloneValue(result.config);
        webPageIndex = null;
        configListeners.forEach((listener) => listener(cloneValue(configCache)));
      }
      return result;
    },
    listPlugins,
    pluginSearch,
    loadAppIcons,
    loadClipboardAssets: (ids = [], { includeFilePreview = false } = {}) =>
      invoke("load_clipboard_assets", { ids, includeFilePreview }),
    openClipboardImagePreview: (items = [], index = 0) =>
      invoke("open_clipboard_image_preview", { items, index }),
    warmClipboardImagePreview: () =>
      invoke("warm_clipboard_image_preview"),
    copyText: (text) => invoke("copy_text", { text: String(text) }),
    lookupDns,
    runNetworkDiagnostic: (kind, target, head) => invoke("run_network_diagnostic", { kind, target, head }),
    inspectPort: (port) => invoke("inspect_port", { port }),
    terminatePortProcess: (port, pid, identity) => invoke("terminate_port_process", { port, pid, identity }),
    lookupLocalIp,
    lookupIp,
    inspectCloudflare,
    lookupProxy,
    pluginAction,
    previewVerificationCode,
    previewMailCodeHistory,
    listClipboardSources: () => invoke("clipboard_sources"),
    setClipboardNote: (id,note,expectedNote) => document.documentElement.dataset.weborgReadonly==='true'?Promise.resolve({ok:false,reason:'只读预览不能修改备注'}):invoke("set_clipboard_note",{id:Number(id),note:String(note),expectedNote:String(expectedNote)}),
    getLauncherPinned: () => invoke("get_launcher_pinned"),
    setLauncherPinned: (pinned) => invoke("set_launcher_pinned", { pinned }),
    hideMain: () => invoke("hide_main_window"),
    searchUsage: (scope = "all") => invoke("search_usage", { scope }),
    closeSettings: () => invoke("close_settings"),
    openSettings: (options = {}) => invoke("open_settings", { initialUrl: options.initialUrl || null, initialModule: options.initialModule || null }),
    listLauncherPlugins: () => invoke("launcher_plugin_entries"),
    openAccessibilitySettings: () => invoke("open_accessibility_settings"),
    getMenuBarManagementState: () => invoke("get_menu_bar_management_state"),
    requestMenuBarManagementPermission: () => invoke("request_menu_bar_management_permission"),
    listMenuBarItems: () => invoke("list_menu_bar_items"),
    setMenuBarItemHidden: (windowId, hidden) => invoke("set_menu_bar_item_hidden", { windowId, hidden }),
    getConfigPathInfo: () => invoke("get_config_path_info"),
    listConfigHistory: () => invoke("list_config_history"),
    previewConfigHistory: (id) => invoke("preview_config_history", { id }),
    restoreConfigHistory: (id) => invoke("restore_config_history", { id }),
    exportConfig: (scope) => invoke("export_config", { scope }),
    pickConfigImport: () => invoke("pick_config_import"),
    pickWebImport: () => invoke("pick_web_import"),
    probeWebLinks: (items, concurrency, runId) => invoke("probe_web_links", { items, concurrency, runId }),
    chooseConfigPath: () => invoke("choose_config_path"),
    openConfigPath: () => invoke("open_config_path"),
    getClipboardStorageInfo: () => invoke("get_storage_info"),
    chooseClipboardStorage: () => invoke("choose_storage_path"),
    openClipboardStorage: () => invoke("open_storage_path"),
    logUpdateEvent: (event, details = {}) => invoke("log_update_event", { event, details }),
    getUpdateState: () => invoke("get_update_state"),
    getDiagnosticsState: () => invoke("get_diagnostics_state"),
    setDiagnosticsEnabled: (value) => invoke("set_diagnostics_enabled", { value }),
    sampleDiagnostics: () => invoke("sample_diagnostics"),
    clearDiagnostics: () => invoke("clear_diagnostics"),
    sendTestNotification: () => invoke("send_test_notification"),
    toggleMenuBarItems: (expectedCollapsed) => invoke("toggle_menu_bar_items", {expectedCollapsed}),
    openSystemMenuBarSettings: () => invoke("open_system_menu_bar_settings"),
    menuBarAppVisibility: (change = null) => invoke("menu_bar_app_visibility", {change}),
    setMenuBarPluginHidden: (id, hidden) => invoke("plugin_status_api", {id, action:"save", payload:{tray:!hidden}}),
    checkForUpdates: () => invoke("check_for_updates"),
    downloadUpdate: () => invoke("download_update"),
    downloadAndInstallUpdate: () => invoke("download_and_install_update"),
    quitAndInstallUpdate: () => invoke("quit_and_install_update"),
    onConfig(listener) { configListeners.add(listener); return () => configListeners.delete(listener); },
    onClipboardUpdated(listener) { clipboardListeners.add(listener); return () => clipboardListeners.delete(listener); },
    onApplicationsUpdated(listener) { applicationListeners.add(listener); return () => applicationListeners.delete(listener); },
    onUsageUpdated(listener) { usageListeners.add(listener); return () => usageListeners.delete(listener); },
    onUpdateState(listener) { updateListeners.add(listener); return () => updateListeners.delete(listener); },
    onWebProbeProgress(listener) { webProbeListeners.add(listener); return () => webProbeListeners.delete(listener); }
  };

  void listen("flowhub:config", (event) => {
    const next = event.payload?.config || event.payload;
    if (!next) return;
    configCache = cloneValue(next);
    webPageIndex = null;
    configListeners.forEach((listener) => listener(cloneValue(configCache), event.payload?.query || ""));
  });
  void listen("flowhub:usage-updated", () => usageListeners.forEach((listener) => listener()));
  void listen("flowhub:clipboard-updated", () => clipboardListeners.forEach((listener) => listener()));
  void listen("flowhub:applications-updated", () => {
    applicationIconRevision += 1;
    applicationIconCache.clear();
    applicationIconInflight.clear();
    applicationListeners.forEach((listener) => listener());
  });
  void listen("flowhub:update-state", (event) => updateListeners.forEach((listener) => listener(event.payload)));
  void listen("flowhub:web-probe-progress", (event) => webProbeListeners.forEach((listener) => listener(event.payload)));
}
