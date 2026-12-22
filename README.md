# .NET 发布工具（dotnet-publish）— MiniMax Code Mini App

免启动 Visual Studio 的 .NET 发布工作台，作为 MiniMax Code 的轻应用（Mini App）运行。支持现代 .NET / SDK 风格项目、.NET Framework 与 ClickOnce 发布，自带发布引擎，纯 Node.js 内置模块实现，零第三方运行依赖。

> 适用环境：Windows 10/11 + .NET SDK（现代发布）/ MSBuild（.NET Framework 与 ClickOnce），MiniMax Code `mcode >= 3.1.20`。

## 功能亮点

- **先选解决方案再选项目**：自动扫描 `.sln` / `.slnx`（同名合并），按解决方案筛选项目；支持根目录、扫描深度与项目空间快捷切换。
- **自动跟随 AI 项目目录**：声明 `session:read` 权限，打开时可自动跟随当前/最近活跃的 AI 会话项目目录，也可手动切换；按根目录记忆上次选中的解决方案与项目。
- **准确的工程识别**：识别 TFM（含向上继承 `Directory.Build.props` 的 `TargetFramework`）、`OutputType`（Web SDK 未显式声明默认 `Exe`，普通类库默认 `Library`）、WPF/WinForms/Web 标记与已有 `.pubxml` 发布配置（支持增删与 CRUD）。
- **5 种预设与高级开关**：目录·框架依赖、目录·自包含、单文件·框架依赖、单文件·自包含、Native AOT；支持 ReadyToRun、裁剪、压缩单文件、DebugType、RID 补全、NuGet 源切换与华为云镜像加速。类库项目自动禁用单文件/AOT 预设并说明原因。
- **ClickOnce 支持**：识别 ClickOnce 配置并生成 `MSBuild /t:Publish` 命令。
- **计划预览与阻断提醒**：实时生成完整发布命令，展示阻断项与警告（如类库单文件 NETSDK1099、缺少 RID、需要目标运行时等）。
- **发布监控与产物管理**：实时日志（全部/警告/错误过滤、自动滚动、全量日志导出）、NuGet 下载进度与卡顿提示（一键切华为云镜像重试）、超时控制、取消进程树、产物统计与输出目录直达。
- **标准 ZIP 压缩**：纯 Node `zlib` 原生生成标准 Windows ZIP（不依赖 python / tar / PowerShell），支持标准 deflate 压缩与「仅打包不压缩」，兼容 Windows 资源管理器与主流解压工具，支持自定义保存路径与一键打开所在目录。
- **最近发布卡片**：一排 3 张卡片展示最近历史，支持展开全部（持久化最多 50 条）、查看详情（命令与日志尾部）、打开目录、压缩 zip、单条删除与二次确认全部清空。
- **适配侧边栏与独立窗口**：支持深色/浅色/跟随系统主题；内置三档响应式布局，针对 380~560px 侧边栏提供底部吸底发布栏、自动换行预设胶囊与限高项目列表（单一内层滚动层，表头固定）；支持弹出独立窗口、收回标签页与窗口置顶。
- **状态监控与交互健壮性**：状态轮询串行自调度并带线性退避重试，瞬时断连不中断后台编译进程，连续失败可手动「恢复状态监控」；项目切换、发布配置加载与异步弹窗均带代次防乱序保护；弹窗支持 Tab 焦点圈定、背景 `inert` 隔离与遮罩按下判定防误关。

## 安装与使用

本包是一个标准的 MiniMax Code 本地轻应用包（清单位于 `miniapp/miniapp.json` 与 `.minimax-plugin/plugin.json`）。

1. 下载或克隆本仓库到本地（建议放在固定目录，例如 `D:\\miniapps\\dotnet-publish`）。
2. 在 MiniMax Code 客户端中导入/发布本地 Mini App 包（指向本目录根路径），或把本目录放入工作区的 `miniapps/dotnet-publish/` 后由 Agent 调用 Mini App 工具发布。
3. 打开「.NET 发布工具」标签页：
   - 首次使用「自动跟随当前 AI 项目目录」时，客户端会请求 **`session:read`** 权限，点击允许即可（用于读取会话列表里的项目目录，不读取聊天内容）；也可不授权，手动输入根目录扫描。
   - 扫描根目录 → 选择解决方案与项目 → 调整发布参数并预览命令 → 点击「开始发布」。

## 权限与数据说明

- **声明权限**：仅 `session:read`（读取会话工作区目录用于自动跟随与快捷切换）。
- **读取**：你指定的扫描根目录下的 `.csproj` / `.sln` / `.slnx` / `.pubxml` / `Directory.Build.props` 文件。
- **写入**：发布产物写入各项目配置的输出目录；运行配置与历史记录仅写入宿主分配的 Mini App 私有数据目录（`context.dataDir`），原子写入。
- **启动的外部进程**：`dotnet`（CLI 发布）、`MSBuild`（.NET Framework / ClickOnce 发布），以及点击「打开目录」时的系统资源管理器。
- **网络访问**：仅调用后端本地服务接口与 `.NET` 构建还原所需的 NuGet 源（默认源或你选择的镜像源）。

## 目录结构

```text
dotnet-publish/
├── .minimax-plugin/plugin.json   # 插件清单
├── package.json                  # mcode.miniApp 包声明
├── icon.png                      # 图标
└── miniapp/
    ├── miniapp.json              # Mini App 契约与权限声明
    ├── client/                   # 前端页面（index.html / styles.css / app.js）
    └── node/                     # Node 服务（server.mjs）与自包含发布引擎（publish-engine.mjs）
```

## License

MIT License（见 [LICENSE](./LICENSE)）。