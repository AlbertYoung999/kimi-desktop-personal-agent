# changelog-v0.10.0-20261204

版本主题:**本地 Jarvis 版本语音播报(基于 Qwen3-TTS)+ 移动端大迭代 + 应用实体化**——语音从 piper 升级到 Qwen3-TTS 1.7B(MLX 本地加速,句级流式,含 Jarvis 克隆音色);移动端 Today/SA 任务/会话抽屉/@ Mention 全线重做;桌面产出正式 .app(Kiki Personal Agent)。

## 需求与决策

- 起点:语音播报效果一般。根因 = piper 是 2019 代 VITS 小模型(音质天花板低、中文仅 1 音色、整段单声中英混读翻车、非流式首音慢)。
- 选型过程(P0 探针,设计文档 `design/design-tts-cosyvoice.md` §7):
  - 首选 CosyVoice 2(0.5B)实测三轮(CPU fp32 / MPS / MPS fp16+流式)RTF 1.3-2.0、首音 4-7s,**M4 上不达标**;PyTorch 在 Mac 吃不到 Metal 红利,社区无 MLX 移植;
  - 改测 **Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit(mlx-audio)**:RTF 0.63-0.65、热态首音 0.23-0.31s,大幅过门槛(RTF<0.8、首音<1s),Apache-2.0,9 预置音色均通吃中英 10 语种;
  - 用户拍板(20261204):选 Qwen3-TTS;**中英文必须同一音色**(不同人听起来奇怪);设置里可选音色。
- 云端 API(Seed TTS 3.0 等)本期不做,数据不出本机。

## 关键设计

- `src/main/tts/qwen.ts`:常驻 python 子进程(stdin/stdout JSON 行协议),模型只加载一次(热加载 ~2.7s);服务脚本由 TS 在运行时写入 `userData/tts/qwen_server.py`,避免打包资源问题;
- 流式播放:服务进程按「首块 0.7s、后续 2s」分块写 wav → 主进程 afplay 队列逐块播(RTF<1 时生成始终领先播放,块间仅剩进程切换间隙);
- 打断语义:`{cmd:'abort'}` 通知服务进程中断当前生成 + 本地清播放队列 + reqId 递增使过期 chunk 被忽略;
- 环境自举 `tts:prepare`:建 `userData/tts/mlx-venv`(与 piper venv 隔离)→ pip install mlx-audio → snapshot_download 模型(~2GB),进度经 `tts:prepare-progress` 事件推设置页;
- 设置页(Agents → 声音):引擎三选(QWEN3/PIPER/MACOS SAY);qwen 未就绪时显示「下载并启用」+ 进度;就绪后单音色下拉(9 音色)+ 试听(`qwen:` 前缀路由 previewVoice);
- 手机端同步:RemoteBridge `/api/tts` 按 provider 路由——qwen 走新增的 `qwenSynth`(服务进程 `synth` 命令,整段单 wav 不播放),失败 503 手机静默降级为文字;piper 路径保留;
- app 启动时若 provider=qwen 且环境就绪,预热常驻进程,首次播报不等模型加载。

## IPC 变更(四处同步)

- `tts:set-provider` payload 扩 `'qwen'`;新增 `tts:set-qwen-voice`、`tts:prepare`(invoke)、事件 `tts:prepare-progress`;
- `tts:voices` 返回增加 `qwenVoices / qwenVoice / qwenReady`;preload 的 `ttsVoices` 陈旧类型顺手修正为 unknown(以 api.d.ts 为准)。

## 探针踩坑记录(CosyVoice 官方 repo @ Python 3.14)

- 需补 hydra-core / matplotlib / wget / pyarrow / torchcodec / `setuptools<81`(pkg_resources 已从新 setuptools 移除);
- transformers 必须钉 4.51.3(新版删 legacy KV cache,CosyVoice 传裸 tensor 会崩),diffusers 连带降 0.29.0;
- mlx-audio 路径零坑,`pip install mlx-audio` 即可(Python 3.14 + torch 2.15 均可用)。

## 第二轮(20261204 晚):体验四项 + Kiki 设置

- **文本清洗升级**(`toSpeechText`):代码块按语言念「贴了一段 xx 代码,见屏幕」;URL 念「链接 域名」;连续表格行压成「表格见屏幕」;1200 字截断改按句收尾 +「先说这些,完整内容见屏幕」;
- **服务端直推播放**:常驻进程新增 sounddevice OutputStream 播放路径——边合成边写声卡,write 按播放速度阻塞天然背压,消除 afplay 分块播放的块间间隙,打断延迟降到 ~0.3s;sounddevice 缺失时自动回退 afplay 分块路径;`tts:prepare` 依赖加 sounddevice;
- **手机端按句合成**:enqueueTts 按句切分入队,每句单独请求 `/api/tts`,首句 ~1s 出声(原整段等 2-3s+);
- **Kiki 页 TTS 设置**:偏好组新增「播报音色」下拉;新增 API `GET /api/tts-voices` / `POST /api/tts-voice`(校验音色 id 后写 settings.ttsQwenVoice,桌面/手机同源生效)。

## 第三轮(20261204 深夜):一套管线 + P0 延迟治理 + 传输并发

对照 OpenAI 高级语音/豆包实时通话的差距分析后,用户拍板:服务全局一份复用,做 P0 + 传输并发;情感 instruct 与 ASR 记 backlog。

- **服务端三线程重构**(`qwen_server.py`):reader(收指令)/ worker(生成,FIFO 交替处理 speak 与 synth,单模型全局复用)/ player(sounddevice 直推声卡,`playq` 12 块 ~4s 音频背压)。生成快于播放(RTF 0.63)→ player 播当前句时后续句子已在预生成,**句间零间隙**;abort 改为 epoch 递增,在途生成与待播块整体失效;
- **一套清洗分句**:主进程 `splitSpeechSentences` 与 `toSpeechText` 为唯一实现;新增 `POST /api/tts-prepare`(清洗+分句返回句列表),`/api/tts` 入口也过清洗(手机端此前裸 markdown 直送 TTS,会念 `**`/URL);
- **手机端双缓冲预取**:播第 N 句时预取第 N+1 句(objectURL 缓存),掩盖合成+网络耗时,消除「每个标点等 1-3 秒」;
- **iOS 播放解锁**(上一轮遗漏的根因修复):常驻 Audio 元素 + 首次 pointerdown 解锁——此前 SSE 异步 `new Audio().play()` 被 Safari 手势策略静默拦截,是「手机开了播报没声音」的根因;被拦时 toast 提示;
- 冒烟:三句 speak 播放中插入 synth 请求,合成在播放结束前交付,并发排队正确;桌面端听感句间无缝。

## 第四轮(20261205):Jarvis 克隆音色

- 需求:播报声音做成 Jarvis(Iron Man,Paul Bettany)。仅本机个人使用,不发布不商用(声音权合规边界已与用户确认);
- 参考音选型:电影原声 "Defense protocol activated, sir."(1.9s,A 候选)胜出;探针对比过 8s/17s 候选与 101soundboards(合成音,弃用);来源 wavsource/movie-sounds 有反爬,最终经 teslalocksound 的 supabase 直链拿到;
- 技术:Qwen3-TTS **Base**(克隆版,mlx-community 8bit,2.9GB)与 CustomVoice 并存于 userData;`userData/tts/voices/<name>/{ref.wav,ref.txt}` 即一个克隆音色,扫描自动进设置页/Kiki 音色列表(`clone:<name>`);常驻服务进程按音色种类热切换模型(preset ⇄ base,切换即重启进程,~5s);speak/synth 协议加 ref_audio/ref_text 透传;
- 冒烟:应用自有 venv + Base 模型 + Jarvis 参考音,中英混排两句播报通过。

## 第五轮(20261205):SpeechHub——句级调度 + 全端流式 + 扇出

问题:Zen 逐句 await 导致句间 0.5-1s 缝隙;悬浮窗/手机新消息不打断旧播报;桌面播放背压会卡死手机合成(通道互抢)。设计:`design/design-speech-hub.md`(用户拍板 P1+P2,不做合成缓存)。

- **服务端 v3 句级调度**(`qwen_server.py`):job 粒度降到单句,worker 在 speaker 句队列与 wav 句队列间轮转;speaker 播放背压不再阻塞 wav 通道(冒烟:播放中 synth 3s 内交付);turn 协议 speak/end/cancel(cancel 只作用于 speaker 通道,epoch 递增);
- **SpeechHub 原语**(main `tts/qwen.ts`):speechBegin/append/end/waitDone/cancel,speaker 操作经 opsChain 串行化保证顺序;`onSpeechFollow` 订阅扇出事件;
- **Zen 流式追加**:voice.ts 出句即 `speechAppend`(fire-and-forget),不再等播完,服务端流水线真正跑起来;非 qwen provider 走兼容层(攒句 end 时一次性 speak);
- **barge-in 对齐**:chat-panel doSend 已有 `host.ttsStop`(核实);voice.ts resetTurn→speechCancel;手机 enqueueTts 的 prepare 异步回队竞态用 ttsEpoch 守卫修掉;
- **P2 手机流式**:hub.backend.onChunk 挂句子监听(非主会话,跳过代码围栏),首句即达即播;turn-done 全文播报改为尾句兜底;
- **P2 扇出同播**:有手机客户端在线时,桌面 speaker 合成的句子同步写 fanout wav → SSE `speech-follow` 推手机 → `/api/tts-follow` 一次性取读;**合成一次两端同播,不浪费**;手机主会话由此覆盖(流式监听跳过主会话,避免双重播报);
- 冒烟四场景:连播(13.2s 三句无缝)/扇出 3 文件/播放中混插 synth 10.4s 交付/2s cancel 即刻静音——全过。

已知边缘:turn 极快结束时(毫秒级),speechBegin 异步 turnId 竞态可能丢首句,窗口极小,后续如需再修。

## 第六轮(20261205):统一切句器 + 全路径流式收口

问题:切句逻辑散在三处(voice.ts / app.ts / splitSpeechSentences)各写各的,漏句断句频发;悬浮窗 chat-panel 仍走 turn-done 整段,未并入统一管线;Zen 流式句子带 markdown 符号进服务端会念出 `**`/URL。

- **统一切句器 `src/shared/speech-text.ts`(SentenceStream)**:硬边界(。!?!?;…\n)出句、过短并入下句;首句放宽(firstMinLen=3)压 TTFT;软切兜底(超 maxLen 未见硬边界时从逗号切,防无限等待);小数点(3.5)保护;``` 围栏丢弃;flush 尾句。单测 9 例(短句并入/小数/围栏/逐字符流式/首句/英文/软切/尾句/混排)全过。voice.ts / chat-panel 工厂 / 主进程 splitSpeechSentences 全部改用此一份实现;
- **悬浮窗并入统一管线**:ChatHost 新增可选 `ttsStream{begin,sentence,end}`;chat-panel 工厂在 chunk 上直接喂切句器、出句即播,turn-done 仅 flush 尾句(无 ttsStream 主机回退原整段);桌面 host 经 speech IPC 开轮(turnId 异步缓冲),手机 host 映射 stopTts+enqueueTts——三条渲染路径(Zen voice.ts 除外,本就独立)全部收口到「切句器 → 服务端句级调度」同一管线;
- **句级清洗**:主进程 speechAppend 入口对每句过 toSpeechText(markdown/代码块/URL 不念),Zen 流式也覆盖;
- **双播报修复**:手机 remoteHost.getSettings 补 mainSessionId,工厂流式跳过主会话(扇出覆盖),重复监听块删除;
- 对齐业界流式语音管线做法(参考:LLM token 流→句边界即 TTS→首块即播,TTFT<300ms 目标;barge-in<200ms)。

## 第七轮(20261205):首句空窗修复(方案 A)

- 现象:首句 TTFT 快但第二句空窗 ≈1s。根因:firstMinLen=3 使首句常仅 ~0.5s 音频,撑不起第二句(完整句 ~1.6s)的合成时间(分析见 design/design-speech-hub.md §8.2);
- 修复:`firstMinLen` 3→8,首句约 1.5-2s 音频,第二句在其播放期间已合成完毕;TTFT 代价 ~1s→~1.5-2s;C 方案(播放端 jitter buffer)留作备选,如仍有零星毛刺再叠加。

## 第八轮(20261205):TTFT 修复——预热按音色选模型

- 现象:首句 TTFT 过慢(尤其选克隆音色时)。根因:qwenWarm 启动时无脑拉起预置模型,选克隆音色的用户首次播报触发「杀预置→起 Base」5-10s 热切换,慢的就是这次切换;
- 修复:qwenWarm(voice) 按配置音色选 kind(克隆→base / 预置→preset),启动预热、切 provider 预热同步透传;此后首句只剩「切句(~1s)+首块合成(~0.5s)」的固有开销。

## 第九轮(20261205):通道公平 + 分端开关 + 链接不念

- **通道公平**:服务端调度从「speaker 优先」改为严格轮转(上一条 speaker 则优先 wav)——此前桌面播放持续时手机合成被无限挨饿(实测修复:桌面 15.4s 播放中,手机合成 6.5s 交付);
- **手机播报开关**:新增 `ttsEnabledRemote` 设置(默认开),Agents→声音 的自动播报组加入第四项「手机播报」;/api/tts、/api/tts-prepare、扇出 follow 全部按此门控(关闭→503 手机静默降级文字);桌面侧 Zen/悬浮窗开关已有,两端独立管控达成;
- **链接不念**:toSpeechText 把 http(s):// 与 www. 开头的 URL 整段移除(原为念「链接 域名」),并收口移除后的双空格。

## 第十轮(20261205):手机点击暂停播报修复

- 现象:手机上播放中点击页面任意位置,播报被打断。
- 根因:iOS 解锁 hack(unlockTtsAudio)在每次 pointerdown 都尝试用常驻 Audio 元素播静默音——播放中该动作会顶掉正在播的 src;解锁失败时标记重置,每次点击都重试,每次都掐断播报。
- 修复:只在空闲(未播放且队列为空)时解锁;播放中绝不触碰常驻元素。打断语义保持:仅新消息/新回复触发 stopTts。

## 第十一轮(20261206):手机播报切 SSE tts-frame 流式(曾用 HTTP chunked,因 iOS Safari 不支持 fetch 流式响应体回退)

> 传输层修订:初版用 chunked HTTP(/api/tts-stream + fetch ReadableStream),实测 iOS Safari 无 fetch 流式响应体(res.body 为空,静默无声);改为复用既有会话 SSE 通道推 base64 wav 帧,零新传输、全浏览器兼容。以下正文保留初版记录。

- 动因:5G 外网逐句 prepare+fetch 乱序(多请求并发返回序不确定)且每句一个 HTTPS 握手;目标对齐 OpenAI/豆包「单连接按序推流」做法;
- **服务端** `GET /api/tts-stream?sid=`:挂在 ACP chunk 总线(wireEvents)上,主进程用统一切句器切句、按 provider 逐句合成,**4 字节大端长度 + wav 负载**的帧按序写入 chunked 流;乱序在单连接上不存在;barge-in=/api/prompt 时作废该会话在途合成(epoch);手机播报开关门控(503);
- **手机端**:WebAudio 播放器——fetch 流式读帧、decodeAudioData 串行解码(防并发乱序)、**350ms jitter buffer** 按时序排程(后续句按上一句结束时间无缝衔接);AudioContext 首次手势 resume 解锁;断流/打断只发生在 stopTts(新消息);
- **退役**:逐句 prepare/fetch 链路、预取双缓冲、扇出跟随消费(/api/tts-follow 端点与 fanout 合成能力保留但不再触发,设置 fanout=false);
- 手机从「逐句请求」变「纯播放终端」,切句/合成只在主进程发生一次——「一套服务」收口完成;
- **WS 方案记录**(未做,ASR 立项时再切):WS 优势=双向一条连接(ASR 上行可复用)、二进制帧;风险=需新增 ws 依赖、wss 自签证书与 iOS 兼容、重连断点语义自研、网关掐长连接。当前音频单向,HTTP 流式零依赖已够;ASR 上行连续音频时再升级,协议层换、架构不动。

## 第十二轮(20261206):手机播报回退至 V4(双缓冲逐句流式),流式方案冻结

- V5(HTTP chunked 流)死于 iOS Safari 无 fetch 流式响应体;V6(SSE tts-frame)服务端端到端验证通过(curl 探到帧下发)但手机端无声且诊断 toast 未出现(疑似旧缓存页面,未及证实);
- 用户拍板回退 **V4**:turn-done 后 enqueueTts → /api/tts-prepare 分句 → 逐句 /api/tts 合成 + 双缓冲预取 + HTMLAudio 播放;工厂 ttsStream(流式按句 enqueue)保留;服务端 ttsStreamFeed 总线停用(避免无人消费的合成浪费,代码保留);
- 已知代价(回退即接受):5G 下逐句 enqueue 的 prepare 并发可能乱序(V4 的固有问题);若复现,方案一(占位同步入队)可独立修,不动传输;
- 流式方向(HTTP/WS)冻结,重启时机:手机端有可靠诊断手段(日志面板/远程调试)后,或 ASR 立项一并切 WS。

## Backlog(已记录,未做)

- **自动情感 instruct**:Qwen3-TTS CustomVoice 支持 instruct 情绪/风格指令,可按回复内容自动标注(对标豆包/Seed TTS 3.0 的 80+ 情感标签);
- **ASR 语音输入**:`/api/asr` 现为 501 占位;mlx-audio 同栈自带 STT(whisper/parakeet 等),无需引入新运行时,可做「按住说话 → 本地转写 → 发送」闭环与 barge-in 打断;
- 合成缓存(常用应答零延迟);常驻 WS/流式音频传输(预取已掩盖大部分收益,优先级降低)。

## 遗留 / 下一步

- ~~块间 afplay 进程切换间隙~~ 已改服务端 sounddevice 直推(20261204);
- ~~手机端整段合成出声慢~~ 已改按句请求(20261204);
- ~~文本清洗「代码略」/硬截断~~ 已升级(20261204);
- 合成缓存(常用应答零延迟)未做;
- 9 音色默认 serena,可试听后再调;Base 版 3 秒克隆「Jarvis 人格声音」留作后续;
- 探针环境 `/tmp/cosyvoice-probe` 重启即清,正式模型在 `userData/tts/models/`。


---

# 移动端大迭代 + 应用实体化线(2026-11-28 ~ 12-06,与 TTS 线并行)

> 以下条目原记录于 v0.9.0 changelog 文件(P2-15/P2-16),归属本版本,挪入。

## P2-15 @ Mention 上下文体系(2026-11-28)

- **输入框 @ session**(设计 design/design-at-mention.md):@ 触发 picker(项目分组/模糊搜索/键盘导航),选定成 chip 悬于输入框上方(可删、带「已授权目录」徽标);被 @ 的 session 对当前对话开放两类访问——最近 5 条消息摘要随 prompt 注入(内存缓冲不足时 wire.jsonl 磁盘深档尾部补齐,6000 字符上限)+ 项目路径 fs 授权(resolveAllowedPath 多根化);
- **按需查更多**:session_digest 全量注册、按授权门控——普通 session 经 sk token(MCP URL 参数,sa_key 模式同款)识别调用方,只能查被 @ 授权过的 sid,未授权返回引导文案;SA 特权版行为不变;
- 授权模型:chip 选定即 grant、删除即 revoke,发送时幂等补登;随 session 生命周期回收;
- 架构三层(provider 注册表/通用管线/grant store),session 是首个 provider,@file/@project 后续低成本扩展;桌面 channel/SUPER/移动端 Chat/SA 共享工厂同批交付,移动端补 RemoteBridge /api/mentions/* 端点;Moon 主输入不接(v1 之外)。

## P2-16 移动端 Today tab + SA 任务融合(2026-11-28)

- **TabBar 4→5**:Chat/Moon/☀Today/SA/Kiki;Today 未读徽标(全部 radar 未读总数,琥珀胶囊);
- **Today(X 式信息流)**:顶部横滑源筛选 tab(全部+各 radar,选中下划线)+ 右上 ⟳ 刷新(POST /api/radar/refresh 全量/单源);卡片=源 icon 圆底+源名·时间+标题+✦AI摘要+稍后读/打开原文;未读优先+「上次读到这里」分割线(lastVisit 存 localStorage)+已读沉底降透明;右滑已读(跟手位移,dx>80 触发,竖滚不冲突);
- **radar 轻量更新**:updateRadarItem 单行改 read/favorite(替代整 radar 回写);refreshEnabledRadars 并发 allSettled;
- **SA 三段化**:[对话|任务|看板](对话提前,输入→协调→输出);任务段=task-flow 同源数据(项目分组/checkbox 切换 status/优先级色点/截止日/快速添加回车即存);长按出「交给 SA」→ 走 /api/prompt 给 SA session 发【老板指派】,todo 回显「已派出」chip;
- **SA 读 todo**:MCP 新增 todo_list(sa_key 门控,紧凑 JSON,description 写明「巡逻时看老板 todo 主动建议认领,不替老板勾选」);
- **双端同步**:SSE 全局通道推 tasks-changed/radar-changed,桌面 wbTaskSave 同步广播,移动端收到重拉;
- 端点:/api/radar/{list,refresh,item}、/api/tasks/{list,save,delete}(RemoteBridge,LAN 免鉴权);
- 渲染层 390px 布局级验收通过(mock 数据,真实联调待重启);typecheck+build 全绿。

### P2-16 返工(用户验收后,2026-11-28)

- **X 化复刻**:Today 信息流去卡片化——平铺行+发丝分割线(X 推文真实形态),操作行胶囊按钮改 18px 幽灵图标行(🔖/↗/✓,40px 触控区);未读=标题前蓝点,已读=行降透明;
- **NaN 时间修复**:publishedAt 解析容错(epoch/ISO/空值),非法值只显示源名;
- **99+ 徽标移除**;**懒加载**:数据一次拉全、DOM 分批 20 条+IntersectionObserver 哨兵追加(实测 20→40),标已读走本地态不重渲;
- 双截图验收通过(390px 真实数据,agent 自验 + 主 agent 独立复验)。

### P2-16 第三轮(详情抽屉代理化,2026-11-28)

- **抽屉动作重构**:✓/↗ 按钮删除,操作行只留两个 SVG 动作——收藏(X 书签 icon,已收藏实心琥珀)+ assign 给 session(纸飞机,新建 session 带「标题+摘要+链接」上下文文案发送并跳 Chat);标已读只走右滑;
- **应用内详情抽屉**:点行开 92dvh 底部抽屉(handle/标题栏/×/遮罩),关闭回位不重渲 feed;呼吸感排版(行 padding 16/摘要 1.65 行距 clamp3);顶部筛选加「收藏」tab 聚合跨源 favorite;
- **XFO 破墙**:实测 HN/arXiv/GitHub 均拒 iframe 内嵌 → RemoteBridge 新增 `GET /api/proxy?url=`(服务端抓取、剥 XFO/CSP、注入 <base> 保相对路径、PDF 透传、10s 超时/8MB 上限/重定向≤5);**安全收敛:仅代理 radar items 白名单内的 url**;抽屉超时 8→12s,文案指向 ↗ 兜底;
- 代理端点 6 项冒烟全过(403/400/剥头/base/重定向/PDF);真实渲染联调待 app 重启。

### P2-16 第四轮(代理修通 + assign 复用,2026-11-28)

- **502 根因实锤**:Mac 系统代理 127.0.0.1:7897,Electron 主进程裸 Node fetch 直连超时(直连 10s 全灭,走代理 0.4s);handleProxy 与 radar.ts fetchText 全部换 Electron net.fetch(Chromium 网络栈,自动尊重系统代理);Chromium redirect:'manual' 返回 opaque-redirect 读不到 Location → 改默认 follow,用 r.url 作 <base>;
- **重启未生效的教训**:pkill 漏杀主进程 + 单实例锁静默退出新实例 → 旧代码一直服役;重启验证必须 lsof + 端点实测,不能信进程在;
- **assign 复用 session**:不再每条新建(污染 kimi-desktop 项目)——新增 POST /api/inbox-session,专属 today-inbox 项目目录(wbRoot()/today-inbox),settings.inboxSessionId 复用,session 丢失自动重建;busy 时提示「上一条还在解读」;
- **抽屉刷新按钮**:标题栏 ⟳ 手动重载(重置 loading 与超时计时);「在浏览器打开」兜底修正为原始链接(此前误指代理地址);
- **端到端验收**:inbox-session 创建/复用、proxy arXiv 200(41KB)/HN 200、抽屉真实渲染 HN 全文截图、刷新按钮就位,全过。

### P2-16 第五轮(SA 任务段 Things 化重做,2026-11-28)

- **结构重做**(调研 Things 3/Todoist/滴答清单/MS To Do 范式):今天(默认)/全部视图、快速添加常驻顶部、平铺行大圆 checkbox、人话 due chips(今天/明天/周X,过期红)、P1/P2 旗标、已完成沉底折叠;
- **自然语言速记**:回车 → POST /api/tasks/parse(复用雷达结构化的 askOnce utility session,不新建)→ 标题回填 + 📅/⚑/📁 可点 chips → 确认落库;实测「明天下午3点交报告 p1」正确解析出明天+p1;
- **手势**:右滑完成(跟手+划线动画)、左滑露出「交给 SA/删除」、完成与删除共用 4s undo 撤销条(真删延迟到窗口结束);
- **详情编辑抽屉**:点行开(标题/日期五 chips+date/优先级五态/项目单选/备注防抖自动存);**长按 400ms 拖拽排序**(浮起跟手、边缘自动滚动、localStorage kimi-sa-tf-order 持久化);**项目筛选下拉**(视图右侧,两视图生效,localStorage 记忆);
- **交给 SA 闭环**:POST /api/tasks/assign 服务端组装(【老板指派·todo】带 todo_id);SA 交付后调 MCP `todo_done`(sa_key 门控)回勾 → SSE tasks-changed → 手机端自动归已完成;agents.md 幂等迁移补指引;busy 时提示稍后再派;
- 双截图验收通过(390px 真实数据,agent 自验 + 主 agent 复验详情/筛选/拖拽)。

### P2-16 第六轮(FAB 抽屉化速记,2026-11-28)

- **「解析后没回填」根因双修**:① 新任务(明天/无日期)不满足「今天」视图过滤 → save 成功但不可见,修复=保存后若被视图/筛选隐藏则自动切「全部」并提示;② parse 返回 p1 小写枚举与 Task priority(urgent/high/medium/low)不匹配,P 旗永不显示,加映射修正;
- **快速添加 FAB 化**:顶部常驻输入移除,右下 56px 悬浮 ➕(仅任务段显示)→ 底部抽屉:输入框(自动 focus)+ 语音钮(复用统一 VoiceTarget 链路,interim 实时进输入框)+ 三 CTA——创建(原文直存)/AI(✦ 拆解 → 标题回填 + 可 × chips → 再点创建落库)/取消;键盘弹起抽屉贴键盘上方;
- 顺手修 sa-view 栈上下文导致底部 sheet 被 dock 遮住的布局 bug(sheet 锚到 dock-clear 之上);
- 双截图验收(390px 真实端点:parse 4.3s 出 chips、创建落库正确显示明天+P1 旗)。

### P2-16 第七轮(Today 抽屉样式误删修复,2026-11-28)

- 现象:点 news 行无抽屉。实测 drawer hidden 已切换(JS 正常)但 computed position 异常 → **上一轮 FAB 改造重写 style.css 时误删了 #today-drawer/.today-sheet 整组样式**(含 todaySheetIn keyframes,未提交工作区改动,git 无历史可回);
- 修复:补回抽屉全套样式(fixed 遮罩 + 92dvh sheet + handle + td-icon-btn + iframe),HN 真实渲染复验通过;
- 教训:大区块重写样式表后必须对「不相关区域」做存在性 grep 核对。

### P2-16 第八轮(视图四档 + 新建默认今天,2026-11-28)

- 视图 tab 扩为 今天/明天/本周/全部(横滑兜底);本周=逾期置顶红标 → 今天→周日 dueDate 升序;空态各自化;localStorage 兼容旧值;
- 新建 todo 无日期时默认 dueDate=今天(直接创建与 AI 确认同路径),必然落在「今天」视图;用户 × 掉日期 chip 视为明确不要。

### P2-16 第九轮(会话抽屉三档化,2026-11-28)

- 抽屉重做(参考 Kimi 移动端):头部「选择会话 + 右上 ＋ 新建」、置顶搜索框(title/lastPrompt 实时过滤)、Pin/Project/Recent 三档 tab(localStorage 记忆);Pin=跨项目置顶,Project=原项目树(行右侧 ＋ 在该项目新建、底部灰字「新项目请在桌面端创建」),Recent=跨项目最近 20 条;
- 新建 session 零确认链路:右上 ＋ 用当前会话项目,项目行 ＋ 指定项目,/api/new-session → 关抽屉跳 Chat;创建中转圈防抖;
- 遗留:桥缺 delete-session 端点,验收产生的两个空测试会话(session_7a03/session_26a2)待桌面端删除。

### P2-16 第十轮(会话抽屉 Kimi 化视觉重做,2026-11-28)

- 用户验收批「塑料」,对照 Kimi 移动端抽屉重做视觉:杀掉 cyan 药丸 tab → iOS 分段控件(轨道 0.06/thumb 浅底微阴影);搜索 pill 化(圆角 18+放大镜);行=前导 20px glyph(气泡/文件夹)+ 15/500 单行标题 + 条件副行 + 右侧时间/状态点;项目头=12px muted + chevron;0.5px 发丝线自文字缘起;右上 ➕ 改 32px 描边圆;删除底部「关闭」按钮;逻辑零改动;
- 发现数据问题(另案):assign/注入类 prompt 的会话标题被写成 `<system-reminder> [项目上下文…`,标题提取需剥 system-reminder。

### P2-16 第十一轮(会话右滑归档,2026-11-29)

- 抽屉会话行右滑露出「归档」按钮(与任务段同套 swipe:横向意图判定/跟手/120px 停靠/回弹),归档=隐藏不删;行高度收起动画 + undo 条「已归档 · 撤销」(4s,唯一手机端后悔药,恢复通道长期在桌面端右键);项目分组头不可滑;
- 新端点 POST /api/sessions/archive(复用桌面 setChannelArchived,归档组本就不下发手机);修复归档重渲的陈旧树竞态(行回魂);
- 验收:归档→树中消失→撤销恢复,sid 级断言全过。

### P2-16 第十二轮(已归档入口+恢复,2026-11-29)

- 抽屉底部「🗄 已归档 · N」入口(抽屉打开时拉 /api/archived 计数)→ 归档视图(内容区切换,顶栏「‹ 已归档」返回,搜索/tab/➕ 隐藏,修 hidden 被 display:flex 压住的 bug);行右滑「恢复」(归档同款手势,宽滑直接触发),恢复后即时回树、N 递减、归零自动退回;
- 新端点 GET /api/archived(扫描里归档组下发,flat list 带项目名);点行=只读查看不自动恢复;
- 验收:入口/视图/恢复全链路 sid 级断言过(恢复后树 298→299)。

### P2-16 第十三轮(归档 tab 化 + 组头去背景,2026-11-29)

- 归档从「底部入口+二级视图」改为第四档 tab(Pin/Project/Recent/归档 N),顶栏四档统一,搜索在归档档生效;删除 drawerMode 二级视图逻辑;
- Project 档项目分组头去卡片背景(根因:全局 button 规则发的玻璃底),改 Kimi 式纯文字节标题(chevron+文件夹+13/600 名称+计数+纯文字 ➕),发丝线+留白表达分组;
- 恢复/归档闭环复测过(恢复一条→N 递减→再归档回现场)。

### P2-16 第十四轮(抽屉一致性收尾,2026-11-29)

- 归档 tab 改名 Archive、去掉计数(与其他 tab 命名一致);
- 抽屉固定高度 72vh,不再随列表长短变化。

### P2-16 第十五轮(radar 频率统一 + 常驻 session 化,2026-11-29)

- radar 全部调频 180min、删除机器之心源;新增 /api/radar/save、/api/radar/delete 端点;net.fetch 修复后全量刷新一轮成功(量子位 250→260/开源 214→224);
- **radar 结构化常驻 session(方案 A)**:utilitySession 支持 scope key,radar 按 `radar:<id>` 各配一个常驻 session(标题 `📡 <radar名>`,可点开看雷达工作);轮换阈值 6→20;utility session 标题不再被 prompt 文本覆盖(抽屉 `<system-reminder>` 污染同源根因);
- **trash 立即不可见**:scanner 排除 trash 名单;启动时一次性清理历史尸体 88 个(标题前缀「你是情报结构化助手」)。

### P2-16 第十六轮(fs 沙箱重启恢复 + 小球「全部已读」修复,2026-12-03)

- **fs 沙箱重启失明修复**:sessionCwds 内存 Map 重启即丢,老 session 连自己项目目录都读不了(SA worker 集体失明根因)——resolveAllowedPath 未命中时从 session index 持久化 cwd 恢复,连接建立后 listSessions 批量回填;重启后「path outside workspace」报错归零;
- **小球「全部已读」复活红点修复**:clear 只清 pendingReview 不推 lastSeen,下一轮 detectReview 按 updatedAt>lastSeen 全部复活;现同步把全部已知 session 的 lastSeen 推到现在;
- 新增 /api/modes/save、/api/modes/delete 端点(Kiki 模式配置铺路,与悬浮窗同源)。

### P2-16 第十七轮(信息流题图 + AI Usecase 瀑布流,2026-12-03)

- **radar 卡片题图**:GET /api/og(radar 白名单门控 og:image 解析,net.fetch,内存缓存含负结果);GitHub 捷径(opengraph.githubassets.com 免一跳);前端 IO 懒加载(并发 3)+ sessionStorage 缓存;arXiv 全站通用 logo 黑名单过滤;无图不渲染不占位;
- **AI Usecase 瀑布流**:ai-case-platform server.js 新增 GET /api/cases(offset/limit,混排=heat×exp(-age/14d),mtime 缓存,CORS);Today 源筛选条加「✦ AI Usecase」档,双列不等高瀑布流(column-count:2),封面直链+referrerpolicy=no-referrer(xhs 防盗链实测 38 图 0 裂),无封面卡纯文字;哨兵 IO 每批 50;点卡进详情抽屉(直连,不经 radar 白名单代理);服务不可达空态;
- 修复 /api/modes/save|delete 被插进 prompt-modes if 块内 return 之后(结构 bug,404 根因),冒烟建-查-删通过。

### P2-16 第十八轮(Today 设置抽屉,2026-12-03)

- UC_API 硬编码 IP 改 host 相对(手机/桌面预览通吃,修「案例服务未启动」误报),空态加「重试」;
- Today 右上 ⟳ 改 ⚙ 设置钮 → 底部抽屉:「刷新数据」(按当前 tab 分流刷新)+「栏目排序」(长按拖拽调 tab 顺序,localStorage 持久化,可恢复默认)。

### P2-16 第十九轮(UC 混合内容根治 + 设置抽屉定位,2026-12-04)

- **「案例服务未启动」真因**:手机走 https(8923)直连 http:7788 被混合内容拦截;新增桥同源代理 GET /api/usecase(主进程转发 7788),前端 UC_API 改同源相对路径,http/https 通吃;
- **设置抽屉飞顶修复**:#today-settings 漏了 flex 末端对齐(#today-drawer 同款锚定),sheet 从 static 堆顶改为贴底;
- 复验:UC 经 /api/usecase 拉取渲染、sheet 贴底(bottom=视口底)。

### P2-16 第二十轮(UC 筛选行 + 外链跳转,2026-12-04)

- AI Usecase 档 tab 栏下新增筛选行(仅该档显示):🔍 搜索(400ms 防抖)+ 来源/场景/产品三胶囊下拉(facets top20,底部弹出选择);过滤条件经 /api/usecase 透传到案例服务端(分页前过滤);
- UC 卡片点击从应用内抽屉改 window.open 外部跳转(xhs/X universal link 引导跳 app);radar 档抽屉不变;
- 桥新增 /api/usecase-facets 转发;案例服务端 /api/cases 支持 source/scene/product/q 过滤 + /api/cases/facets(他们 CHANGELOG 已记)。

### P2-16 第二十一轮(抽屉层级 + 菜单项全局去灰底,2026-12-04)

- UC 筛选下拉被 TabBar 遮:today-view 栈上下文根因,面板锚到 dock-clear 之上;
- **菜单项灰底系统性修复**:根因=全局 `button:not([class*="kp-"])` 玻璃规则;引入统一语义类 .menu-list 全局覆写——选项行默认透明、:active 浅底、选中 rgba(.08) 浅底;应用到 UC 下拉/SA 项目筛选/··· 菜单;操作按钮(创建/删除)保留底色;computed 断言选中 .08/未选中透明。

### P2-16 第二十二轮(UC 排序胶囊,2026-12-04)

- 筛选行加第四胶囊「混排 ▾」(混排 mix / 创建时间 time,用户拍板不要热度档);选择持久化 kimi-uc-sort,分页哨兵携带;切序后真实重排验证过。

### P2-16 第二十三轮(UC 跳 app + 链接路由文档化,2026-12-04)

- UC xhs 卡片:照原应用姿势改 xhsdiscover://item/<noteId> scheme 拉起 + 1600ms web 兜底(noteId 三形态提取,<a> click 代替 setTimeout window.open 防 Safari 拦);X 卡片 universal link 直接导航;
- **链接路由文档化**:docs/link-routing.md(路由总表/代理白名单/混合内容铁律/xhs 防盗链/抽屉锚定教训/新增源决策树),AGENTS.md 登记索引。

### P2-16 第二十四轮(UC 收藏,2026-12-04)

- UC 卡片加收藏心(描边默认/实心 accent,44px 触控区 stopPropagation,乐观翻转+失败回滚);收藏状态存本地 db 新表 uc_favs(id+item 快照+at),GET /api/usecase-favs、POST /api/usecase-fav 两端点;
- 「收藏」tab 分两区:「信号收藏」(radar 现状)+「案例收藏」(UC favs 按收藏时间倒序,64px 方图单行卡,点击走跳 app 链路);取消收藏带 4s undo 撤销条(撤销=重存快照);
- 验收:两态截图/POST 快照全字段/undo/强刷持久,全过。

### P2-16 第二十五轮(UC 心形二合一,2026-12-05)

- 卡片底行「likes ❤ + 独立收藏心」合并为单一心形单元:icon=收藏开关(描边/实心 accent),旁边数字=likes 纯展示;收藏 tab 案例行同款;每卡 DOM 断言仅一颗心。

### P2-16 第二十六轮(双端会话改名,2026-12-05)

- **改名后端**:桌面 ch:rename-session + 移动端 /api/sessions/rename,upsert 写 titleCustom=true;upsertSession 保护自定义名不被 prompt 自动标题覆盖;scanner 标题优先级 custom > state.title > index > lastPrompt;
- **桌面 channel**:⋯ 菜单加「✎ 修改名称」(预填/空禁/Enter/Esc);**置顶区悬浮 ⋯ 菜单补齐**(与非置顶区同一套菜单+全部动作);
- **移动端抽屉**:右滑停靠加「改名」按钮(196px 双按钮),底部改名 modal(预填/贴键盘),保存即更新;
- 端到端实测:改名→树上即时生效→恢复原样。

### P2-16 第二十七轮(应用实体化,2026-12-06)

- 重绘 1024×1024 蓝球图标(照搬 ball/style.css 五段渐变+gloss+双眼,numpy/PIL 逐像素生成)→ assets/icon.png + icon.icns;
- 根因:应用是 accessory 模式(app.dock.hide)所以 Dock 无实体——改为常规 app,dock.setIcon + setName「Kiki Personal Agent」;
- 新增 electron-builder(devDependency,用户批准)+ build 配置(appId com.kiki.personal-agent、icon.icns、ad-hoc 签名、npmRebuild=false 用 prebuilds 跳原生重建)+ npm run dist;产出 release/mac-arm64/Kiki Personal Agent.app(321MB)。

### P2-16 第二十七轮补(userData 钉死,2026-12-06)

- 打包版「数据全空」根因:userData 默认跟随 productName,改名后指向全新空目录;main 顶部显式 `app.setPath('userData', …/'Kimi Desktop Personal Agent')` 钉回历史目录,dev/打包/未来改名共用一份数据;重新打包验证 asar 含钉死路径。

### P2-16 第二十七轮补2(打包版三修复,2026-12-06)

- **session 打开空白根因**:Finder 启动 PATH 极简,spawn 不到 ~/.kimi-code/bin/kimi → ACP 死、history 拉不到(侧栏是 scanner 直读文件所以正常);spawn 时显式补 PATH(kimi bin/.local/bin/homebrew);
- **托盘图标缺失**:build.files 补 resources/tray/**(20260707 目录含 .venv 系统符号链接不可打包,精确到 tray);
- 重打包验证通过。

### P2-16 第二十七轮补3(second-instance 兜底,2026-12-06)

- Dock 图标 asar 修复(readFileSync+createFromBuffer);补 app.on('second-instance'):重复点开激活已有窗口而非静默退出(锁被 dev 实例/僵尸进程占用时用户无反馈的根因);下次 dist 生效。
