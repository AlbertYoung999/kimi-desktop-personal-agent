# Changelog

All notable changes to Kimi Desktop Personal Agent will be documented in this file.

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

各版本详细开发记录见 `changelogs/changelog-v{版本}-{版本开始日期}.md`(每个子版本一份,推 GitHub 时更新)。

## [0.10.0] - 2026-12-04(开发中)

版本主题:**本地神经 TTS 升级(Qwen3-TTS)**——语音播报从 piper 升级到 Qwen3-TTS 1.7B(MLX 本地加速,RTF 0.63、首音 0.25s),中英文同一音色,设置页 9 音色可选,数据不出本机。详细记录见 `changelogs/changelog-v0.10.0-20261204.md`。

## [0.10.0] - 2026-12-06

版本主题:**本地 Jarvis 版本语音播报(基于 Qwen3-TTS)+ 移动端大迭代 + 应用实体化**。详细记录见 `changelogs/changelog-v0.10.0-20261204.md`。

### 本地 Jarvis 版本语音播报(基于 Qwen3-TTS)

- 语音播报从 piper 升级为 Qwen3-TTS 1.7B(MLX 本地加速):首音 ~0.3s、中英文同一音色、9 预置音色 + Jarvis 克隆音色
- 句级流式管线:统一切句器,边生成边播、句间无缝、打断 ~0.3s;悬浮窗/Zen/手机三端同一套服务,合成一次两端同播
- 手机播报:逐句合成 + 双缓冲预取,分端独立开关

### 移动端

- **Today 上线**(第 5 个 tab):radar 信息流 X 式平铺(题图懒加载/右滑已读/未读分割线);**AI Usecase 瀑布流**(4328 条案例:筛选/搜索/排序/点卡跳 app/收藏);设置抽屉(刷新数据 + 栏目拖拽排序)
- **SA 任务段重做**(Things 范式):今天/明天/本周/全部四视图、自然语言速记(AI 拆解日期/优先级/项目)、右滑完成、长按拖拽排序、「交给 SA」闭环(SA 交付自动回勾)
- **会话抽屉 Kimi 化**:Pin/Project/Recent/Archive 四档 + 搜索 + 新建;右滑归档/改名;已归档可恢复
- **@ Mention**:输入框 @ 任意 session,注入最近 5 条摘要(磁盘深档兜底)+ 项目目录读写授权,agent 可按需查更多
- **应用内读原文**:详情抽屉服务端代理破解 XFO(HN/arXiv 端内可读)

### 桌面

- **应用实体化**:正式 .app「Kiki Personal Agent」(重绘蓝球图标,Dock/托盘/Cmd-Tab 正常),`npm run dist` 一条命令出包,数据目录与开发态共用
- 会话改名(双端),自定义名不被自动标题覆盖;置顶区菜单补齐
- radar:频率统一 3 小时、每个雷达常驻 📡 session、清理 88 个历史会话尸体

### 稳定性

- fs 沙箱重启后失明修复、系统代理下抓取修复(net.fetch)、小球「全部已读」复活修复、菜单灰底系统性修复、混合内容根治

## [0.9.0] - 2026-11-22

版本主题:**Super Agent(分身 GM)**——常驻分身 session 管理 worker agent 团队:特权工具(查进展/建 worker/跨会话对话/任务看板/回执信箱)、任务卡协议(可机检验收 evidence gate)、事件化回传链、SUPER tab(直聊+看板+回执)。详细记录见 `changelogs/changelog-v0.9.0-20261122.md`。

## [0.8.0] - 2026-11-22

版本主题:**移动远程控制**——手机(及后续手表)作为与桌面平权的新 channel,局域网/远程访问桌面 session。详细记录见 `changelogs/changelog-v0.8.0-20261121.md`。

### Added

- **RemoteBridge(主进程)**:局域网 HTTP+HTTPS 双栈服务(openssl 本地 CA,/ca.pem 免 token 下载);配对码(6 位/5 分钟/一次性)→ 长期 token(sha256 存储、可撤销、限流);会话树/open-session/prompt/cancel/权限审批/配置 API;sse 双通道(会话+全局,chunk/turn-done/permission/配置回传);`/api/tts`(piper 合成 wav);审计落 signals;ACP 铁律照守(busy 409/held 423)
- **手机网页客户端(PWA)**:talking-to-the-moon **原版视觉移植**——Three.js 月相渲染(天文算法,vendor 本地)、星空/月晕/12 张背景、result-card、TTS karaoke;**双界面模式**:月之暗面 ⇄ 经典对话(菜单切换、状态共享);Web Speech 语音(可编辑确认弹窗)+ 微信式输入(空显语音钮/有字显发送钮/按住说话/上滑取消);HTTPS 指引卡(iOS 证书安装流程)
- **对话面板工厂后端抽象**:`ChatBackend` 接口 + Electron/Remote 双适配器——手机经典对话与桌面悬浮窗/channel 页**同一份工厂代码**,获得全量能力:per-session 队列(编辑/直接发送/取消)、复制/引用、权限/预设/模型(K3.1 系)/思考深度、多图(≤10)、草稿、lightbox
- **移动访问设置区块**:开关、局域网地址、配对码倒计时、已配对设备管理

### Fixed(踩坑记录)

- **onSwitchSession 无限回环**:工厂加载完回告宿主 → 宿主 setSession → 工厂再回告,每秒上千请求(实测 20s 内 2.1 万次),手机发烫、历史渲染不出;修复 = 宿主回显守卫
- **重同步风暴**:流式 session 每 2s 写盘触发 tree-changed,客户端每轮全量 resync(open-session + config 三连);修复 = tree-changed 只刷树、live 禁止 open-session、resync 500ms 合并、stale 重试封顶退避
- **openSession 全局防抖令牌**:任何加载令全部在飞加载作废(多消费方互相误杀);修复 = per-sessionId 令牌
- **模型列表陈旧**:kimi 升级后缓存不自愈(新模型只在建 session 时刷新);修复 = 缓存与内置列表并集
- **AskUserQuestion 手机端不可用**:远程权限只有布尔应答;已在 v0.7.0 修主链路,本轮手机端同步获得选项按钮

### 调研资产(入 PRD)

- talking-to-the-moon:语音确认弹窗/文件产物推送/iOS 音频经验可借鉴;零鉴权/不流式/单 session 不可借鉴
- dsh-mobile:配对 UX、远程通道实测(cloudflare **命名隧道**最稳、quick tunnel 不支持 SSE、Tailscale Funnel ≠ tailnet)、iOS PWA 推送(18.4+,锁屏可收、文案脱敏)
- SenseVoice 实测:纯中文近完美、RTF≈0.1,但英文技术词短板(npm test→NTM chest、yolo 丢失)——定级离线兜底;打包 sherpa-onnx int8;模型走 modelscope(国内 80s vs GitHub 25min+)

## [0.7.0] - 2026-09-28

版本主题:**Channel 模式 + 多 Session 协作**——session 管理从"悬浮窗平铺"进化为"slack 式频道 + 常驻 agent 团队 + group 多智能体协作"。详细开发记录见 `changelogs/changelog-v0.7.0-20260920.md`。

### Added

- **Channel 模式**:新导航页,项目树按文件夹聚合全部 kimi-code session(1317 个,含两代 schema 兼容 + session_index.jsonl 精确归因);状态条(运行中/待处理/置顶)、默认折叠、更新圆点、Cmd+K 跳转、session 看板(置顶/运行中/待处理/空闲四栏)
- **对话面板工厂化**:`createChatPanel` 工厂,悬浮窗与 channel 页共用一套消息渲染/流式/权限/截图粘贴/右键菜单
- **统一会话入口 openSession**:永不 load 忙中 session(实测 load 杀 turn),history/live/stale 三分支 + turn ring buffer 补放;per-session 最后一条消息落库
- **常驻 Agent 体系**:agent 库(AGENTS.md + skills/),能力 1:N 复用、单点维护持续进化;新建 session 首轮注入(system-reminder 包裹,回放不可见);session 三配置(AGENTS.md/current-process.md/product.md)抽屉,current-process.md turn 结束自动更新
- **Group 多智能体协作**:新建 group 自动创建 coordinator session;@mention 路由(含 label 兜底)、描述创建成员、每 10 轮自动压缩进 group.md;任务启动 AI 动态编排(预设降级为「编排优先模式」先验);autonomous 自主讨论(maxRounds 硬护栏)
- **worktree 并发隔离**:同项目多写 session 自动 git worktree,Orca 式 diff 行内批注回喂,合并冲突自动 abort 复原
- **终端三视图**:L3 内嵌 xterm.js+node-pty(接管/交还握手,时分复用防双写)、L1 kimi vis 观察、L2 iTerm/Terminal 外开
- **per-session 控制**:权限模式(常规/Auto/YOLO/Plan)、模型(6 个选项,K3.1 Pro 系)、思考深度(Low/High/Max)——菜单按钮化,即切即生效,TUI 侧改动双向同步
- **一次性历史归档**:1129 个超 100 天 session 归档(显式打标非常驻规则),窗口化渲染、可恢复;session 行 ··· 菜单、项目右键(新建 session/打开目录)
- **队列增强**:per-session 队列、队列项编辑/直接发送/取消;多图粘贴(上限 10,实测 ACP 多 image block 可用);per-session 输入草稿
- **Radar 源管理**:源列表化,逐行删除(二次确认)

### Fixed

- **Info Radar 五周静默失效**:radar_items.created_at NOT NULL 无默认值,INSERT 缺列被 INSERT OR IGNORE 吞掉,三重静默 catch 掩盖;补列 + 日志
- **AskUserQuestion 卡死**:权限通道只有布尔应答,多选题无法作答;evPermission 带完整 options,渲染选项按钮,显式 optionId 应答
- **新建 session 菜单瞬杀**:二级菜单被 document「菜单外点击」在同一 click 事件里误杀(stopPropagation)
- group:@ 路由不匹配、group.md 假保存(抽屉读缓存)

## [0.6.0] - 2026-09-01

版本主题:**Task Flow 自主规划**——一句话生成学习/研究计划并落到日程。详细开发记录见 `changelogs/changelog-v0.6.0-20260901.md`。

### Added

- 「新增 → 新建规划」:输入主任务描述 + 项目 + 模式(快速学习 1d / 完整学习 2-5d)+ 补充要求,ACP 后台联网调研并分解为带排期的子任务路径,结果页逐行可编辑,确认后批量创建并自动切到日程视图

## [0.5.0] - 2026-08-29

版本主题：**Task Flow 进化为完整的时间管理系统**——子任务、今日待办、日程排期、番茄钟复盘，外加声音分场景开关。

### Added

- **子任务**（一层）：主任务编辑面板里直接增删子任务、勾选完成；看板和今日列表里子任务都缩进挂在主任务条目下（左侧竖线 + 进度 n/m），关联关系一眼可见；子任务启动 Session 时自动把主任务的标题/描述/备注/截止时间注入上下文，agent 知道自己在为谁打工
- **今日待办视图**：Task Flow 新增「今日」tab——聚合今天该做的事（今天截止/今天排期/进行中，含子任务），按优先级排序；行内直接勾完成（完成的任务划线淡化置底、不移除、可取消）；hover 出现 ⏰ 番茄钟 / ▶ 启动 Session 双按钮，番茄钟进行中行内显示倒计时；底部「今日统计」按任务聚合番茄数和专注分钟
- **今日待办桌面灵动岛**：「钉到桌面」把今日清单钉成一条置顶胶囊（可拖动、悬浮/双击展开）——收起时番茄钟中显示倒计时、平时显示「今日 X/Y」进度条；展开后是完整面板（列表/当天日程时间轴双视图、行内 ⏰/▶ 双操作、右下角手柄缩放），标题栏「—」手动收回；底部输入框回车快速创建当天任务；任务任何增删改全窗口实时同步，不用打开工作台也能推进今天
- **过期任务折叠区**：今日列表底部的「已过期 · N」折叠区，今天前截止/排期的未完成项默认收起不碍眼，展开可继续完成，勾掉自动归入今日已完成
- **日程视图**：Task Flow 新增「日程」tab——飞书风周时间网格（06:00–24:00 × 周一~周日，今天高亮，可切周）；任务色块按优先级着色，点击开详情；**拖拽排期**：未排期任务从侧栏拖入网格即定时间（对齐 30 分钟），网格内拖动改时间、拖底边改时长；编辑面板也可直接选「计划开始/结束」
- **番茄钟引擎**：main 进程统一持有计时状态，今日 tab / 桌面面板任意入口 start/stop，状态全窗口广播；**倒计时外显到桌面灵动岛**（今日岛开着由它展示，否则回落 focus-pill，不会双 pill）；结束（跑完或提前停）自动落账 `pomodoro_sessions` 表——每个任务花了多少番茄、多少分钟，可复盘
- **声音分场景开关**：Agents 页声音区新增「自动播报」三开关——总开关 / Zen 模式 / 悬浮窗对话，可单独关掉某个场景的自动 TTS；悬浮窗普通会话现在也支持自动播报（主会话仍由 voice 引擎统一播报，不会双重发声）

### Technical

- `tasks` 表列级迁移（`parent_id` / `scheduled_start` / `scheduled_end`，PRAGMA 探测 + ALTER TABLE）；删除主任务级联删子任务；重复任务的下次 occurrence 不继承排期
- `pomodoro_sessions` 表（task_id / started_at / minutes / completed）+ 番茄钟引擎 `pomodoro.ts`（切换任务时先把进行中的按未完成落账，不丢记录）
- 任务变更全窗口广播 `evTasksChanged`（tab / 面板实时同步）；TTS 门控矩阵：总开关 × 场景开关，主会话统一走 voice.ts 避免悬浮窗/workbench 双重播报
- 今日待办跨天自愈：30s 轮询日期 key，过午夜自动重算「今天」

### Fixed

- 今日待办隔夜不刷新（仍显示昨天的任务和日期）
- 桌面面板勾选完成任务后 task-flow 状态不同步（widget 缺 `evTasksChanged` 监听）

## [0.4.0] - 2026-08-23

大版本：**Jarvis Shell + System as an Agent + 数据平面**。从「桌面助手」进化为「可自我感知、可进化、可呈现的个人 agent 系统」。

### Added

- **Jarvis Shell**：单窗口 + 左侧导航轨（主页 / Dashboard / Zen / Plugins / Agents），主页与工作台合一；玻璃拟态 HUD 视觉统一
- **Zen 模式**：沉浸语音交互页——Apple Intelligence 风渐变光球 + 四周呼吸光影、TTS 节奏字幕条、可挂载浮层组件（可拖可缩放）、停止按钮、权限卡片、消息框默认折叠
- **主会话常驻模型**：voice / Command Center / Zen 共用一个长期主会话（⭐ 置顶于会话列表）；`memory.md` 长期记忆由 agent 自维护并注入上下文
- **System as an Agent**：
  - 工作台内嵌 MCP Server（16 个工具统一能力清单 `capabilities.ts`，AGENTS.md 工具清单自动生成）
  - `system_query` 通用查询（tasks/radars/library/layout/signals/widgets/capabilities）
  - **数据平面**：jarvis.db（SQLite WAL）为唯一事实源；`data_schema` / `data_query`（只读 SQL 全覆盖）/ `data_exec`（护栏写：禁 DDL、强制 WHERE、白名单、快照可撤销）
  - **呈现层**：`present` / `present_artifact`（模板化图文卡片：news-digest / data-card / gallery）/ `dismiss`，语音给摘要、卡片给细节
  - Signals 信号总线 + 确定性反应回路（番茄钟播报 / 雷达新动态卡片 / 逾期提醒）
- **Plugins 市场**：内置组件 + 官方预设 + 组件库，可添加到 Dashboard 或钉到导航轨
- **Voice 体系**：Piper 本地神经 TTS（venv 集成，中英模型目录 14 个）+ macOS say 双引擎可切换；流式语音（句子级切分，首音 1-3s）；声音跟随回复主语言
- **Agents 页**：Agent 设定 / 长期记忆 / 声音 / 工具开关 / 权限模式 / 反应回路 / 数据备份
- **Thinking 模式**：💭 开关（high/low 即时切换）+ 思考过程流式可视化（输出开始自动消失）
- **Phone Video**：QuickTime 窗口捕获看 iPhone 画面，Vision 模式画面随用户消息附带（不主动骚扰）

### Fixed

- 重启后主会话 resume 未挂 MCP（agent 无工具退化为 Bash 硬试）
- IPC invoke/send 回执不匹配导致工具超时
- 主会话 id 缓存过期（Zen / TTS / main-log 三处静默）→ `evMainSession` 事件同步
- 执行中会话打开即中断（load/resume 都会取消在跑回合 → 零调用纯实况）
- 官方 Piper macOS 包损坏（x86_64 + 缺 espeak-ng）→ pip 版 piper-tts
- TTS 逐句切声导致中英夹杂 → 整段统一、跟随回复主语言
- Zen hidden 语义被 CSS 覆盖、悬浮球变形、widget_modify 快照时序等

### Technical

- `better-sqlite3`（Electron 原生加载验证通过）；启动时 JSON → DB 一次性幂等迁移
- MCP Server 无状态 per-request transport（127.0.0.1 随机端口）
- 语音链路：renderer 句子切分 + 串行队列 → main `ttsSpeak` provider 路由（piper/say fallback）

## [0.3.0] - 2026-08-22

### Added

- **重复任务**：任务可以设「每天/工作日/每周」重复——比如「每天站会记录」完成后自动归档，看板里明天那张卡已经帮你建好了；卡片上有 `↻` 标记
- **项目归属**：任务可以挂到项目下（项目带颜色标识），看板顶部按项目筛选/分组，适合「工作项目」和「个人杂事」分开看
- **一键启动任务**：看板卡片右下角 ▶ 按钮（或详情里「启动 Session」），点一下 kimi 就开工——会话框弹出来能实时看着它思考、调工具、输出；任务自动变成进行中，备注也会带过去
- **任务详情自动保存**：改完字段不用点保存（800ms 自动落盘），想手动也有保存按钮和 ⌘S
- **看板排序**：重要的事自然浮上来——按优先级排，同级按最近修改排
- **macOS 菜单栏 Tray**：菜单栏多了个蓝色小球，随时打开主页/工作台、隐藏悬浮球、退出应用（以前只能杀进程退出）
- **会话分类**：会话列表分「全部 / Chat / Auto」——你自己聊的归 Chat，任务和后台自动建的归 Auto，右键可以改分类，列表不再被系统会话刷屏

### Fixed

- **任务启动就中断、等不到结果**：点了 ▶ 之后 kimi 从没真正跑起来过——打开会话框时我们调了 `session/load`，而 kimi 的 load/resume 都会把正在执行的回合掐掉。现在执行中的会话打开时完全只读（实况 chunk 本来就在同一条连接上流），切换会话进进出出都不会断
- **修改任务项目保存不了、按钮消失**：详情面板一处变量声明顺序错误（TDZ）导致整个面板初始化中断，按钮没渲染、自动保存没注册——已修复
- **会话残骸刷屏**：常驻运行时，后台工具会话轮换下来的旧会话一直留在列表里；现在延迟 5 分钟运行时就清理，启动时再兜底
- 回放历史里 kimi 注入的 `<system-reminder>` 管道文本会显示在气泡里——已剥离

### Technical

- ACP `session/resume` 经探针实测同样会取消在跑的回合（kimi 0.31.1），结论：对进行中会话**零调用**，纯靠共享连接的 `session/update` 推送
- 执行中状态由主进程 `busySessions` 跟踪，`prompt()` 入口同步置位，杜绝「先 load 后标记」竞态
- 重复任务实例生成在主进程 `saveTask` 完成（完成判定 = status 首次变为 done），下次实例 due 按周期推算（工作日跳过周末）
- Task.recurrence / Task.projectId / Project.color 数据模型扩展；projects.json 持久化

## [0.2.0] - 2026-08-17

大版本：**Jarvis 工作台** + **Voice-first 主页** + **自进化引擎**。详细设计逻辑见 `changelog-0816.md`（开发记录）。

### Added

- **Jarvis 工作台**：独立可全屏窗口（`⌘⇧J` / 对话窗 ▦ 入口），HUD 布局 + widget 运行时（拖拽/缩放/双击放大/Dock 休眠/布局持久化/舞台滚动）；P0 模块：Deep Focus 番茄钟、Task Flow 任务看板（看板+月历+任务转 AI Session）、Command Center 命令面板、One-for-All Search 多引擎应用内 tab 查看、Agents.md 编辑器；P1 模块：Widget Forge（对话式生成组件 + 组件库）、Info Radar（定时抓取 + AI 结构化 + Feed/Thread + 设置面板 + 轮播）
- **Voice-first 主页**：启动入口（终端绿 HUD）：中央语音 orb 三态动画、左栏系统指标（CPU/RAM/DISK/网络/电池/Wi-Fi/GPU/Top 进程，⚙ 开关浮层）、右栏流式对话日志、底部输入；回复自动 TTS 语音播报（macOS `say`，英文 Daniel 英音/中文自动切换）
- **自进化引擎（E1→E3）**：工作台内嵌 MCP Server，kimi 原生 tool calling 操控工作台（schema 校验 + 结果回传）；11+ 工具覆盖任务/雷达/布局/组件/源码五层；`artifact_modify` 对话改自定义组件（自动重挂载）；`widget_modify` 对话改内置 widget 源码（自动重建热重载）；演化日志 + 快照撤销 + error boundary + 构建回滚四道防线
- **灵动岛**：番茄钟置顶倒计时 pill，可拖拽，双击唤起工作台
- 消息队列自动续发、右键选中引用提问、图片粘贴、月之暗面主题等对话窗持续改进

### Fixed

- Forge 权限卡死（askOnce 会话自动批准）、生成物 ID 冲突（Proxy document 作用域隔离）、一次性会话污染（垃圾桶启动清扫 + 会话回收轮换）、kimi 存储竞态（会话自愈重建）、MCP 60s 超时（后台执行 + 完成推送）、HN 旧数据（search_by_date）、快照时序 bug（撤销空转）

## [0.1.1] - 2026-08-11

### Added

- **图片全屏预览**：点击对话中的图片（markdown 远程图、发送的截图）弹出覆盖整块屏幕的独立预览窗，点击任意处或按 Esc 关闭，跟随对话窗所在显示器
- **markdown 图片渲染**：`![描述](url)` 语法现在会渲染成真正的图片（圆角边框、宽度自适应）

### Fixed

- 图片语法 `![...](...)` 之前会被链接规则误吞，消息里只剩一个 `!`
- 流式输出时上滑查看历史消息不再被强制拉回底部——只有用户本来就在底部时才跟随滚动；自己发消息、切换会话时仍会定位到最新

## [0.1.0] - 2026-08-09

首个公开发布版本。

### Added

- **悬浮球**：常驻屏幕边缘，眼睛跟随鼠标、眨眼/转头空闲动画、思考/输出动效，可拖动、点击开关对话窗
- **对话窗**：流式渲染、markdown（表格/代码块/超链接）、思考过程折叠框、工具调用单行滚动状态、发送 loading 占位
- **ACP 接入**：单 `kimi acp` 子进程多会话，stdio JSON-RPC；权限确认条（允许/本会话允许/拒绝）；fs 反向 RPC 路径沙箱
- **截图问答**：`⌘⇧K` 全局唤起 + 区域截图；`⌘V` 直接粘贴剪贴板图片
- **预设模式**：翻译/解释代码/润色/总结内置，设置页可增删改（system prompt 模板 + 用户输入）
- **收藏夹 vault**：kimi 按工作区 `AGENTS.md` 约定写入 markdown，面板内查看/编辑
- **会话管理**：新建、历史列表、恢复（`session/list` + `session/load` 历史回放）
- **消息队列与停止**：回复中可输入排队、回合结束自动续发；流式期间发送键变停止键（`session/cancel`）
- **消息交互**：右键复制/选中引用提问，引用卡片挂在输入框上方可删除
- **窗口与主题**：置顶 pin（默认开）、暗色主题（月之暗面）、圆角浮窗、SVG 图标系统
