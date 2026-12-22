import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { spawn, spawnSync, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";

const ENGINE_PATH = fileURLToPath(new URL("./publish-engine.mjs", import.meta.url));
const CLIENT_DIR = fileURLToPath(new URL("../client/", import.meta.url));
const IS_WIN = process.platform === "win32";

// Mini App 沙箱环境块仅含少量键（实测缺 ProgramFiles(x86)、ProgramData 等），
// 会导致 NuGet 计算机器级配置目录时 Path.Combine(null, ...) 报 path1 null。仅补齐缺失项，不覆盖已有值。
if (IS_WIN) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  const winDefaults = {
    "SystemRoot": systemRoot,
    "windir": systemRoot,
    "SystemDrive": process.env.SystemDrive || "C:",
    "ProgramFiles": "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    "ProgramW6432": "C:\\Program Files",
    "CommonProgramFiles": "C:\\Program Files\\Common Files",
    "CommonProgramFiles(x86)": "C:\\Program Files (x86)\\Common Files",
    "CommonProgramW6432": "C:\\Program Files\\Common Files",
    "ProgramData": "C:\\ProgramData",
    "ALLUSERSPROFILE": "C:\\ProgramData",
    "ComSpec": path.join(systemRoot, "System32", "cmd.exe"),
    "PUBLIC": "C:\\Users\\Public",
    "OS": "Windows_NT",
    "PATHEXT": ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC",
  };
  for (const [k, v] of Object.entries(winDefaults)) {
    if (!process.env[k]) process.env[k] = v;
  }
  let home = process.env.USERPROFILE || "";
  try { if (!home || !fs.existsSync(home)) home = os.homedir(); } catch {}
  if (home) {
    if (!process.env.USERPROFILE) process.env.USERPROFILE = home;
    if (!process.env.APPDATA) process.env.APPDATA = path.join(home, "AppData", "Roaming");
    if (!process.env.LOCALAPPDATA) process.env.LOCALAPPDATA = path.join(home, "AppData", "Local");
    if (!process.env.DOTNET_CLI_HOME || !fs.existsSync(process.env.DOTNET_CLI_HOME)) process.env.DOTNET_CLI_HOME = home;
    if (!process.env.NUGET_PACKAGES) process.env.NUGET_PACKAGES = path.join(home, ".nuget", "packages");
  }
}

function runProbe(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout || "").trim().slice(0, 600), stderr: String(stderr || "").trim().slice(0, 600) });
    });
  });
}

async function envDiagnostics() {
  const [ver, locals] = await Promise.all([
    runProbe("dotnet", ["--version"]),
    runProbe("dotnet", ["nuget", "locals", "global-packages", "--list"]),
  ]);
  return {
    defaultSdk: ver.code === 0 ? ver.stdout : (ver.stderr || "不可用"),
    nugetGlobalPackages: locals.code === 0 ? locals.stdout : (locals.stderr || locals.stdout || "查询失败"),
    envPresence: {
      USERPROFILE: process.env.USERPROFILE || "(空)", APPDATA: process.env.APPDATA || "(空)",
      LOCALAPPDATA: process.env.LOCALAPPDATA || "(空)", HOMEDRIVE: process.env.HOMEDRIVE || "(空)",
      HOMEPATH: process.env.HOMEPATH || "(空)", SystemDrive: process.env.SystemDrive || "(空)",
      osHomedir: os.homedir(), programFilesX86: process.env["ProgramFiles(x86)"] || "(空)",
    },
  };
}

const SOLUTION_SKIP_DIRS = new Set(["bin", "obj", "node_modules", "packages", ".git", ".vs", ".idea", "dist", "publish"]);

function collectSolutionFiles(rootDir, maxDepth) {
  const max = Math.max(0, Math.min(6, Number(maxDepth) || 3));
  const out = [];
  const walk = (dir, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith(".") || ent.name.startsWith("~")) continue;
        if (SOLUTION_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        if (depth < max) walk(full, depth + 1);
      } else if (ent.isFile() && /\.(sln|slnx)$/i.test(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(rootDir, 0);
  return out.sort();
}

function parseSolutionProjectPaths(slnFile) {
  let text = "";
  try { text = fs.readFileSync(slnFile, "utf8"); } catch { return []; }
  const dir = path.dirname(slnFile);
  const rels = [];
  if (/\.slnx$/i.test(slnFile)) {
    const re = /<Project\b[^>]*?\bPath\s*=\s*["']([^"']+\.(?:cs|vb|fs)proj)["'][^>]*>/gi;
    let m; while ((m = re.exec(text)) !== null) rels.push(m[1]);
  } else {
    const re = /Project\s*\([^)]*\)\s*=\s*"[^"]*"\s*,\s*"([^"]+\.(?:cs|vb|fs)proj)"/gi;
    let m; while ((m = re.exec(text)) !== null) rels.push(m[1]);
  }
  const seen = new Set();
  const abs = [];
  for (const r of rels) {
    const full = path.resolve(dir, r.replace(/[\\/]+/g, path.sep));
    const key = IS_WIN ? full.toLowerCase() : full;
    if (seen.has(key)) continue;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    seen.add(key);
    abs.push(full);
  }
  return abs;
}

function buildProjectFallback(csprojPath, rootDir) {
  let text = "";
  try { text = fs.readFileSync(csprojPath, "utf8"); } catch {}
  const tag = (text.match(/<Project\b[^>]*>/i) || [""])[0];
  const xv = (t) => { const m = new RegExp("<" + t + "(?:\\s[^>]*)?>\\s*([^<]*?)\\s*</" + t + ">", "i").exec(text); return m ? m[1].trim() : ""; };
  const tf = xv("TargetFramework");
  const tfs = xv("TargetFrameworks");
  const tfv = xv("TargetFrameworkVersion");
  let tfms = tf ? [tf] : (tfs ? tfs.split(";").map((s) => s.trim()).filter(Boolean) : []);
  if (!tfms.length && tfv) { const m = /^v(\d+)\.(\d+)(?:\.(\d+))?$/.exec(tfv); if (m) tfms = ["net" + m[1] + m[2] + (m[3] || "")]; }
  if (!tfms.length) {
    // 向上逐级继承 Directory.Build.props 中的 TFM（与引擎 analyzeProject 保持一致）
    let cur = path.dirname(csprojPath);
    const fsRoot = path.parse(cur).root;
    const cleanProp = (s) => (s && s.indexOf("$(") < 0 ? String(s).trim() : "");
    while (true) {
      try {
        const pp = path.join(cur, "Directory.Build.props");
        if (fs.existsSync(pp)) {
          const ptext = fs.readFileSync(pp, "utf8");
          const pval = (t) => { const m = new RegExp("<" + t + "(?:\\s[^>]*)?>\\s*([^<]*?)\\s*</" + t + ">", "i").exec(ptext); return m ? cleanProp(m[1]) : ""; };
          const ptf = pval("TargetFramework"), ptfs = pval("TargetFrameworks"), ptfv = pval("TargetFrameworkVersion");
          if (ptf) { tfms = [ptf]; break; }
          if (ptfs) { const arr = ptfs.split(";").map(cleanProp).filter(Boolean); if (arr.length) { tfms = arr; break; } }
          if (ptfv) { const m = /^v(\d+)\.(\d+)(?:\.(\d+))?$/.exec(ptfv); if (m) { tfms = ["net" + m[1] + m[2] + (m[3] || "")]; break; } }
        }
      } catch { /* 忽略读取异常 */ }
      if (cur === fsRoot) break;
      const up = path.dirname(cur);
      if (!up || up === cur) break;
      cur = up;
    }
  }
  const dir = path.dirname(csprojPath);
  const name = path.basename(csprojPath, path.extname(csprojPath));
  return {
    path: csprojPath, name, relPath: path.relative(rootDir, csprojPath),
    kind: /\bSdk\s*=/i.test(tag) ? "sdk" : (tfv ? "classic" : "sdk"),
    tfms, outputType: xv("OutputType") || (/Microsoft\.NET\.Sdk\.Web/i.test(tag) ? "Exe" : "Library"), assemblyName: xv("AssemblyName") || name, version: "",
    useWPF: /^true$/i.test(xv("UseWPF")), useWinForms: /^true$/i.test(xv("UseWindowsForms")),
    isWeb: /Microsoft\.NET\.Sdk\.Web/i.test(tag), publishAot: /^true$/i.test(xv("PublishAot")),
    profiles: [], readable: /<Project[\s>]/i.test(text),
  };
}

function sendJson(res, statusCode, obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": String(body.length),
  });
  res.end(body);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { reject(new Error("请求 JSON 格式错误")); }
    });
    req.on("error", reject);
  });
}

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + process.pid + "-" + Date.now().toString(36);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

class EngineBridge {
  constructor(logger) {
    this.logger = logger;
    this.child = null;
    this.buf = "";
    this.seq = 10;
    this.pending = new Map();
    this.starting = null;
    this.stopped = false;
    this.ready = false;
    this.onData = this.handleStdout.bind(this);
    this.onExit = this.handleExit.bind(this);
  }

  async ensure() {
    if (this.stopped) throw new Error("服务正在停止");
    if (this.child && this.child.exitCode === null && !this.child.killed && this.ready) return this.child;
    if (this.starting) return this.starting;
    this.starting = this.launch().finally(() => { this.starting = null; });
    return this.starting;
  }

  launch() {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [ENGINE_PATH], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      let settled = false;
      let initBuf = "";
      const initDataHandler = (chunk) => {
        initBuf += chunk.toString("utf8");
        let idx;
        while ((idx = initBuf.indexOf("\n")) >= 0) {
          const line = initBuf.slice(0, idx); initBuf = initBuf.slice(idx + 1);
          if (!line.trim()) continue;
          try {
            const m = JSON.parse(line);
            if (m.id === 1 && m.result && !settled) {
              settled = true;
              this.ready = true;
              cleanupInit();
              resolve(child);
              break;
            }
          } catch { /* ignore */ }
        }
      };
      const onExitBound = (code) => this.handleExit(child, code);
      const cleanupInit = () => {
        child.stdout.off("data", initDataHandler);
        child.stdout.off("data", this.onData);
        child.stdout.on("data", this.onData);
        child.off("exit", onInitExit);
        child.on("exit", onExitBound);
      };
      const onInitExit = (code) => {
        if (!settled) { settled = true; cleanupInit(); reject(new Error("发布引擎进程启动失败，退出码 " + code)); }
      };
      child.stderr.on("data", (c) => {
        const s = String(c || "").trim();
        if (s) this.logger.warn("engine stderr: " + s.slice(0, 300));
      });
      child.on("error", (err) => {
        if (!settled) { settled = true; cleanupInit(); reject(err); }
      });
      this.child = child;
      this.buf = "";
      child.stdout.on("data", initDataHandler);
      child.on("exit", onInitExit);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dotnet-publish-miniapp", version: "1.0.0" } } }) + "\n");
      setTimeout(() => {
        if (!settled) { settled = true; cleanupInit(); try { child.kill(); } catch {} reject(new Error("发布引擎初始化超时")); }
      }, 15000).unref();
    });
  }

  handleStdout(chunk) {
    this.buf += chunk.toString("utf8");
    let idx;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx); this.buf = this.buf.slice(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = this.pending.get(msg.id);
      if (p) { this.pending.delete(msg.id); clearTimeout(p.timer); p.resolve(msg); }
    }
    if (this.buf.length > 4 * 1024 * 1024) this.buf = this.buf.slice(-65536);
  }

  handleExit(exitedChild, code) {
    // 只处理当前活跃子进程的退出：旧引擎延迟退出不得清掉新引擎句柄及其 pending 请求
    if (exitedChild && this.child !== exitedChild) return;
    this.ready = false;
    this.child = null;
    const err = new Error("发布引擎子进程已退出（code=" + code + "），下次操作将自动重启");
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  async rpc(method, params, timeoutMs) {
    await this.ensure();
    if (!this.child || !this.child.stdin.writable) throw new Error("发布引擎管道不可用");
    const id = ++this.seq;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("引擎调用超时：" + (params && params.name ? params.name : method)));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(payload, (err) => {
        if (err && this.pending.has(id)) {
          clearTimeout(timer); this.pending.delete(id); reject(err);
        }
      });
    });
  }

  async call(name, args, timeoutMs = 120000) {
    const res = await this.rpc("tools/call", { name, arguments: args || {} }, timeoutMs);
    if (res.error) throw new Error(res.error.message || "引擎 RPC 错误");
    const r = res.result || {};
    const text = (r.content && r.content[0] && r.content[0].text) || "";
    if (r.isError) throw new Error(text || (name + " 执行失败"));
    try { return JSON.parse(text); } catch { return text; }
  }

  dispose() {
    this.stopped = true;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("服务已停止")); }
    this.pending.clear();
    const c = this.child;
    this.child = null;
    this.ready = false;
    if (c && c.pid) {
      try { c.stdin.end(); } catch {}
      if (IS_WIN) {
        try { spawnSync("taskkill", ["/pid", String(c.pid), "/T", "/F"], { windowsHide: true, timeout: 1500 }); } catch {}
      } else {
        try { process.kill(-c.pid); } catch {}
      }
      try { c.kill("SIGKILL"); } catch {}
    }
  }
}

export async function start(context) {
  const dataDir = context.dataDir;
  fs.mkdirSync(dataDir, { recursive: true });
  const historyFile = path.join(dataDir, "publish-history.json");
  const settingsFile = path.join(dataDir, "settings.json");
  const historyCache = readJsonFile(historyFile, []);
  let persistedHistory = Array.isArray(historyCache) ? historyCache : [];
  const activeMeta = new Map();

  const bridge = new EngineBridge(context.logger);

  const mergeHistory = async () => {
    let live = [];
    try { const r = await bridge.call("get_history", {}, 20000); live = (r && r.history) || []; } catch {}
    const map = new Map();
    for (const item of persistedHistory) if (item && item.runId) map.set(item.runId, item);
    for (const item of live) if (item && item.runId) map.set(item.runId, { ...map.get(item.runId), ...item, source: "live" });
    return [...map.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0)).slice(0, 50);
  };

  const persistRunSnapshot = async (runId, preloadedSt) => {
    const st = preloadedSt || await bridge.call("get_status", { runId }, 20000);
    if (!st || !st.finished) return st;
    const meta = activeMeta.get(runId);
    const existing = persistedHistory.find((x) => x && x.runId === runId);
    // 已持久化过且元数据已清理时，后续重复 status 查询直接复用历史，避免用空 meta 覆盖字段
    if (!meta && existing) return st;
    const item = {
      runId,
      projectName: st.projectName || (meta && meta.projectName) || (existing && existing.projectName) || "项目",
      projectPath: (meta && meta.projectPath) || (existing && existing.projectPath) || "",
      status: st.status, exitCode: st.exitCode,
      startedAt: (meta && meta.startedAt) || (existing && existing.startedAt) || (Date.now() - (st.elapsedMs || 0)),
      finishedAt: (existing && existing.finishedAt) || Date.now(),
      elapsedMs: st.elapsedMs, outputDir: st.outputDir, command: st.command || (meta && meta.command) || (existing && existing.command) || "",
      logTail: st.logTail || (existing && existing.logTail) || "", artifacts: st.artifacts || (existing && existing.artifacts) || null,
      warningCount: st.warningCount || 0, errorCount: st.errorCount || 0,
    };
    activeMeta.delete(runId);
    persistedHistory = [item, ...persistedHistory.filter((x) => x.runId !== runId)].slice(0, 50);
    try { writeJsonAtomic(historyFile, persistedHistory); } catch (e) { context.logger.warn("history persist failed: " + e.message); }
    return st;
  };

  const routes = {
    "GET /api/bootstrap": async () => {
      let env = null;
      try { env = await bridge.call("get_env", {}, 30000); } catch (e) { env = { error: e.message }; }
      env = { ...(env || {}), diagnostics: await envDiagnostics() };
      return { ok: true, env, history: await mergeHistory(), activeRunIds: [...activeMeta.keys()], settings: readJsonFile(settingsFile, {}) };
    },
    "GET /api/env": async () => ({ ...(await bridge.call("get_env", {}, 30000)), diagnostics: await envDiagnostics() }),
    "POST /api/scan": async (body) => {
      if (typeof body.root !== "string" || !body.root.trim()) throw new Error("扫描目录不能为空");
      return bridge.call("list_projects", { root: body.root.trim(), maxDepth: Number(body.maxDepth) || 3 }, 120000);
    },
    "POST /api/validate-roots": async (body) => {
      const roots = Array.isArray(body && body.roots) ? body.roots.slice(0, 60) : [];
      const valid = [];
      const seen = new Set();
      for (const item of roots) {
        if (typeof item !== "string" || !item.trim()) continue;
        try {
          const abs = path.resolve(item.trim());
          const key = abs.toLowerCase();
          if (seen.has(key)) continue;
          if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) { seen.add(key); valid.push(abs); }
        } catch { /* 跳过不可访问路径 */ }
      }
      return { roots: valid };
    },
    "POST /api/solutions": async (body) => {
      if (typeof body.root !== "string" || !body.root.trim()) throw new Error("扫描目录不能为空");
      const root = path.resolve(body.root.trim());
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error("目录不存在：" + root);
      const maxDepth = Number(body.maxDepth) || 3;
      // 先复用引擎扫描项目详情池，再按解决方案包含关系分组（池外项目做轻量补齐）
      const lp = await bridge.call("list_projects", { root, maxDepth }, 120000);
      const pool = (lp && lp.projects) || [];
      const poolMap = new Map();
      const allMap = new Map();
      for (const p of pool) {
        const k = path.resolve(p.path).toLowerCase();
        poolMap.set(k, p);
        allMap.set(k, p);
      }
      const slnFiles = collectSolutionFiles(root, maxDepth);
      const groups = new Map();
      for (const sf of slnFiles) {
        const dir = path.dirname(sf);
        const stem = path.basename(sf).replace(/\.(sln|slnx)$/i, "");
        const gk = dir.toLowerCase() + "|" + stem.toLowerCase();
        if (!groups.has(gk)) groups.set(gk, { name: stem, dir, paths: new Set(), formats: new Set(), repFile: sf });
        const g = groups.get(gk);
        g.formats.add(/\.slnx$/i.test(sf) ? "slnx" : "sln");
        if (/\.sln$/i.test(sf)) g.repFile = sf; // 同名 .sln 与 .slnx 并存时以 .sln 为主展示，合并项目并集
        for (const pp of parseSolutionProjectPaths(sf)) g.paths.add(pp);
      }
      const solutions = [];
      for (const g of groups.values()) {
        const items = [];
        for (const absP of g.paths) {
          const k = path.resolve(absP).toLowerCase();
          let item = poolMap.get(k) || allMap.get(k);
          if (!item) { item = buildProjectFallback(absP, root); allMap.set(k, item); }
          items.push(item);
        }
        items.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
        const relDir = path.relative(root, g.dir) || ".";
        solutions.push({
          name: g.name, path: g.repFile, format: g.formats.size > 1 ? "sln+slnx" : [...g.formats][0] || "sln",
          relDir, projectCount: items.length, projects: items,
        });
      }
      solutions.sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.relDir.localeCompare(b.relDir, "zh-CN"));
      const allProjects = [...allMap.values()];
      return { root, solutions, projects: allProjects, count: allProjects.length, solutionCount: solutions.length };
    },
    "POST /api/profiles": async (body) => {
      if (!body.projectPath) throw new Error("缺少项目路径");
      return bridge.call("get_profiles", { projectPath: String(body.projectPath) }, 60000);
    },
    "POST /api/profile/save": async (body) => bridge.call("save_profile", body, 120000),
    "POST /api/profile/delete": async (body) => bridge.call("delete_profile", { projectPath: String(body.projectPath || ""), name: String(body.name || "") }, 30000),
    "POST /api/plan": async (body) => bridge.call("plan_publish", body, 120000),
    "POST /api/publish/start": async (body) => {
      const r = await bridge.call("start_publish", body, 120000);
      const startedAt = Date.now();
      activeMeta.set(r.runId, { projectName: r.project, projectPath: String(body.projectPath || ""), command: r.command, startedAt });
      return { ...r, startedAt };
    },
    "GET /api/publish/status": async (body, query) => {
      const runId = String(query.get("runId") || "");
      if (!runId) throw new Error("缺少 runId");
      let st = await bridge.call("get_status", { runId }, 20000);
      const meta = activeMeta.get(runId);
      if (meta) st = { ...st, projectName: meta.projectName, startedAt: meta.startedAt };
      if (st && st.finished) await persistRunSnapshot(runId, st);
      return st;
    },
    "POST /api/publish/cancel": async (body) => {
      const runId = String(body.runId || "");
      try { return await bridge.call("cancel_publish", { runId }, 20000); }
      catch (err) {
        if (String(err.message || "").indexOf("未找到运行记录") >= 0) {
          activeMeta.delete(runId);
          return { runId, status: "canceled", note: "运行记录已不存在，视为已停止" };
        }
        throw err;
      }
    },
    "GET /api/history": async () => ({ history: await mergeHistory() }),
    "POST /api/history/clear": async (body) => {
      const runIds = Array.isArray(body && body.runIds) ? body.runIds.map(String).filter(Boolean) : null;
      // 先清引擎内存历史，再清持久化历史并原子落盘；两边都清才能避免 mergeHistory 合并时“复活”
      await bridge.call("clear_history", runIds ? { runIds } : {}, 20000);
      if (!runIds) persistedHistory = [];
      else { const del = new Set(runIds); persistedHistory = persistedHistory.filter((x) => x && !del.has(String(x.runId))); }
      writeJsonAtomic(historyFile, persistedHistory);
      return { ok: true, history: await mergeHistory() };
    },
    "GET /api/publish/log": async (body, query) => {
      const runId = String(query.get("runId") || "");
      if (!runId) throw new Error("缺少 runId");
      return bridge.call("get_status", { runId, fullLog: true }, 30000);
    },
    "POST /api/zip": async (body) => {
      const args = {};
      if (body.dir) args.dir = String(body.dir);
      if (body.runId) args.runId = String(body.runId);
      if (body.outZip && String(body.outZip).trim()) args.outZip = String(body.outZip).trim();
      args.store = !!body.store;
      return bridge.call("zip_output", args, 330000);
    },
    "POST /api/open-folder": async (body) => {
      const dir = path.resolve(String(body.dir || ""));
      if (!body.dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error("目录不存在：" + dir);
      if (!IS_WIN) throw new Error("当前仅支持 Windows 下打开资源管理器");
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const candidate = path.join(sysRoot, "explorer.exe");
      const explorerExe = fs.existsSync(candidate) ? candidate : "explorer.exe";
      await new Promise((resolve, reject) => {
        let done = false;
        let child;
        try { child = spawn(explorerExe, [dir], { detached: true, stdio: "ignore" }); }
        catch (e) { reject(new Error("启动资源管理器失败：" + e.message)); return; }
        child.once("error", (err) => { if (!done) { done = true; reject(new Error("打开资源管理器失败：" + err.message)); } });
        child.once("spawn", () => { child.unref(); setTimeout(() => { if (!done) { done = true; resolve(); } }, 200); });
      });
      return { ok: true, opened: true, dir };
    },
    "POST /api/settings": async (body) => {
      const prev = readJsonFile(settingsFile, {});
      const next = { ...prev, ...body, savedAt: Date.now() };
      writeJsonAtomic(settingsFile, next);
      return { ok: true };
    },
  };

  const staticFiles = {
    "/dashboard": { file: "index.html", type: "text/html; charset=utf-8" },
    "/": { file: "index.html", type: "text/html; charset=utf-8" },
    "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
    "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
    "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  };

  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || "/", "http://miniapp.local"); } catch { sendJson(res, 400, { error: "bad_request" }); return; }
    const key = (req.method || "GET") + " " + url.pathname;
    try {
      if (routes[key]) {
        const body = req.method === "POST" ? await readBody(req) : {};
        const out = await routes[key](body, url.searchParams);
        sendJson(res, 200, out);
        return;
      }
      const sf = staticFiles[url.pathname];
      if (sf && (req.method === "GET" || req.method === "HEAD")) {
        const content = fs.readFileSync(path.join(CLIENT_DIR, sf.file));
        res.writeHead(200, { "content-type": sf.type, "cache-control": "no-cache", "content-length": String(content.length) });
        if (req.method === "HEAD") res.end(); else res.end(content);
        return;
      }
      sendJson(res, 404, { error: "not_found", path: url.pathname });
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      sendJson(res, 200, { ok: false, error: msg });
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (e) => reject(e);
    server.once("error", onError);
    server.listen(context.listen.port, context.listen.host, () => { server.off("error", onError); resolve(); });
  });
  context.logger.info("dotnet-publish miniapp listening on " + context.listen.host + ":" + context.listen.port);

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    context.signal.removeEventListener("abort", onAbort);
    try { bridge.dispose(); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1200);
      try { server.closeAllConnections?.(); } catch {}
      server.close(() => { clearTimeout(timer); resolve(); });
    });
  };
  const onAbort = () => { void dispose(); };
  context.signal.addEventListener("abort", onAbort, { once: true });
  if (context.signal.aborted) await dispose();
  return { dispose };
}