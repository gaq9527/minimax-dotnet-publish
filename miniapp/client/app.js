(function () {
  "use strict";
  var hostApi = window.miniapp || null;
  var $ = function (id) { return document.getElementById(id); };
  var VIEW_KEY = "dotnet-publish.view.v1";
  var PRESET_MAP = {
    "framework-dependent": { deploymentMode: "framework-dependent", singleFile: false, aot: false },
    "self-contained": { deploymentMode: "self-contained", singleFile: false, aot: false },
    "single-file": { deploymentMode: "framework-dependent", singleFile: true, aot: false },
    "single-file-sc": { deploymentMode: "self-contained", singleFile: true, aot: false },
    "aot": { deploymentMode: "self-contained", singleFile: false, aot: true }
  };

  var state = {
    env: null, projects: [], solutions: [], selectedSlnPath: "__ALL__", selected: null, planProject: null, profiles: [],
    scanSeq: 0, autoFollow: true, workspaceRoots: [], currentChatDir: "", rootMemory: {}, rootHistory: [], followBusy: false, followSeq: 0,
    plan: null, planTimer: null, planSeq: 0, planInputKey: "",
    run: { runId: null, running: false, starting: false, timer: null, cancelTimer: null, pollFailures: 0, cancelRequested: false, logText: "", startedAt: 0, projectName: "", lastStatus: null, authPausedRunId: null },
    logFilter: "all", history: [],
    themeMode: "system", hostTheme: null, windowMode: "inline", authExpired: false,
    restoringDraft: null, modalOnClose: null, lastFocused: null, profileSeq: 0, modalSeq: 0, pollSeq: 0
  };

  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function fmtBytes(n) {
    var v = Number(n || 0);
    if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(2) + " MB";
    if (v >= 1024) return (v / 1024).toFixed(1) + " KB";
    return v + " B";
  }
  function fmtDuration(ms) {
    var s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s < 60) return s + " 秒";
    var m = Math.floor(s / 60); return m + " 分 " + (s % 60) + " 秒";
  }
  function fmtTime(ts) {
    if (!ts) return "—";
    try { return new Date(ts).toLocaleString("zh-CN", { hour12: false }); } catch (e) { return String(ts); }
  }
  function basename(p) { var parts = String(p || "").split(/[\\/]/); return parts[parts.length - 1] || ""; }
  function dirname(p) { var s = String(p || "").replace(/[\\/]+$/, ""); var idx = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/")); return idx > 0 ? s.slice(0, idx) : s; }

  function showToast(msg, type) {
    var region = $("toast-region");
    while (region.children.length >= 4) region.removeChild(region.firstChild);
    var el = document.createElement("div");
    el.className = "toast " + (type || "");
    el.textContent = String(msg || "");
    el.addEventListener("click", function () { el.remove(); });
    region.appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 4600);
  }

  // 后端进程重启/重新拉起后，宿主签发的 per-run 凭证会更新，旧页面所有请求会收到 401。
  // 注意：在页面内 location.reload() 会拿到 401 空响应导致白屏，必须由用户点宿主刷新或重新打开 board。
  function handleAuthExpired() {
    if (state.authExpired) return;
    state.authExpired = true;
    if (state.run && state.run.running) {
      state.run.authPausedRunId = state.run.runId;
      stopRunPolling();
      $("btn-cancel").hidden = true;
      $("run-progress").hidden = true;
      $("nuget-status-box").hidden = true;
      $("run-status-pill").textContent = "连接已中断";
      $("run-status-pill").className = "pill warn";
    }
    $("auth-expired-banner").hidden = false;
    if (typeof updatePublishButton === "function") updatePublishButton();
    showToast("后端服务已重启，请按顶部黄色提示条指引刷新标签页以恢复连接", "error");
  }

  $("btn-auth-retry").addEventListener("click", async function () {
    var btn = $("btn-auth-retry");
    btn.disabled = true; btn.textContent = "正在检测…";
    try {
      var res = await fetch("/api/env", { method: "GET" });
      if (res.status === 401) {
        showToast("连接仍未恢复：请点击本标签页标题栏的「刷新」图标（或由 Agent 重新打开工具）", "error");
      } else if (res.ok) {
        state.authExpired = false;
        $("auth-expired-banner").hidden = true;
        updatePublishButton();
        showToast("连接已恢复", "success");
        var resumeRunId = state.run.authPausedRunId;
        state.run.authPausedRunId = null;
        if (resumeRunId) startRunPolling(resumeRunId, state.run.projectName, state.run.startedAt);
        loadHistory();
        refreshPlan();
      }
    } catch (e) {
      showToast("检测失败，请点击标签页的宿主刷新按钮", "error");
    } finally {
      btn.disabled = false; btn.textContent = "重试检测连接";
    }
  });

  async function request(path, method, body) {
    var opts = { method: method || "GET", headers: {} };
    if (body !== undefined) { opts.headers["content-type"] = "application/json"; opts.body = JSON.stringify(body); }
    var res = await fetch(path, opts);
    if (res.status === 401) {
      handleAuthExpired();
      var ae = new Error("连接凭证已失效（后端服务已重启），请按顶部提示刷新标签页恢复");
      ae.authExpired = true;
      throw ae;
    }
    if (!res.ok) throw new Error("请求失败（HTTP " + res.status + "）");
    var data = await res.json();
    if (data && data.ok === false && typeof data.error === "string" && data.error) throw new Error(data.error);
    return data;
  }
  var apiGet = function (p) { return request(p, "GET"); };
  var apiPost = function (p, b) { return request(p, "POST", b || {}); };

  // ---------- 模态弹窗（Esc / 遮罩关闭 / Tab 圈定 / 焦点还原） ----------
  function focusableIn(root) {
    return Array.prototype.slice.call(root.querySelectorAll("button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex=\"-1\"])")).filter(function (el) { return el.offsetParent !== null; });
  }
  function setBackgroundInert(on) {
    var shell = document.querySelector(".app-shell");
    if (shell) { try { shell.inert = !!on; } catch (e) {} }
  }
  function openModal(opts) {
    var backdrop = $("modal-backdrop");
    var alreadyOpen = !backdrop.hidden;
    // 每次 openModal 都是新实例：递增代次使旧实例未完成的 async onClick 回调失效，避免误关新弹窗
    var myModalSeq = ++state.modalSeq;
    if (!alreadyOpen) state.lastFocused = document.activeElement;
    $("modal-title").textContent = opts.title || "详情";
    $("modal-body").innerHTML = opts.html || "";
    $("modal-dialog").classList.toggle("wide", !!opts.wide);
    var footer = $("modal-footer");
    footer.innerHTML = "";
    var buttons = opts.buttons && opts.buttons.length ? opts.buttons : [{ label: "关闭", kind: "secondary" }];
    buttons.forEach(function (b) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn " + (b.kind || "secondary");
      btn.textContent = b.label;
      btn.addEventListener("click", async function () {
        if (typeof b.onClick !== "function") { closeModal(); return; }
        btn.disabled = true;
        try {
          var r = await b.onClick(btn);
          if (myModalSeq !== state.modalSeq || backdrop.hidden) return;
          if (r !== false) closeModal(); else btn.disabled = false;
        } catch (err) {
          if (myModalSeq === state.modalSeq && !backdrop.hidden) btn.disabled = false;
          showToast(err && err.message ? err.message : String(err), "error");
        }
      });
      footer.appendChild(btn);
    });
    state.modalOnClose = typeof opts.onClose === "function" ? opts.onClose : null;
    backdrop.hidden = false;
    document.body.style.overflow = "hidden";
    setBackgroundInert(true);
    var focusTarget = opts.initialFocus ? document.querySelector(opts.initialFocus) : null;
    if (!focusTarget) focusTarget = focusableIn($("modal-dialog"))[0] || $("modal-close");
    setTimeout(function () { if (myModalSeq === state.modalSeq) { try { focusTarget.focus(); } catch (e) {} } }, 20);
  }
  function closeModal() {
    var backdrop = $("modal-backdrop");
    if (backdrop.hidden) return;
    state.modalSeq++;
    backdrop.hidden = true;
    document.body.style.overflow = "";
    setBackgroundInert(false);
    $("modal-body").innerHTML = "";
    $("modal-footer").innerHTML = "";
    var cb = state.modalOnClose; state.modalOnClose = null;
    if (cb) { try { cb(); } catch (e) {} }
    if (state.lastFocused && typeof state.lastFocused.focus === "function") {
      try { state.lastFocused.focus(); } catch (e) {}
    }
  }
  $("modal-close").addEventListener("click", closeModal);
  var modalDownOnBackdrop = false;
  $("modal-backdrop").addEventListener("mousedown", function (e) { modalDownOnBackdrop = (e.target === $("modal-backdrop")); });
  $("modal-backdrop").addEventListener("click", function (e) {
    if (e.target === $("modal-backdrop") && modalDownOnBackdrop) closeModal();
    modalDownOnBackdrop = false;
  });
  document.addEventListener("keydown", function (e) {
    var backdrop = $("modal-backdrop");
    if (backdrop.hidden) return;
    if (e.key === "Escape") { e.preventDefault(); closeModal(); return; }
    if (e.key === "Tab") {
      var list = focusableIn($("modal-dialog"));
      if (!list.length) { e.preventDefault(); return; }
      var first = list[0], last = list[list.length - 1];
      var active = document.activeElement;
      // 点击弹窗非交互区后焦点落到 body 时，强制拉回弹窗内，防止焦点逃逸到背景按钮
      if (!backdrop.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
      if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    }
  });

  function confirmDialog(title, messageHtml, confirmLabel, danger, onConfirm) {
    openModal({
      title: title, html: messageHtml,
      buttons: [
        { label: "取消", kind: "secondary" },
        { label: confirmLabel || "确认", kind: danger ? "danger" : "primary", onClick: onConfirm }
      ]
    });
  }

  async function openFolder(dir) {
    if (!dir) { showToast("没有可打开的目录路径", "error"); return; }
    try { await apiPost("/api/open-folder", { dir: dir }); }
    catch (err) { showToast("打开文件夹失败：" + err.message, "error"); }
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); showToast("已复制到剪贴板", "success"); }
    catch (e) {
      var ta = document.createElement("textarea"); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); showToast("已复制到剪贴板", "success"); } catch (err) { showToast("复制失败，请手动选择复制", "error"); }
      ta.remove();
    }
  }

  // ---------- 主题 ----------
  function effectiveTheme() {
    if (state.themeMode === "light" || state.themeMode === "dark") return state.themeMode;
    if (state.hostTheme === "light" || state.hostTheme === "dark") return state.hostTheme;
    return (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  }
  function applyTheme() {
    document.documentElement.dataset.theme = effectiveTheme();
    var label = state.themeMode === "system" ? "跟随系统" : (state.themeMode === "light" ? "浅色" : "深色");
    $("btn-theme").textContent = "主题：" + label;
  }
  $("btn-theme").addEventListener("click", function () {
    state.themeMode = state.themeMode === "system" ? "light" : (state.themeMode === "light" ? "dark" : "system");
    applyTheme();
  });
  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);
  }
  function initHostTheme() {
    try {
      var caps = hostApi && hostApi.capabilities;
      if (!caps || typeof caps.has !== "function") return;
      if (caps.has("host.ui.getState") && hostApi.host && hostApi.host.ui) {
        hostApi.host.ui.getState().then(function (s) { if (s && s.theme) { state.hostTheme = s.theme; applyTheme(); } }).catch(function () {});
      }
      if (typeof hostApi.host.ui.subscribe === "function") {
        hostApi.host.ui.subscribe(function (s) { if (s && s.theme) { state.hostTheme = s.theme; applyTheme(); } }, { onError: function () {} });
      }
    } catch (e) {}
  }

  // ---------- 独立窗口与置顶 ----------
  function winHandle() { return (hostApi && hostApi.window && typeof hostApi.window.update === "function") ? hostApi.window : null; }
  function canUseWindow() {
    var h = winHandle();
    if (!h) return false;
    try {
      if (hostApi.capabilities && typeof hostApi.capabilities.has === "function" && !hostApi.capabilities.has("window.update")) return false;
    } catch (e) {}
    return true;
  }
  function syncWindowButtons(st) {
    if (st && st.mode) state.windowMode = st.mode;
    var isWin = state.windowMode === "window";
    $("btn-popout").textContent = isWin ? "收回标签页" : "弹出独立窗口";
    $("btn-pin").hidden = !isWin;
    if (isWin) {
      var top = st && st.window && st.window.alwaysOnTop;
      $("btn-pin").textContent = top ? "取消置顶（当前已置顶）" : "窗口置顶";
      $("btn-pin").className = top ? "btn primary" : "btn secondary";
    }
  }
  function initWindowControls() {
    if (!canUseWindow()) return;
    $("btn-popout").hidden = false;
    var h = winHandle();
    h.getState().then(function (st) { syncWindowButtons(st); }).catch(function () { syncWindowButtons({ mode: "inline" }); });
    if (typeof h.onDidChangeState === "function") {
      try { h.onDidChangeState(function (st) { syncWindowButtons(st); }); } catch (e) {}
    }
    $("btn-popout").addEventListener("click", function () {
      saveViewState(true);
      var nextMode = state.windowMode === "window" ? "inline" : "window";
      var patch = nextMode === "window" ? { mode: "window", width: 1180, height: 780 } : { mode: "inline" };
      h.update(patch).then(function (st) { syncWindowButtons(st); }).catch(function (e) {
        showToast("切换窗口模式未完成：" + ((e && e.message) || "用户取消或宿主不支持"), "error");
      });
    });
    $("btn-pin").addEventListener("click", function () {
      h.getState().then(function (st) {
        var cur = !!(st && st.window && st.window.alwaysOnTop);
        return h.update({ alwaysOnTop: !cur });
      }).then(function (st) { syncWindowButtons(st); }).catch(function (e) {
        showToast("置顶切换失败：" + ((e && e.message) || "不可用"), "error");
      });
    });
  }

  // ---------- 环境 ----------
  function renderEnv(env) {
    state.env = env;
    var pill = $("btn-env");
    pill.classList.remove("is-loading", "is-ok", "is-warn");
    if (!env || env.error || !env.dotnetAvailable) {
      pill.classList.add("is-warn");
      $("env-label").textContent = "dotnet 环境异常（点击查看）";
      return;
    }
    pill.classList.add(env.msbuild ? "is-ok" : "is-warn");
    $("env-label").textContent = env.dotnetSdks.length + " 个 SDK" + (env.msbuild ? " · MSBuild 就绪" : " · 无 VS MSBuild");
  }
  $("btn-env").addEventListener("click", function () {
    var e = state.env;
    if (!e) { showToast("环境信息尚未加载完成"); return; }
    var rows = "";
    if (e.error) rows += "<tr><th>错误</th><td>" + escapeHtml(e.error) + "</td></tr>";
    rows += "<tr><th>dotnet CLI</th><td>" + (e.dotnetAvailable ? "可用" : "未找到") + "</td></tr>";
    (e.dotnetSdks || []).forEach(function (s) { rows += "<tr><th>SDK " + escapeHtml(s.version) + "</th><td><code>" + escapeHtml(s.path) + "</code></td></tr>"; });
    rows += "<tr><th>MSBuild（VS）</th><td><code>" + escapeHtml(e.msbuild || "未检测到") + "</code></td></tr>";
    rows += "<tr><th>Node 运行时</th><td>" + escapeHtml(e.node || "") + "</td></tr>";
    if (e.diagnostics) {
      rows += "<tr><th>默认解析 SDK</th><td><code>" + escapeHtml(e.diagnostics.defaultSdk) + "</code></td></tr>";
      rows += "<tr><th>NuGet 全局包目录</th><td><code>" + escapeHtml(e.diagnostics.nugetGlobalPackages) + "</code></td></tr>";
      var ep = e.diagnostics.envPresence || {};
      Object.keys(ep).forEach(function (k) { rows += "<tr><th>env " + escapeHtml(k) + "</th><td><code>" + escapeHtml(String(ep[k])) + "</code></td></tr>"; });
    }
    openModal({
      title: "本机 .NET 与 MSBuild 环境",
      html: "<table><tbody>" + rows + "</tbody></table><p style=\"color:var(--mcode-text-muted);font-size:12px;margin-top:10px\">经典 .NET Framework 与 ClickOnce 使用 MSBuild；SDK 风格与现代 .NET 使用 dotnet publish。</p>",
      buttons: [{ label: "重新检测", kind: "secondary", onClick: async function () { var fresh = await apiGet("/api/env"); renderEnv(fresh); showToast("环境信息已刷新", "success"); return false; } }, { label: "关闭", kind: "primary" }]
    });
  });

  $("btn-guide").addEventListener("click", function () {
    openModal({
      title: "使用指南与发布规则", wide: true,
      html: [
        "<h3>1. 支持的项目类型</h3>",
        "<ul><li><strong>现代 .NET（net5.0+ / net8.0 / net10.0 等 SDK 风格）</strong>：走 <code>dotnet publish</code>，支持框架依赖/自包含目录、单文件、单文件压缩、ReadyToRun、裁剪与 Native AOT。</li>",
        "<li><strong>SDK 风格 net4x（如 net462）</strong>：自动识别为 .NET Framework，收起单文件/AOT/RID 等无效选项，仅做框架依赖目录发布（xcopy）或使用已有 ClickOnce 配置。</li>",
        "<li><strong>经典非 SDK 格式 .NET Framework（如旧式 net48 csproj）</strong>：调用 Visual Studio 的 <code>MSBuild.exe /t:Build /p:OutDir=…</code> 输出目录。</li></ul>",
        "<h3>2. ClickOnce 与 .pubxml</h3>",
        "<p>「载入」会把选中 .pubxml 的属性映射回当前表单；「保存配置」按 VS 兼容格式写入项目 <code>Properties/PublishProfiles/</code>。ClickOnce 配置需勾选 ClickOnce 选项后通过 MSBuild <code>/t:Publish</code> 执行。</p>",
        "<h3>3. 弹窗与独立窗口</h3>",
        "<p>所有对话框（确认、详情、压缩 zip、环境信息）都是页面内原生 HTML 模态弹窗：支持半透明遮罩点击关闭、Esc 关闭、Tab 键焦点循环。右上角「弹出独立窗口」可将本页变为真正的 Windows 桌面窗口，并支持「窗口置顶」。</p>",
        "<h3>4. 可靠性</h3>",
        "<p>后端复用已验证的 12 工具发布引擎（独立子进程隔离运行）；发布历史与设置实时原子写入本地数据目录，页面被宿主回收或刷新后自动恢复表单与进行中的任务。</p>"
      ].join(""),
      buttons: [{ label: "知道了", kind: "primary" }]
    });
  });

  // ---------- 项目扫描与列表 ----------
  function isFrameworkInfo(info) {
    if (!info) return false;
    if (info.kind === "classic") return true;
    var t = String($("f-tfm").value || (info.tfms && info.tfms[0]) || "").toLowerCase();
    return /^net(4\d{0,2}|35|20|40)(-|$)/.test(t);
  }

  function renderSolutionSelect() {
    var sel = $("sln-select"), field = $("sln-field");
    if (!field || !sel) return;
    if (!state.solutions || !state.solutions.length) {
      field.hidden = true; state.selectedSlnPath = "__ALL__"; sel.innerHTML = "";
      return;
    }
    field.hidden = false;
    sel.innerHTML = "";
    var allOpt = document.createElement("option");
    allOpt.value = "__ALL__";
    allOpt.textContent = "全部项目（共 " + state.projects.length + " 个）";
    sel.appendChild(allOpt);
    var values = { "__ALL__": true };
    state.solutions.forEach(function (s) {
      var o = document.createElement("option");
      o.value = s.path; values[s.path] = true;
      o.textContent = s.name + "（" + s.projectCount + " 个项目）" + (s.relDir && s.relDir !== "." ? " · " + s.relDir : "");
      sel.appendChild(o);
    });
    if (!values[state.selectedSlnPath]) state.selectedSlnPath = "__ALL__";
    sel.value = state.selectedSlnPath;
  }

  function getActivePool() {
    if (state.selectedSlnPath && state.selectedSlnPath !== "__ALL__") {
      var s = (state.solutions || []).find(function (x) { return x.path === state.selectedSlnPath; });
      if (s && s.projects) return s.projects;
    }
    return state.projects;
  }

  function renderProjectList() {
    var pool = getActivePool();
    var q = $("project-filter").value.trim().toLowerCase();
    var filtered = pool.filter(function (p) {
      if (!q) return true;
      return (p.name + " " + (p.tfms || []).join(" ") + " " + (p.relPath || "") + " " + (p.profiles || []).join(" ")).toLowerCase().indexOf(q) >= 0;
    });
    $("project-count").textContent = "共 " + filtered.length + " 个项目" + (q ? "（已筛选）" : "");
    var ul = $("project-list");
    ul.innerHTML = "";
    filtered.forEach(function (p) {
      var li = document.createElement("li");
      li.setAttribute("role", "presentation");
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "project-item-btn";
      btn.setAttribute("role", "option");
      var isSel = !!(state.selected && state.selected.path === p.path);
      btn.setAttribute("aria-selected", isSel ? "true" : "false");
      var tfmText = (p.tfms && p.tfms.length) ? p.tfms.join(", ") : (p.kind === "classic" ? "net4x" : "待探测");
      var isFw = p.kind === "classic" || (p.tfms || []).some(function (t) { return /^net4/i.test(t); });
      var feats = [p.useWPF ? "WPF" : "", p.useWinForms ? "WinForms" : "", p.isWeb ? "Web" : "", p.profiles && p.profiles.length ? p.profiles.length + " 配置" : ""].filter(Boolean).join(" · ");
      btn.innerHTML = '<div class="pi-name"><span class="pi-title" title="' + escapeHtml(p.name) + '">' + escapeHtml(p.name) + '</span><span class="pi-tfm ' + (isFw ? "fw" : "") + '" title="' + escapeHtml(tfmText) + '">' + escapeHtml(tfmText) + '</span></div><div class="pi-sub" title="' + escapeHtml(p.relPath || p.path) + '">' + escapeHtml(feats || (p.kind === "classic" ? "经典 .NET Framework" : "SDK 项目")) + "</div>";
      btn.addEventListener("click", function () { selectProject(p); });
      li.appendChild(btn);
      ul.appendChild(li);
    });
    var narrowSel = $("narrow-project-select");
    if (narrowSel) {
      narrowSel.innerHTML = "";
      var emptyOpt = document.createElement("option"); emptyOpt.value = ""; emptyOpt.disabled = true; emptyOpt.textContent = pool.length ? "请选择项目（共 " + pool.length + " 个）" : "暂无项目，请先扫描"; narrowSel.appendChild(emptyOpt);
      pool.forEach(function (p) {
        var o = document.createElement("option"); o.value = p.path;
        var tf = (p.tfms && p.tfms.length) ? p.tfms.join(",") : "TFM 待探测";
        o.textContent = p.name + " — " + tf + (p.kind === "classic" ? "（经典）" : "");
        narrowSel.appendChild(o);
      });
      narrowSel.value = state.selected ? state.selected.path : "";
    }
    $("project-empty").hidden = filtered.length > 0;
    if (!filtered.length) $("project-empty").textContent = pool.length ? "没有匹配筛选条件的项目。" : "当前解决方案内未找到可识别的项目文件。";
    // 仅调整项目列表容器自身的滚动位置，把选中项滚入可视区，不触发外层页面滚动
    if (ul.scrollHeight > ul.clientHeight) {
      var selBtn = ul.querySelector('.project-item-btn[aria-selected="true"]');
      if (selBtn) {
        var top = selBtn.parentNode.offsetTop, bottom = top + selBtn.parentNode.offsetHeight;
        if (top < ul.scrollTop) ul.scrollTop = top;
        else if (bottom > ul.scrollTop + ul.clientHeight) ul.scrollTop = bottom - ul.clientHeight;
      }
    }
  }
  bindPopupWheel($("project-list"));
  $("project-filter").addEventListener("input", renderProjectList);
  $("sln-select").addEventListener("change", function () {
    state.selectedSlnPath = $("sln-select").value || "__ALL__";
    var pool = getActivePool();
    if (state.selected && !pool.some(function (x) { return x.path.toLowerCase() === state.selected.path.toLowerCase(); })) {
      clearMissingSelection("已切换解决方案，请从下方列表选择该解决方案中的项目");
    }
    renderProjectList();
    saveViewState(false);
  });
  $("narrow-project-select").addEventListener("change", function () {
    var sel = $("narrow-project-select");
    var path = sel.value;
    if (!path) { sel.value = state.selected ? state.selected.path : ""; return; }
    var p = state.projects.find(function (x) { return x.path === path; });
    if (p) selectProject(p); else sel.value = state.selected ? state.selected.path : "";
  });

  async function doScan(preserveSelection, opts) {
    opts = opts || {};
    var root = $("scan-root").value.trim();
    if (!root) { if (!opts.quiet) showToast("请输入扫描根目录", "error"); return false; }
    var mySeq = ++state.scanSeq;
    var btn = $("btn-scan"); btn.disabled = true; btn.textContent = "扫描中…";
    $("scan-status").textContent = "正在扫描 " + root + " …";
    try {
      var res = await apiPost("/api/solutions", { root: root, maxDepth: Number($("scan-depth").value) || 3 });
      if (mySeq !== state.scanSeq) return false;
      state.projects = res.projects || [];
      state.solutions = res.solutions || [];
      if (opts.preferSlnPath) state.selectedSlnPath = opts.preferSlnPath;
      renderSolutionSelect();
      renderProjectList();
      $("scan-status").textContent = state.solutions.length
        ? ("扫描完成：" + state.solutions.length + " 个解决方案，共 " + state.projects.length + " 个项目")
        : ("扫描完成，找到 " + state.projects.length + " 个项目");
      var prevPath = state.selected && state.selected.path;
      var clearedPrev = false;
      if (prevPath && !state.projects.some(function (p) { return p.path.toLowerCase() === prevPath.toLowerCase(); })) {
        clearedPrev = true;
      }
      if (preserveSelection !== false) {
        var draftSel = state.restoringDraft && state.restoringDraft.selectedPath;
        var want = opts.preferSelectedPath !== undefined ? opts.preferSelectedPath : (prevPath || draftSel);
        if (want) {
          var match = state.projects.find(function (p) { return p.path.toLowerCase() === String(want).toLowerCase(); });
          if (match) {
            if (!getActivePool().some(function (x) { return x.path.toLowerCase() === match.path.toLowerCase(); })) { state.selectedSlnPath = "__ALL__"; renderSolutionSelect(); renderProjectList(); }
            await selectProject(match, opts.keepDraft ? { keepDraft: true } : undefined);
          } else if (prevPath || clearedPrev) clearMissingSelection(opts.selectionReason || "当前扫描结果中未包含原选中项目（可能已切换扫描目录），请重新选择要发布的项目");
        } else if (clearedPrev) {
          clearMissingSelection(opts.selectionReason || "已切换目录，请从列表中选择要发布的项目");
        }
      } else if (clearedPrev) {
        clearMissingSelection(opts.selectionReason || "已切换目录，请从列表中选择要发布的项目");
      }
      rememberCurrentRoot();
      saveViewState(false);
      renderWorkspaceSelect();
      return true;
    } catch (err) {
      if (mySeq !== state.scanSeq) return false;
      $("scan-status").textContent = "扫描失败";
      if (!opts.quiet) showToast("扫描失败：" + err.message, "error");
      return false;
    } finally { if (mySeq === state.scanSeq) { btn.disabled = false; btn.textContent = "扫描"; } }
  }
  $("btn-scan").addEventListener("click", function () { doScan(true); });

  function clearMissingSelection(reasonText) {
    state.selected = null;
    state.planProject = null;
    state.plan = null;
    state.planInputKey = "";
    $("no-project-banner").hidden = false;
    $("no-project-banner").textContent = reasonText || "从左侧列表选择一个项目开始配置发布。支持 SDK 风格与现代 .NET、经典 .NET Framework 及 ClickOnce。";
    $("selected-project-box").hidden = true;
    $("proj-kind-pill").textContent = "未选择项目";
    $("proj-kind-pill").className = "pill neutral";
    $("f-tfm").disabled = true; $("f-tfm").innerHTML = '<option value="">请先选择项目</option>';
    $("f-profile").disabled = true; $("f-profile").innerHTML = '<option value="">无 .pubxml 配置</option>';
    state.profiles = [];
    $("clickonce-row").hidden = true; $("f-clickonce-enable").checked = false;
    $("btn-apply-profile").disabled = true; $("btn-delete-profile").disabled = true;
    $("btn-save-profile").disabled = true;
    $("plan-backend").textContent = "未计算";
    $("plan-summary").textContent = "请选择项目后重新计算发布命令";
    $("plan-command").textContent = "尚未生成发布命令";
    $("plan-outdir").textContent = "—";
    $("plan-blockers").hidden = true;
    $("plan-warnings").hidden = true;
    $("btn-copy-cmd").disabled = true;
    var ns = $("narrow-project-select"); if (ns) ns.value = "";
    updatePublishButton();
    renderProjectList();
    saveViewState(false);
  }

  function applyPresetValues(presetKey) {
    var p = PRESET_MAP[presetKey] || PRESET_MAP["framework-dependent"];
    $("f-deploy").value = p.deploymentMode;
    $("f-single").checked = p.singleFile;
    $("f-aot").checked = p.aot;
    syncSelectNow($("f-deploy"));
  }
  function syncPresetFromSwitches() {
    var dm = $("f-deploy").value, sf = $("f-single").checked, aot = $("f-aot").checked;
    var matchKey = "";
    Object.keys(PRESET_MAP).forEach(function (k) {
      var v = PRESET_MAP[k];
      if (v.deploymentMode === dm && v.singleFile === sf && v.aot === aot) matchKey = k;
    });
    document.querySelectorAll('input[name="preset"]').forEach(function (r) { r.checked = (r.value === matchKey); });
  }
  document.querySelectorAll('input[name="preset"]').forEach(function (r) {
    r.addEventListener("change", function () {
      if (r.checked && r.value) { applyPresetValues(r.value); updateSubOptions(); schedulePlan(); }
    });
  });

  function updateSubOptions() {
    var single = $("f-single").checked && !isFrameworkInfo(currentInfo());
    $("single-sub").hidden = !single;
    // 子面板收起时同步复位隐藏的单文件压缩开关，避免不可见的勾选残留触发阻断
    if (!single) $("f-compress").checked = false;
    $("trim-sub").hidden = !$("f-trim").checked;
  }
  ["f-single", "f-trim", "f-deploy", "f-aot", "f-config", "f-platform", "f-rid", "f-outdir", "f-extra", "f-timeout", "f-norestore", "f-nuget-source", "f-delete", "f-debugtype", "f-nativelibs", "f-compress", "f-trimmode", "f-r2r"].forEach(function (id) {
    $(id).addEventListener("input", function () {
      if (id === "f-single" || id === "f-aot") { syncPresetFromSwitches(); updateSubOptions(); }
      if (id === "f-trim") updateSubOptions();
      schedulePlan();
    });
  });
  $("f-tfm").addEventListener("change", function () { updateFrameworkVisibility(); schedulePlan(); });
  function updateNugetCustomVisibility() {
    $("nuget-source-custom-field").hidden = $("f-nuget-source").value !== "custom";
  }
  $("f-nuget-source").addEventListener("change", updateNugetCustomVisibility);
  $("f-nuget-source-custom").addEventListener("input", schedulePlan);

  // ---------- RID 自定义候选下拉（紧贴输入框、宽度一致、可过滤） ----------
  var RID_ITEMS = [
    { value: "win-x64", desc: "Windows 64 位（常用）" },
    { value: "win-x86", desc: "Windows 32 位" },
    { value: "win-arm64", desc: "Windows ARM64" },
    { value: "linux-x64", desc: "Linux 64 位" },
    { value: "linux-arm64", desc: "Linux ARM64" },
    { value: "osx-arm64", desc: "macOS Apple 芯片" },
    { value: "osx-x64", desc: "macOS Intel" },
    { value: "portable", desc: "跨平台（自动清空 RID）" }
  ];
  var ridActiveIndex = -1;
  function ridFiltered() {
    var q = $("f-rid").value.trim().toLowerCase();
    // 输入内容精确命中某项时展示全部候选，便于切换；否则按包含关系过滤
    var exact = RID_ITEMS.some(function (it) { return it.value.toLowerCase() === q; });
    return RID_ITEMS.filter(function (it) { return !q || exact || it.value.toLowerCase().indexOf(q) >= 0 || it.desc.toLowerCase().indexOf(q) >= 0; });
  }
  function closeRidPopup() {
    var pop = $("rid-popup");
    if (!pop || pop.hidden) return;
    pop.hidden = true; ridActiveIndex = -1;
    $("f-rid").setAttribute("aria-expanded", "false");
  }
  var suppressRidOpen = false;
  function chooseRid(value) {
    suppressRidOpen = true;
    $("f-rid").value = value;
    $("f-rid").dispatchEvent(new Event("input", { bubbles: true }));
    closeRidPopup();
    $("f-rid").focus();
    setTimeout(function () { suppressRidOpen = false; }, 60);
  }
  function renderRidPopup() {
    if (suppressRidOpen) return;
    var pop = $("rid-popup");
    var items = ridFiltered();
    pop.innerHTML = "";
    ridActiveIndex = -1;
    if (!items.length) {
      pop.innerHTML = '<div class="combo-empty">无匹配候选，可直接输入自定义 RID（如 linux-musl-x64）</div>';
    } else {
      items.forEach(function (it, idx) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "combo-item";
        b.setAttribute("role", "option");
        b.innerHTML = "<span>" + escapeHtml(it.value) + '</span><span class="combo-sub">' + escapeHtml(it.desc) + "</span>";
        b.addEventListener("mousedown", function (e) { e.preventDefault(); });
        b.addEventListener("click", function () { chooseRid(it.value); });
        b.dataset.idx = String(idx);
        pop.appendChild(b);
      });
    }
    pop.hidden = false;
    $("f-rid").setAttribute("aria-expanded", "true");
  }
  function moveRidActive(delta) {
    var items = $("rid-popup").querySelectorAll(".combo-item");
    if (!items.length) return;
    ridActiveIndex = (ridActiveIndex + delta + items.length) % items.length;
    items.forEach(function (el, i) { el.classList.toggle("active", i === ridActiveIndex); });
    items[ridActiveIndex].scrollIntoView({ block: "nearest" });
  }
  bindPopupWheel($("rid-popup"));
  $("f-rid").addEventListener("focus", renderRidPopup);
  $("f-rid").addEventListener("click", renderRidPopup);
  $("f-rid").addEventListener("input", renderRidPopup);
  $("f-rid").addEventListener("blur", function () {
    setTimeout(function () {
      var wrap = document.querySelector(".combo-wrap");
      if (wrap && !wrap.contains(document.activeElement)) closeRidPopup();
    }, 120);
  });
  $("f-rid").addEventListener("keydown", function (e) {
    var popOpen = !$("rid-popup").hidden;
    if (e.key === "ArrowDown") { e.preventDefault(); if (!popOpen) renderRidPopup(); else moveRidActive(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (popOpen) moveRidActive(-1); }
    else if (e.key === "Enter" && popOpen) {
      e.preventDefault();
      var list = ridFiltered();
      var pick = ridActiveIndex >= 0 ? list[ridActiveIndex] : (list.length === 1 ? list[0] : null);
      if (pick) chooseRid(pick.value); else closeRidPopup();
    } else if (e.key === "Escape" && popOpen) {
      e.preventDefault(); e.stopPropagation(); closeRidPopup();
    }
  });
  document.addEventListener("mousedown", function (e) {
    var wrap = document.querySelector(".combo-wrap");
    if (wrap && !wrap.contains(e.target)) closeRidPopup();
  });
  $("f-clickonce-enable").addEventListener("change", function () {
    var on = $("f-clickonce-enable").checked;
    $("preset-fieldset").style.opacity = on ? "0.5" : "1";
    schedulePlan();
  });
  $("f-clickonce").addEventListener("change", schedulePlan);

  function currentInfo() {
    if (!state.selected) return null;
    var base = state.selected;
    if (state.planProject && state.planProject.path === base.path) {
      return { kind: state.planProject.kind || base.kind, tfms: (state.planProject.tfms && state.planProject.tfms.length ? state.planProject.tfms : base.tfms) || [] };
    }
    return base;
  }

  function isLibraryProject() {
    if (!state.selected) return false;
    var ot = (state.planProject && state.planProject.outputType) || state.selected.outputType || "";
    return ot ? /^library$/i.test(String(ot)) : false;
  }
  // 类库（dll）项目不支持单文件与 Native AOT：禁用对应预设卡片，必要时自动切回目录·框架依赖
  function updateLibraryConstraints(autoSwitch) {
    var restrict = isLibraryProject() && !isFrameworkInfo(currentInfo());
    var changed = false;
    ["single-file", "single-file-sc", "aot"].forEach(function (key) {
      var r = document.querySelector('input[name="preset"][value="' + key + '"]');
      if (!r) return;
      r.disabled = restrict;
      var card = r.closest ? r.closest(".preset-card") : r.parentNode;
      if (card) { card.classList.toggle("preset-disabled", restrict); card.title = restrict ? "类库项目（产出 dll）不支持此模式，请选「目录」类预设" : ""; }
    });
    if (restrict && autoSwitch) {
      var cur = document.querySelector('input[name="preset"]:checked');
      if (cur && (cur.value === "single-file" || cur.value === "single-file-sc" || cur.value === "aot")) {
        applyPresetValues("framework-dependent");
        updateSubOptions();
        changed = true;
      }
    }
    return changed;
  }

  function updateFrameworkVisibility() {
    var info = currentInfo();
    var fw = isFrameworkInfo(info);
    document.querySelectorAll(".modern-only").forEach(function (el) { el.hidden = fw; });
    $("modern-switches").hidden = fw;
    $("framework-note").hidden = !fw;
    $("row-platform").hidden = !fw;
    $("param-mode-hint").textContent = fw ? ".NET Framework 目录 / ClickOnce 发布" : "现代 .NET / SDK 发布参数";
    if (fw) {
      $("f-single").checked = false; $("f-aot").checked = false; $("f-r2r").checked = false; $("f-trim").checked = false; $("f-compress").checked = false;
      $("f-deploy").value = "framework-dependent";

      document.querySelectorAll('input[name="preset"]').forEach(function (r) {
        r.checked = (r.value === "framework-dependent");
      });
      updateSubOptions();
    } else {
      updateSubOptions();
      syncPresetFromSwitches();
    }
  }

  async function loadProfiles(projectPath) {
    var seq = ++state.profileSeq;
    var nextProfiles = [];
    try {
      var res = await apiPost("/api/profiles", { projectPath: projectPath });
      nextProfiles = (res && res.profiles) || [];
    } catch (err) {
      // 已切换项目的过期请求既不写界面也不弹过时错误提示
      if (seq !== state.profileSeq || !state.selected || state.selected.path !== projectPath) return false;
      nextProfiles = []; showToast("读取 .pubxml 失败：" + err.message, "error");
    }
    // 迟到响应保护：仅当仍是最新请求且当前选中项目未变时才写状态与 DOM
    if (seq !== state.profileSeq || !state.selected || state.selected.path !== projectPath) return false;
    state.profiles = nextProfiles;
    var sel = $("f-profile");
    sel.innerHTML = "";
    var coSel = $("f-clickonce"); coSel.innerHTML = "";
    var coCount = 0;
    if (!state.profiles.length) { sel.innerHTML = '<option value="">无 .pubxml 配置</option>'; sel.disabled = true; }
    else {
      sel.disabled = false;
      state.profiles.forEach(function (pr) {
        var o = document.createElement("option"); o.value = pr.name;
        o.textContent = pr.name + (pr.clickOnce ? "（ClickOnce）" : "");
        sel.appendChild(o);
        if (pr.clickOnce) { var c = document.createElement("option"); c.value = pr.name; c.textContent = pr.name + ".pubxml"; coSel.appendChild(c); coCount++; }
      });
    }
    $("clickonce-row").hidden = coCount === 0;
    if (coCount === 0) $("f-clickonce-enable").checked = false;
    syncProfileButtons();
    syncSelectNow(sel);
    syncSelectNow(coSel);
    return true;
  }
  function syncProfileButtons() {
    var has = !!$("f-profile").value && !state.selected ? false : (!!$("f-profile").value && state.profiles.length > 0);
    $("btn-apply-profile").disabled = !has;
    $("btn-delete-profile").disabled = !has;
  }
  $("f-profile").addEventListener("change", syncProfileButtons);

  async function selectProject(p, opts) {
    opts = opts || {};
    state.selected = p;
    state.planProject = null;
    renderProjectList();
    $("no-project-banner").hidden = true;
    $("selected-project-box").hidden = false;
    $("sel-proj-name").textContent = p.name;
    $("sel-proj-path").textContent = p.path;
    var kindText = p.kind === "classic" ? "经典 .NET Framework" : (isFrameworkInfo(p) ? "SDK 风格 .NET Framework" : "现代 / SDK .NET");
    $("proj-kind-pill").textContent = kindText;
    $("proj-kind-pill").className = "pill " + (isFrameworkInfo(p) ? "warn" : "info");
    var tags = [p.useWPF ? "WPF" : "", p.useWinForms ? "WinForms" : "", p.isWeb ? "Web" : "", p.publishAot ? "AOT 标记" : ""].filter(Boolean);
    $("sel-proj-tags").innerHTML = tags.map(function (t) { return '<span class="tag">' + escapeHtml(t) + "</span>"; }).join("");

    var tfmSel = $("f-tfm");
    tfmSel.disabled = false; tfmSel.innerHTML = "";
    var tfms = (p.tfms && p.tfms.length) ? p.tfms.slice() : [""];
    tfms.forEach(function (t) { var o = document.createElement("option"); o.value = t; o.textContent = t || "由 MSBuild 探测"; tfmSel.appendChild(o); });
    syncSelectNow(tfmSel);

    // 切换项目时重置不兼容开关，避免 net462 阻断
    $("f-clickonce-enable").checked = false;
    $("preset-fieldset").style.opacity = "1";
    if (!opts.keepDraft) {
      applyPresetValues("framework-dependent");
      $("f-r2r").checked = false; $("f-trim").checked = false; $("f-compress").checked = false;
      $("f-outdir").value = ""; $("f-extra").value = ""; $("f-clickonce-enable").checked = false;
    }
    updateFrameworkVisibility();
    updateSubOptions();
    if (updateLibraryConstraints(true)) showToast("这是类库项目（产出 dll），不支持单文件 / AOT，已自动切回「目录 · 框架依赖」");
    var profilesOk = await loadProfiles(p.path);
    if (!profilesOk || state.selected !== p) return;
    $("btn-save-profile").disabled = false;
    saveViewState(false);
    refreshPlan();
  }

  // ---------- 参数收集与计划预览 ----------
  function collectOptions() {
    var p = state.selected;
    var info = currentInfo();
    var fw = isFrameworkInfo(info);
    var checkedPreset = document.querySelector('input[name="preset"]:checked');
    var modeKey = checkedPreset ? checkedPreset.value : "";
    var opts = {
      projectPath: p ? p.path : "",
      configuration: $("f-config").value,
      platform: $("f-platform").value,
      tfm: $("f-tfm").value,
      deploymentMode: fw ? "framework-dependent" : $("f-deploy").value,
      rid: fw ? "" : $("f-rid").value.trim(),
      singleFile: fw ? false : $("f-single").checked,
      readyToRun: fw ? false : $("f-r2r").checked,
      trimmed: fw ? false : $("f-trim").checked,
      trimMode: $("f-trimmode").value,
      aot: fw ? false : $("f-aot").checked,
      compressSingleFile: fw ? false : $("f-compress").checked,
      includeNativeLibs: $("f-nativelibs").checked,
      debugType: fw ? "" : $("f-debugtype").value,
      deleteExisting: $("f-delete").checked,
      noRestore: $("f-norestore").checked,
      nugetSource: $("f-nuget-source").value === "custom" ? $("f-nuget-source-custom").value.trim() : ($("f-nuget-source").value || ""),
      outputDir: $("f-outdir").value.trim(),
      extraArgs: $("f-extra").value,
      timeoutSec: Math.max(10, Math.min(3600, Number($("f-timeout").value) || 600)),
      clickOnceProfile: ($("f-clickonce-enable").checked && $("f-clickonce").value) ? $("f-clickonce").value : ""
    };
    if (modeKey && !opts.clickOnceProfile) opts.mode = modeKey;
    return opts;
  }

  function schedulePlan(delayMs) {
    // 参数已变化：立即作废旧计划并禁用发布按钮，防止防抖窗口内用旧计划放行新参数
    state.planSeq += 1;
    state.plan = null;
    clearTimeout(state.planTimer);
    updatePublishButton();
    state.planTimer = setTimeout(refreshPlan, delayMs === undefined ? 280 : delayMs);
  }
  async function refreshPlan() {
    if (!state.selected) return;
    clearTimeout(state.planTimer);
    state.planTimer = null;
    var seq = ++state.planSeq;
    var projectPath = state.selected.path;
    var reqOpts = collectOptions();
    var reqKey = JSON.stringify(reqOpts);
    $("plan-summary").textContent = "正在计算发布命令…";
    try {
      var plan = await apiPost("/api/plan", reqOpts);
      if (seq !== state.planSeq || !state.selected || state.selected.path !== projectPath) return;
      state.plan = plan;
      state.planInputKey = reqKey;
      state.planProject = plan.project || null;
      if (plan.project && plan.project.kind === "classic") $("proj-kind-pill").textContent = "经典 .NET Framework";
      var tfms = (plan.project && plan.project.tfms) || [];
      if (tfms.length) {
        var curVal = $("f-tfm").value;
        var curOpts = Array.prototype.map.call($("f-tfm").options, function (o) { return o.value; }).join("|");
        if (curOpts !== tfms.join("|")) {
          var tfmSel = $("f-tfm"); tfmSel.innerHTML = "";
          tfms.forEach(function (t) { var o = document.createElement("option"); o.value = t; o.textContent = t; tfmSel.appendChild(o); });
          if (tfms.indexOf(curVal) >= 0) $("f-tfm").value = curVal;
          else if (curVal === "" && tfms.length) $("f-tfm").value = tfms[0];
          syncSelectNow(tfmSel);
        }
      }
      updateFrameworkVisibility();
      updateLibraryConstraints(false);
      $("plan-backend").textContent = plan.backend === "msbuild" ? "MSBuild" : "dotnet publish";
      $("plan-backend").className = "pill info";
      $("plan-summary").textContent = (plan.info || "") + (plan.options && plan.options.clickOnceProfile ? " · ClickOnce" : "");
      $("plan-command").textContent = plan.command || "无可用命令";
      $("btn-copy-cmd").disabled = !plan.command;
      $("plan-outdir").textContent = plan.outputDir || "—";
      if (plan.blockers && plan.blockers.length) {
        $("plan-blockers").hidden = false;
        $("plan-blockers").innerHTML = "<strong>存在阻断项，未执行发布：</strong><ul><li>" + plan.blockers.map(escapeHtml).join("</li><li>") + "</li></ul>";
      } else { $("plan-blockers").hidden = true; $("plan-blockers").innerHTML = ""; }
      if (plan.warnings && plan.warnings.length) {
        $("plan-warnings").hidden = false;
        $("plan-warnings").innerHTML = "<strong>提醒：</strong><ul><li>" + plan.warnings.map(escapeHtml).join("</li><li>") + "</li></ul>";
      } else { $("plan-warnings").hidden = true; $("plan-warnings").innerHTML = ""; }
      updatePublishButton();
    } catch (err) {
      if (seq !== state.planSeq) return;
      if (err && err.authExpired) {
        // 401 已由全局横幅提示，保留原有命令预览，不清空计划避免误导
        updatePublishButton();
        return;
      }
      state.plan = null; updatePublishButton();
      $("plan-summary").textContent = "计算失败";
      $("plan-blockers").hidden = false;
      $("plan-blockers").textContent = err.message;
    }
  }
  $("btn-refresh-plan").addEventListener("click", function () { refreshPlan(); });
  $("btn-copy-cmd").addEventListener("click", function () { if (state.plan && state.plan.command) copyText(state.plan.command); });
  $("btn-open-plan-out").addEventListener("click", function () { openFolder($("plan-outdir").textContent === "—" ? "" : $("plan-outdir").textContent); });
  $("btn-open-proj-dir").addEventListener("click", function () { if (state.selected) openFolder(state.selected.dir || dirname(state.selected.path)); });
  $("btn-open-out") && $("btn-open-out").addEventListener("click", function () { openFolder($("f-outdir").value || $("plan-outdir").textContent); });

  function updatePublishButton() {
    var dis = !(state.selected && state.plan && state.plan.ok && !state.run.running && !state.run.starting && !state.authExpired);
    $("btn-publish").disabled = dis;
    $("btn-publish-top").disabled = dis;
  }

  // ---------- 配置读写 ----------
  function applyPropertiesToForm(pr) {
    var props = pr.properties || {};
    var mapBool = function (v) { return String(v || "").toLowerCase() === "true"; };
    if (pr.clickOnce) {
      $("f-clickonce-enable").checked = true;
      $("f-clickonce").value = pr.name;
    } else {
      $("f-clickonce-enable").checked = false;
    }
    if (props.Configuration) $("f-config").value = /debug/i.test(props.Configuration) ? "Debug" : "Release";
    if (props.Platform) {
      // VS 常写 "Any CPU"（带空格），与下拉框 value "AnyCPU" 归一化后再匹配
      var platNorm = String(props.Platform).replace(/\s+/g, "");
      $("f-platform").value = platNorm;
      if (!$("f-platform").value) $("f-platform").value = "AnyCPU";
    }
    if (props.TargetFramework && Array.prototype.some.call($("f-tfm").options, function (o) { return o.value === props.TargetFramework; })) $("f-tfm").value = props.TargetFramework;
    if (props.RuntimeIdentifier !== undefined) $("f-rid").value = props.RuntimeIdentifier || "";
    if (props.SelfContained !== undefined) $("f-deploy").value = mapBool(props.SelfContained) ? "self-contained" : "framework-dependent";
    if (props.PublishSingleFile !== undefined) $("f-single").checked = mapBool(props.PublishSingleFile);
    if (props.EnableCompressionInSingleFile !== undefined) $("f-compress").checked = mapBool(props.EnableCompressionInSingleFile);
    if (props.IncludeNativeLibrariesForSelfExtract !== undefined) $("f-nativelibs").checked = props.IncludeNativeLibrariesForSelfExtract === "" ? true : mapBool(props.IncludeNativeLibrariesForSelfExtract);
    if (props.PublishReadyToRun !== undefined) $("f-r2r").checked = mapBool(props.PublishReadyToRun);
    if (props.PublishTrimmed !== undefined) $("f-trim").checked = mapBool(props.PublishTrimmed);
    if (props.TrimMode) $("f-trimmode").value = props.TrimMode === "full" ? "full" : "partial";
    if (props.PublishAot !== undefined) $("f-aot").checked = mapBool(props.PublishAot);
    if (props.DebugType !== undefined) $("f-debugtype").value = props.DebugType || "";
    if (props.DeleteExistingFiles !== undefined) $("f-delete").checked = mapBool(props.DeleteExistingFiles);
    if (props.PublishDir) $("f-outdir").value = String(props.PublishDir).replace(/[\\/]+$/, "");
    $("f-clickonce-enable").dispatchEvent(new Event("change"));
    syncPresetFromSwitches(); updateFrameworkVisibility(); updateSubOptions();
    $("f-profile-name").value = pr.name;
    schedulePlan(0);
  }
  $("btn-apply-profile").addEventListener("click", function () {
    var name = $("f-profile").value;
    var pr = state.profiles.find(function (x) { return x.name === name; });
    if (!pr) return;
    applyPropertiesToForm(pr);
    showToast("已载入发布配置 " + name, "success");
  });
  $("btn-save-profile").addEventListener("click", function () {
    if (!state.selected) return;
    var name = $("f-profile-name").value.trim();
    if (!name) { showToast("请先输入配置文件名", "error"); $("f-profile-name").focus(); return; }
    var exists = state.profiles.some(function (x) { return x.name.toLowerCase() === name.toLowerCase(); });
    var msg = "<p>将当前发布参数保存到项目 <code>Properties/PublishProfiles/" + escapeHtml(name) + ".pubxml</code>。</p>" + (exists ? '<p style="color:var(--mcode-danger)">同名配置文件已存在，保存后将覆盖原文件。</p>' : "<p>保存后可直接在 Visual Studio 发布向导中使用。</p>");
    confirmDialog(exists ? "覆盖发布配置" : "保存发布配置", msg, exists ? "覆盖保存" : "保存", false, async function () {
      var payload = Object.assign(collectOptions(), { name: name });
      var r = await apiPost("/api/profile/save", payload);
      showToast("已保存 " + r.name + ".pubxml", "success");
      await loadProfiles(state.selected.path);
      $("f-profile").value = name; syncProfileButtons();
    });
  });
  $("btn-delete-profile").addEventListener("click", function () {
    if (!state.selected) return;
    var name = $("f-profile").value; if (!name) return;
    confirmDialog("删除发布配置", "<p>确定删除项目下的配置文件 <code>" + escapeHtml(name) + ".pubxml</code> 吗？此操作会直接删除该文件。</p>", "删除配置", true, async function () {
      await apiPost("/api/profile/delete", { projectPath: state.selected.path, name: name });
      showToast("已删除配置 " + name);
      await loadProfiles(state.selected.path);
    });
  });

  // ---------- 发布执行 ----------
  function statusLabel(st) {
    var map = { running: "发布中", success: "发布成功", failed: "发布失败", canceled: "已取消", timeout: "已超时" };
    var clsMap = { running: "running", success: "success", failed: "danger", canceled: "warn", timeout: "danger" };
    return { text: map[st] || st || "未知", cls: clsMap[st] || "neutral" };
  }
  function filterLogLines(raw) {
    var lines = String(raw || "").split(/\r?\n/).filter(function (l) { return l.length > 0; });
    // 排除「0 个警告 / 0 个错误」汇总统计行，避免零计数摘要被误当成警告/错误日志
    if (state.logFilter === "warn") lines = lines.filter(function (l) { return /warning|warn/i.test(l) && !/\b0\s*(个警告|warnings?)/i.test(l); });
    if (state.logFilter === "error") lines = lines.filter(function (l) { return /error|错误|失败/i.test(l) && !/\b0\s*(个错误|errors?)/i.test(l); });
    return lines;
  }
  function renderLog(st) {
    var raw = (st && st.logTail != null) ? st.logTail : state.run.logText;
    state.run.logText = raw || "";
    var lines = filterLogLines(state.run.logText);
    var box = $("run-log");
    if (!lines.length) {
      box.textContent = state.run.running ? "正在执行发布命令，等待构建输出…" : (raw ? "当前过滤条件下没有匹配的日志行。" : "本次发布没有输出日志。");
    } else {
      box.innerHTML = lines.map(function (l) {
        var cls = /:\s*error\s+[A-Za-z]+\d+|error MSB/i.test(l) ? "log-line-err" : (/:\s*warning\s+[A-Za-z]+\d+|warning MSB/i.test(l) ? "log-line-warn" : "");
        return cls ? '<div class="' + cls + '">' + escapeHtml(l) + "</div>" : "<div>" + escapeHtml(l) + "</div>";
      }).join("");
    }
    if ($("log-autoscroll").checked) box.scrollTop = box.scrollHeight;
  }
  document.querySelectorAll(".seg-btn").forEach(function (b) {
    b.addEventListener("click", function () {
      document.querySelectorAll(".seg-btn").forEach(function (x) { x.classList.remove("active"); });
      b.classList.add("active"); state.logFilter = b.getAttribute("data-logfilter") || "all";
      renderLog(state.run.lastStatus);
    });
  });
  $("btn-export-log").addEventListener("click", async function () {
    var raw = state.run.logText || "";
    if (state.run.runId) {
      try {
        var full = await apiGet("/api/publish/log?runId=" + encodeURIComponent(state.run.runId));
        if (full && typeof full.fullLog === "string") raw = full.fullLog;
      } catch (e) { /* 后端不可用或任务已过期时回退当前会话缓存的日志 */ }
    }
    if (!raw.trim()) { showToast("当前没有可导出的日志"); return; }
    var lines = filterLogLines(raw);
    if (!lines.length) { showToast("当前过滤条件下没有匹配的日志可导出"); return; }
    var text = lines.join("\n");
    var blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    var nm = state.run.projectName || "dotnet-publish";
    a.download = nm + "-" + new Date().toISOString().replace(/[:T]/g, "-").slice(0, 19) + ".log";
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  });

  function renderArtifacts(art, outputDir) {
    if (!art || !art.fileCount) { $("artifacts-box").hidden = true; return; }
    $("artifacts-box").hidden = false;
    $("art-summary").textContent = art.fileCount + " 个文件 · 共 " + fmtBytes(art.totalBytes) + " · " + (art.dir || outputDir || "");
    var exes = art.exes || [];
    $("art-exe-list").innerHTML = exes.length ? exes.map(function (f) { return "<li><span><strong>" + escapeHtml(f.name) + "</strong>（可执行程序）</span><span>" + fmtBytes(f.size) + "</span></li>"; }).join("") : "<li><span>无顶层 .exe 文件（可能是类库项目）</span></li>";
    $("art-top-list").innerHTML = (art.top || []).map(function (f) { return "<li><span>" + escapeHtml(f.name) + "</span><span>" + fmtBytes(f.size) + "</span></li>"; }).join("");
  }

  function applyRunStatus(st) {
    state.run.lastStatus = st;
    state.run.logText = st.logTail || state.run.logText || "";
    var sInfo = statusLabel(st.status);
    var pill = $("run-status-pill");
    if (state.run.cancelRequested && st.status === "running") {
      pill.textContent = "正在取消…"; pill.className = "pill warn";
    } else {
      pill.textContent = sInfo.text + (st.exitCode !== null && st.exitCode !== undefined && st.status !== "success" && st.status !== "canceled" ? " (exit " + st.exitCode + ")" : "");
      pill.className = "pill " + sInfo.cls;
    }
    $("run-elapsed").textContent = "耗时：" + fmtDuration(st.elapsedMs);
    $("diag-stats").textContent = "警告 " + (st.warningCount || 0) + " · 错误 " + (st.errorCount || 0);
    $("run-error-box").hidden = !st.error || st.status === "canceled";
    $("run-error-box").textContent = st.error || "";
    renderLog(st);
    renderArtifacts(st.artifacts, st.outputDir);
    renderNugetStatus(st);
  }

  function renderNugetStatus(st) {
    var box = $("nuget-status-box");
    if (!state.run.running || !st || st.finished || st.phase !== "restoring") { box.hidden = true; return; }
    box.hidden = false;
    var downloaded = Number(st.downloadedCount || 0);
    $("nuget-status-meta").textContent = downloaded > 0 ? "本次已下载完成 " + downloaded + " 个包" : "正在连接包源";
    var detail = "";
    var active = st.activeDownloads || [];
    if (active.length) {
      detail = active.map(function (d) {
        return '<div>正在下载：<code>' + escapeHtml(d.name) + '</code> <span class="meta">（来自 ' + escapeHtml(d.host || "包源") + ' · 已传输 ' + Math.max(0, Math.round((d.elapsedMs || 0) / 1000)) + ' 秒）</span></div>';
      }).join("");
    } else {
      detail = '<div>正在解析依赖 / 下载并安装包… <span class="meta">（当前包源：' + escapeHtml(st.nugetSource || "默认源（NuGet.Config）") + '）</span></div>';
    }
    $("nuget-status-detail").innerHTML = detail;
    var silentSec = Math.max(0, Math.round((Date.now() - Number(st.lastLogAt || Date.now())) / 1000));
    if (silentSec >= 12) {
      var usingDefault = !st.nugetSource;
      $("nuget-stall-warn").textContent = "已 " + silentSec + " 秒无新日志输出：NuGet 正在等待包源响应。若从海外源（api.nuget.org）下载包中途断流，默认每次需等满 100 秒超时才重试，期间没有任何日志。国内网络建议改用华为云国内镜像源。";
      $("nuget-stall-warn").hidden = false;
      $("nuget-stall-actions").hidden = !usingDefault;
    } else {
      $("nuget-stall-warn").hidden = true;
      $("nuget-stall-actions").hidden = true;
    }
  }

  var MIRROR_SOURCE = "https://repo.huaweicloud.com/repository/nuget/v3/index.json";
  $("btn-use-mirror-retry").addEventListener("click", function () {
    confirmDialog("改用华为云镜像重试", "<p>将先取消当前卡住的发布任务，把 NuGet 还原源切换为华为云国内镜像（" + MIRROR_SOURCE + "），然后自动重新发起发布。</p>", "取消并换镜像重试", false, async function () {
      $("f-nuget-source").value = MIRROR_SOURCE;
      saveViewState(true);
      if (state.run.running && state.run.runId) {
        var rid = state.run.runId;
        try { await apiPost("/api/publish/cancel", { runId: rid }); } catch (e) {}
        var t0 = Date.now();
        while (state.run.running && state.run.runId === rid && Date.now() - t0 < 20000) {
          await new Promise(function (resolve) { setTimeout(resolve, 300); });
        }
      }
      await refreshPlan();
      if (state.plan && state.plan.ok && !state.run.running) { doStartPublish(); return true; }
      showToast("已切换镜像源，请确认无阻断后点击「开始发布」");
      return true;
    });
  });

  // 后台运行记录确认不存在时收尾：解除本地监控与锁定，绝不向后台发取消（不替用户杀进程）
  function abortRunMonitor(reason) {
    stopRunPolling();
    $("run-progress").hidden = true;
    $("btn-cancel").hidden = true;
    var pill = $("run-status-pill");
    pill.textContent = "已结束"; pill.className = "pill warn";
    $("run-error-box").hidden = false;
    $("run-error-box").textContent = reason + "。已解除本地发布锁定。";
    updatePublishButton();
    loadHistory();
  }
  // 连续状态查询失败（网络/服务短暂异常）：暂停自动轮询但保留运行锁防重复并发编译，绝不自动 cancel 后台任务，提供手动恢复监控
  function pauseRunMonitorForErrors(msg) {
    clearTimeout(state.run.timer); state.run.timer = null;
    state.pollSeq++;
    $("run-status-pill").textContent = "状态连接中断"; $("run-status-pill").className = "pill warn";
    $("run-error-box").hidden = false;
    $("run-error-box").textContent = "连续查询状态失败（后台编译未被取消，可能仍在运行）：" + msg + "。";
    var btn = document.createElement("button");
    btn.type = "button"; btn.className = "btn small secondary"; btn.style.marginLeft = "10px"; btn.id = "btn-resume-monitor";
    btn.textContent = "恢复状态监控";
    btn.addEventListener("click", function () {
      if (!state.run.runId) return;
      state.pollSeq++; state.run.pollFailures = 0; state.run.running = true;
      $("run-error-box").hidden = true; $("run-status-pill").textContent = "发布中"; $("run-status-pill").className = "pill running";
      updatePublishButton();
      pollRun();
    });
    $("run-error-box").appendChild(btn);
  }

  function scheduleNextPoll(delayMs) {
    clearTimeout(state.run.timer);
    if (state.run.running) state.run.timer = setTimeout(pollRun, delayMs);
  }
  async function pollRun() {
    var runId = state.run.runId;
    var seq = state.pollSeq;
    if (!runId || !state.run.running) return;
    try {
      var st = await apiGet("/api/publish/status?runId=" + encodeURIComponent(runId));
      // 代次/任务不匹配（已停止、已完成或已手动恢复产生新代次）时丢弃迟到旧响应，防把终态改回发布中
      if (seq !== state.pollSeq || runId !== state.run.runId || !state.run.running) return;
      state.run.pollFailures = 0;
      if (st && st.error && !st.status) { abortRunMonitor(st.error); return; }
      if (st.projectName) state.run.projectName = st.projectName;
      applyRunStatus(st);
      if (st.finished) {
        stopRunPolling();
        $("run-progress").hidden = true;
        $("btn-cancel").hidden = true;
        updatePublishButton();
        loadHistory();
        if (st.status === "success") showToast("发布成功：" + (st.outputDir || ""), "success");
        else if (st.status === "canceled") showToast("发布已取消");
        else showToast("发布未成功：" + sInfoText(st.status), "error");
      } else {
        scheduleNextPoll(900);
      }
    } catch (err) {
      if (seq !== state.pollSeq || runId !== state.run.runId || !state.run.running) return;
      if (err && err.authExpired) { stopRunPolling(); return; }
      state.run.pollFailures = (state.run.pollFailures || 0) + 1;
      var msg = err && err.message ? err.message : String(err);
      $("run-elapsed").textContent = "状态查询异常（" + state.run.pollFailures + "）：" + msg;
      if (msg.indexOf("未找到运行记录") >= 0) {
        abortRunMonitor("后台运行记录已不存在（任务已终止或服务重启）");
      } else if (state.run.pollFailures >= 5) {
        pauseRunMonitorForErrors(msg);
      } else {
        // 线性退避重试（1s / 2s / 3s / 4s 递进），避免故障期 900ms 连击且约 10 秒内可自愈
        scheduleNextPoll(Math.min(4000, state.run.pollFailures * 1000));
      }
    }
  }
  function sInfoText(s) { return ({ failed: "构建或发布失败，请查看日志错误详情", canceled: "已取消", timeout: "发布超时已终止" })[s] || s; }
  function stopRunPolling() {
    state.run.running = false;
    state.pollSeq++;
    if (state.run.timer) { clearTimeout(state.run.timer); state.run.timer = null; }
    if (state.run.cancelTimer) { clearTimeout(state.run.cancelTimer); state.run.cancelTimer = null; }
    $("btn-cancel").disabled = false; $("btn-cancel").textContent = "取消发布";
  }
  function startRunPolling(runId, projectName, startedAt) {
    stopRunPolling();
    state.run.runId = runId; state.run.running = true; state.run.pollFailures = 0; state.run.cancelRequested = false;
    state.run.startedAt = startedAt || Date.now(); state.run.projectName = projectName || ""; state.run.logText = "";
    $("run-progress").hidden = false;
    $("nuget-status-box").hidden = true;
    $("btn-cancel").hidden = false;
    $("artifacts-box").hidden = true;
    $("run-error-box").hidden = true;
    $("zip-inline-result").textContent = "";
    $("run-status-pill").textContent = "发布中"; $("run-status-pill").className = "pill running";
    updatePublishButton();
    pollRun();
    // 轮询改由 pollRun 内部按结果串行 scheduleNextPoll 调度，避免请求未返回就叠加并发查询
  }
  setInterval(function () {
    if (state.run.running && state.run.startedAt) $("run-elapsed").textContent = "已运行：" + fmtDuration(Date.now() - state.run.startedAt);
  }, 1000);

  async function doStartPublish() {
    if (!state.selected || state.run.starting || state.run.running) return;
    // 立即上锁并禁用按钮，防止后端启动请求未返回前重复点击并发拉起多个编译进程
    state.run.starting = true;
    updatePublishButton();
    $("run-status-pill").textContent = "正在启动…"; $("run-status-pill").className = "pill running";
    try {
      var r = await apiPost("/api/publish/start", collectOptions());
      state.run.starting = false;
      startRunPolling(r.runId, r.project, r.startedAt);
      saveViewState(false);
    } catch (err) {
      state.run.starting = false;
      showToast("启动发布失败：" + err.message, "error");
      $("run-error-box").hidden = false; $("run-error-box").textContent = err.message;
      $("run-status-pill").textContent = "启动失败"; $("run-status-pill").className = "pill danger";
      updatePublishButton();
    }
  }
  $("btn-publish-top").addEventListener("click", function () { $("btn-publish").click(); });
  $("btn-publish").addEventListener("click", function () {
    if (!state.plan || !state.plan.ok || state.run.running || state.run.starting || state.planTimer) return;
    if (JSON.stringify(collectOptions()) !== state.planInputKey) { schedulePlan(0); showToast("参数已变更，正在重新计算发布计划，请稍候"); return; }
    if ($("f-delete").checked) {
      var dir = $("f-outdir").value.trim() || (state.plan && state.plan.outputDir) || "";
      confirmDialog("确认清空输出目录", "<p>已勾选「发布前清空输出目录」，发布前将删除以下目录中的现有文件：</p><pre>" + escapeHtml(dir) + "</pre>", "确认清空并发布", true, function () { doStartPublish(); });
    } else { doStartPublish(); }
  });
  $("btn-cancel").addEventListener("click", async function () {
    if (!state.run.runId || !state.run.running) return;
    var runId = state.run.runId;
    state.run.cancelRequested = true;
    $("btn-cancel").disabled = true; $("btn-cancel").textContent = "正在取消…";
    $("run-status-pill").textContent = "正在取消…"; $("run-status-pill").className = "pill warn";
    // 兜底保护：若 15 秒后仍未收到终态（如进程树顽固残留），强制解除本地等待并允许重新发起
    state.run.cancelTimer = setTimeout(function () {
      if (state.run.running && state.run.runId === runId) abortRunMonitor("取消指令发出后 15 秒内未收到结束确认，已停止本地监控（请确认后台是否仍有编译进程）");
    }, 15000);
    try { await apiPost("/api/publish/cancel", { runId: runId }); showToast("已发送取消指令，正在终止进程树"); pollRun(); }
    catch (err) {
      if (!state.run.running) return;
      if (String(err.message || "").indexOf("未找到运行记录") >= 0) { abortRunMonitor("后台已无该运行记录"); return; }
      showToast("取消指令发送失败：" + err.message + "（可再次点击重试）", "error");
      $("btn-cancel").disabled = false; $("btn-cancel").textContent = "重试取消";
      state.run.cancelRequested = false;
    }
  });

  // ---------- 压缩 zip（真模态 + 完整状态机） ----------
  function openZipModal(sourceDir) {
    if (!sourceDir) { showToast("没有可压缩的输出目录", "error"); return; }
    var defaultZip = sourceDir.replace(/[\\/]+$/, "") + ".zip";
    openModal({
      title: "压缩发布产物为 zip",
      html: [
        "<p>源目录：<code>" + escapeHtml(sourceDir) + "</code></p>",
        '<div class="field"><label for="zip-target-path">压缩包保存路径（.zip）</label><input id="zip-target-path" type="text" value="' + escapeHtml(defaultZip) + '" /></div>',
        '<label class="check-line" style="margin-top:10px"><input id="zip-store-only" type="checkbox" /> <span>仅打包不压缩（原始存储，打包更快、包体更大）</span></label>',
        '<div id="zip-modal-status" class="notice info" style="margin-top:12px" role="status">准备就绪，点击「开始压缩」执行。</div>',
        '<div id="zip-result-actions" style="margin-top:10px" hidden></div>'
      ].join(""),
      buttons: [
        { label: "关闭", kind: "secondary" },
        { label: "开始压缩", kind: "primary", onClick: async function (btn) {
          var target = document.getElementById("zip-target-path").value.trim();
          var statusBox = document.getElementById("zip-modal-status");
          var resultActions = document.getElementById("zip-result-actions");
          var input = document.getElementById("zip-target-path");
          if (!target) { statusBox.className = "notice warn-soft"; statusBox.textContent = "请填写压缩包保存路径"; return false; }
          input.disabled = true; btn.disabled = true; btn.textContent = "正在压缩…";
          resultActions.hidden = true;
          statusBox.className = "notice info"; statusBox.textContent = "正在压缩 " + sourceDir + " …（大目录可能需要几十秒，请勿重复点击）";
          $("btn-zip-run").disabled = true; $("btn-zip-run").textContent = "正在压缩…";
          $("zip-inline-result").textContent = "正在压缩中…";
          try {
            var storeOnly = !!(document.getElementById("zip-store-only") && document.getElementById("zip-store-only").checked);
            var r = await apiPost("/api/zip", { dir: sourceDir, outZip: target, store: storeOnly });
            var okText = (r.store ? "打包完成（未压缩）" : "压缩完成") + "：" + r.zip + "（大小 " + fmtBytes(r.size) + (r.fileCount ? "，" + r.fileCount + " 个文件" : "") + "）";
            statusBox.className = "notice info"; statusBox.style.background = "var(--mcode-success-soft)"; statusBox.style.color = "var(--mcode-success)";
            statusBox.textContent = okText;
            $("zip-inline-result").textContent = "已生成 zip：" + r.zip + "（" + fmtBytes(r.size) + "）";
            resultActions.hidden = false;
            resultActions.innerHTML = '<button type="button" class="btn secondary" id="btn-open-zip-parent">打开 zip 所在目录</button>';
            document.getElementById("btn-open-zip-parent").addEventListener("click", function () { openFolder(dirname(r.zip)); });
            btn.textContent = "重新压缩";
            return false;
          } catch (err) {
            var errText = "压缩失败：" + err.message;
            statusBox.className = "notice danger"; statusBox.style.background = ""; statusBox.style.color = "";
            statusBox.textContent = errText;
            $("zip-inline-result").textContent = errText;
            btn.textContent = "重试压缩";
            return false;
          } finally {
            input.disabled = false; btn.disabled = false;
            $("btn-zip-run").disabled = false; $("btn-zip-run").textContent = "压缩为 zip";
          }
        } }
      ]
    });
  }
  $("btn-zip-run").addEventListener("click", function () {
    var dir = (state.run.lastStatus && state.run.lastStatus.outputDir) || (state.plan && state.plan.outputDir) || "";
    openZipModal(dir);
  });
  $("btn-open-art").addEventListener("click", function () {
    var dir = (state.run.lastStatus && state.run.lastStatus.outputDir) || $("plan-outdir").textContent || "";
    openFolder(dir === "—" ? "" : dir);
  });

  // ---------- 历史记录 ----------
  async function loadHistory() {
    try { var r = await apiGet("/api/history"); state.history = (r && r.history) || []; renderHistory(); }
    catch (err) { showToast("加载发布历史失败：" + err.message, "error"); }
  }
  $("btn-refresh-history").addEventListener("click", loadHistory);
  var HISTORY_COLLAPSED_COUNT = 3;
  var historyExpanded = false;
  function shortDirTail(p) {
    var parts = String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts.slice(-2).join("\\");
  }
  function fmtCardTime(ts) {
    if (!ts) return "—";
    try {
      var d = new Date(ts);
      var pad = function (n) { return n < 10 ? "0" + n : String(n); };
      var md = pad(d.getMonth() + 1) + "-" + pad(d.getDate());
      if (d.getFullYear() !== new Date().getFullYear()) md = d.getFullYear() + "-" + md;
      return md + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds());
    } catch (e) { return fmtTime(ts); }
  }
  function renderHistory() {
    var grid = $("history-grid"); grid.innerHTML = "";
    var total = state.history.length;
    $("history-empty").hidden = total > 0;
    $("btn-clear-history").disabled = total === 0;
    var shown = historyExpanded ? state.history : state.history.slice(0, HISTORY_COLLAPSED_COUNT);
    var hint = $("history-count-hint");
    if (total === 0) hint.textContent = "";
    else if (total <= HISTORY_COLLAPSED_COUNT) hint.textContent = "共 " + total + " 条";
    else hint.textContent = historyExpanded ? "已展开全部 " + total + " 条" : "显示最近 " + HISTORY_COLLAPSED_COUNT + " 条 / 共 " + total + " 条";
    $("history-more-wrap").hidden = total <= HISTORY_COLLAPSED_COUNT;
    $("btn-toggle-history").textContent = historyExpanded ? ("收起，只看最近 " + HISTORY_COLLAPSED_COUNT + " 条") : "展开其余 " + (total - HISTORY_COLLAPSED_COUNT) + " 条（共 " + total + " 条）";

    shown.forEach(function (h) {
      var s = statusLabel(h.status);
      var hasArt = !!(h.artifacts && h.artifacts.fileCount);
      var artText = hasArt ? (h.artifacts.fileCount + " 个文件 · " + fmtBytes(h.artifacts.totalBytes)) : ("警告 " + (h.warningCount || 0) + " · 错误 " + (h.errorCount || 0));
      var extraBadges = "";
      if (h.errorCount > 0) extraBadges += '<span class="hic-err">错误 ' + h.errorCount + "</span>";
      if (h.warningCount > 0) extraBadges += '<span class="hic-warn">警告 ' + h.warningCount + "</span>";
      var dirText = h.outputDir ? shortDirTail(h.outputDir) : "—";
      var card = document.createElement("article");
      card.className = "history-item-card st-" + escapeHtml(h.status || "unknown");
      card.tabIndex = 0;
      card.title = h.projectPath || h.projectName || "";
      card.innerHTML =
        '<div class="hic-body">' +
          '<div class="hic-head"><span class="hic-name" title="' + escapeHtml(h.projectName || "") + '">' + escapeHtml(h.projectName || "项目") + '</span><button type="button" class="hic-del" title="删除此条记录" aria-label="删除此条记录"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
          '<div class="hic-sub"><span class="pill ' + s.cls + '">' + escapeHtml(s.text) + '</span><span class="hic-duration">耗时 ' + escapeHtml(fmtDuration(h.elapsedMs)) + "</span></div>" +
          '<div class="hic-meta">' +
            '<div class="hic-time-row"><span title="' + escapeHtml(fmtTime(h.startedAt)) + '">' + escapeHtml(fmtCardTime(h.startedAt)) + "</span><span>" + extraBadges + "</span></div>" +
            '<div class="hic-meta-row"><span class="hic-meta-label">产物</span><span class="hic-meta-val">' + escapeHtml(artText) + "</span></div>" +
            '<div class="hic-meta-row"><span class="hic-meta-label">目录</span><span class="hic-meta-val mono" title="' + escapeHtml(h.outputDir || "无输出目录") + '">' + escapeHtml(dirText) + "</span></div>" +
          "</div>" +
        "</div>";
      var acts = document.createElement("div");
      acts.className = "hic-actions";
      var mkBtn = function (label, fn, primary) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "btn small " + (primary ? "secondary" : "ghost");
        b.textContent = label;
        b.addEventListener("click", function (e) { e.stopPropagation(); fn(); });
        acts.appendChild(b);
      };
      mkBtn("详情", function () { showHistoryDetail(h); }, true);
      if (h.outputDir) {
        mkBtn("打开目录", function () { openFolder(h.outputDir); }, false);
        mkBtn("压缩 zip", function () { openZipModal(h.outputDir); }, false);
      }
      card.appendChild(acts);
      card.querySelector(".hic-del").addEventListener("click", function (e) {
        e.stopPropagation();
        confirmDialog(
          "删除此条发布记录",
          '<p>确定删除 <b>' + escapeHtml(h.projectName || "项目") + "</b> 在 " + escapeHtml(fmtTime(h.startedAt)) + " 的这条发布记录吗？</p>" + '<p class="meta">仅删除历史记录，不会删除输出目录中已发布的文件。</p>',
          "删除记录",
          true,
          function () { return clearHistoryRecords([String(h.runId)], "已删除 1 条历史记录"); }
        );
      });
      card.addEventListener("click", function () { showHistoryDetail(h); });
      card.addEventListener("keydown", function (e) { if (e.key === "Enter" && e.target === card) showHistoryDetail(h); });
      grid.appendChild(card);
    });
  }
  $("btn-toggle-history").addEventListener("click", function () { historyExpanded = !historyExpanded; renderHistory(); });
  async function clearHistoryRecords(runIds, okMsg) {
    var r = await apiPost("/api/history/clear", runIds ? { runIds: runIds } : {});
    state.history = (r && r.history) || [];
    if (state.history.length <= HISTORY_COLLAPSED_COUNT) historyExpanded = false;
    renderHistory();
    showToast(okMsg, "success");
  }
  $("btn-clear-history").addEventListener("click", function () {
    if (!state.history.length) return;
    confirmDialog(
      "清空全部发布历史",
      "<p>确定清空全部 <b>" + state.history.length + "</b> 条发布历史记录吗？此操作不可恢复。</p>" + '<p class="meta">仅清除历史记录列表，不会删除磁盘上任何已发布的文件或 zip 包，也不影响正在进行的发布。</p>',
      "全部清空",
      true,
      function () { return clearHistoryRecords(null, "已清空全部发布历史"); }
    );
  });
  function showHistoryDetail(h) {
    var s = statusLabel(h.status);
    var artText = "";
    if (h.artifacts && h.artifacts.fileCount) artText = h.artifacts.fileCount + " 个文件，共 " + fmtBytes(h.artifacts.totalBytes);
    var html = [
      '<dl class="kv-list">',
      "<dt>状态</dt><dd><span class=\"pill " + s.cls + "\">" + escapeHtml(s.text) + "</span>（exit " + (h.exitCode == null ? "—" : h.exitCode) + "）</dd>",
      "<dt>项目</dt><dd>" + escapeHtml(h.projectName || "") + "</dd>",
      "<dt>开始时间</dt><dd>" + escapeHtml(fmtTime(h.startedAt)) + "</dd>",
      "<dt>耗时</dt><dd>" + escapeHtml(fmtDuration(h.elapsedMs)) + "</dd>",
      "<dt>输出目录</dt><dd><code>" + escapeHtml(h.outputDir || "") + "</code></dd>",
      "<dt>产物统计</dt><dd>" + escapeHtml(artText || "未采集") + "</dd>",
      "<dt>警告 / 错误</dt><dd>" + (h.warningCount || 0) + " / " + (h.errorCount || 0) + "</dd>",
      "</dl><h3>执行命令</h3><pre>" + escapeHtml(h.command || "—") + "</pre>",
      "<h3>日志尾部</h3><pre>" + escapeHtml(h.logTail || "（该历史记录未缓存日志尾部；本次会话内的最新发布可在上方日志区查看）") + "</pre>"
    ].join("");
    openModal({
      title: "发布详情 — " + (h.projectName || ""), wide: true, html: html,
      buttons: [
        h.outputDir ? { label: "打开输出目录", kind: "secondary", onClick: function () { openFolder(h.outputDir); return false; } } : null,
        h.outputDir ? { label: "压缩 zip", kind: "secondary", onClick: function () { setTimeout(function () { openZipModal(h.outputDir); }, 50); } } : null,
        { label: "关闭", kind: "primary" }
      ].filter(Boolean)
    });
  }

  // ---------- 项目空间自动跟随与快捷切换 ----------
  function normRootKey(p) { return String(p || "").trim().replace(/[\\/]+$/, "").toLowerCase(); }
  function isPermDenied(err) {
    if (!err) return false;
    var code = String(err.code || "").toUpperCase();
    return code === "PERMISSION_DENIED" || /permission_denied/i.test(String(err.message || ""));
  }
  function dirDisplayLabel(dir) {
    var clean = String(dir).replace(/[\\/]+$/, "");
    var parts = clean.split(/[\\/]/);
    var name = parts[parts.length - 1] || clean;
    return name + " — " + clean;
  }
  function rememberCurrentRoot() {
    var root = $("scan-root") && $("scan-root").value.trim();
    if (!root) return;
    var key = normRootKey(root);
    state.rootMemory[key] = {
      slnPath: state.selectedSlnPath || "__ALL__",
      selectedPath: state.selected ? state.selected.path : "",
      savedAt: Date.now()
    };
    state.rootHistory = [root].concat((state.rootHistory || []).filter(function (x) { return normRootKey(x) !== key; })).slice(0, 12);
  }
  function renderWorkspaceSelect() {
    var sel = $("workspace-select");
    if (!sel) return;
    var currentKey = normRootKey($("scan-root").value);
    var wsDirs = state.workspaceRoots || [];
    var wsKeys = {};
    sel.innerHTML = "";
    var placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = wsDirs.length ? "选择项目空间快速切换…" : "选择项目目录快速切换…";
    sel.appendChild(placeholder);
    function makeOpt(dir, suffix) {
      var o = document.createElement("option");
      o.value = dir; o.textContent = dirDisplayLabel(dir) + (suffix || ""); o.title = dir;
      return o;
    }
    if (wsDirs.length) {
      var g1 = document.createElement("optgroup"); g1.label = "当前与最近项目空间";
      wsDirs.forEach(function (d) {
        var k = normRootKey(d); wsKeys[k] = true;
        g1.appendChild(makeOpt(d, (state.currentChatDir && k === normRootKey(state.currentChatDir)) ? "（当前会话目录）" : ""));
      });
      sel.appendChild(g1);
    }
    var his = (state.rootHistory || []).filter(function (d) { return !wsKeys[normRootKey(d)]; });
    if (his.length) {
      var g2 = document.createElement("optgroup"); g2.label = "最近扫描过的目录";
      his.forEach(function (d) { g2.appendChild(makeOpt(d, "")); });
      sel.appendChild(g2);
    }
    var matchOpt = Array.prototype.find.call(sel.options, function (o) { return o.value && normRootKey(o.value) === currentKey; });
    sel.value = matchOpt ? matchOpt.value : "";
  }
  function setWorkspaceHint(text) {
    var el = $("workspace-hint");
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || "";
  }
  function withTimeout(p, ms, code) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { var e = new Error("请求超时"); e.code = code || "APPROVAL_TIMEOUT"; reject(e); }, ms);
      p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }
  async function fetchWorkspaceCandidates() {
    var m = window.miniapp;
    var caps = m && m.capabilities;
    var canGet = !!(m && m.session && typeof m.session.get === "function" && (!caps || !caps.has || caps.has("session.get")));
    var canList = !!(m && m.session && typeof m.session.list === "function" && (!caps || !caps.has || caps.has("session.list")));
    if (!canGet && !canList) return null;
    var curChatDir = "";
    var denied = false, timedOut = false;
    if (canGet) {
      try {
        var cur = await withTimeout(m.session.get(), 20000, "APPROVAL_TIMEOUT");
        if (cur && cur.workspaceDir && !cur.isDefaultWorkspace) curChatDir = cur.workspaceDir;
      } catch (e) { if (isPermDenied(e)) denied = true; else if (e && e.code === "APPROVAL_TIMEOUT") timedOut = true; }
    }
    var listDirs = [];
    if (canList && !denied && !timedOut) {
      try {
        var res = await withTimeout(m.session.list(), 20000, "APPROVAL_TIMEOUT");
        var list = (res && res.sessions) || [];
        list.forEach(function (s) { if (s && s.workspaceDir && !s.isDefaultWorkspace) listDirs.push(s.workspaceDir); });
      } catch (e) { if (isPermDenied(e)) denied = true; else if (e && e.code === "APPROVAL_TIMEOUT") timedOut = true; }
    }
    if (denied) return { preferredDir: "", validDirs: [], denied: true };
    if (timedOut) return { preferredDir: "", validDirs: [], denied: false, timedOut: true };
    var combined = [];
    var seen = {};
    [curChatDir].concat(listDirs).forEach(function (d) {
      var k = normRootKey(d);
      if (d && !seen[k]) { seen[k] = true; combined.push(d); }
    });
    var validDirs = combined;
    if (combined.length) {
      try {
        var vr = await apiPost("/api/validate-roots", { roots: combined });
        if (vr && Array.isArray(vr.roots)) validDirs = vr.roots;
      } catch (e) { /* 校验接口不可用时保留原候选，扫描时再校验 */ }
    }
    state.workspaceRoots = validDirs;
    state.currentChatDir = curChatDir;
    renderWorkspaceSelect();
    var preferredDir = validDirs.length ? validDirs[0] : "";
    if (curChatDir) {
      var hit = validDirs.find(function (d) { return normRootKey(d) === normRootKey(curChatDir); });
      if (hit) preferredDir = hit;
    }
    return { preferredDir: preferredDir, validDirs: validDirs, denied: false };
  }
  async function switchWorkspaceRoot(dir, opts) {
    opts = opts || {};
    dir = String(dir || "").trim();
    if (!dir) return false;
    rememberCurrentRoot();
    saveViewState(false);
    var prevRoot = $("scan-root").value.trim();
    var prevSln = state.selectedSlnPath || "__ALL__";
    var prevProj = state.selected ? state.selected.path : "";
    var sameRoot = normRootKey(prevRoot) === normRootKey(dir);
    var mem = (state.rootMemory && state.rootMemory[normRootKey(dir)]) || {};
    if (!sameRoot) {
      // 不在此裸清 state.selected（避免残留右侧已选中面板 DOM），统一交由 doScan 判断后走 clearMissingSelection 清理
      state.restoringDraft = null;
    }
    $("scan-root").value = dir;
    var targetSln = sameRoot ? prevSln : (mem.slnPath || "__ALL__");
    var targetProj = sameRoot ? prevProj : (mem.selectedPath || "");
    var ok = await doScan(true, {
      preferSlnPath: targetSln,
      preferSelectedPath: targetProj,
      quiet: !!opts.quiet,
      selectionReason: "已切换根目录，请从列表中选择要发布的项目"
    });
    if (!ok && opts.fallbackRoot) {
      $("scan-root").value = opts.fallbackRoot;
      await doScan(true, { preferSlnPath: prevSln, preferSelectedPath: prevProj, quiet: true });
    }
    renderWorkspaceSelect();
    return ok;
  }
  async function runWorkspaceFollow(opts) {
    opts = opts || {};
    if (state.followBusy) return;
    state.followBusy = true;
    var mySeq = ++state.followSeq;
    try {
      setWorkspaceHint("正在获取项目目录…（若标签页上方出现权限确认提示，请点击「始终允许」）");
      var res = await fetchWorkspaceCandidates();
      if (mySeq !== state.followSeq) return;
      if (!res) {
        renderWorkspaceSelect();
        setWorkspaceHint("当前环境不支持自动读取会话目录，可从下拉中选择历史目录切换。");
        return;
      }
      if (res.denied) {
        $("chk-auto-follow").checked = false; state.autoFollow = false;
        saveViewState(false);
        renderWorkspaceSelect();
        setWorkspaceHint("未授予「会话目录」读取权限，自动跟随已关闭。可在插件详情页开启后重新勾选「自动跟随」。");
        return;
      }
      if (res.timedOut) {
        renderWorkspaceSelect();
        setWorkspaceHint("尚未获得会话目录授权（权限弹层可能未显示）。可到「插件 → 已安装 → .NET 发布工具」开启读取会话权限后重新勾选「自动跟随」，也可直接用上方的下拉切换历史目录。");
        return;
      }
      var shouldFollow = opts.manual || $("chk-auto-follow").checked;
      if (shouldFollow) {
        if (res.preferredDir) {
          var curRoot = $("scan-root").value.trim();
          if (normRootKey(res.preferredDir) !== normRootKey(curRoot)) {
            var fromChat = !!(state.currentChatDir && normRootKey(res.preferredDir) === normRootKey(state.currentChatDir));
            var ok = await switchWorkspaceRoot(res.preferredDir, { quiet: true, fallbackRoot: curRoot });
            setWorkspaceHint(ok
              ? ("已自动跟随" + (fromChat ? "当前会话" : "最近活跃") + "项目目录：" + res.preferredDir)
              : ("目标项目目录不可用，已保留原目录 " + curRoot));
          } else {
            setWorkspaceHint("当前已是跟随的项目目录：" + curRoot);
          }
        } else {
          setWorkspaceHint("未发现绑定项目的会话目录，可手动输入根目录或选择历史目录。");
        }
      } else {
        setWorkspaceHint(res.validDirs.length ? "可点击上方下拉切换项目空间目录。" : "");
      }
    } finally {
      if (mySeq === state.followSeq) { state.followBusy = false; renderWorkspaceSelect(); }
    }
  }
  $("chk-auto-follow").addEventListener("change", function () {
    state.autoFollow = $("chk-auto-follow").checked;
    saveViewState(false);
    if (state.autoFollow) runWorkspaceFollow({ manual: true });
  });
  $("workspace-select").addEventListener("change", function () {
    var dir = $("workspace-select").value;
    if (dir) switchWorkspaceRoot(dir, { quiet: false });
    else renderWorkspaceSelect();
  });

  // ---------- 视图状态持久化与恢复 ----------
  function collectDraftOptions() {
    return {
      tfm: $("f-tfm").value, configuration: $("f-config").value, platform: $("f-platform").value,
      deploymentMode: $("f-deploy").value, rid: $("f-rid").value, singleFile: $("f-single").checked,
      readyToRun: $("f-r2r").checked, trimmed: $("f-trim").checked, trimMode: $("f-trimmode").value,
      aot: $("f-aot").checked, compressSingleFile: $("f-compress").checked, includeNativeLibs: $("f-nativelibs").checked,
      debugType: $("f-debugtype").value, deleteExisting: $("f-delete").checked, noRestore: $("f-norestore").checked,
      outputDir: $("f-outdir").value, extraArgs: $("f-extra").value, timeoutSec: $("f-timeout").value, nugetSource: $("f-nuget-source").value || "", nugetSourceCustom: $("f-nuget-source-custom").value, preset: (document.querySelector('input[name="preset"]:checked') || {}).value || ""
    };
  }
  function saveViewState(syncServer) {
    var autoBox = $("chk-auto-follow");
    state.autoFollow = autoBox ? !!autoBox.checked : state.autoFollow;
    var view = {
      scanRoot: $("scan-root").value, scanDepth: $("scan-depth").value, filter: $("project-filter").value,
      selectedPath: state.selected ? state.selected.path : "", selectedSlnPath: state.selectedSlnPath || "__ALL__", draft: collectDraftOptions(), themeMode: state.themeMode,
      autoFollow: state.autoFollow, rootMemory: state.rootMemory, rootHistory: state.rootHistory, savedAt: Date.now()
    };
    try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch (e) {}
    if (syncServer) {
      apiPost("/api/settings", { scanRoot: view.scanRoot, scanDepth: view.scanDepth, lastProjectPath: view.selectedPath, themeMode: view.themeMode }).catch(function () {});
    }
  }
  var settingsDebounce = null;
  function queueServerSave() { clearTimeout(settingsDebounce); settingsDebounce = setTimeout(function () { saveViewState(true); }, 1200); }
  document.addEventListener("input", function () { saveViewState(false); queueServerSave(); });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") {
    saveViewState(false);
    try { fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scanRoot: $("scan-root").value, lastProjectPath: state.selected ? state.selected.path : "" }), keepalive: true }).catch(function () {}); } catch (e) {}
  } });

  function applyDraftToForm(draft) {
    if (!draft) return;
    var setVal = function (id, v) { if (v !== undefined && v !== null) $(id).value = String(v); };
    setVal("f-config", draft.configuration); setVal("f-platform", draft.platform); setVal("f-deploy", draft.deploymentMode);
    setVal("f-rid", draft.rid); setVal("f-trimmode", draft.trimMode); setVal("f-debugtype", draft.debugType);
    setVal("f-outdir", draft.outputDir); setVal("f-extra", draft.extraArgs); setVal("f-timeout", draft.timeoutSec);
    var rawNs = String(draft.nugetSource || "");
    var isOldCustom = rawNs.indexOf("custom:") === 0;
    var selVal = isOldCustom ? "custom" : rawNs;
    if (selVal !== "" && selVal !== "custom" && !/^https?:\/\//i.test(selVal)) selVal = "";
    setVal("f-nuget-source", selVal);
    if (draft.nugetSourceCustom !== undefined && !isOldCustom) setVal("f-nuget-source-custom", draft.nugetSourceCustom);
    else if (isOldCustom) setVal("f-nuget-source-custom", rawNs.slice(7));
    if (typeof updateNugetCustomVisibility === "function") updateNugetCustomVisibility();
    if (typeof draft.singleFile === "boolean") $("f-single").checked = draft.singleFile;
    if (typeof draft.readyToRun === "boolean") $("f-r2r").checked = draft.readyToRun;
    if (typeof draft.trimmed === "boolean") $("f-trim").checked = draft.trimmed;
    if (typeof draft.aot === "boolean") $("f-aot").checked = draft.aot;
    if (typeof draft.compressSingleFile === "boolean") $("f-compress").checked = draft.compressSingleFile;
    if (typeof draft.includeNativeLibs === "boolean") $("f-nativelibs").checked = draft.includeNativeLibs;
    if (typeof draft.deleteExisting === "boolean") $("f-delete").checked = draft.deleteExisting;
    if (typeof draft.noRestore === "boolean") $("f-norestore").checked = draft.noRestore;
    if (draft.preset && PRESET_MAP[draft.preset]) { document.querySelectorAll('input[name="preset"]').forEach(function (r) { r.checked = r.value === draft.preset; }); }
    else syncPresetFromSwitches();
    if (draft.tfm && Array.prototype.some.call($("f-tfm").options, function (o) { return o.value === draft.tfm; })) $("f-tfm").value = draft.tfm;
    updateFrameworkVisibility(); updateSubOptions(); schedulePlan(50);
  }

  // 阻止浏览器把弹层上的滚轮应用到外层页面；由代码只滚动弹层自身，滚到底也不穿透
  function bindPopupWheel(pop) {
    if (!pop) return;
    pop.addEventListener("wheel", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var factor = e.deltaMode === 1 ? 16 : (e.deltaMode === 2 ? pop.clientHeight : 1);
      pop.scrollTop += e.deltaY * factor;
    }, { passive: false });
  }

  // ---------- 统一自定义单选下拉（复用 RID 弹层样式，原生 select 隐藏作数据层） ----------
  var ucInstances = [];
  var openUcInstance = null;

  function syncUcInstance(inst) {
    var sel = inst.select, btn = inst.btn;
    var cur = sel.options[sel.selectedIndex];
    var text = cur ? cur.textContent : (sel.value || "");
    if (inst.labelEl.textContent !== text) inst.labelEl.textContent = text;
    btn.title = text || sel.title || "";
    if (btn.disabled !== sel.disabled) btn.disabled = sel.disabled;
  }

  function closeUcPopup(inst) {
    inst = inst || openUcInstance;
    if (!inst) return;
    inst.popup.hidden = true;
    inst.btn.setAttribute("aria-expanded", "false");
    inst.activeIdx = -1;
    if (openUcInstance === inst) openUcInstance = null;
  }
  function syncSelectNow(sel) {
    if (!sel || typeof ucInstances === "undefined") return;
    for (var i = 0; i < ucInstances.length; i++) {
      if (ucInstances[i].select === sel) syncUcInstance(ucInstances[i]);
    }
  }

  function getUcSelectableItems(inst) {
    return Array.prototype.slice.call(inst.popup.querySelectorAll(".uc-item:not(.disabled)"));
  }

  function setUcActiveIndex(inst, idx) {
    var items = getUcSelectableItems(inst);
    if (!items.length) { inst.activeIdx = -1; return; }
    inst.activeIdx = (idx + items.length) % items.length;
    items.forEach(function (el, i) { el.classList.toggle("active", i === inst.activeIdx); });
    items[inst.activeIdx].scrollIntoView({ block: "nearest" });
  }

  function renderUcOptions(inst) {
    var sel = inst.select, pop = inst.popup;
    pop.innerHTML = "";
    var flat = [];
    function addOption(opt) {
      var b = document.createElement("button");
      b.type = "button"; b.tabIndex = -1;
      b.className = "combo-item uc-item" + (opt.disabled ? " disabled" : "");
      b.textContent = opt.textContent;
      b.title = opt.textContent;
      b.setAttribute("role", "option");
      b.setAttribute("aria-selected", opt.selected ? "true" : "false");
      if (opt.selected) b.classList.add("active");
      var idx = flat.length;
      flat.push(opt);
      b.addEventListener("click", function (e) {
        e.preventDefault(); e.stopPropagation();
        if (opt.disabled || sel.disabled) return;
        chooseUcOption(inst, opt, idx);
      });
      pop.appendChild(b);
    }
    Array.prototype.forEach.call(sel.children, function (child) {
      if (child.tagName === "OPTGROUP") {
        var g = document.createElement("div");
        g.className = "uc-group-label"; g.textContent = child.label || child.getAttribute("label") || "";
        pop.appendChild(g);
        Array.prototype.forEach.call(child.children, function (sub) { if (sub.tagName === "OPTION") addOption(sub); });
      } else if (child.tagName === "OPTION") {
        addOption(child);
      }
    });
    if (!flat.length) {
      var em = document.createElement("div"); em.className = "combo-empty"; em.textContent = "暂无可选项";
      pop.appendChild(em);
    }
    var selectedFlat = flat.indexOf(sel.options[sel.selectedIndex]);
    inst.flatOptions = flat;
    inst.activeIdx = -1;
    if (selectedFlat >= 0) {
      var items = getUcSelectableItems(inst);
      var targetEl = pop.querySelectorAll(".uc-item")[selectedFlat];
      var k = items.indexOf(targetEl);
      if (k >= 0) inst.activeIdx = k;
    }
  }

  function positionUcPopup(inst) {
    var r = inst.btn.getBoundingClientRect();
    var pop = inst.popup;
    pop.style.left = Math.max(8, r.left) + "px";
    pop.style.width = r.width + "px";
    pop.style.visibility = "hidden";
    pop.hidden = false;
    var ph = Math.min(236, pop.offsetHeight || 200);
    var vh = window.innerHeight || document.documentElement.clientHeight || 700;
    var spaceBelow = vh - r.bottom - 8, spaceAbove = r.top - 8;
    var openUp = (spaceBelow < Math.min(ph, 180) && spaceAbove > spaceBelow);
    var maxH = Math.max(90, Math.min(236, openUp ? spaceAbove - 4 : spaceBelow - 4));
    pop.style.maxHeight = maxH + "px";
    pop.style.top = (openUp ? Math.max(8, r.top - 4 - pop.offsetHeight) : Math.min(vh - maxH - 4, r.bottom + 4)) + "px";
    pop.style.visibility = "";
  }

  function openUcPopup(inst) {
    if (inst.select.disabled) return;
    if (openUcInstance && openUcInstance !== inst) closeUcPopup(openUcInstance);
    syncUcInstance(inst);
    renderUcOptions(inst);
    positionUcPopup(inst);
    openUcInstance = inst;
    inst.btn.setAttribute("aria-expanded", "true");
  }

  function chooseUcOption(inst, opt) {
    var sel = inst.select;
    sel.value = opt.value;
    if (opt.value !== sel.value) {
      // value 重复时按 option 索引精确选中
      for (var i = 0; i < sel.options.length; i++) { if (sel.options[i] === opt) { sel.selectedIndex = i; break; } }
    } else {
      opt.selected = true;
    }
    syncUcInstance(inst);
    closeUcPopup(inst);
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    inst.btn.focus();
  }

  function enhanceSelect(sel) {
    if (!sel || sel.dataset.ucReady === "1") return;
    sel.dataset.ucReady = "1";
    sel.classList.add("native-select-hidden");
    sel.setAttribute("aria-hidden", "true");
    sel.tabIndex = -1;

    var btn = document.createElement("button");
    btn.type = "button"; btn.className = "uc-select-trigger";
    btn.setAttribute("aria-haspopup", "listbox"); btn.setAttribute("aria-expanded", "false");
    if (sel.id) btn.setAttribute("data-for-select", sel.id);
    btn.innerHTML = '<span class="uc-select-label"></span><span class="uc-select-arrow" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></span>';
    var pop = document.createElement("div");
    pop.className = "combo-popup uc-select-popup";
    pop.setAttribute("role", "listbox");
    pop.hidden = true;
    bindPopupWheel(pop);

    sel.insertAdjacentElement("afterend", btn);
    document.body.appendChild(pop);

    var inst = { select: sel, btn: btn, popup: pop, labelEl: btn.querySelector(".uc-select-label"), activeIdx: -1, flatOptions: [] };
    ucInstances.push(inst);
    syncUcInstance(inst);

    btn.addEventListener("click", function () {
      if (btn.disabled) return;
      if (!pop.hidden && openUcInstance === inst) closeUcPopup(inst);
      else openUcPopup(inst);
    });
    btn.addEventListener("keydown", function (e) {
      var isOpen = !pop.hidden && openUcInstance === inst;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!isOpen) openUcPopup(inst);
        else setUcActiveIndex(inst, inst.activeIdx + (e.key === "ArrowDown" ? 1 : -1));
      } else if ((e.key === "Enter" || e.key === " ") && isOpen) {
        e.preventDefault();
        var items = getUcSelectableItems(inst);
        if (inst.activeIdx >= 0 && items[inst.activeIdx]) items[inst.activeIdx].click();
      } else if (e.key === "Tab") {
        // Tab 正常切走焦点并关闭弹层，避免弹层悬空留在屏幕上
        if (isOpen) closeUcPopup(inst);
      }
    });
    sel.addEventListener("change", function () { syncUcInstance(inst); });
    sel.addEventListener("input", function () { syncUcInstance(inst); });

    // 点击关联 label 时聚焦并打开自定义下拉
    if (sel.id) {
      document.querySelectorAll('label[for="' + sel.id + '"]').forEach(function (lb) {
        lb.addEventListener("click", function (e) {
          if (sel.disabled) return;
          e.preventDefault(); btn.focus(); openUcPopup(inst);
        });
      });
    }
  }

  function enhanceAllSelects() {
    document.querySelectorAll("select:not([data-uc-ready])").forEach(enhanceSelect);
  }

  function initUnifiedSelects() {
    if (initUnifiedSelects.done) return;
    initUnifiedSelects.done = true;
    enhanceAllSelects();
    // 动态插入的 <select> 也自动统一为自定义弹层
    var mo = new MutationObserver(function (records) {
      var need = false;
      for (var i = 0; i < records.length; i++) {
        var nodes = records[i].addedNodes || [];
        for (var j = 0; j < nodes.length; j++) {
          var n = nodes[j];
          if (n.nodeType !== 1) continue;
          if ((n.tagName === "SELECT" && !n.dataset.ucReady) || (n.querySelector && n.querySelector("select:not([data-uc-ready])"))) { need = true; break; }
        }
        if (need) break;
      }
      if (need) enhanceAllSelects();
    });
    mo.observe(document.body, { childList: true, subtree: true });

    document.addEventListener("pointerdown", function (e) {
      if (!openUcInstance) return;
      if (openUcInstance.popup.contains(e.target) || openUcInstance.btn.contains(e.target)) return;
      closeUcPopup(openUcInstance);
    }, true);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && openUcInstance) {
        e.preventDefault(); e.stopPropagation();
        var last = openUcInstance;
        var activeEl = document.activeElement;
        var shouldReturnFocus = (activeEl === last.btn || last.popup.contains(activeEl));
        closeUcPopup(last);
        // 焦点已切到别处时只关闭弹层，不强拽焦点回旧下拉按钮
        if (shouldReturnFocus) last.btn.focus();
      }
    }, true);
    window.addEventListener("resize", function () { if (openUcInstance) closeUcPopup(openUcInstance); });
    window.addEventListener("scroll", function (e) {
      if (!openUcInstance) return;
      if (openUcInstance.popup.contains(e.target)) return;
      closeUcPopup(openUcInstance);
    }, true);
    // 代码直接给 select.value 赋值（未派发事件）时的轻量兜底同步；顺带同步窄屏吸底栏状态
    setInterval(function () {
      for (var i = 0; i < ucInstances.length; i++) syncUcInstance(ucInstances[i]);
      syncCompactDock();
    }, 300);
  }

  // ---------- 侧边栏紧凑档吸底发布栏（镜像主按钮状态，点击转发主按钮，不重复业务逻辑） ----------
  function syncCompactDock() {
    var dockPub = $("dock-publish"), dockCancel = $("dock-cancel");
    if (!dockPub || !dockCancel) return;
    var mainPub = $("btn-publish"), mainCancel = $("btn-cancel");
    $("dock-proj-name").textContent = state.selected ? state.selected.name : "未选择项目";
    var statusText = "请选择项目并确认发布计划";
    if (state.run.running) statusText = $("run-elapsed").textContent || "正在发布…";
    else if (state.plan) {
      var blockers = (state.plan.blockers && state.plan.blockers.length) || 0;
      statusText = blockers ? ("计划有 " + blockers + " 项阻断，请处理") : "发布计划已就绪";
    } else if (state.selected) statusText = "正在计算发布计划…";
    $("dock-status").textContent = statusText;
    dockPub.disabled = mainPub.disabled;
    dockPub.textContent = mainPub.textContent || "开始发布";
    dockPub.hidden = mainPub.hidden;
    dockPub.style.display = mainPub.style.display === "none" ? "none" : "";
    dockCancel.hidden = mainCancel.hidden;
    dockCancel.disabled = mainCancel.disabled;
    dockCancel.textContent = mainCancel.textContent || "取消发布";
  }
  $("dock-publish").addEventListener("click", function () { var b = $("btn-publish"); if (!b.disabled) b.click(); });
  $("dock-cancel").addEventListener("click", function () { var b = $("btn-cancel"); if (!b.disabled) b.click(); });

  // ---------- 启动 ----------
  async function init() {
    initUnifiedSelects();
    applyTheme(); initHostTheme(); initWindowControls();
    var localView = null;
    try { localView = JSON.parse(localStorage.getItem(VIEW_KEY) || "null"); } catch (e) {}
    if (localView) {
      if (localView.scanRoot) $("scan-root").value = localView.scanRoot;
      if (localView.scanDepth) $("scan-depth").value = localView.scanDepth;
      if (localView.filter) $("project-filter").value = localView.filter;
      if (localView.themeMode && !localView.themeModeLocked) { state.themeMode = localView.themeMode; applyTheme(); }
      if (typeof localView.autoFollow === "boolean") { state.autoFollow = localView.autoFollow; $("chk-auto-follow").checked = localView.autoFollow; }
      if (localView.rootMemory && typeof localView.rootMemory === "object") state.rootMemory = localView.rootMemory;
      if (Array.isArray(localView.rootHistory)) state.rootHistory = localView.rootHistory;
    }
    try {
      var boot = await apiGet("/api/bootstrap");
      renderEnv(boot.env);
      state.history = boot.history || []; renderHistory();
      var st = boot.settings || {};
      if (!localView || !localView.scanRoot) { if (st.scanRoot) $("scan-root").value = st.scanRoot; if (st.scanDepth) $("scan-depth").value = st.scanDepth; }
      state.restoringDraft = localView || { selectedPath: st.lastProjectPath || "" };
      if (boot.activeRunIds && boot.activeRunIds.length) {
        startRunPolling(boot.activeRunIds[0], "恢复中的发布任务", Date.now());
        showToast("已恢复正在进行的发布任务监控");
      }
    } catch (err) {
      renderEnv({ error: err.message });
      showToast("初始化后端连接失败：" + err.message, "error");
    }
    if (localView && localView.selectedSlnPath) state.selectedSlnPath = localView.selectedSlnPath;
    await doScan(false);
    var wantPath = (state.restoringDraft && state.restoringDraft.selectedPath) || (localView && localView.selectedPath);
    if (wantPath) {
      var match = state.projects.find(function (p) { return p.path.toLowerCase() === String(wantPath).toLowerCase(); });
      if (match) {
        if (!getActivePool().some(function (x) { return x.path.toLowerCase() === match.path.toLowerCase(); })) { state.selectedSlnPath = "__ALL__"; renderSolutionSelect(); }
        var draft = (state.restoringDraft && state.restoringDraft.draft) || (localView && localView.draft);
        await selectProject(match, { keepDraft: true });
        if (draft) { applyDraftToForm(draft); await loadProfiles(match.path); }
      }
    }
    state.restoringDraft = null;
    renderProjectList();
    rememberCurrentRoot();
    saveViewState(false);
    renderWorkspaceSelect();
    runWorkspaceFollow({ onInit: true });
  }
  init();
})();
