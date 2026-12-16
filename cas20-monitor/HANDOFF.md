# CAS20 监控

BSC 主网（chainId 56）只读服务。实现依据为 [BEP-702](https://github.com/bnb-chain/BEPs/blob/master/BEPs/BEP-702.md)、[工厂](https://github.com/bnb-chain/bsc/blob/v1.8.2/core/vm/cas20_factory.go)、[激活管理](https://github.com/bnb-chain/bsc/blob/v1.8.2/core/vm/cas20_activation.go) 和 [铸造实现](https://github.com/bnb-chain/bsc/blob/v1.8.2/core/vm/cas20_admin.go)。

## 监控边界

- 从 `0x7020000000000000000000000000000000000001` 获取管理员变更，以及 Asset、Stablecoin、Policy Registry 的开启和关闭。管理员变更不代表发行开放。
- 仅接受 `0xca5f000000000000000000000000000000000000` 的 `CAS20Created`。核对类别及地址结构、成功回执的同一条日志、规范区块哈希和工厂初始化标记。历史状态被裁剪时可用当前初始化标记佐证，创建时间仍以原始事件为准。
- 显示交易发起人、工厂授予的初始管理员权限和创建交易内铸造减销毁的净额。无法仅凭这些信息确认法律主体、后续权限、流通性或交易所支持。
- 首笔正数铸造若在创建交易内，直接合并展示。其余仅跟踪已发现且未铸造的地址，按最多 32 个地址一组过滤零地址转出事件，延后 48 块并在后台查询。首笔核实后移出队列。普通转账、后续增发、价格及加池不播报。

## 运行与恢复

- 复用根依赖和飞书凭证。可在根 `.env` 中填写 `CAS20_CHAT_ID`，空值使用 `FEISHU_CHAT_ID`。可用 `CAS20_RPC_URLS` 和 `CAS20_WS_URLS` 指定独立 HTTPS 和 WSS 节点，用英文逗号分隔。默认公共节点可能与其他服务共用运营商。需要物理配额隔离时使用独立账号和节点。
- WSS 仅提供提示。实时核验不等待额外确认块，按区块哈希和日志序号去重。每 15 秒执行一次 HTTP 兜底，断线后改为 4 秒，失败时退避。正常空闲时主要请求为区块高度和一组精确日志，不抓全量交易。共享 RPC 预算不足时让出配额，不启动并发竞速。
- 首次无快照默认扫描最近 48 块。若要覆盖部署前窗口，可提前在根配置设置 `CAS20_START_BLOCK=139658047`。这是 2026/12/16 主网只读核验时两个发行开关仍关闭的区块。指定范围内的真实历史事件也会发卡。已有快照时忽略该配置。
- 复查最近 48 块，核实短重组后撤销待发或补发更正。超过窗口的深重组无法自动保证纠正。待查范围超过 180 块时先保存缺口，从最新 48 块恢复实时扫描。后台每页最多 500 块，失败保留缺口。有多个 HTTP 节点时历史空日志需要两个节点确认，节点历史覆盖不足会拖延补查。
- 保留 `cas20-monitor/snapshot.json` 和可能存在的 `snapshot.json.parts/`。事件、观察名单和待发消息原子保存，飞书重试沿用同一投递标识。单实例运行，避免不同进程写同一快照。
- `node cas20-monitor/monitor.mjs --status` 只读快照。用 `--probe` 临时查询最新窗口和开关，仅使用进程环境或默认公共节点，不加载飞书、不写快照。服务日志每五分钟记录进度。长时间无进度需检查节点高度、配额及补查缺口。

## 发布记录

### 2026/12/16 Suite 1.13.0 / CAS20 1.0.0，本地接入，未发布

新增 events.mjs、transport.mjs、scanner.mjs、monitor.mjs、monitor.test.mjs 和本记录。更新根 package.json、.env.example、install.sh、README.md 和 docs/PROJECT_STATE.md。没有新增依赖、修改现有监控进程或迁移状态。

本地语法检查、安装脚本 Bash 语法检查、CAS20 专项 19 项和全量 1058 项均通过。模拟覆盖两类创建、开关切换、同块多币、伪造日志、回执失败、重组、首铸、配额、降级、重启和飞书模拟传输。主网只读验证两次 WSS 订阅、临时快照重载与补查。尚未观察自然创建事件，未发送真实飞书卡片，未验证生产延迟或资源占用。

隔离服务入口临时运行时禁用飞书发送，真实主网 WSS 已连接，实时高度从 139659196 推进至 139659231，缺口与待发均为 0，随后完成退出。2026/12/16 17:42:49 只读查询区块 139659258，两个发行开关和策略注册表都未开启。

获准发布后须先核对 GitHub main 和服务器快进结果，备份配置及状态。已有部署只需在项目根目录单独启动新服务并更新管理脚本，避免执行会重建其他服务的完整安装流程。新安装由 install.sh 统一注册。单独初次启用命令如下。

```bash
pm2 start "$PWD/cas20-monitor/monitor.mjs" --name cas20-monitor --log-date-format "YYYY/M/D HH:mm:ss.SSS" --kill-timeout 60000 --restart-delay 5000
pm2 save
pm2 logs cas20-monitor --lines 30 --nostream
node cas20-monitor/monitor.mjs --status
```

验收需核对 WSS 连接、实时高度持续推进、待发与缺口变化、其他进程 PID 和实时延迟。回退时仅停用新进程并保留快照。
