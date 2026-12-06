# 链接打开路由表(移动端 Today / 会话内链接,2026-12-04)

不同来源的链接打开方式**不一样是有意为之**——按「源站是否允许 iframe 内嵌 / 是否有对应 app 可跳」路由。新增源时先查这张表,再决定走哪条通道。

## 路由总表

| 源 | 打开方式 | 实现 | 原因 |
|---|---|---|---|
| Radar · HN | 应用内抽屉 + **代理** | `/api/proxy?url=` | news.ycombinator.com 发 XFO,直连 iframe 被拒 |
| Radar · arXiv(两个论文源) | 应用内抽屉 + **代理** | 同上 | arxiv.org 发 XFO |
| Radar · GitHub(开源雷达) | 应用内抽屉 + **代理** | 同上 | github.com 发 XFO |
| Radar · 量子位 | 应用内抽屉 + **代理** | 同上 | 统一走代理,不逐个判 XFO |
| AI Usecase · xhs | **跳 app**(xhsdiscover:// scheme)+ web 兜底 | `xhsdiscover://item/<noteId>`,1600ms 未隐藏则 `<a target=_blank>` 兜底 | 案例价值在原文互动,xhs web 体验差;scheme 从 url 提取 noteId(search_result/explore/discovery 三形态) |
| AI Usecase · X | **跳 app**(universal link)| `<a>` 导航到 x.com/status/… | 装 X 跳 app,没装进 web |
| 抽屉内 ↗ 兜底 | 系统浏览器原始链接 | `window.open(原始 url)` | iframe 拒嵌/超时时的逃生门;**必须用原始 url,不是代理地址** |

## 通道实现要点

- **代理通道** `/api/proxy?url=`:仅放行 radar items 白名单内的 url(不开放任意代理);主进程 net.fetch(走系统代理)抓原文,剥 XFO/CSP 响应头、移除 CSP meta、注入 `<base>` 保相对路径;PDF/图片透传;10s 超时;
- **抽屉**:`#today-drawer` 92dvh 底部抽屉,flex 末端对齐锚定(漏了会飞顶,有过教训);标题栏 ⟳ 刷新 / ↗ 兜底 / ×;
- **跳 app 通道**(UC):`extractXhsNoteId` 提取失败 → 直接 web 兜底;`<a>` 元素 click 代替 window.open(Safari 拦 setTimeout 内非手势 window.open);
- **混合内容铁律**:https(8923)页面不能直连 http 外链 API——一切数据请求走桥同源端点(/api/usecase 等),图片外链必须 https;
- **xhs 图片防盗链**:`<img referrerpolicy="no-referrer">`,否则 xhscdn 403。

## 决策速查(新增源时)

```
有对应 app 且原文互动是核心价值(xhs/X/YouTube)? → 跳 app(scheme/universal link + web 兜底)
否则 → 应用内抽屉;源站发 XFO/CSP? → 走 /api/proxy;不发? → 也走代理(统一,不逐个判)
```
