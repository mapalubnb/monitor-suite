# Monitor Suite 📡

## 实时性与恢复

保留各模块正常周期、监控名单和通知开关。独立地址遇到日志裁剪时可走整块回执，合约四类检查分别调度，CAS20 首铸核验按币重试。Four.meme 服务器错误按接口路径退避，429 遵守主机冷却。可选 FOURMEME_ADDRESS_RPC_URLS 追加支持钱包主题的 HTTPS 节点，节点需支持 BSC 主网、批量日志及回执。区块池需支持 eth_getBlockReceipts 才能使用整块恢复。供应商共用同一额度时用 RPC_PROVIDER_LIMITS 的 group 显式归组。新增专用节点需要先核对能力与配额。

fm-status、fl-status 展示本地等待与暂拒、进程 CPU、调度及耗时分位数，cas-status 显示进度及重试数。Four.meme 复用未变的静态索引，后台补查主动让行单独计数。各服务目录 runtime-health-0~7.jsonl 每分钟最多一条，按北京时间轮换，保留约一周。耗时为进程内最近最多 240 个样本，单位毫秒。任务耗时、链上发现延迟及飞书接口确认分开统计，不能用耗时推断卡片已读。详情见[独立地址策略](fourmeme-monitor/ADDRESS_MONITORING.md)及[生产验收](docs/PROJECT_STATE.md)。

Four.meme 和 Flap 的页面、接口、代码仓库与链上变化监控，以及 BSC 主网 CAS20 发行监控。由三个独立监控进程和一个飞书机器人组成。

当前源码为 Suite 1.16.21、Four.meme 1.5.78、Flap 1.11.5、CAS20 1.1.0。部署情况见[项目状态](docs/PROJECT_STATE.md)，往期说明见[历史变更](CHANGELOG.md)。

- [安装与配置](#安装与配置) · [日常使用](#日常使用) · [更新部署](#更新部署)
- [协作规则](AGENTS.md) · [Four.meme 交接](fourmeme-monitor/HANDOFF.md) · [Flap 交接](flap-monitor/HANDOFF.md) · [链上核验约定](docs/CHAIN_REVIEW.md)

## 监控功能

### Four.meme

1.5.78 纯脚本、样式变化按资源类型和两端的内容哈希集合归并。首轮就发更新卡，后续页面扩散及新旧版本切换只归档差异。窗口沿用 FOURMEME_FRONTEND_DEDUPE_MINUTES（默认从最近一次切换算 30 分钟）。新版本组合立即报告。业务信号、配置、可读文案、独立合约地址、路由、API 与渲染结果仍走原有通道。

窗口内涉及页面全部稳定返回新版本后，又全部持续返回旧版本，才发回滚卡。两阶段各需至少三轮且跨度不小于 30 秒。缺页、下载未完成或采样中断不能证明回滚。合并项的完整差异仍保存在 diffs，沿用七天清理规则。运行指标 frontend.resourceEvents 记录跟踪组数、资源卡入队统计、合并的页面变化与回滚数量。

1.5.77 取消英文和繁中 Advanced 的静态抓取、轻量探测、渲染与独立节点，忽略历史批准、待处理任务及自动发现。其他页面的导航、共享资源、翻译、配置及路由引用照常比较。

渲染继续按组件检查。正常页面至少等待 1.5 秒，缺失时从首个有效样本起最多等待约 9 秒，创建页开放模式另有 8.5 秒交互窗口。每页从发起请求起共享 23 秒软预算，30 秒硬超时隔离工作器。同批语言逐页隔离。空闲时采集 Node 堆和老生代用量，压力过高在下一页前重建，见 `timing.worker` 和 `workerRecycles`。

到期重试优先于普通巡检，保留真实变更、确认及逾期巡检留位。未核验组件优先补采一次。渲染失败按页面计数，单次自愈静默。同页连续两次整页失败、持续未核验 120 秒，或 60 秒内至少三页整页失败且仍未恢复时告警。核心和补充目标分组。受影响页面完整核验后，连续 30 秒无异常再发恢复，时限在原有轻量轮询和渲染完成时检查。

运行指标 `frontend.rendered.pages[url].components` 区分 PRESENT（已出现）、ABSENT（核验后缺失）、UNKNOWN（未就绪）。未就绪区域沿用基线，不累计移除次数。部分列表尚有标题未加载时仍采集已稳定的具名项目。明确空列表和完整页面上的真实删除仍需经过原有多次确认。firstSeen、waitMs、elapsedMs 记录本轮观察到的耗时，unresolvedRounds 记录连续未核验轮数。持续不完整或站点结构失效仍需复查。

1.5.75 首页 Search、搜尋、搜索控件的增删只更新基线，不进入页面可见功能变更卡。其他页面、同卡其他功能及搜索相关新入口仍按原规则推送。

保留 1440 × 1000 CSS 视口和原设备像素比，降低无头浏览器的绘制分辨率。

1.5.73 在原巡检到期时优先复查待确认控件，工具控件仍需三次一致且跨度至少 120 秒。排行榜和模板目录仅复用同构建、同页面、同 DOM 已核验的无关翻译版本，保留完整静态差异、未知字段和定期渲染。单机串行，成功采样的稳定等待计入启动间隔，失败保留冷却。运行指标 `frontend.rendered` 的 renderTotals 统计合并、核验和失败数，各页 timing 记录导航、结构、交互与最近空闲内存采样。持续高压时在两批任务之间重建上下文或浏览器。

1.5.72 复用静态页面解析结果，请求元数据和页面基线分片原子保存。按模板和代币相关证据优先核验变更，连续三批变更后给逾期巡检或到期重试留位。前端部署和定期复查仍覆盖全部目标。实时创建者和地址监控合并正在读取的同高度完整区块，历史补扫、分叉核验及通知状态仍独立。运行指标的 `reuse` 记录本次启动后的复用次数。

| 模块 | 监控内容 |
| --- | --- |
| 底池配置 | 支持资产的新增、移除及配置变化 |
| 前端页面 | 英文和繁中各 12 个固定静态入口，识别页面文案、翻译、脚本可读文案和配置、样式表内容、路由与 API 引用。匿名渲染各 10 个固定页面，跟踪公开目录的数字 ID 模板，每种语言从排行榜取一个代币详情核验功能。活动识别英文代号及阶段变化。新路由沿用确认流程。功能逐项核验，搜索、筛选、排序、刷新及布局控件需 3 次成功采样且持续满 120 秒。匿名采集不覆盖登录后内容及逐币行情，完整渲染耗时受队列影响 |
| 公开 API | 响应结构、字段类型及关键业务值变化；列表字段类型连续三轮确认，过滤混合样本和数组标记噪声 |
| OpenFour | 业务模板上线与状态变化，Registry 模块实现和 preset 注册变化 |
| 合约与链上参数 | 代理实现地址、合约代码、关键参数及 Agent NFT 注册列表变化 |
| 创建者动作 | 已识别创建者及手动配置地址发起的交易、合约部署和管理操作 |
| GitHub | 默认分支提交与文件 diff。自动发现 Four.meme、flap-sh、bnb-chain 新公开仓库，实时覆盖以 fm-status 为准 |
| 独立地址 | BSC 关联地址动作、权限和资产流，零额外确认块，保留重组更正与被动收款降噪。[Keeper 常规返佣](fourmeme-monitor/ADDRESS_MONITORING.md)经核实后仅记录，异常及独立大额转账仍通知 |
| Safe | BSC 核心 Safe 的提案、签名、执行与身份变化 |

### Flap.sh

| 模块 | 监控内容 |
| --- | --- |
| 页面与金库目录 | BNB 机制模板、税收和无税创建页的入口、表单及静态文案分级首报，另报工厂目录和前端资源提前信号。通过站点地图及公开链接扩展中英文页面，匿名浏览器核对公开个人主页、导航、搜索与盈亏分享弹窗、税费详情样本。覆盖边界见 [Flap 说明](flap-monitor/MONITORING.md) |
| Factory 底池 | 计价代币新增、配置和兑换路径变化，以及支持创建、暂停、恢复、停用状态 |
| Vault Factory | Vault Portal 中的工厂注册与配置变化；Safe、链上及页面金库卡片附带对应 Flap 金库链接 |
| 机制模板与小程序 | 机制模板详情变化；小程序目录增删仅显示名称，目录不可用时沿用上次完整名单并继续校验资源与配置 |
| Safe 提案 | 计价代币、兑换路径、创建开关、Vault Factory、资金、授权和流动性相关操作，跟踪签名及执行状态 |
| 提前信号 | 采购订单、关联地址资金流、包装资产、建池、LP 仓位及流动性变化。已确认的仿冒代币转账和符合投毒特征的批量转账仅留审计 |
| 合约完整性 | 核心代理升级、权限、关键配置、资产黑名单与信任状态变化 |

提前信号用于发现准备动作。**采购、包装或加池不代表底池已经开放，Safe 提案也不保证执行。** 监控只读，不签名或发送链上交易；未公开的 Safe 提案无法提前获取。详细范围见 [Flap 监控说明](flap-monitor/MONITORING.md)。

### CAS20

独立进程 `cas20-monitor` 订阅 BSC 主网官方工厂和激活管理合约。管理员变更、资产代币发行、稳定币发行、策略注册表的开关变化及新币创建均触发飞书提醒。创建卡片显示交易发起人、初始管理员授权、精度及创建交易结束时的供应量。交易发起人可能是中间人，创建成功不代表已开放交易或获得币安背书。

管理员为 Safe 时跟踪公开提案、签名门槛、执行及权限变更。提案与待打包交易只作预警，开关以注册表事件为准。公开队列与待打包提示依赖同机 Flap 的现有数据流，链上监控可独立运行。用 `cas-status` 检查管理员、门槛、权限游标和最近队列时间。

创建交易中的首次正数铸造随创建卡片展示。尚未铸造的代币单独补查，首次正数铸造后停止追踪。普通转账不提醒。详细范围、配置和单独启用步骤见 [CAS20 监控说明](cas20-monitor/HANDOFF.md)。

## 通知与运行方式

- **飞书卡片**：展示变化内容和相关链接，长内容自动分片，完整差异可下载。
- **启动通知**：三个监控进程各自发送一张卡片，后台更新首轮检查结果。CAS20 展示订阅、管理员、两类发行开关、策略注册表和历史补查状态，日志记录发送与更新结果。
- Flap Safe 可对新提案独立异步分析。机器人按需回答问题，普通变更不生成 AI 摘要。
- **实时与轮询结合**：链上模块使用 WSS 触发及 HTTP 兜底；页面、API、GitHub 和 Safe 服务按各自频率查询。
- **Four.meme 与 Flap 故障恢复**：实时扫描与历史补扫分别保存进度，实时扫描落后超过 2000 块时，保存未扫描区间并恢复最近 20 块扫描，旧积压进入补扫队列；失败退避并重试待发送通知。金库注册同样将实时与历史扫描分离；历史节点不可用时按区块范围保留缺口并退避，不阻塞实时扫描。状态命令分别显示实时延迟、连接状态和历史补扫异常。Factory 启动回扫限制在近期 5000 块内，较早区间由持续补扫处理。
- 飞书白名单用户可查看状态和历史、管理路由、下载差异，或执行下方列出的项目命令。
- 纯公共池的同资产、同池、同方向重复活动最多按 5 分钟聚合。首条、建池、换向、新池、失败恢复仍按原投递规则处理。关联钱包提醒优先。聚合不会改变链上扫描周期。

默认情况下，Four.meme 高频配置模块每 2 秒检查，前端每 7 秒、API 每 10 秒；Flap 页面与 Factory 实时轮询为 1 秒。具体间隔、RPC、监听地址和功能开关见 [.env.example](.env.example)，实际延迟受确认块、网络和服务限流影响。CAS20 使用事件订阅，HTTP 兜底按扫描开始时间每 3 秒调度，慢请求不重叠，查询失败时退避。

## 安装与配置

适用环境：Ubuntu 24.04、Node.js 20+。安装脚本负责安装 Node.js、PM2 和依赖，并启动 `fourmeme-monitor`、`flap-monitor`、`cas20-monitor`、`feishu-bot` 四个进程。

```bash
cd /root
git clone git@github.com:mapalubnb/monitor-suite.git
cd monitor-suite
cp .env.example .env
nano .env
sudo bash install.sh
```

安装前在 `.env` 中填写飞书应用凭证和目标群：

```env
FEISHU_APP_ID=cli_xxxxxxxxxxxx
FEISHU_APP_SECRET=your_app_secret_here
FEISHU_CHAT_ID=oc_xxxxxxxxxxxx
```

其他配置按需填写：

| 配置 | 用途 |
| --- | --- |
| `FEISHU_ALLOWED_SENDERS` | 可操作机器人的用户 open_id，逗号分隔；留空拒绝交互操作，自动告警不受影响 |
| `FEISHU_MENTION_OPEN_ID` | Flap 重点告警需要 @ 的用户，留空不提醒指定用户 |
| `FLAP_SAFE_API_KEYS` / `FLAP_SAFE_API_KEY` | Safe 多账户轮换 / 单 Key 兼容配置；多 Key 用英文逗号分隔，多 Key 配置优先 |
| `GITHUB_TOKEN` | GitHub 高频 GraphQL 监控必填；部署前核验权限与实际额度 |
| `DOUBAO_API_KEY` / `DEEPSEEK_API_KEY` / `QWEN_API_KEY` / `OPENAI_API_KEY` | 机器人问答按所选模型配置，在服务器用 `mon-ai` 管理 |
| `FLAP_SAFE_AI_ENABLED` / `FLAP_SAFE_AI_DEEPSEEK_API_KEY` | Flap Safe 提案分析使用独立开关和凭证 |
| `CAS20_RPC_URLS` / `CAS20_WS_URLS` | CAS20 独立 HTTPS 和 WSS 节点列表。默认公共节点，仍受跨进程 RPC 预算约束 |
| `CAS20_CHAT_ID` / `CAS20_START_BLOCK` | 目标群默认沿用主群。首次启动默认覆盖最近 48 块，可指定更早的起始块，已保存的进度优先 |

完整配置和每项说明见 [.env.example](.env.example)。保留 `.env` 和运行状态文件，不要提交凭证或删除用于恢复进度的快照。

### 调整监控配置

编辑 `/root/monitor-suite/.env`，可修改监控频率、RPC 节点、监听地址及功能开关：

- **Four.meme**：前端默认 7 秒、最低 5 秒；API 默认 10 秒、最低 8 秒；底池、模板、合约和链上参数默认 2 秒、最低 1 秒。
- **Flap**：页面默认 1000ms、最低 500ms；Safe 提案默认每 10 秒批量查询当前可用地址，有待执行提案时每 5 秒查询；异常隔离期间按组轮转，分页/退避会延长实际覆盖时间；每个 Key 请求至少间隔 5 秒，不按月度剩余额度拉长间隔。配置多个独立账户时，优先持续使用当前 Key，额度耗尽或暂不可用时顺序切换，分别记录额度和冷却；429 遵守 Retry-After，额度耗尽等待服务返回的重置时间，全部不可用时等待最早恢复时间。`fl-status` 显示各账户状态，不显示 Key。
- **RPC**：Flap 日志查询默认优先使用 `https://fast.bsc-rpc.com` 和 `https://bsc.publicnode.com`，可通过 `FLAP_LOG_RPC_URLS` 配置；实时空日志经节点高度校验后接受，并重扫近期区块；历史空日志保留双来源确认，错误附节点域名；通过 `FOURMEME_BSC_RPC_URLS` 等对应模块配置指定节点；多个地址按 `.env.example` 的格式填写。
- **源站限流**：适当增加检查间隔，或降低前端请求并发。

修改配置后重启并查看状态：

```bash
cd /root/monitor-suite
nano .env
mon-restart
mon-status
```

## 更新部署

### 从旧版升级到 1.12.128

新版本无新增必填配置。需同步更新安装脚本生成的命令，重启两个监控进程及飞书机器人。仅发布已获授权并验证过的提交。

停服时备份配置、脚本、运行状态及配套的 `.parts` 目录。Flap 首次保存时自动读取旧版 JSON。合约的 `recentEvents`、Safe 的 `closedProposals` 达到 64 KiB 时按内容分片，游标、活动提案和待发队列仍在主文件。缺片或校验失败时应保留原文件并恢复对应分片。小程序成功时间移到 `appSuccessAt`，激活的应用逐个通过校验后才替换旧配置。

如需回退，先停服并保留最新整套状态，在切换旧代码前从新版根目录执行以下离线导出。文件写到新建的备份目录，不覆盖运行状态。

```bash
node --input-type=module <<'JS'
import { mkdtempSync, writeFileSync } from 'node:fs';
import { readSnapshot } from './shared/snapshot-store.cjs';
const dir = mkdtempSync('../monitor-flap-export-');
for (const name of ['contract-integrity-state.json', 'safe-proposal-state.json']) {
  const { closedProposals, ...state } = readSnapshot('flap-monitor/' + name);
  if (closedProposals) state.proposals = { ...closedProposals, ...state.proposals };
  writeFileSync(dir + '/' + name, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
}
console.log(dir);
JS
```

核对导出的游标、事件、提案和待发记录后，旧版本使用合并后的文件。不要把只含引用的主文件交给旧版本，也不要用过期快照覆盖当前投递进度。

### 常规更新

默认直接在 `main` 更新并发布。发布顺序：本地验证并提交 → 推送 GitHub `main` → 确认远程提交号 → 服务器从 `origin/main` 快进更新 → 按改动范围重启并验证。推送失败时停止部署，不通过 Git bundle 或直接复制源码绕过推送；除非用户明确要求，不另建工作分支。

已有安装直接拉取代码并重新运行安装脚本：

```bash
cd /root/monitor-suite
git pull
sudo bash install.sh
pm2 status
```

`install.sh` 会保留现有 `.env`，并自动补齐缺少的配置项。需要凭证的项目仍需自行填写；不要重新复制 `.env.example` 覆盖已有配置，也不要删除监控状态文件。

## 日常使用

| 命令 | 用途 |
| --- | --- |
| `mon-status` / `mon-log [N]` | 查看本项目状态或分进程日志 |
| `mon-restart` | 重启本项目的四个进程 |
| `cas-status` / `cas-log [N]` | 在飞书或服务器终端查看 CAS20 进程、订阅及队列状态或最近日志，默认 80 行 |
| `cas-restart` / `cas-stop` | 在飞书或服务器终端单独重启或停止 CAS20，保留 PM2 节点设置及扫描进度 |
| `node cas20-monitor/monitor.mjs --status` | 在项目根目录读取 CAS20 最近成功高度、历史缺口、待首次铸造数及待发数 |
| `fm-status` / `fm-log [N]` | 查看 Four.meme 状态或日志 |
| `fm-check` / `fl-check` | 唤醒对应常驻进程。服务器上的 `fl-check-manual` 和 `node flap-monitor/monitor.mjs check` 均复用 `fl-check`，服务离线时返回失败 |
| `fl-status` / `fl-log [N]` | 查看 Flap 状态、扫描进度或日志 |
| `bot-status` / `bot-log [N]` | 查看机器人状态或日志 |

飞书白名单用户可使用 `help`、`history [N]`、`ai <问题>`、`mon-help`、`fm/fl/cas/bot/mon` 的状态、日志、重启与停止命令，以及 `fm-check` 和 `fl-check`。例如在群里 @机器人 并发送 `cas-log 30` 可查最近 30 行。日志行数限定为 1–1000，附件只含本次输出。任意 Shell 与聊天切换模型入口已移除。

白名单用户可在飞书中使用 `route list` 查看待确认的 Four.meme 路由，使用 `route add <完整URL>` 加入监控，或用 `route ignore <完整URL>` 忽略。

异常时先查看对应模块的状态和日志，核对飞书权限、RPC 连接或接口限流情况。

本地检查：

```bash
npm install
npm run check
npm test
```

启动卡片标明本次进程启动时间和 PID，在启动后 5 分钟内重试并更新首轮检查进度，过期后不再补发或更新。

Safe API Key 逐个录入：在服务器 SSH 终端执行 `sudo fl-safe-api`，粘贴一个 Key 后按回车，再输入下一个；最后直接按空回车保存退出并自动重启 Flap。输入隐藏，已有 Key 保留并自动去重；`Ctrl+C` 取消且不保存。
