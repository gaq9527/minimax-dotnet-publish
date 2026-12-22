// dotnet 发布面板的 stdio MCP 服务：扫描 .NET 项目、读取/保存发布配置文件、计算发布计划、
// 执行 dotnet publish / MSBuild、回报进度与产物、打包 zip、打开输出目录。
// 仅依赖 Node.js 内置模块；所有子进程都以参数数组启动，不拼接 shell 命令。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync, execFile } from 'node:child_process';
import { createInterface } from 'node:readline';

const IS_WIN = process.platform === 'win32';
const SKIP_DIRS = new Set(['bin', 'obj', 'node_modules', 'packages', '.git', '.vs', '.idea', 'dist', 'publish']);

// 快捷预设：把“发布方式”下拉映射到三个核心开关。
const PRESETS = {
  'framework-dependent': { deploymentMode: 'framework-dependent', singleFile: false, aot: false, label: '目录 · 框架依赖' },
  'self-contained': { deploymentMode: 'self-contained', singleFile: false, aot: false, label: '目录 · 自包含' },
  'single-file': { deploymentMode: 'framework-dependent', singleFile: true, aot: false, label: '单文件 · 框架依赖' },
  'single-file-sc': { deploymentMode: 'self-contained', singleFile: true, aot: false, label: '单文件 · 自包含' },
  'aot': { deploymentMode: 'self-contained', singleFile: false, aot: true, label: 'Native AOT' },
};

// plan_publish / start_publish / save_profile 共用的参数形状。
const OPTION_PROPS = {
  projectPath: { type: 'string', description: '项目文件（.csproj/.vbproj/.fsproj）绝对路径' },
  configuration: { type: 'string', description: '构建配置：Release（默认）或 Debug' },
  platform: { type: 'string', description: 'MSBuild Platform：AnyCPU / x64 / x86（经典 .NET Framework 项目用）' },
  tfm: { type: 'string', description: '多目标框架项目的目标框架，如 net8.0-windows' },
  mode: { type: 'string', enum: Object.keys(PRESETS), description: '快捷预设（与单项开关二选一，单项开关优先）' },
  deploymentMode: { type: 'string', enum: ['framework-dependent', 'self-contained'], description: '部署模式：框架依赖或自包含' },
  rid: { type: 'string', description: '目标运行时 RID，如 win-x64 / win-x86 / win-arm64 / linux-x64；portable 或留空表示不指定' },
  singleFile: { type: 'boolean', description: '生成单个文件（PublishSingleFile）' },
  readyToRun: { type: 'boolean', description: '启用 ReadyToRun 编译（PublishReadyToRun）' },
  trimmed: { type: 'boolean', description: '裁剪未使用的代码（PublishTrimmed）' },
  trimMode: { type: 'string', enum: ['partial', 'full'], description: '裁剪模式：partial（默认）或 full' },
  aot: { type: 'boolean', description: '启用 Native AOT（PublishAot）' },
  compressSingleFile: { type: 'boolean', description: '单文件内启用压缩（EnableCompressionInSingleFile，需 singleFile）' },
  includeNativeLibs: { type: 'boolean', description: '单文件包含本机库以便自解压（默认 true）' },
  debugType: { type: 'string', enum: ['', 'portable', 'embedded', 'none'], description: '调试符号类型，留空不传' },
  deleteExisting: { type: 'boolean', description: '发布前清空输出目录' },
  noRestore: { type: 'boolean', description: '跳过隐式 NuGet 还原（--no-restore）' },
  nugetSource: { type: 'string', description: '自定义 NuGet 包源 URL（如国内镜像 https://repo.huaweicloud.com/repository/nuget/v3/index.json），仅 dotnet 还原时生效' },
  outputDir: { type: 'string', description: '自定义输出目录；留空则用 项目目录\\publish\\<标识>' },
  extraArgs: { type: 'string', description: '追加到 dotnet/MSBuild 命令末尾的额外参数' },
  clickOnceProfile: { type: 'string', description: 'ClickOnce 发布：已有 .pubxml 配置名（.NET Framework 项目用）' },
};

const TOOLS = [
  { name: 'get_env', description: '探测本机 .NET SDK 与 Visual Studio MSBuild 环境。', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'list_projects',
    description: '扫描目录下的 .csproj/.vbproj/.fsproj，返回目标框架、项目类型（SDK 风格/经典 .NET Framework）、WPF/WinForms/Web 标记与已有发布配置文件。',
    inputSchema: { type: 'object', properties: { root: { type: 'string', description: '扫描根目录（绝对路径）' }, maxDepth: { type: 'number', description: '子目录最大深度，默认 3' } }, required: ['root'] },
  },
  {
    name: 'get_profiles',
    description: '读取项目 Properties/PublishProfiles 下的 .pubxml 发布配置文件并解析属性（含 ClickOnce 判定）。',
    inputSchema: { type: 'object', properties: { projectPath: { type: 'string' } }, required: ['projectPath'] },
  },
  {
    name: 'save_profile',
    description: '按当前发布参数生成/覆盖项目下的 Properties/PublishProfiles/<name>.pubxml（VS 兼容的 Folder 发布配置）。',
    inputSchema: { type: 'object', properties: { ...OPTION_PROPS, name: { type: 'string', description: '配置文件名，不含扩展名' } }, required: ['projectPath', 'name'] },
  },
  {
    name: 'delete_profile',
    description: '删除项目下的一个 .pubxml 发布配置文件。',
    inputSchema: { type: 'object', properties: { projectPath: { type: 'string' }, name: { type: 'string' } }, required: ['projectPath', 'name'] },
  },
  { name: 'plan_publish', description: '计算发布计划：完整命令、输出目录、阻断项 blockers 与提醒 warnings；不执行构建。', inputSchema: { type: 'object', properties: OPTION_PROPS, required: ['projectPath'] } },
  { name: 'start_publish', description: '按计划启动发布子进程，立即返回 runId；用 get_status 轮询进度、产物与警告/错误。', inputSchema: { type: 'object', properties: { ...OPTION_PROPS, timeoutSec: { type: 'number', description: '超时秒数，默认 600，最大 3600' } }, required: ['projectPath'] } },
  {
    name: 'get_status',
    description: '查询发布运行状态、日志尾部、产物清单与警告/错误统计。',
    inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
  },
  { name: 'cancel_publish', description: '取消运行中的发布（终止子进程树）。', inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] } },
  { name: 'get_history', description: '返回本服务进程内的最近发布历史（最多 30 条）。', inputSchema: { type: 'object', properties: {} } },
  { name: 'clear_history', description: '清除发布历史：传 runIds 只删指定记录，不传则清空全部；不影响运行中的任务状态。', inputSchema: { type: 'object', properties: { runIds: { type: 'array', items: { type: 'string' } } } } },
  {
    name: 'zip_output',
    description: '把发布输出目录压缩为 zip（默认 <输出目录>.zip）。',
    inputSchema: { type: 'object', properties: { runId: { type: 'string', description: '用该次运行的输出目录' }, dir: { type: 'string', description: '直接指定目录（优先于 runId）' }, outZip: { type: 'string', description: '自定义 zip 路径' }, store: { type: 'boolean', description: '为 true 时仅打包不压缩（Store method=0），默认 false 标准 deflate 压缩' } } },
  },
  { name: 'open_folder', description: '在资源管理器中打开指定目录。', inputSchema: { type: 'object', properties: { dir: { type: 'string' } }, required: ['dir'] } },
];

// ---------- 通用工具 ----------

function runCapture(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: opts.timeout || 20000, cwd: opts.cwd }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error ? String(error.message || error) : '',
      });
    });
  });
}

function xmlVal(text, tag) {
  const m = new RegExp('<' + tag + '(?:\\s[^>]*)?>\\s*([^<]*?)\\s*</' + tag + '>', 'i').exec(text);
  return m ? m[1].trim() : '';
}

function frameworkVersionToTfm(v) {
  const m = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(v || '').trim());
  if (!m) return String(v || '').trim();
  return 'net' + m[1] + m[2] + (m[3] && m[3] !== '0' ? m[3] : '');
}

function tfmFamily(tfm) {
  const t = String(tfm || '').trim().toLowerCase();
  if (!t) return 'unknown';
  if (/^net(4\d{0,2}|35|20|40)$/.test(t)) return 'framework';
  if (t.startsWith('netstandard')) return 'unknown';
  if (/^net\d+\.\d+/.test(t)) return 'modern';
  return 'unknown';
}

function normalizePlatform(v) {
  const s = String(v || '').trim();
  if (/^(x64|amd64)$/i.test(s)) return 'x64';
  if (/^(x86|win32)$/i.test(s)) return 'x86';
  if (/^arm64$/i.test(s)) return 'arm64';
  return 'AnyCPU';
}

function quoteArg(s) { return /[\s"]/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s; }

function displayCommand(program, args) {
  return [program, ...args]
    .map((a) => { let s = a; if (/\s/.test(s) && s.endsWith('\\')) s += '\\'; return quoteArg(s); })
    .join(' ');
}

function splitExtraArgs(text) {
  const out = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '')))) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

// ---------- 环境与项目识别 ----------

let envCache = null;
async function detectEnv() {
  if (envCache && Date.now() - envCache.at < 5 * 60 * 1000) return envCache.value;
  const r = await runCapture('dotnet', ['--list-sdks'], { timeout: 15000 });
  const sdks = r.code === 0
    ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
        const m = /^(\S+)\s+\[(.+)\]$/.exec(line);
        return m ? { version: m[1], path: m[2] } : { version: line, path: '' };
      })
    : [];
  let msbuild = '';
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  if (IS_WIN && fs.existsSync(vswhere)) {
    const v = await runCapture(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.Component.MSBuild', '-find', 'MSBuild\\**\\Bin\\MSBuild.exe'], { timeout: 15000 });
    if (v.code === 0) msbuild = v.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || '';
  }
  const value = { dotnetAvailable: r.code === 0, dotnetSdks: sdks, msbuild, node: process.version, platform: process.platform };
  envCache = { at: Date.now(), value };
  return value;
}

function readText(file) {
  try {
    let t = fs.readFileSync(file, 'utf8');
    if (t.charCodeAt(0) === 0xFEFF) t = t.slice(1);
    return t;
  } catch { return ''; }
}

function listProfileFiles(dir) {
  try {
    const pdir = path.join(dir, 'Properties', 'PublishProfiles');
    if (!fs.existsSync(pdir)) return [];
    return fs.readdirSync(pdir).filter((n) => n.toLowerCase().endsWith('.pubxml')).sort();
  } catch { return []; }
}

function parseProfileFile(file) {
  const text = readText(file);
  const properties = {};
  const re = /<([A-Za-z_][\w.]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
  let m;
  while ((m = re.exec(text))) {
    const k = m[1]; const v = m[2].trim();
    if (v && !(k in properties)) properties[k] = v;
  }
  const clickOnce = /clickonce/i.test(properties.PublishProtocol || '') || /clickonce/i.test(properties._TargetId || '');
  return { name: path.basename(file, '.pubxml'), file, properties, clickOnce };
}

function readProfiles(projectPath) {
  const dir = path.dirname(projectPath);
  return listProfileFiles(dir).map((f) => parseProfileFile(path.join(dir, 'Properties', 'PublishProfiles', f)));
}

// 项目未内嵌 TFM 时，从所在目录向上逐级查找最近的 Directory.Build.props 读取继承的 TFM
function findInheritedTfmFromProps(startDir) {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  const clean = (s) => (s && s.indexOf('$(') < 0 ? String(s).trim() : '');
  while (true) {
    const propsPath = path.join(dir, 'Directory.Build.props');
    try {
      if (fs.existsSync(propsPath)) {
        const text = readText(propsPath);
        const tf = clean(xmlVal(text, 'TargetFramework'));
        const tfs = clean(xmlVal(text, 'TargetFrameworks'));
        const tfv = clean(xmlVal(text, 'TargetFrameworkVersion'));
        if (tf) return { tfms: [tf], targetFrameworkVersion: tfv };
        if (tfs) {
          const list = tfs.split(';').map(clean).filter(Boolean);
          if (list.length) return { tfms: list, targetFrameworkVersion: tfv };
        }
        if (tfv) return { tfms: [frameworkVersionToTfm(tfv)], targetFrameworkVersion: tfv };
      }
    } catch { /* 忽略不可读 props 继续向上查找 */ }
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  return null;
}

function analyzeProject(file) {
  const dir = path.dirname(file);
  const text = readText(file);
  const readable = /<Project[\s>]/i.test(text);
  const info = {
    path: file, dir, name: path.basename(file, path.extname(file)), assemblyName: '', version: '',
    kind: 'unknown', tfms: [], outputType: '', useWPF: false, useWinForms: false, isWeb: false, publishAot: false,
    targetFrameworkVersion: '', profiles: listProfileFiles(dir), readable,
  };
  if (!readable) return info;
  const projectTag = (text.match(/<Project\b[^>]*>/i) || [''])[0];
  const sdk = (projectTag.match(/\bSdk\s*=\s*"([^"]+)"/i) || [])[1] || '';
  info.kind = sdk ? 'sdk' : 'classic';
  info.isWeb = /Microsoft\.NET\.Sdk\.Web/i.test(sdk);
  const tf = xmlVal(text, 'TargetFramework');
  const tfs = xmlVal(text, 'TargetFrameworks');
  if (tf) info.tfms = [tf];
  else if (tfs) info.tfms = tfs.split(';').map((s) => s.trim()).filter(Boolean);
  const tfv = xmlVal(text, 'TargetFrameworkVersion');
  if (tfv) { info.targetFrameworkVersion = tfv; if (!info.tfms.length) info.tfms = [frameworkVersionToTfm(tfv)]; }
  if (!info.tfms.length) {
    const inherited = findInheritedTfmFromProps(dir);
    if (inherited) { info.tfms = inherited.tfms; info.targetFrameworkVersion = inherited.targetFrameworkVersion || info.targetFrameworkVersion; }
  }
  // MSBuild 默认 OutputType：普通 SDK 项目未写时默认 Library，而 ASP.NET Core Web SDK（Microsoft.NET.Sdk.Web）默认 Exe；显式 OutputType 优先
  info.outputType = xmlVal(text, 'OutputType') || (info.isWeb ? 'Exe' : 'Library');
  info.assemblyName = xmlVal(text, 'AssemblyName') || info.name;
  info.version = xmlVal(text, 'Version') || xmlVal(text, 'AssemblyVersion') || '';
  info.useWPF = xmlVal(text, 'UseWPF').toLowerCase() === 'true';
  info.useWinForms = xmlVal(text, 'UseWindowsForms').toLowerCase() === 'true';
  info.publishAot = xmlVal(text, 'PublishAot').toLowerCase() === 'true';
  return info;
}

// 项目文件被透明加密或无法按文本解析时，交给 MSBuild 自己报告属性。
async function probePropsWithMsbuild(file) {
  const names = 'TargetFramework,TargetFrameworks,TargetFrameworkVersion,OutputType,UseWPF,UseWindowsForms,PublishAot,AssemblyName,Version';
  const env = await detectEnv();
  const tries = [['dotnet', ['msbuild', file, '-nologo', '-getProperty:' + names]]];
  if (env.msbuild) tries.push([env.msbuild, [file, '-nologo', '-getProperty:' + names]]);
  for (const [cmd, args] of tries) {
    const r = await runCapture(cmd, args, { timeout: 60000 });
    if (r.code !== 0) continue;
    const out = r.stdout.trim();
    if (!out.startsWith('{')) continue;
    try {
      const j = JSON.parse(out);
      if (j && j.Properties) return j.Properties;
    } catch { /* 继续尝试下一个后端 */ }
  }
  return null;
}

function mergeProps(info, props) {
  const tf = props.TargetFramework ? String(props.TargetFramework).trim() : '';
  const tfs = props.TargetFrameworks ? String(props.TargetFrameworks).trim() : '';
  if (tf) info.tfms = [tf];
  else if (tfs) info.tfms = tfs.split(';').map((s) => s.trim()).filter(Boolean);
  const tfv = props.TargetFrameworkVersion ? String(props.TargetFrameworkVersion).trim() : '';
  if (tfv) { info.targetFrameworkVersion = tfv; if (!info.tfms.length) info.tfms = [frameworkVersionToTfm(tfv)]; }
  if (props.OutputType) info.outputType = String(props.OutputType);
  if (props.AssemblyName) info.assemblyName = String(props.AssemblyName);
  if (props.Version) info.version = String(props.Version);
  info.useWPF = String(props.UseWPF || '').toLowerCase() === 'true';
  info.useWinForms = String(props.UseWindowsForms || '').toLowerCase() === 'true';
  info.publishAot = String(props.PublishAot || '').toLowerCase() === 'true';
  if (info.kind === 'unknown') info.kind = tf ? 'sdk' : (tfv ? 'classic' : 'unknown');
  return info;
}

async function inspectProject(file) {
  const info = analyzeProject(file);
  if (!info.readable) {
    const props = await probePropsWithMsbuild(file);
    if (props) mergeProps(info, props);
  }
  return info;
}

function listProjects(root, maxDepth) {
  const rootDir = path.resolve(String(root || ''));
  let stat = null;
  try { stat = fs.statSync(rootDir); } catch { /* 目录不存在 */ }
  if (!stat || !stat.isDirectory()) return { error: '目录不存在：' + rootDir };
  const max = Math.max(0, Math.min(6, Number.isFinite(Number(maxDepth)) ? Number(maxDepth) : 3));
  const projects = [];
  const walk = (dir, depth) => {
    if (projects.length >= 300) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') || ent.name.startsWith('~')) continue;
        if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        if (depth < max) walk(full, depth + 1);
      } else if (ent.isFile() && /\.(csproj|vbproj|fsproj)$/i.test(ent.name)) {
        const info = analyzeProject(full);
        projects.push({
          path: info.path, name: info.name, relPath: path.relative(rootDir, info.path), kind: info.kind,
          tfms: info.tfms, outputType: info.outputType, assemblyName: info.assemblyName, version: info.version,
          useWPF: info.useWPF, useWinForms: info.useWinForms, isWeb: info.isWeb, publishAot: info.publishAot,
          profiles: info.profiles, readable: info.readable,
        });
      }
    }
  };
  walk(rootDir, 0);
  projects.sort((a, b) => a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath));
  return {
    root: rootDir, count: projects.length, projects,
    note: projects.length > 12 ? '共 ' + projects.length + ' 个项目，面板显示前 12 个；输入更具体的目录可缩小范围。' : '',
  };
}

// ---------- 发布计划 ----------

async function planPublish(args) {
  const projectPath = path.resolve(String(args.projectPath || ''));
  const blockers = [];
  const warnings = [];
  const failPlan = (msg) => ({
    ok: false, command: '', outputDir: '', blockers: msg ? [msg] : blockers, warnings, info: '', backend: '', target: null, project: null, options: null, profileProps: null,
  });
  if (!projectPath || !fs.existsSync(projectPath)) return failPlan('项目文件不存在：' + projectPath);

  const info = await inspectProject(projectPath);
  const env = await detectEnv();
  const preset = PRESETS[args.mode] ? PRESETS[args.mode] : null;
  const configuration = String(args.configuration || 'Release').toLowerCase() === 'debug' ? 'Debug' : 'Release';
  const platform = normalizePlatform(args.platform);
  const deploymentMode = args.deploymentMode === 'self-contained' || args.deploymentMode === 'framework-dependent'
    ? args.deploymentMode
    : (preset ? preset.deploymentMode : 'framework-dependent');
  const singleFile = typeof args.singleFile === 'boolean' ? args.singleFile : (preset ? preset.singleFile : false);
  const aot = typeof args.aot === 'boolean' ? args.aot : (preset ? preset.aot : false);
  const readyToRun = args.readyToRun === true;
  const trimmed = args.trimmed === true;
  const trimMode = args.trimMode === 'full' ? 'full' : 'partial';
  const compressSingleFile = args.compressSingleFile === true;
  const includeNativeLibs = args.includeNativeLibs !== false;
  const debugType = ['portable', 'embedded', 'none'].includes(String(args.debugType || '')) ? String(args.debugType) : '';
  const deleteExisting = args.deleteExisting === true;
  const noRestore = args.noRestore === true;
  const nugetSource = String(args.nugetSource || '').trim();
  if (nugetSource && !/^https?:\/\/\S+$/i.test(nugetSource)) blockers.push('NuGet 包源地址格式不正确（需为 http(s):// 地址）：' + nugetSource);
  if (nugetSource && /^http:\/\//i.test(nugetSource)) warnings.push('NuGet 默认要求 HTTPS 包源；HTTP 内网私服需在项目或全局 NuGet.Config 的包源项上配置 allowInsecureConnections="true" 才能还原');
  const extraArgs = splitExtraArgs(args.extraArgs);
  // 默认 minimal 详细度会吞掉 NuGet 下载包的 GET/OK 明细，让用户误以为卡在「正在确定要还原的项目」；
  // 未显式指定详细度时提升到 normal，使每个下载的包 URL 与耗时直接出现在日志里。
  const hasVerbosityArg = /(^|\s)(-v|--verbosity)(:|=|\s)/i.test(String(args.extraArgs || ''));
  const verbosityArgs = hasVerbosityArg ? [] : ['-v', 'normal'];
  const clickOnceProfile = String(args.clickOnceProfile || '').trim();

  if (!info.readable && info.kind === 'unknown' && !info.tfms.length) {
    blockers.push('无法读取项目文件（可能被透明加密或不是有效的 MSBuild 项目），MSBuild 也未能报告属性');
  }
  if (info.outputType && /^library$/i.test(info.outputType)) {
    warnings.push('项目 OutputType=Library（类库），发布产物为 dll 而非可执行程序');
  }

  let tfm = String(args.tfm || '').trim();
  if (!tfm && info.tfms.length === 1) tfm = info.tfms[0];
  if (!tfm && info.tfms.length > 1) blockers.push('项目有多个目标框架（' + info.tfms.join('、') + '），请先选择目标框架');

  const familyFromTfm = tfmFamily(tfm);
  let family;
  if (info.kind === 'classic') family = 'framework';
  else if (familyFromTfm === 'framework') family = 'framework';
  else if (familyFromTfm === 'modern') family = 'modern';
  else family = info.tfms.some((t) => tfmFamily(t) === 'framework') ? 'framework' : 'modern';

  const kindText = info.kind === 'classic' ? '经典 .NET Framework 项目' : info.kind === 'sdk' ? 'SDK 风格项目' : '未知格式项目';
  const features = [info.useWPF ? 'WPF' : '', info.useWinForms ? 'WinForms' : '', info.isWeb ? 'Web' : ''].filter(Boolean).join('/');
  const presetLabel = aot ? 'Native AOT' : singleFile ? (deploymentMode === 'self-contained' ? '单文件 · 自包含' : '单文件 · 框架依赖') : (deploymentMode === 'self-contained' ? '目录 · 自包含' : '目录 · 框架依赖');
  const infoText = [kindText, tfm || info.targetFrameworkVersion || '', features, presetLabel].filter(Boolean).join(' · ');

  let rid = String(args.rid || '').trim();
  if (rid === 'portable') rid = '';
  const requiresRid = family === 'modern' && (deploymentMode === 'self-contained' || singleFile || aot || readyToRun);
  if (family === 'modern' && requiresRid && !rid) {
    rid = 'win-x64';
    warnings.push('该发布方式需要目标运行时，未指定时默认使用 win-x64');
  }
  if (rid && !/^[a-z0-9]+(-[a-z0-9]+)*-(x64|x86|arm64|arm)$/i.test(rid)) {
    blockers.push('不可识别的 RID：' + rid + '（示例：win-x64、win-x86、win-arm64、linux-x64）');
  }

  let backend = 'dotnet';
  let program = 'dotnet';
  let argv = [];
  let outputDir = String(args.outputDir || '').trim();
  if (outputDir && !path.isAbsolute(outputDir)) outputDir = path.resolve(info.dir, outputDir);

  // ---------- ClickOnce（.NET Framework 项目，使用已有 .pubxml） ----------
  if (clickOnceProfile) {
    if (family !== 'framework') {
      blockers.push('ClickOnce 仅适用于 .NET Framework 项目（当前为 ' + infoText + '）');
    }
    const profiles = readProfiles(projectPath);
    const prof = profiles.find((p) => p.name === clickOnceProfile);
    if (!prof) {
      blockers.push('未找到发布配置文件 ' + clickOnceProfile + '.pubxml');
    } else if (!prof.clickOnce) {
      blockers.push('发布配置文件 ' + clickOnceProfile + ' 不是 ClickOnce 配置（PublishProtocol 不是 ClickOnce）');
    }
    backend = 'msbuild';
    if (!env.msbuild) blockers.push('未找到 Visual Studio MSBuild（vswhere 未返回 MSBuild.exe），无法执行 ClickOnce 发布');
    program = env.msbuild || 'MSBuild.exe';
    if (!outputDir) {
      const profDir = prof && prof.properties.PublishDir ? String(prof.properties.PublishDir).trim() : '';
      outputDir = profDir ? path.resolve(info.dir, profDir) : path.join(info.dir, 'publish', 'clickonce');
    }
    const outDirArg = outputDir.endsWith('\\') || outputDir.endsWith('/') ? outputDir : outputDir + path.sep;
    argv = [projectPath, '/t:Publish', '/p:Configuration=' + configuration, '/p:Platform=' + platform, '/p:PublishProfile=' + clickOnceProfile, '/p:PublishDir=' + outDirArg, '/nologo', '/v:minimal', ...extraArgs];
    const options = { configuration, platform, tfm, deploymentMode, rid, singleFile, readyToRun, trimmed, trimMode, aot, compressSingleFile, includeNativeLibs, debugType, deleteExisting, noRestore, nugetSource, outputDir, clickOnceProfile };
    return {
      ok: blockers.length === 0, command: displayCommand(program, argv), outputDir, blockers, warnings, info: infoText, backend,
      target: { program, args: argv },
      project: { path: info.path, name: info.name, dir: info.dir, kind: info.kind, tfms: info.tfms, assemblyName: info.assemblyName, outputType: info.outputType },
      options, profileProps: { clickOnce: true },
    };
  }

  // ---------- .NET Framework：目录发布 / ClickOnce ----------
  if (family === 'framework') {
    const bad = [];
    if (deploymentMode === 'self-contained') bad.push('自包含');
    if (singleFile) bad.push('单文件');
    if (aot) bad.push('Native AOT');
    if (readyToRun) bad.push('ReadyToRun');
    if (trimmed) bad.push('裁剪');
    if (compressSingleFile) bad.push('单文件压缩');
    if (bad.length) {
      blockers.push('目标框架 ' + (tfm || info.targetFrameworkVersion || '(.NET Framework)') + ' 不支持：' + bad.join('、') + '。只能做目录发布（框架依赖）或使用已有 ClickOnce 配置文件');
    }
    if (debugType) warnings.push('.NET Framework 项目不传递 DebugType=' + debugType + '（仅适用于 .NET 5+）');
    if (info.kind === 'classic') {
      backend = 'msbuild';
      if (!env.msbuild) blockers.push('未找到 Visual Studio MSBuild（vswhere 未返回 MSBuild.exe），经典 .NET Framework 项目无法发布');
      program = env.msbuild || 'MSBuild.exe';
      if (!outputDir) outputDir = path.join(info.dir, 'publish', platform + '-' + configuration);
      const outDirArg = outputDir.endsWith('\\') || outputDir.endsWith('/') ? outputDir : outputDir + path.sep;
      argv = [projectPath, '/t:Build', '/p:Configuration=' + configuration, '/p:Platform=' + platform, '/p:OutDir=' + outDirArg, '/nologo', '/v:minimal', ...extraArgs];
      if (info.profiles.length) warnings.push('项目含发布配置文件 ' + info.profiles.join('、') + '；目录发布按 Build 输出到 OutDir，不执行 ClickOnce');
    } else {
      backend = 'dotnet';
      program = 'dotnet';
      if (!outputDir) outputDir = path.join(info.dir, 'publish', (tfm || 'net') + '-' + (rid || 'portable') + '-framework-dependent');
      argv = ['publish', projectPath, '-c', configuration, ...verbosityArgs, '--nologo'];
      if (tfm) argv.push('-f', tfm);
      argv.push('-o', outputDir);
      if (noRestore) argv.push('--no-restore');
      else if (nugetSource) argv.push('--source', nugetSource);
      argv.push(...extraArgs);
    }
  } else {
    // ---------- .NET 5+（SDK 风格，含 net4x SDK 风格不会进入此分支） ----------
    backend = 'dotnet';
    program = 'dotnet';
    const isLibProject = /^library$/i.test(String(info.outputType || ''));
    if (isLibProject && singleFile) blockers.push('类库项目（OutputType=Library）不支持单文件发布：PublishSingleFile 仅适用于可执行程序，强发布会报 NETSDK1099。请取消「生成单个文件」，改用「目录」类预设。');
    if (isLibProject && aot) blockers.push('类库项目（OutputType=Library）不支持 Native AOT 可执行发布：Native AOT 需要可执行入口。请改用「目录」类预设发布 dll。');
    if (aot && singleFile) blockers.push('Native AOT 与单文件（PublishSingleFile）不能同时启用');
    if (aot && (info.useWPF || info.useWinForms)) blockers.push('Native AOT 不支持 WPF/WinForms 项目');
    if (trimmed && (info.useWPF || info.useWinForms)) blockers.push('裁剪（PublishTrimmed）不支持 WPF/WinForms 项目');
    if (compressSingleFile && !singleFile) blockers.push('单文件内压缩（EnableCompressionInSingleFile）只能在生成单文件时启用');
    if (aot && info.isWeb) warnings.push('Web 项目启用 Native AOT 可能因 MVC 等组件不兼容而失败');
    if (aot && info.publishAot && deploymentMode === 'framework-dependent') warnings.push('Native AOT 隐式为自包含发布');
    if (aot && deploymentMode === 'framework-dependent') warnings.push('Native AOT 隐式为自包含发布，已忽略框架依赖模式');
    const modeSlug = aot ? 'aot' : singleFile ? (deploymentMode === 'self-contained' ? 'single-file-sc' : 'single-file') : (deploymentMode === 'self-contained' ? 'self-contained' : 'framework-dependent');
    if (!outputDir) outputDir = path.join(info.dir, 'publish', (tfm || 'net') + '-' + (rid || 'portable') + '-' + modeSlug);

    argv = ['publish', projectPath, '-c', configuration, ...verbosityArgs, '--nologo'];
    if (tfm) argv.push('-f', tfm);
    if (rid) argv.push('-r', rid);
    if (aot) {
      argv.push('-p:PublishAot=true');
    } else {
      argv.push('--self-contained', deploymentMode === 'self-contained' ? 'true' : 'false');
      if (info.publishAot) argv.push('-p:PublishAot=false');
    }
    if (singleFile) {
      argv.push('-p:PublishSingleFile=true');
      if (includeNativeLibs) argv.push('-p:IncludeNativeLibrariesForSelfExtract=true');
      if (compressSingleFile) argv.push('-p:EnableCompressionInSingleFile=true');
    }
    if (readyToRun) argv.push('-p:PublishReadyToRun=true');
    if (trimmed) {
      argv.push('-p:PublishTrimmed=true');
      if (trimMode === 'full') argv.push('-p:TrimMode=full');
    }
    if (debugType) argv.push('-p:DebugType=' + debugType);
    if (noRestore) argv.push('--no-restore');
    else if (nugetSource) argv.push('--source', nugetSource);
    argv.push(...extraArgs);
    argv.push('-o', outputDir);
  }

  const options = { configuration, platform, tfm, deploymentMode, rid, singleFile, readyToRun, trimmed, trimMode, aot, compressSingleFile, includeNativeLibs, debugType, deleteExisting, noRestore, nugetSource, outputDir, clickOnceProfile };
  const profileProps = family === 'framework' && info.kind === 'classic'
    ? { Configuration: configuration, Platform: platform, TargetFrameworkVersion: toTargetFrameworkVersion(tfm, info.targetFrameworkVersion), PublishDir: path.relative(info.dir, outputDir) + path.sep, _TargetId: 'Folder', PublishProtocol: 'FileSystem' }
    : {
        Configuration: configuration,
        Platform: platform,
        TargetFramework: tfm,
        RuntimeIdentifier: rid,
        SelfContained: deploymentMode === 'self-contained' ? 'true' : 'false',
        PublishSingleFile: singleFile ? 'true' : 'false',
        IncludeNativeLibrariesForSelfExtract: singleFile && includeNativeLibs ? 'true' : 'false',
        EnableCompressionInSingleFile: singleFile && compressSingleFile ? 'true' : 'false',
        PublishReadyToRun: readyToRun ? 'true' : 'false',
        PublishTrimmed: trimmed ? 'true' : 'false',
        TrimMode: trimmed ? trimMode : '',
        PublishAot: aot ? 'true' : 'false',
        DebugType: debugType,
        DeleteExistingFiles: deleteExisting ? 'true' : 'false',
        _TargetId: 'Folder',
        PublishProtocol: 'FileSystem',
        PublishDir: outputDir.endsWith('\\') || outputDir.endsWith('/') ? outputDir : outputDir + path.sep,
      };

  return {
    ok: blockers.length === 0,
    command: displayCommand(program, argv),
    outputDir, blockers, warnings, info: infoText, backend,
    target: { program, args: argv },
    project: { path: info.path, name: info.name, dir: info.dir, kind: info.kind, tfms: info.tfms, assemblyName: info.assemblyName, outputType: info.outputType },
    options, profileProps,
  };
}

function toTargetFrameworkVersion(tfm, infoTfv) {
  const raw = String(infoTfv || '').trim();
  if (/^v?\d+\.\d+/.test(raw)) return raw.startsWith('v') ? raw : 'v' + raw;
  const m = /^net(\d)(\d)(\d?)$/i.exec(String(tfm || '').trim());
  if (m) return 'v' + m[1] + '.' + m[2] + (m[3] ? '.' + m[3] : '');
  return String(tfm || '');
}

// ---------- 发布配置文件（.pubxml）读写 ----------

function profileDirOf(projectPath) { return path.join(path.dirname(projectPath), 'Properties', 'PublishProfiles'); }

function validProfileName(name) { return /^[A-Za-z0-9_. -]{1,60}$/.test(String(name || '')); }

async function saveProfile(args) {
  const name = String(args.name || '').trim();
  const projectPath = path.resolve(String(args.projectPath || ''));
  if (!validProfileName(name)) return { error: '配置文件名只能包含字母、数字、下划线、点、空格和连字符，长度 1-60' };
  if (!fs.existsSync(projectPath)) return { error: '项目文件不存在：' + projectPath };
  const plan = await planPublish(args);
  if (plan.blockers.length) return { error: '当前参数存在阻断项，未保存配置：' + plan.blockers.join('；') };
  if (plan.options && plan.options.clickOnceProfile) return { error: 'ClickOnce 配置请直接在 Visual Studio 中维护；本工具只保存 Folder 发布配置' };
  const props = plan.profileProps || {};
  const lines = ['<?xml version="1.0" encoding="utf-8"?>', '<!-- 由 MiniMax Code dotnet 发布面板保存 -->', '<Project>', '  <PropertyGroup>'];
  for (const [k, v] of Object.entries(props)) {
    if (v === '' || v === undefined || v === null) continue;
    lines.push('    <' + k + '>' + String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</' + k + '>');
  }
  lines.push('  </PropertyGroup>', '</Project>', '');
  const dir = profileDirOf(projectPath);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name + '.pubxml');
  const existed = fs.existsSync(file);
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  return { ok: true, name, path: file, overwritten: existed, properties: props };
}

function deleteProfile(args) {
  const name = String(args.name || '').trim();
  const projectPath = path.resolve(String(args.projectPath || ''));
  if (!validProfileName(name)) return { error: '配置文件名不合法' };
  const file = path.join(profileDirOf(projectPath), name + '.pubxml');
  if (!fs.existsSync(file)) return { error: '未找到发布配置文件 ' + name + '.pubxml' };
  fs.unlinkSync(file);
  return { ok: true, deleted: true, name, path: file };
}

// ---------- 发布执行与状态 ----------

const runs = new Map();
const history = [];
let runSeq = 0;

function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { child.kill('SIGTERM'); } catch { /* 尽力而为 */ } }
}

function collectArtifacts(dir) {
  const result = { dir: dir || '', fileCount: 0, totalBytes: 0, top: [], exes: [], dirs: [] };
  if (!dir || !fs.existsSync(dir)) return result;
  const walk = (d, rel, depth) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (depth >= 2) continue;
        if (!rel) result.dirs.push(ent.name);
        walk(full, rel ? rel + '/' + ent.name : ent.name, depth + 1);
      } else if (ent.isFile()) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch { /* 读不到大小按 0 计 */ }
        result.fileCount += 1;
        result.totalBytes += size;
        if (!rel) {
          result.top.push({ name: ent.name, size });
          if (/\.exe$/i.test(ent.name)) result.exes.push({ name: ent.name, size });
        }
      }
    }
  };
  walk(dir, '', 0);
  result.top.sort((a, b) => b.size - a.size);
  result.top = result.top.slice(0, 20);
  result.exes.sort((a, b) => b.size - a.size);
  result.dirs = result.dirs.slice(0, 20);
  return result;
}

function normalizeForCompare(p) {
  let resolved = path.resolve(p);
  try { if (fs.existsSync(resolved)) resolved = fs.realpathSync.native(resolved); } catch { /* 目录不存在时退化为 resolve 结果 */ }
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isUnsafeDeleteTarget(dir, projectDir) {
  const rawResolved = path.resolve(dir);
  const parsed = path.parse(rawResolved);
  if (rawResolved === parsed.root || rawResolved.length <= parsed.root.length + 2) return true;
  // 统一小写并解析真实路径（junction / 短路径 / 大小写差异），防止绕过祖先/同目录比较
  const normDir = normalizeForCompare(dir);
  const normProj = normalizeForCompare(projectDir);
  const rel = path.relative(normProj, normDir);
  if (rel === '' || rel === '..' || rel.startsWith('..' + path.sep)) return true;
  const criticalDirs = [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData, process.env.USERPROFILE]
    .filter(Boolean).map((s) => normalizeForCompare(s));
  if (criticalDirs.indexOf(normDir) >= 0) return true;
  return false;
}

async function startPublish(args) {
  const plan = await planPublish(args);
  if (!plan.ok) return { error: '存在阻断项，无法发布：' + plan.blockers.join('；') };
  const timeoutSec = Math.max(10, Math.min(3600, Number(args.timeoutSec) > 0 ? Number(args.timeoutSec) : 600));
  const runId = 'run-' + (++runSeq) + '-' + Date.now().toString(36);
  const run = {
    id: runId, projectName: plan.project.name, projectPath: plan.project.path, status: 'running',
    startedAt: Date.now(), finishedAt: 0, elapsedMs: 0, exitCode: null, log: [], error: '',
    canceled: false, timedOut: false, outputDir: plan.outputDir, command: plan.command, artifacts: null, child: null,
    lastLogAt: Date.now(), phase: args.noRestore ? 'building' : 'restoring', activeDownloads: new Map(), downloadedCount: 0,
    nugetSource: (plan.options && plan.options.nugetSource) || '',
  };
  if (plan.options && plan.options.deleteExisting && fs.existsSync(plan.outputDir)) {
    if (isUnsafeDeleteTarget(plan.outputDir, plan.project.dir)) {
      return { error: '输出目录不安全，拒绝清空：' + plan.outputDir + '（不能是磁盘根目录或项目目录及其上级）' };
    }
    try { fs.rmSync(plan.outputDir, { recursive: true, force: true }); }
    catch (err) { return { error: '清空输出目录失败（可能文件被占用）：' + (err instanceof Error ? err.message : String(err)) }; }
  }
  runs.set(runId, run);
  while (runs.size > 20) runs.delete(runs.keys().next().value);

  let child;
  try {
    child = spawn(plan.target.program, plan.target.args, {
      cwd: plan.project.dir,
      windowsHide: true,
      env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', DOTNET_CLI_UI_LANGUAGE: 'zh-CN', MSBUILDDISABLENODEREUSE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    run.status = 'failed';
    run.error = err instanceof Error ? err.message : String(err);
    return { error: run.error };
  }
  run.child = child;
  const pushLog = (chunk) => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) if (line.trim()) {
      const l = line.trim();
      run.log.push(l);
      run.lastLogAt = Date.now();
      if (/正在确定要还原|正在还原.*的包|Determining projects to restore/i.test(l)) run.phase = 'restoring';
      if (/已还原|Restored\b|Restore complete/i.test(l)) { run.activeDownloads.clear(); if (run.phase === 'restoring') run.phase = 'building'; }
      if (/CoreCompile|Csc\(|csc\.exe|正在编译|Link:/i.test(l)) run.phase = 'building';
      const gm = /\bGET\s+(https?:\/\/\S+?\.nupkg)(?:\s|$)/i.exec(l);
      if (gm) {
        try { const u = new URL(gm[1]); run.activeDownloads.set(gm[1], { name: decodeURIComponent(u.pathname.split('/').pop()), host: u.host, startedAt: Date.now() }); } catch {}
      }
      const om = /\b(?:OK|CACHED)\s+(https?:\/\/\S+?\.nupkg)(?:\s|$)/i.exec(l);
      if (om && run.activeDownloads.delete(om[1])) run.downloadedCount += 1;
    }
    if (run.log.length > 800) run.log.splice(0, run.log.length - 800);
  };
  child.stdout.on('data', pushLog);
  child.stderr.on('data', pushLog);
  child.on('error', (err) => {
    run.error = err instanceof Error ? err.message : String(err);
    if (run.status === 'running') { run.status = 'failed'; run.elapsedMs = Date.now() - run.startedAt; }
  });
  const timer = setTimeout(() => {
    if (run.status === 'running') { run.timedOut = true; run.error = '超过 ' + timeoutSec + ' 秒未完成，已终止'; killTree(child); }
  }, timeoutSec * 1000);
  let exitGraceTimer = null;
  const finalize = (code) => {
    if (run.finishedAt) return;
    clearTimeout(timer);
    if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
    run.exitCode = code;
    run.finishedAt = Date.now();
    run.elapsedMs = run.finishedAt - run.startedAt;
    if (run.status === 'running') {
      if (run.canceled) run.status = 'canceled';
      else if (run.timedOut) run.status = 'timeout';
      else run.status = code === 0 ? 'success' : 'failed';
    }
    run.activeDownloads.clear();
    try { run.artifacts = collectArtifacts(plan.outputDir); } catch { run.artifacts = null; }
    history.unshift({ runId, projectName: run.projectName, projectPath: run.projectPath, status: run.status, exitCode: run.exitCode, startedAt: run.startedAt, finishedAt: run.finishedAt, elapsedMs: run.elapsedMs, outputDir: run.outputDir });
    if (history.length > 30) history.length = 30;
  };
  child.on('close', (code) => finalize(code));
  // 主进程退出但常驻子进程（如 VBCSCompiler）持有 stdout 管道句柄未关闭时，close 可能迟迟不触发；
  // 监听 exit 给 5 秒日志冲刷宽限期后强制收尾，避免界面永久停在「发布中」。
  child.on('exit', (code) => {
    if (run.finishedAt) return;
    exitGraceTimer = setTimeout(() => finalize(code), 5000);
    if (typeof exitGraceTimer.unref === 'function') exitGraceTimer.unref();
  });
  return { runId, command: plan.command, outputDir: plan.outputDir, project: plan.project.name };
}

function diagOf(run) {
  const warnings = run.log.filter((l) => /:\s*warning\s+[A-Za-z]+\d+/i.test(l));
  const errors = run.log.filter((l) => /:\s*error\s+[A-Za-z]+\d+/i.test(l));
  return { warningCount: warnings.length, errorCount: errors.length, warnings: warnings.slice(0, 20), errors: errors.slice(0, 20) };
}

function getStatus(runId) {
  const run = runs.get(String(runId || ''));
  if (!run) return { error: '未找到运行记录 ' + runId + '（插件重载或服务重启后记录会丢失）' };
  const elapsedMs = run.finishedAt ? run.elapsedMs : Date.now() - run.startedAt;
  const log = run.log.join('\n');
  const diag = diagOf(run);
  return {
    runId: run.id, status: run.status, exitCode: run.exitCode, elapsedMs,
    logTail: log.length > 6000 ? log.slice(-6000) : log,
    error: run.error || '', outputDir: run.outputDir, command: run.command,
    artifacts: run.artifacts, finished: run.status !== 'running',
    warningCount: diag.warningCount, errorCount: diag.errorCount, warnings: diag.warnings, errors: diag.errors,
    phase: run.finishedAt ? 'done' : (run.phase || 'building'), lastLogAt: run.lastLogAt || run.startedAt,
    activeDownloads: Array.from(run.activeDownloads.values()).map((d) => ({ name: d.name, host: d.host, elapsedMs: Date.now() - d.startedAt })).slice(0, 5),
    downloadedCount: run.downloadedCount || 0, nugetSource: run.nugetSource || '',
  };
}

function cancelPublish(runId) {
  const run = runs.get(String(runId || ''));
  if (!run) return { error: '未找到运行记录' };
  if (run.status !== 'running') return { runId: run.id, status: run.status, note: '任务已结束' };
  run.canceled = true;
  if (!run.error) run.error = '用户取消';
  killTree(run.child);
  return { runId: run.id, status: 'canceling' };
}

// ZIP CRC32（IEEE 802.3 多项式 0xEDB88320），纯查表计算不依赖外部库
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function toDosDateTime(d) {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  };
}
function collectZipFiles(rootDir) {
  const out = [];
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push({ abs: full, rel: path.relative(rootDir, full).split(path.sep).join('/') });
    }
  };
  walk(rootDir);
  return out;
}

/**
 * 纯 Node 内置模块生成标准 Windows ZIP：
 * 不用 tar.exe（其生成 ./ 前缀 + Unix 权限 + 本地头大小留 0 的非标准包，Windows 资源管理器判为 0 项/提示加密），
 * 也不用 python 或 PowerShell 子进程。默认 deflate(method=8)，store 模式仅打包不压缩(method=0)。
 * 本地头与中央目录均写真实 CRC32 与大小、UTF-8 文件名标志位 0x0800，先写临时文件再原子改名。
 */
function writeNativeZip(dir, outZip, storeOnly) {
  const files = collectZipFiles(dir);
  if (files.length === 0) throw new Error('目录为空，没有可打包的文件：' + dir);
  if (files.length > 65535) throw new Error('文件数量超过 ZIP32 上限（65535）');

  const tmpZip = outZip + '.tmp-' + process.pid + '-' + Date.now().toString(36);
  const centralRecords = [];
  let offset = 0;
  let fd = null;
  try {
    fd = fs.openSync(tmpZip, 'w');
    for (const f of files) {
      const raw = fs.readFileSync(f.abs);
      const crc = crc32(raw);
      let method = storeOnly ? 0 : 8;
      let data = storeOnly ? raw : zlib.deflateRawSync(raw, { level: zlib.constants.Z_DEFAULT_COMPRESSION });
      // 个别已高度压缩的格式压后反而更大时自动回退存储，减小体积
      if (method === 8 && data.length >= raw.length) { method = 0; data = raw; }
      const nameBuf = Buffer.from(f.rel, 'utf8');
      const st = fs.statSync(f.abs);
      const { time, date } = toDosDateTime(st.mtime || new Date());
      const localOffset = offset;

      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);   // Local file header signature
      lh.writeUInt16LE(20, 4);            // version needed to extract 2.0
      lh.writeUInt16LE(0x0800, 6);        // general purpose bit flag: UTF-8 文件名
      lh.writeUInt16LE(method, 8);        // compression method: 8=deflate / 0=store
      lh.writeUInt16LE(time, 10);
      lh.writeUInt16LE(date, 12);
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(data.length, 18);
      lh.writeUInt32LE(raw.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      lh.writeUInt16LE(0, 28);            // extra field length
      fs.writeSync(fd, lh, 0, lh.length, offset); offset += lh.length;
      fs.writeSync(fd, nameBuf, 0, nameBuf.length, offset); offset += nameBuf.length;
      fs.writeSync(fd, data, 0, data.length, offset); offset += data.length;

      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0);    // Central directory header signature
      ch.writeUInt16LE(20, 4);            // version made by: 2.0，宿主平台 0 = MS-DOS/FAT（Windows）
      ch.writeUInt16LE(20, 6);            // version needed to extract
      ch.writeUInt16LE(0x0800, 8);        // flags: UTF-8
      ch.writeUInt16LE(method, 10);       // method
      ch.writeUInt16LE(time, 12);
      ch.writeUInt16LE(date, 14);
      ch.writeUInt32LE(crc, 16);
      ch.writeUInt32LE(data.length, 20);
      ch.writeUInt32LE(raw.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28);
      ch.writeUInt16LE(0, 30);            // extra
      ch.writeUInt16LE(0, 32);            // comment
      ch.writeUInt16LE(0, 34);            // disk number start
      ch.writeUInt16LE(0, 36);            // internal attrs
      ch.writeUInt32LE(0x20, 38);         // external attrs: FILE_ATTRIBUTE_ARCHIVE（普通文件）
      ch.writeUInt32LE(localOffset, 42);
      centralRecords.push(Buffer.concat([ch, nameBuf]));
    }

    const cdOffset = offset;
    let cdSize = 0;
    for (const rec of centralRecords) { fs.writeSync(fd, rec, 0, rec.length, offset); offset += rec.length; cdSize += rec.length; }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(centralRecords.length, 8);
    eocd.writeUInt16LE(centralRecords.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdOffset, 16);
    eocd.writeUInt16LE(0, 20);
    fs.writeSync(fd, eocd, 0, eocd.length, offset);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;

    fs.renameSync(tmpZip, outZip);

    // 落盘自检：文件存在、非空、首字节为合法 PK 头
    const size = fs.statSync(outZip).size;
    const probe = fs.openSync(outZip, 'r');
    const head = Buffer.alloc(4);
    fs.readSync(probe, head, 0, 4, 0);
    fs.closeSync(probe);
    if (head.readUInt32LE(0) !== 0x04034b50 || size <= 22) throw new Error('生成文件自检未通过（非标准 ZIP 头）');
    return { size, fileCount: files.length };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    if (fs.existsSync(tmpZip)) { try { fs.unlinkSync(tmpZip); } catch {} }
  }
}

async function zipOutput(args) {
  let dir = String(args.dir || '').trim();
  if (!dir && args.runId) {
    const run = runs.get(String(args.runId));
    if (!run) return { error: '未找到运行记录 ' + args.runId };
    dir = run.outputDir;
  }
  if (!dir) return { error: '需要 dir 或 runId' };
  dir = path.resolve(dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { error: '目录不存在：' + dir };
  if (!IS_WIN) return { error: '当前平台暂不支持 zip_output（仅 Windows）' };
  const outZip = args.outZip ? path.resolve(String(args.outZip)) : dir + '.zip';
  // 防止压缩包位于源目录内部：把自身打进归档会产生损坏的自引用包
  const normDirForZip = normalizeForCompare(dir);
  const normZipForZip = normalizeForCompare(outZip);
  const zipRel = path.relative(normDirForZip, normZipForZip);
  if (zipRel === '' || (!zipRel.startsWith('..' + path.sep) && zipRel !== '..' && !path.isAbsolute(zipRel))) {
    return { error: '压缩包保存路径不能位于源目录内部（会把压缩包自身打进包中），请改到源目录之外：' + outZip };
  }
  try { fs.mkdirSync(path.dirname(outZip), { recursive: true }); } catch (err) { return { error: '无法创建压缩包保存目录：' + (err instanceof Error ? err.message : String(err)) }; }
  const storeOnly = args.store === true;
  let packed;
  try {
    packed = writeNativeZip(dir, outZip, storeOnly);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: '压缩失败：' + msg };
  }
  return { ok: true, zip: outZip, size: packed.size, dir, fileCount: packed.fileCount, store: storeOnly };
}

function openFolder(dir) {
  const target = path.resolve(String(dir || ''));
  if (!fs.existsSync(target)) return { error: '目录不存在：' + target };
  if (!IS_WIN) return { error: '当前平台暂不支持 open_folder（仅 Windows）' };
  try {
    const child = spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch (err) {
    return { error: '打开资源管理器失败：' + (err instanceof Error ? err.message : String(err)) };
  }
  return { ok: true, opened: true, dir: target };
}

// ---------- JSON-RPC over stdio ----------

async function callTool(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (name) {
    case 'get_env': return await detectEnv();
    case 'list_projects': {
      const res = listProjects(a.root, a.maxDepth);
      if (res.error) throw new Error(res.error);
      return res;
    }
    case 'get_profiles': {
      const projectPath = path.resolve(String(a.projectPath || ''));
      if (!fs.existsSync(projectPath)) throw new Error('项目文件不存在：' + projectPath);
      return { projectPath, profiles: readProfiles(projectPath) };
    }
    case 'save_profile': {
      const r = await saveProfile(a);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'delete_profile': {
      const r = deleteProfile(a);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'plan_publish': return await planPublish(a);
    case 'start_publish': {
      const r = await startPublish(a);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'get_status': {
      const r = getStatus(a.runId);
      // 取消/超时/进程错误的说明在 r.error 中，但它们是正常的状态结果；只有无 status 字段（如未找到 runId）才是查询失败
      if (r.error && !r.status) throw new Error(r.error);
      if (a.fullLog) { const runObj = runs.get(String(a.runId || '')); if (runObj) r.fullLog = runObj.log.join('\n'); }
      return r;
    }
    case 'cancel_publish': {
      const r = cancelPublish(a.runId);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'get_history': return { history };
    case 'clear_history': {
      const ids = Array.isArray(a.runIds) ? new Set(a.runIds.map(String)) : null;
      if (!ids) { const n = history.length; history.length = 0; return { ok: true, removed: n, remaining: 0 }; }
      let removed = 0;
      for (let i = history.length - 1; i >= 0; i--) {
        if (ids.has(String(history[i].runId))) { history.splice(i, 1); removed++; }
      }
      return { ok: true, removed, remaining: history.length };
    }
    case 'zip_output': {
      const r = await zipOutput(a);
      if (r.error) throw new Error(r.error);
      return r;
    }
    case 'open_folder': {
      const r = openFolder(a.dir);
      if (r.error) throw new Error(r.error);
      return r;
    }
    default: throw new Error('未知工具 ' + name);
  }
}

async function handle(msg) {
  const { id, method, params } = msg || {};
  if (id === undefined) return null;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'dotnet-publish', version: '0.2.0' },
      },
    };
  }
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    try {
      const out = await callTool(params && params.name, params && params.arguments);
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out) }] } };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: err && err.message ? err.message : String(err) }], isError: true } };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method ' + method } };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg).then((reply) => { if (reply) process.stdout.write(JSON.stringify(reply) + '\n'); }).catch(() => {});
});
rl.on('close', () => process.exit(0));
