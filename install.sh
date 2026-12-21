#!/usr/bin/env bash
# ============================================================
# install.sh — 一键部署 fourmeme-monitor + flap-monitor + cas20-monitor
# 适用于 Ubuntu 24.04 (LTS) x64 / DigitalOcean
# 用法: sudo bash install.sh
# ============================================================

set -euo pipefail

SUITE_DIR="/root/monitor-suite"
CAS20_DIR="$SUITE_DIR/cas20-monitor"
CURRENT_DIR="$(cd "$(dirname "$0")" && pwd)"

# 如果从源码目录运行，PM2 直接从源码子目录启动（不复制到外面）
if [ "$CURRENT_DIR" = "$SUITE_DIR" ]; then
  FOURMEME_DIR="$SUITE_DIR/fourmeme-monitor"
  FLAP_DIR="$SUITE_DIR/flap-monitor"
else
  FOURMEME_DIR="/root/fourmeme-monitor"
  FLAP_DIR="/root/flap-monitor"
fi

sync_env_template_keys() {
  local env_file="$1"
  local template_file="$2"

  if [ ! -f "$template_file" ]; then
    return
  fi

  if [ ! -f "$env_file" ]; then
    cp "$template_file" "$env_file"
    echo "  .env 模板已生成，请编辑填入真实密钥: $env_file"
    return
  fi

  local missing_file
  missing_file="$(mktemp)"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      ""|\#*) continue ;;
      *=*)
        key="${line%%=*}"
        if ! grep -qE "^${key}=" "$env_file"; then
          printf '%s\n' "$line" >> "$missing_file"
        fi
        ;;
    esac
  done < "$template_file"

  if [ -s "$missing_file" ]; then
    {
      echo ""
      echo "# ---- Added by install.sh $(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N') from .env.example ----"
      cat "$missing_file"
    } >> "$env_file"
    echo "  .env 已补齐缺失配置项: $env_file"
  else
    echo "  .env 已存在且配置项完整: $env_file"
  fi
  rm -f "$missing_file"
}

migrate_env_default_value() {
  local env_file="$1"
  local key="$2"
  local old_value="$3"
  local new_value="$4"

  if [ ! -f "$env_file" ]; then
    return
  fi

  if grep -qE "^${key}=${old_value}$" "$env_file"; then
    sed -i "s|^${key}=.*|${key}=${new_value}|" "$env_file"
    echo "  .env 已迁移旧默认值: ${key}=${old_value} → ${new_value}"
  fi
}

migrate_fourmeme_actor_env_defaults() {
  local env_file="$1"
  migrate_env_default_value "$env_file" "FOURMEME_CREATOR_PAGE_MAX_PER_RUN" "8" "2"
  migrate_env_default_value "$env_file" "FOURMEME_ACTOR_CONFIRMATIONS" "2" "1"
  migrate_env_default_value "$env_file" "FOURMEME_ACTOR_BOOTSTRAP_BLOCKS" "6" "20"
  migrate_env_default_value "$env_file" "FOURMEME_ACTOR_MAX_BLOCKS" "8" "80"
}

echo "========================================="
echo "  Monitor Suite 安装脚本"
echo "  - fourmeme-monitor (four.meme)"
echo "  - flap-monitor     (flap.sh)"
echo "========================================="

if [[ $EUID -ne 0 ]]; then
  echo "请使用 sudo 运行此脚本"
  exit 1
fi

# ── 1. 检查 Node.js ──
echo ""
echo "[1/6] 检查 Node.js..."
if ! command -v node &>/dev/null; then
  echo "  安装 Node.js 20.x..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi
echo "  Node.js $(node -v)"

# ── 2. 检查 pm2 ──
echo "[2/6] 检查 pm2..."
if ! command -v pm2 &>/dev/null; then
  echo "  安装 pm2..."
  npm install -g pm2
fi
echo "  pm2 $(pm2 -v)"

# ── 3. 部署共享模块 + 配置 ──
SHARED_DIR="$SUITE_DIR/shared"
echo "[3/6] 部署共享模块 → ${SHARED_DIR}"
mkdir -p "$SHARED_DIR"
cd "$CURRENT_DIR"
if [ "$CURRENT_DIR" != "$SUITE_DIR" ]; then
  cp shared/ai-client.mjs "$SHARED_DIR/"
  cp shared/feishu-client.mjs "$SHARED_DIR/"
  cp shared/card-markdown.mjs "$SHARED_DIR/"
  cp shared/display-format.cjs "$SHARED_DIR/"
  cp shared/change-history.mjs "$SHARED_DIR/"
  cp shared/transactional-outbox.mjs "$SHARED_DIR/"
  cp shared/snapshot-store.cjs "$SHARED_DIR/"
  cp shared/runtime-health.mjs "$SHARED_DIR/"
  cp shared/rpc-control.mjs "$SHARED_DIR/"
  cp shared/request-deadline.mjs "$SHARED_DIR/"
  cp shared/rpc-budget.mjs "$SHARED_DIR/"
  cp shared/startup-notifier.mjs "$SHARED_DIR/"
  cp shared/scan-recovery.mjs "$SHARED_DIR/"
  cp shared/cas20-feed.mjs "$SHARED_DIR/"
  cp shared/safe-api-setup.mjs "$SHARED_DIR/"
  cp .env.example "$SUITE_DIR/.env.example"
  if [ ! -f "$SUITE_DIR/ai-models.json" ]; then
    cp ai-models.json "$SUITE_DIR/"
    echo "  ai-models.json 已安装"
  else
    echo "  ai-models.json 已存在，跳过（保留现有配置）"
  fi
  cp package.json "$SUITE_DIR/"
else
  echo "  源码目录即部署目录，跳过复制"
fi
# 安装共享依赖（@larksuiteoapi/node-sdk 等）
echo "  安装共享依赖..."
cd "$SUITE_DIR" && npm install --omit=dev && cd - >/dev/null
# .env：不存在则生成，已存在则补齐 .env.example 中新增的配置项
sync_env_template_keys "$SUITE_DIR/.env" "$SUITE_DIR/.env.example"
migrate_fourmeme_actor_env_defaults "$SUITE_DIR/.env"

# ── 4. 部署 fourmeme-monitor ──
echo "[4/6] 部署 fourmeme-monitor → ${FOURMEME_DIR}"
mkdir -p "$FOURMEME_DIR"
# 如果源目录和目标不同才复制
if [ "$(cd fourmeme-monitor && pwd)" != "$(cd "$FOURMEME_DIR" 2>/dev/null && pwd)" ]; then
  for source in fourmeme-monitor/*.mjs; do
    case "$source" in *.test.mjs) continue ;; esac
    cp "$source" "$FOURMEME_DIR/"
  done
  cp fourmeme-monitor/package.json "$FOURMEME_DIR/"
  # 创建 shared 软链接（让 import "../shared/..." 能正确解析）
  ln -sfn "$SHARED_DIR" "$FOURMEME_DIR/../shared"
  ln -sfn "$SUITE_DIR/ai-models.json" "$FOURMEME_DIR/../ai-models.json"
  ln -sfn "$SUITE_DIR/.env" "$FOURMEME_DIR/../.env"
fi
cd "$FOURMEME_DIR" && npm install --omit=dev && cd - >/dev/null

# Four.meme Safe imports Flap modules. Prepare both trees before restarting either service.
mkdir -p "$FLAP_DIR"
# 如果源目录和目标不同才复制
if [ "$(cd flap-monitor && pwd)" != "$(cd "$FLAP_DIR" 2>/dev/null && pwd)" ]; then
  for source in flap-monitor/*.mjs; do
    case "$source" in *.test.mjs) continue ;; esac
    cp "$source" "$FLAP_DIR/"
  done
  cp flap-monitor/package.json "$FLAP_DIR/"
fi
cd "$FLAP_DIR" && npm install --omit=dev && cd - >/dev/null

# CAS20 uses only the shared root dependencies and its own snapshot.
mkdir -p "$CAS20_DIR"
if [ "$CURRENT_DIR" != "$SUITE_DIR" ]; then
  for source in cas20-monitor/*.mjs; do
    case "$source" in *.test.mjs) continue ;; esac
    cp "$source" "$CAS20_DIR/"
  done
fi

pm2 delete fourmeme-monitor 2>/dev/null || true
# 创建 .env 文件（如不存在）供快捷命令写入配置
touch "$FOURMEME_DIR/.env"
pm2 start "$FOURMEME_DIR/monitor.mjs" --name fourmeme-monitor --log-date-format "YYYY/M/D HH:mm:ss.SSS" --kill-timeout 60000

# feishu-bot（如果之前启动过也重建）
pm2 delete feishu-bot 2>/dev/null || true
pm2 start "$FOURMEME_DIR/feishu-bot.mjs" --name feishu-bot --log-date-format "YYYY/M/D HH:mm:ss.SSS" --kill-timeout 60000

echo "  fourmeme-monitor ✓"

# ── 5. 部署 flap-monitor ──
echo "[5/6] 部署 flap-monitor → ${FLAP_DIR}"
pm2 delete flap-monitor 2>/dev/null || true
pm2 start "$FLAP_DIR/monitor.mjs" --name flap-monitor --log-date-format "YYYY/M/D HH:mm:ss.SSS" --kill-timeout 60000

echo "  flap-monitor ✓"

pm2 delete cas20-monitor 2>/dev/null || true
pm2 start "$CAS20_DIR/monitor.mjs" --name cas20-monitor --log-date-format "YYYY/M/D HH:mm:ss.SSS" --kill-timeout 60000 --restart-delay 5000
echo "  cas20-monitor ✓"

# pm2 持久化 + 开机自启
pm2 save
if pm2 startup systemd -u root --hp /root 2>/dev/null; then
  echo "  pm2 开机自启已配置"
else
  echo "  ⚠ pm2 开机自启配置失败（可能不支持 systemd），请手动配置"
fi

# ── 6. 安装快捷命令（可执行脚本，非 alias）──
echo "[6/6] 安装快捷命令到 /usr/local/bin/..."

BIN_DIR="/usr/local/bin"

# 清理旧版本遗留的心跳/日报快捷命令。
rm -f "$BIN_DIR/fm-daily" "$BIN_DIR/fm-heartbeat"

# 通用 pm2 进程状态显示工具（供其他命令复用）
cat > "$BIN_DIR/_pm2-proc-info" << 'HELPER_EOF'
#!/usr/bin/env node
// 用法: pm2 jlist | _pm2-proc-info <进程名> [--brief|--card]
const name = process.argv[2];
const brief = process.argv.includes("--brief");
const card = process.argv.includes("--card");
let d = "";
const statusText = (status) => ({
  online: "在线",
  stopped: "已停止",
  errored: "异常",
  launching: "启动中",
  stopping: "停止中",
  waiting: "等待中",
}[status] || "未知");
process.stdin.on("data", c => d += c);
process.stdin.on("end", () => {
  try {
    const clean = d.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g, "").trim();
    const start = clean.indexOf("[");
    const end = clean.lastIndexOf("]");
    const list = JSON.parse(start >= 0 && end >= start ? clean.slice(start, end + 1) : "[]");
    const p = list.find(x => x.name === name);
    if (!p) { console.log(brief ? "  未找到进程" : "  状态: 未运行"); return; }
    const env = p.pm2_env || {};
    if (brief) {
      console.log("  状态: " + statusText(env.status));
      console.log("  PID: " + p.pid);
      console.log("  重启次数: " + (env.restart_time ?? 0));
      return;
    }
    const mem = p.monit?.memory ? (p.monit.memory / 1024 / 1024).toFixed(1) + " MB" : "未知";
    const cpu = p.monit?.cpu ?? "未知";
    const up = env.pm_uptime ? Math.floor((Date.now() - env.pm_uptime) / 1000) : 0;
    const h = Math.floor(up / 3600), m = Math.floor((up % 3600) / 60), s = up % 60;
    if (card) {
      const color = env.status === "online" ? "green" : "red";
      console.log('进程：<font color="' + color + '">' + statusText(env.status) + '</font> · PID ' + p.pid + ' · 重启 ' + (env.restart_time ?? 0));
      console.log('资源：' + mem + ' · CPU ' + cpu + '% · 运行 ' + h + 'h ' + m + 'm');
      return;
    }
    console.log("  状态: " + statusText(env.status));
    console.log("  PID: " + p.pid);
    console.log("  内存: " + mem + "  |  CPU: " + cpu + "%");
    console.log("  运行时间: " + h + "h " + m + "m " + s + "s");
    console.log("  重启次数: " + (env.restart_time ?? 0));
  } catch (e) { console.log("  解析失败: " + e.message); }
});
HELPER_EOF
chmod +x "$BIN_DIR/_pm2-proc-info"

# Unified display formatting for historical log lines and last-poll files.
cat > "$BIN_DIR/_monitor-format" << 'FORMAT_EOF'
#!/usr/bin/env node
const {formatDisplayText}=require('/root/monitor-suite/shared/display-format.cjs');
let text='';process.stdin.setEncoding('utf8');
process.stdin.on('data',chunk=>text+=chunk);
process.stdin.on('end',()=>process.stdout.write(formatDisplayText(text)));
FORMAT_EOF
chmod +x "$BIN_DIR/_monitor-format"

# fourmeme-monitor
cat > "$BIN_DIR/fm-status" << 'EOF'
#!/bin/sh
SNAP="/root/monitor-suite/fourmeme-monitor/snapshot.json"
[ -f "$SNAP" ] || SNAP="/root/fourmeme-monitor/snapshot.json"
PM2_JSON="$(pm2 jlist 2>/dev/null)"

echo "Four.meme 监控中心"
echo ""

echo "$PM2_JSON" | node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
  let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
    const statusText=(status)=>({online:'在线',stopped:'已停止',errored:'异常',launching:'启动中',stopping:'停止中',waiting:'等待中'}[status]||'未知');
    const fmtUp=(ms)=>{if(!ms)return '未知';const sec=Math.max(0,Math.floor((Date.now()-ms)/1000));const day=Math.floor(sec/86400),h=Math.floor((sec%86400)/3600),m=Math.floor((sec%3600)/60);return day>0?day+' 天 '+h+' 小时':h+' 小时 '+m+' 分钟'};
    try{
      const clean=d.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g,'').trim();
      const start=clean.indexOf('['),end=clean.lastIndexOf(']');
      const list=JSON.parse(start>=0&&end>=start?clean.slice(start,end+1):'[]');
      const p=list.find(x=>x.name==='fourmeme-monitor');
      console.log('01｜⚙️ 进程');
      if(!p){
        console.log('进程：未运行');
        return;
      }
      const env=p.pm2_env||{};
      const mem=p.monit?.memory?(p.monit.memory/1024/1024).toFixed(1)+' MB':'未知';
      const cpu=(p.monit?.cpu??0)+'%';
      console.log('进程：'+statusText(env.status)+'｜PID '+(p.pid||'-')+'｜重启 '+(env.restart_time??0)+' 次');
      console.log('资源：内存 '+mem+'｜CPU '+cpu+'｜运行 '+fmtUp(env.pm_uptime));
    }catch(e){
      console.log('01｜⚙️ 进程');
      console.log('进程：状态解析失败');
    }
  })
"

if [ -f "$SNAP" ]; then
  echo ""
  node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
    const fs=require('fs');
    const s=require('/root/monitor-suite/shared/snapshot-store.cjs').readStatusSnapshot('$SNAP','fourmeme');
    const actorPath='$SNAP'.replace(/snapshot\.json$/,'actor-state.json');
    const metricsPath='$SNAP'.replace(/snapshot\.json$/,'runtime-metrics.json');
    try{if(!s._atomicNotifications&&fs.existsSync(actorPath)){const a=JSON.parse(fs.readFileSync(actorPath,'utf-8'));if(a.chainActorMonitor)s.chainActorMonitor=a.chainActorMonitor}}catch{}
    let runtime={};try{if(fs.existsSync(metricsPath))runtime=JSON.parse(fs.readFileSync(metricsPath,'utf-8'))}catch{}
    const cleanLabel=v=>String(v??'-').replace(/[\[\]<>|｜*_~]/g,' ').replaceAll(String.fromCharCode(96),' ').replace(/\s+/g,' ').trim();
    const mdLink=(label,url)=>'['+cleanLabel(label)+']('+url+')';
    const bscAddress=(addr,label)=>addr?mdLink(label||addr,'https://bscscan.com/address/'+addr):cleanLabel(label||'-');
    const pageLabel=(url)=>{try{return decodeURI(new URL(url).pathname)||'/'}catch{return String(url||'-')}};
    const fmtTime=require('/root/monitor-suite/shared/display-format.cjs').formatBeijingTime;
    const value=(v)=>v===undefined||v===null||v===''?'-':String(v);
    const quote=String.fromCharCode(34);
    const colorStatus=(status)=>{const text=value(status);if(text==='PUBLISH'||text==='PUBLISHED')return '<font color='+quote+'green'+quote+'>'+text+'</font>';if(text==='INIT')return '<font color='+quote+'red'+quote+'>INIT</font>';return text};
    const apiLinks={
      public_config:['/v1/public/config','https://four.meme/meme-api/v1/public/config'],
      public_address:['/v1/public/address','https://four.meme/meme-api/v1/public/address'],
      public_file_host:['/v1/public/file/host','https://four.meme/meme-api/v1/public/file/host'],
      kol_teams:['/v1/public/kol/teams','https://four.meme/meme-api/v1/public/kol/teams?tcs=fm25'],
      kol_traders:['/v1/public/kol/traders','https://four.meme/meme-api/v1/public/kol/traders?tcs=fm25'],
      token_ranking_cap:['/v1/public/token/ranking CAP','https://four.meme/meme-api/v1/public/token/ranking'],
      token_ranking_binance:['/v1/public/token/ranking BINANCE','https://four.meme/meme-api/v1/public/token/ranking'],
      token_search_new:['/v1/public/token/search NEW','https://four.meme/meme-api/v1/public/token/search'],
      token_search_cap:['/v1/public/token/search CAP','https://four.meme/meme-api/v1/public/token/search']
    };

    const allPools=s.poolConfig||[];
    const canonicalFrontendUrl=(url)=>{try{const u=new URL(url,'https://four.meme');u.hash='';if(u.pathname!=='/'&&u.pathname.endsWith('/'))u.pathname=u.pathname.replace(/\/+$/,'');return u.origin+(u.pathname==='/'?'':u.pathname)+u.search}catch{return url}};
    const removedFrontendUrls=new Set([
      'https://four.meme/zh-TW/create-token?entry=X-mode',
      'https://four.meme/zh-TW/ja',
      'https://four.meme/zh-TW/vi'
    ].map(canonicalFrontendUrl));
    const pageEntries=Object.entries(s.frontendPages||{}).filter(([k,p])=>{
      const url=p&&p.originalUrl?canonicalFrontendUrl(p.originalUrl):'';
      return url&&!removedFrontendUrls.has(url);
    });
    const assetFiles=pageEntries.reduce((sum,[,p])=>sum+(p.assetFiles||[]).length,0);
    const downloaded=pageEntries.reduce((sum,[,p])=>sum+Object.keys(p.assetContents||p.assetContentRefs||{}).length,0);
    const i18nTotal=pageEntries.reduce((sum,[,p])=>sum+Object.keys(p.i18nStrings||{}).length,0);
    const api=s.apiStructure||{};
    const apiKeys=Object.keys(api);
    const templates=s.openFourTemplates||{};
    const templateKeys=Object.keys(templates);
    const published=templateKeys.filter(id=>String((templates[id]||{}).status||'').toUpperCase()==='PUBLISHED').length;
    const ofm=s.openFourModules||{};
    const moduleEntries=Object.entries(ofm.byAddress||{}).sort(([a],[b])=>a.localeCompare(b));
    const moduleItems=moduleEntries.map(([,m])=>m);
    const roleCounts={};
    for(const m of moduleItems) for(const r of m.roles||[]) roleCounts[r]=(roleCounts[r]||0)+1;
    const roleNames=Object.keys(roleCounts).sort();
    const sha=(s.githubSha||'')||'未知';
    const github=s.githubMonitor||{};
    const hasNewGithub=Object.prototype.hasOwnProperty.call(github,'repos');
    const repoEntries=Object.entries((hasNewGithub?github.repos:s.githubRepos)||{}).map(([key,repo])=>{
      const name=(hasNewGithub?repo.name:repo.full_name)||key;
      return {name,url:'https://github.com/'+name,
        branch:hasNewGithub?repo.branch:repo.default_branch, initialized:Boolean(repo.initialized||repo.head||repo.branch),
        head:hasNewGithub?(repo.head||''):(name==='four-meme-community/four-meme-ai'&&sha!=='未知'?sha:''),
        checkedAt:hasNewGithub?repo.checkedAt:repo.updated_at,
        availability:repo.availability, lastHeadError:repo.lastHeadError, headRetryAt:repo.headRetryAt};
    }).sort((a,b)=>a.name.localeCompare(b.name));
    const fp=s.contractFingerprints||{};
    const fpKeys=Object.keys(fp);
    const op=s.onchainParams||{};
    const nfts=op.agentNfts||[];
    const actorHistory=s.chainActorHistory||s.chainActorMonitor||{};
    const am=s.chainActorMonitor?.realtime||s.chainActorMonitor||{};
    const allActors=am.actors||{};
    const actors=Object.keys(allActors).filter(a=>allActors[a]?.actionWatched);
    const cachedCreators=Object.values(am.creators||{}).filter(x=>x&&x.creator).length;
    const modes=[];
    if(am.creatorChainLookupEnabled) modes.push('RPC近期反查');
    if(am.creatorPageLookupEnabled) modes.push('BscScan页面自动抓取');
    if(am.creatorApiLookupEnabled) modes.push('Etherscan API备用');
    if(modes.length===0) modes.push('仅缓存/手动配置');
    const feed=runtime.actorBlockFeed||am.blockFeed||{};
    const pendingRoutes=Object.values(s._frontendPendingRoutes||{}).filter(r=>r&&r.status==='pending').length;
    const ignoredRoutes=Object.values(s._frontendIgnoredRoutes||{}).filter(r=>r&&r.status==='ignored').length;
    const approvedRoutes=Object.values(s._frontendRouteApprovals||{}).filter(r=>r&&r.status==='approved').length;

    const color=(text,c)=>'<font color='+quote+c+quote+'>'+text+'</font>';
    const ok=(text)=>color(text,'green');
    const warn=(text)=>color(text,'orange');
    const lag=am.actorLagBlocks??(am.safeLatestBlock?Math.max(0,am.safeLatestBlock-am.lastBlock):'-');
    const health=[];
    if(actorHistory.historyError) health.push(warn('创建者历史补扫异常'));
    if(runtime.frontend?.rendered?.lastError) health.push(warn('前端渲染待核验'));
    if(runtime.frontend?.rendered?.probeError) health.push(warn('前端轻量检测异常'));
    if(pendingRoutes>0) health.push(warn('新路由待确认 '+pendingRoutes));
    if(feed.enabled!==undefined&&!feed.connected) health.push(warn('新区块 WS 未连接'));
    if(typeof lag==='number'&&lag>120) health.push(warn('扫链延迟 '+lag+' 块'));

    const section=title=>{console.log('---');console.log(title)};
    const gaps=items=>(items||[]).map(v=>v.from+'–'+v.to).join('、')||'无';
    if(runtime.addresses?.health?.status==='stalled')health.push(warn('独立地址实时扫描停滞'));
    if(runtime.addresses?.gaps?.length)health.push(warn('独立地址保留历史缺口 '+runtime.addresses.gaps.length+' 段'));
    if(runtime.creatorDiscovery?.missingCount)health.push(warn('创建者待核验 '+runtime.creatorDiscovery.missingCount+' 个合约'));
    if(feed.feedLag>32)health.push(warn('新区块订阅落后 '+feed.feedLag+' 块'));
    if(runtime.updatedAt&&Date.now()-Date.parse(runtime.updatedAt)>60000)health.push(warn('运行指标已停止更新'));
    section('02｜📊 监控概览');
    console.log('状态：'+(health.length?warn('需要关注')+'｜'+health.join('｜'):ok('运行正常')));
    console.log('覆盖：底池 '+allPools.length+' · 页面 '+pageEntries.length+' · API '+apiKeys.length+' · 合约 '+fpKeys.length);
    console.log('前端：资源 '+downloaded+'/'+assetFiles+' · i18n '+i18nTotal+' · 路由待确认 '+pendingRoutes+' / 已纳管 '+approvedRoutes+' / 已忽略 '+ignoredRoutes);
    const rendered=runtime.frontend?.rendered||s._frontendRendered?.health||{};
    const renderAge=rendered.lastSuccessAt?Date.now()-rendered.lastSuccessAt:Infinity;
    console.log('前端内容：HTTP成功 '+(runtime.frontend?.successfulPages??'-')+' 页 · 加载壳 '+(runtime.frontend?.shellPages??'-')+' 页（交独立渲染核验）');
    console.log('渲染核验：完整 '+(rendered.completePages??0)+'/'+(rendered.targetPages??8)+' · 失败 '+(rendered.failedPages??0)+' · '+(renderAge<90000?'最近成功采集 '+Math.round(renderAge/1000)+'秒前':'待核验或已过期')+' · '+(rendered.running?'采集中':'空闲'));
    if(rendered.mode==='on-demand') {
      console.log('按需渲染：5秒轻量检测 · '+(rendered.fallbackMs/1000)+'秒逐页兜底 · 单页串行 · 待核验 '+rendered.pendingPages+' 页');
      console.log('轻量检测：'+(rendered.lastCheckAt?Math.round((Date.now()-rendered.lastCheckAt)/1000)+'秒前':'等待首次检测')+' · 耗时 '+(rendered.lastCheckDurationMs||0)+'ms'+(rendered.probeError?' · '+rendered.probeError:''));
    }
    if(rendered.lastError) console.log('渲染异常：'+rendered.lastError);
    if(runtime.performance){
      const p=runtime.performance;
      console.log('进程 CPU '+(p.cpuPercent??'-')+'% · 事件循环额外延迟 P99 '+(p.loopExcessP99Ms??'-')+'ms · 飞书卡片分片确认 '+(p.delivery?.acknowledgedParts||0)+' · 最近确认 '+fmtTime(p.delivery?.lastAckAt));
      for(const [k,v] of Object.entries(p.timingsMs||{})) if(v.count)console.log(k+' 耗时 P50/P95/P99 '+[v.p50,v.p95,v.p99].join('/')+'ms · 样本 '+v.count);
    }
    if(runtime.rpc)console.log('RPC：请求 '+runtime.rpc.requested+' · 复用 '+runtime.rpc.reused+' · 冷却 '+runtime.rpc.cooled+' · 排队 '+runtime.rpc.queued+' · 本地预算等待 '+(runtime.rpc.budgetWaits||0)+' · 预算暂拒 '+(runtime.rpc.budgetRejected||0)+' · 上游429 '+(runtime.rpc.upstream429||0)+' · 拒绝 '+(runtime.rpc.denied||0)+' · 超时 '+(runtime.rpc.timeouts||0));
    if(s._notificationOutbox?.length) console.log('⚠️ 待发送：'+warn(s._notificationOutbox.length+' 条，自动重试'));

    section('03｜🪙 底池配置');
    if(!allPools.length) console.log('暂无底池');
    for(const [index,p] of allPools.entries()) console.log(String(index+1).padStart(2,'0')+'　'+bscAddress(p.symbolAddress,value(p.symbol||p.nativeSymbol))+'｜状态 '+colorStatus(p.status)+'｜募集总量 '+value(p.totalBAmount));

    section('04｜🌐 页面与 API');
    console.log('页面：'+(pageEntries.map(([k,p])=>mdLink(pageLabel(p.originalUrl||k),p.originalUrl||k)).join(' · ')||'暂无'));
    console.log('API：'+(apiKeys.map(k=>apiLinks[k]?mdLink(apiLinks[k][0],apiLinks[k][1]):cleanLabel(k)).join(' · ')||'暂无'));

    section('05｜🧩 OpenFour');
    console.log('OpenFour：模板 '+templateKeys.length+' 个｜PUBLISHED '+published+' 个｜模块 '+moduleItems.length+' 个｜presetIds '+((ofm.presetIds||[]).length)+' 个');
    console.log('Registry：'+bscAddress(ofm.registry||'0x912cef0c3ae9ab6eb3ec87cab69371cfb317ab94','查看合约'));
    console.log('角色分布：'+(roleNames.length?roleNames.map(role=>role+' '+roleCounts[role]).join('｜'):'暂无'));
    for(const [index,id] of templateKeys.entries()){const t=templates[id]||{};console.log(String(index+1).padStart(2,'0')+'　'+cleanLabel(t.name||id)+'｜ID '+id+'｜状态 '+colorStatus(t.status)+'｜标签 '+cleanLabel(t.tag||'-'))}

    section('06｜🔗 合约与创建者');
    console.log('合约名称：'+(fpKeys.length?fpKeys.map(cleanLabel).join('、'):'暂无'));
    console.log('AgentNFT：'+value(op.agentNftCount??nfts.length)+' 个');
    console.log('监听：'+actors.length+' 个地址 · 缓存创建者 '+cachedCreators+' · '+modes.join(' + '));
    if(feed.enabled!==undefined) console.log('新区块：'+(feed.connected?ok('WS 已连接'):warn('WS 未连接'))+' · '+(feed.mode||'未知')+(feed.latestHeadBlock?' · 头块 '+feed.latestHeadBlock:''));
    console.log('扫链：已扫 '+(am.lastBlock||'未知')+'｜确认 '+(am.safeLatestBlock||'未知')+'｜延迟 '+lag+' 块');
    console.log('历史补扫：'+(actorHistory.lastBlock??'未知')+' / '+(actorHistory.historyEndBlock??'未知')+' · 待补 '+gaps(am.realtimeGaps));
    if(actorHistory.historyError) console.log('⚠️ 补扫：'+warn(cleanLabel(actorHistory.historyError)));
    for(const [index,addr] of actors.entries()){const item=allActors[addr]||{};const roles=(item.roles||[]).map(role=>role==='creator'?'创建者':role==='manual'?'手动配置':role);console.log(String(index+1).padStart(2,'0')+'　'+bscAddress(addr,addr.slice(0,6)+'…'+addr.slice(-4))+'｜角色 '+(roles.length?roles.join('、'):'未分类'))}

    section('07｜⏱️ 模块性能');
    for(const [name,m] of Object.entries(runtime.modules||{})) console.log(String(Object.keys(runtime.modules).indexOf(name)+1).padStart(2,'0')+'　'+name+'｜周期 '+((m.intervalMs||0)/1000)+'s｜平均耗时 '+Math.round(m.avgDurationMs??0)+'ms｜错误 '+((m.errorCount||0)?warn(m.errorCount):0));
    if(!Object.keys(runtime.modules||{}).length) console.log('等待运行指标');

    section('08｜📦 GitHub');
    console.log('仓库：'+repoEntries.length+' 个');
    const ghRuntime=runtime.github||{};
    const ghHealth=ghRuntime.health||{};
    for(const [lane,label] of [['discovery','仓库发现'],['heads','提交探测']]){
      const health=ghHealth[lane],task=(ghHealth.activeTasks||{})[lane];
      if(health&&health.active) console.log(label+'停滞告警：'+warn(cleanLabel(health.reason))+'｜已触发恢复 '+health.recoveries+' 次');
      if(task) console.log(label+'正在执行｜开始 '+fmtTime(task.startedAt)+'｜强制截止 '+fmtTime(task.deadlineAt));
    }
    if(ghRuntime.requests) console.log('REST待完成：'+ghRuntime.requests.restPending+'｜请求强制超时：'+ghRuntime.requests.hardTimeouts+'｜排队超时：'+ghRuntime.requests.queueTimeouts);
    const unhealthy=repoEntries.filter(repo=>repo.availability&&repo.availability!=='healthy').length;
    console.log('异常仓库：'+unhealthy+' 个（独立恢复探测，保留基线）');
    if(ghRuntime.headIntervals) console.log('最近成功检查间隔：P95 '+(ghRuntime.headIntervals.p95Ms/1000).toFixed(2)+'s｜最大 '+(ghRuntime.headIntervals.maxMs/1000).toFixed(2)+'s');
    if(ghRuntime.delivery) console.log('GitHub 待发：'+ghRuntime.delivery.pending+' 条'+(ghRuntime.delivery.oldestAt?'｜最早入队 '+fmtTime(ghRuntime.delivery.oldestAt):'')+(ghRuntime.delivery.last?'｜最近发现至送达 '+(ghRuntime.delivery.last.delayMs/1000).toFixed(2)+'s':''));
    const ghNow=Date.now();
    for(const lane of ['graphql','rest']){
      const until=Math.max((ghRuntime.retryAt||{})[lane]||0,ghRuntime.sharedRetryAt||0);
      if(until>ghNow) console.log(lane+' 通道等待至 '+fmtTime(until)+'｜'+cleanLabel((ghRuntime.cooldownReasons||{})[ghRuntime.sharedRetryAt>((ghRuntime.retryAt||{})[lane]||0)?'shared':lane]||'等待恢复'));
    }
    if(!hasNewGithub&&sha!=='未知') console.log('旧版主仓库提交：'+mdLink(sha.slice(0,8),'https://github.com/four-meme-community/four-meme-ai/commit/'+sha));
    if(!repoEntries.length) console.log('暂无仓库');
    for(const [index,repo] of repoEntries.entries()){
      console.log(String(index+1).padStart(2,'0')+'　'+mdLink(repo.name,repo.url));
      console.log('默认分支：'+cleanLabel(repo.branch||(hasNewGithub?(repo.initialized?'无默认分支':'待同步'):'未知'))+'｜最新提交：'+(repo.head?mdLink(repo.head.slice(0,8),repo.url+'/commit/'+repo.head):(hasNewGithub&&!repo.initialized?'待同步':'暂无提交')));
      console.log((hasNewGithub?'最近检查：':'仓库更新时间：')+fmtTime(repo.checkedAt));
      if(repo.lastHeadError) console.log('状态：'+warn(cleanLabel(repo.lastHeadError))+'｜下次恢复探测：'+fmtTime(repo.headRetryAt));
    }
    section('09｜🔐 Four.meme Safe');
    const safeRuntime=runtime.safe||{},safeState=s.fourmemeSafe||{};
    const safeAddress=safeRuntime.safe||'0x161dd0cfdb0aa25e2504f725655ef9b799375b71';
    const identity=safeRuntime.identity||safeState.identity;
    console.log('管理 Safe：'+bscAddress(safeAddress));
    console.log('监控：'+(safeRuntime.enabled===false?'已关闭':safeRuntime.configured===false?'缺少 API 凭证':safeRuntime.enabled?'已启用':'等待首次运行')+'｜AI：关闭');
    console.log('提案轮询：'+((safeRuntime.intervalMs||10000)/1000)+'s｜签名配置复核：60s');
    if(identity) console.log('签名门槛：'+identity.threshold+'/'+identity.owners.length+'｜核验区块 '+identity.block+'｜'+fmtTime(identity.checkedAt));
    console.log('当前 nonce：'+value(safeRuntime.currentNonce??(safeState.safes||{})[safeAddress]?.currentNonce));
    console.log('最近成功：'+fmtTime(safeRuntime.lastSuccessAt||safeState.lastSuccessAt)+'｜待发 '+(safeRuntime.pendingNotifications||0)+' 条');
    const safeActive=safeRuntime.activeProposals||Object.values(safeState.proposals||{}).filter(p=>['pending','ready','confirming'].includes(p.status));
    console.log('待执行／待核验：'+safeActive.length+' 项');
    const executionGap=safeRuntime.executionGap||(safeState.safes||{})[safeAddress]?.executionGap;
    if(executionGap) console.log('执行补查缺口：nonce '+executionGap.from+'—'+executionGap.to+'（等待索引或重试，未跳过）');
    const executionHealth=safeRuntime.executionHealth||safeState.executionHealth||{};
    if(executionHealth.lastError) console.log('执行补查：'+warn(cleanLabel(executionHealth.lastError))+'｜独立重试，不暂停新提案查询');
    for(const job of safeRuntime.executionRetries||[]) console.log('旧提案 nonce '+job.nonce+'｜执行核验重试 '+fmtTime(job.retryAt));
    if(safeRuntime.executionHistoryRetryAt) console.log('执行历史补扫重试：'+fmtTime(safeRuntime.executionHistoryRetryAt));
    for(const p of safeActive) console.log('nonce '+p.nonce+'｜确认 '+p.confirmations+'/'+p.required+'｜'+cleanLabel(p.status)+'｜'+(p.hash||p.safeTxHash));
    if(safeRuntime.lastError||safeState.health?.lastError) console.log('异常：'+warn(cleanLabel(safeRuntime.lastError||safeState.health.lastError)));
    if(safeRuntime.identityError||safeState.identityError) console.log('签名配置复核异常：'+warn(cleanLabel(safeRuntime.identityError||safeState.identityError)));
    if(safeRuntime.apiNextAttemptAt>Date.now()) console.log('重试时间：'+fmtTime(safeRuntime.apiNextAttemptAt));
    if(safeRuntime.activeTask) console.log('本轮开始：'+fmtTime(safeRuntime.activeTask.startedAt)+'｜截止：'+fmtTime(safeRuntime.activeTask.deadlineAt));
    if(runtime.updatedAt)console.log('运行指标采样：'+fmtTime(runtime.updatedAt));
    if(feed.httpHead)console.log('创建者 HTTP 参照 '+feed.httpHead+'｜订阅落后 '+(feed.feedLag||0)+' 块｜核验 '+fmtTime(feed.httpCheckedAt));
    section('10｜👛 Four.meme 独立地址');
    if(runtime.addresses?.gaps?.length)console.log('补查剩余 '+runtime.addresses.gaps.filter(g=>!g.cold).reduce((a,g)=>a+g.to-g.cursor,0)+' 块 · 大区间保留 '+runtime.addresses.gaps.filter(g=>g.cold).length+' 段 · 退避 '+runtime.addresses.gaps.filter(g=>g.retryAt>Date.now()).length+' 段');
    if(runtime.addresses?.receiptFallback)console.log('实时日志受限，正在逐块核验回执');
    const addr=runtime.addresses||{},addrState=s.fourmemeAddresses||{},addrCatalog=addr.catalog||addrState.catalog||[];
    console.log('监控：'+(addr.enabled===false?'已关闭':addr.enabled?'已启用':'等待首次运行')+'｜地址 '+addrCatalog.length+' 个｜AI：关闭');
    console.log('触发：WSS 新区块＋1s HTTP 补扫｜'+((addr.confirmations??0)===0?'头块即扫，不延后':('延后 '+addr.confirmations+' 块核验'))+'｜WSS：'+(addr.feed?.connected?'已连接':'HTTP 兜底'));
    console.log('扫描游标：'+value(addr.cursor??addrState.cursor)+'｜最新区块：'+value(addr.head??addrState.head)+'｜落后 '+value(addr.lagBlocks)+' 块');
    console.log('启用区块：'+value(addr.activationBlock??addrState.activationBlock)+'｜启用时间：'+fmtTime(addr.activatedAt||addrState.activatedAt));
    console.log('最近推进：'+fmtTime(addr.lastProgressAt||addrState.lastProgressAt)+'｜最近成功：'+fmtTime(addr.health?.lastSuccessAt||addrState.health?.lastSuccessAt)+'｜待发 '+(addr.pendingNotifications||0)+' 条');
    console.log('降噪：纯被动代币收款只记录、不推送（同Flap）｜静默累计 '+(addr.silentTransactions??addrState.silentTransactions??0)+' 笔｜保留最近 '+(addr.passiveRecords??addrState.passive?.length??0)+' 条记录');
    console.log('主动转出、调用、授权、直接BNB转移继续推送｜不含完整内部 BNB trace');
    for(const a of addrCatalog) console.log(cleanLabel(a.label)+'｜'+bscAddress(a.address)+'｜'+cleanLabel(a.evidence));
    const addrGaps=addr.gaps||addrState.realtimeGaps||[];
    if(addrGaps.length)console.log('未完成历史区间：'+warn(addrGaps.map(g=>g.from+'–'+g.to).join('、')));
    const addrHealth=addr.health||addrState.health||{};
    console.log('扫描健康：'+({healthy:'正常',waiting:'短暂等待重试',stalled:'持续异常，缺口保留',recovering:'正在稳定恢复'}[addrHealth.status]||'等待检查')+'｜告警：'+(addrHealth.alerted?'异常尚未解除':'无持续异常'));
    if(addrHealth.lastError) console.log('最近重试原因：'+warn(cleanLabel(addrHealth.lastError))+'｜类别 '+({budget_wait:'节点预算等待',cooldown:'节点冷却',rate_limit:'上游限流',head_not_ready:'头块数据未就绪',timeout:'请求超时'}[addrHealth.failureKind]||'读取异常')+(addrHealth.provider?'｜节点 '+cleanLabel(addrHealth.provider):''));
    if(addrHealth.retryAt) console.log('节点建议重试时间：'+fmtTime(addrHealth.retryAt));
    if(addr.activeTask) console.log('本轮开始：'+fmtTime(addr.activeTask.startedAt)+'｜截止：'+fmtTime(addr.activeTask.deadlineAt));
    console.log('---');
    console.log('更新时间：'+fmtTime(new Date()));
  " 2>/dev/null
  echo ""
  LASTPOLL="/root/monitor-suite/fourmeme-monitor/lastpoll.txt"
  [ -f "$LASTPOLL" ] || LASTPOLL="/root/fourmeme-monitor/lastpoll.txt"
  if [ -f "$LASTPOLL" ]; then
    echo "最后检测：$(cat "$LASTPOLL" | _monitor-format)"
  else
    echo "最后检测：未知"
  fi
  echo "快照更新：$(TZ=Asia/Shanghai date -r "$SNAP" '+%Y/%-m/%-d %H:%M:%S.%3N' 2>/dev/null)"
else
  echo "数据状态"
  echo "快照：未找到"
  echo ""
  echo "更新时间：$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
fi
EOF

cat > "$BIN_DIR/fm-log" << 'EOF'
#!/bin/sh
LINES=${1:-80}
echo "====== fourmeme-monitor 日志 (最近 ${LINES} 行, 倒序) ======"
echo "时间: $(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
PM2_HOME="${PM2_HOME:-/root/.pm2}"
echo "日志文件: $(ls -la $PM2_HOME/logs/fourmeme-monitor-out*.log 2>/dev/null | awk '{print $NF, $5}' | head -1)"
echo "错误日志: $(ls -la $PM2_HOME/logs/fourmeme-monitor-err*.log 2>/dev/null | awk '{print $NF, $5}' | head -1)"
echo "========================================="
pm2 logs fourmeme-monitor --lines "$LINES" --nostream 2>&1 | tac | _monitor-format
EOF

cat > "$BIN_DIR/fm-restart" << 'EOF'
#!/bin/sh
echo "====== 重启 fourmeme-monitor ======"
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 正在重启..."
pm2 restart fourmeme-monitor --update-env
echo ""
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 重启完成，当前状态："
pm2 jlist 2>/dev/null | _pm2-proc-info fourmeme-monitor --brief
  echo "========================================="
EOF

cat > "$BIN_DIR/fm-stop" << 'EOF'
#!/bin/sh
pm2 stop fourmeme-monitor
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] fourmeme-monitor 已停止"
EOF

cat > "$BIN_DIR/fm-check" << 'EOF'
#!/bin/sh
echo "====== 触发 fourmeme 全量检测 ======"
PID=$(pm2 pid fourmeme-monitor 2>/dev/null)
if [ -n "$PID" ] && [ "$PID" != "0" ]; then
  kill -USR1 "$PID" || exit 1
  echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 已向 PID $PID 发送 SIGUSR1"
  echo "提示: 使用 fm-log 查看检测结果"
else
  echo "fourmeme-monitor 未运行，使用 fm-restart 启动"
fi
echo "========================================="
EOF


# flap-monitor
cat > "$BIN_DIR/fl-status" << 'EOF'
#!/bin/sh
echo "Flap.sh 监控中心"
echo ""
echo "01｜⚙️ 进程"
pm2 jlist 2>/dev/null | _pm2-proc-info flap-monitor --card
# 快照摘要（兼容两种部署路径）
SNAP="/root/monitor-suite/flap-monitor/snapshot.json"
[ -f "$SNAP" ] || SNAP="/root/flap-monitor/snapshot.json"
FACTORY_STATE="/root/monitor-suite/flap-monitor/factory-pool-state.json"
[ -f "$FACTORY_STATE" ] || FACTORY_STATE="/root/flap-monitor/factory-pool-state.json"
INTEGRITY_STATE="/root/monitor-suite/flap-monitor/contract-integrity-state.json"
[ -f "$INTEGRITY_STATE" ] || INTEGRITY_STATE="/root/flap-monitor/contract-integrity-state.json"
SAFE_STATE="/root/monitor-suite/flap-monitor/safe-proposal-state.json"
[ -f "$SAFE_STATE" ] || SAFE_STATE="/root/flap-monitor/safe-proposal-state.json"
EARLY_STATE="/root/monitor-suite/flap-monitor/early-signal-state.json"
[ -f "$EARLY_STATE" ] || EARLY_STATE="/root/flap-monitor/early-signal-state.json"
if [ -f "$SNAP" ]; then
  echo ""
  node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
    const fs=require('fs');
    const s=require('/root/monitor-suite/shared/snapshot-store.cjs').readStatusSnapshot('$SNAP','flap');
    const fp=fs.existsSync('$FACTORY_STATE')?JSON.parse(fs.readFileSync('$FACTORY_STATE','utf-8')):{};
    const ci=fs.existsSync('$INTEGRITY_STATE')?JSON.parse(fs.readFileSync('$INTEGRITY_STATE','utf-8')):{};
    const sp=fs.existsSync('$SAFE_STATE')?JSON.parse(fs.readFileSync('$SAFE_STATE','utf-8')):{};
    const earlyFile='$EARLY_STATE';
    const earlyRaw=fs.existsSync(earlyFile)?JSON.parse(fs.readFileSync(earlyFile,'utf-8')):{};
    const es=earlyRaw._snapshotFields
      ?require(require('path').resolve(require('path').dirname('$SNAP'),'../shared/snapshot-store.cjs')).readSnapshot(earlyFile,{fields:new Set(['pendingChanges','tokens','health','realtimeGaps'])})
      :earlyRaw;
    const cleanLabel=v=>String(v??'-').replace(/[\[\]<>|｜*_~]/g,' ').replaceAll(String.fromCharCode(96),' ').replace(/\s+/g,' ').trim();
    const mdLink=(label,url)=>'['+cleanLabel(label)+']('+url+')';
    const vaultLink=(address)=>mdLink('打开金库','https://flap.sh/launch?vaultfactory='+address+'&chain='+'bnb'+'&lang=zh');
    const pageLabel=(url)=>{try{return decodeURI(new URL(url).pathname)||'/'}catch{return String(url||'-')}};
    const fmtTime=require('/root/monitor-suite/shared/display-format.cjs').formatBeijingTime;
    const metricsPath='$SNAP'.replace(/snapshot\.json$/,'runtime-metrics.json');
    let runtime={};try{if(fs.existsSync(metricsPath))runtime=JSON.parse(fs.readFileSync(metricsPath,'utf-8'))}catch{}
    const pages=s.pages||{};
    const keys=Object.keys(pages).filter(k=>!runtime.sitePages||!k.startsWith('https___flap_cool_'));
    const factories=s.vaultFactories||{};
    const factoryItems=Object.values(factories);
    const visibleFactoryItems=factoryItems.filter(v=>v&&v.showInCAStore);
    const visibleFactories=visibleFactoryItems.length;
    const enabledVisibleFactories=visibleFactoryItems.filter(v=>v&&v.enabled).length;
    const registry=s.registryMonitor||{};
    const vaultUi=runtime.vaultUi||{};
    const integrityCatalog=Object.keys(ci.catalog||{}).length;
    const integrityAssets=Object.keys(ci.trackedAssets||{}).length;
    const integrityWss=ci.wssHealth?.contracts||{};
    const safeStates=Object.values(sp.safes||{});
    const activeSafeProposals=Object.values(sp.proposals||{}).filter(v=>v&&['pending','ready','confirming'].includes(v.status));
    const healthySafes=safeStates.filter(v=>v&&v.baselineEstablished&&!v.lastError&&!v.lastNonceError).length;
    const poolAssets=Object.values(fp.assets||{}).sort((a,b)=>String(a.quoteToken||'').localeCompare(String(b.quoteToken||'')));
    const poolConfigured=v=>Boolean(v&&(v.configured??v.enabled));
    const poolPaused=v=>poolConfigured(v)&&Boolean(v.creationDisabled);
    const poolEffective=v=>Boolean(v&&(v.effectiveEnabled??(poolConfigured(v)&&!v.creationDisabled)));
    const enabledPoolAssets=poolAssets.filter(poolEffective).length;
    const pausedPoolAssets=poolAssets.filter(poolPaused).length;
    const disabledPoolAssets=poolAssets.filter(v=>v&&!poolConfigured(v)).length;
    const wss=fp.wssHealth||{};
    const wssEnabled=wss.enabled===true;
    const wssConfigured=Number(wss.configuredCount)||0;
    const wssSubscribed=Number(wss.subscribedCount)||0;
    const wssStatusMap={healthy:'运行正常',degraded:'部分可用',connecting:'连接中',reconnecting:'重连中',stopped:'已停止',disabled:'未启用'};
    const wssStatus=wssEnabled?(wssStatusMap[wss.status]||wss.status||'未知'):'未启用';
    const backfillStatusMap={idle:'等待',running:'进行中',completed:'已完成',failed:'失败'};
    const backfillCode=wss.backfill?.status||'idle';
    const backfillLabel=wssEnabled?(backfillStatusMap[backfillCode]||backfillCode):'未启用';
    const backfillRange=wss.backfill;
    const backfillStatus=wssEnabled&&Number.isSafeInteger(backfillRange?.fromBlock)?backfillLabel+'｜范围 '+backfillRange.fromBlock+' → '+backfillRange.toBlock+'｜事件 '+(Number(backfillRange.eventCount)||0)+' 条'
      +(backfillCode!=='completed'&&Number.isSafeInteger(backfillRange.nextBlock)?'｜下次续扫 '+backfillRange.nextBlock:'')
      +(backfillCode==='failed'&&backfillRange.nextAttemptAtMs?'｜重试 '+fmtTime(backfillRange.nextAttemptAtMs):''):backfillLabel;
    const wssNeedsAttention=wssEnabled&&(['reconnecting','stopped'].includes(wss.status)||wssSubscribed===0&&wss.status!=='connecting');
    const wssStarting=wssEnabled&&wss.status==='connecting';
    const registryAddress=registry.address||'0x90497450f2a706f1951b5bdda52b4e5d16f34c06';
    const knownVaults=Object.keys(registry.knownVaults||{});
    const safeLatest=registry.safeLatestBlock??'-';
    const lastBlock=registry.lastBlock??'-';
    const latest=registry.latestBlock??'-';
    const lag=(
      Number.isFinite(Number(safeLatest))&&Number.isFinite(Number(lastBlock))
        ? Math.max(0,Number(safeLatest)-Number(lastBlock))
        : '-'
    );

    const quote=String.fromCharCode(34);
    const color=(text,c)=>'<font color='+quote+c+quote+'>'+text+'</font>';
    const ok=(text)=>color(text,'green');
    const warn=(text)=>color(text,'orange');
    const health=[];
    if(typeof lag==='number'&&lag>300) health.push(warn('金库注册实时延迟 '+lag+' 块'));
    if(enabledVisibleFactories<visibleFactories) health.push(warn('有可见金库未启用'));
    if(wssNeedsAttention) health.push(warn('Factory 实时通道异常'));
    if(wssEnabled&&backfillCode==='failed') health.push(warn('Factory 启动补扫受限'));
    if(registry.lastError) health.push(warn('金库注册实时查询异常'));
    if(registry.historyError) health.push(warn('金库注册历史补扫受限'));
    if(vaultUi.error) health.push(warn('金库 UI 监控异常'));
    if(vaultUi.enabled&&vaultUi.lag>50) health.push(warn('金库 UI 扫描延迟 '+vaultUi.lag+' 块'));
    if(ci.lastError) health.push(warn('合约完整性检测异常'));
    const staleChecks = [['扩展',ci.lastExtendedScanAt,ci.extendedIntervalMs||60000],['代码',ci.lastCodeAuditAt,ci.codeAuditIntervalMs||600000]]
      .filter(([,at,interval])=>!Date.parse(at)||Date.now()-Date.parse(at)>interval*2);
    for(const [label,at] of staleChecks)health.push(warn('合约'+label+'核验'+(at?'超过两周期未完成':'尚未完成')));
    if(ci.latestBlock&&ci.httpRealtimeLastBlock&&ci.latestBlock-ci.httpRealtimeLastBlock>50) health.push(warn('合约事件实时扫描延迟 '+(ci.latestBlock-ci.httpRealtimeLastBlock)+' 块'));
    if(es.latestBlock&&es.realtimeCursor&&es.latestBlock-es.realtimeCursor>50) health.push(warn('提前信号实时扫描延迟 '+(es.latestBlock-es.realtimeCursor)+' 块'));
    if(fp.catchupError) health.push(warn('Factory 历史补扫受限'));
    if(ci.eventHistoryError) health.push(warn('历史合约日志补扫受限'));
    if(sp.lastError) health.push(warn('Safe 提案检测异常'));
    const executionPending=Object.values(sp.proposals||{}).filter(p=>p.executionError&&['pending','ready','confirming'].includes(p.status));
    if(executionPending.length)health.push(warn('Safe 执行补查异常 '+executionPending.length+' 项'));
    const miniErrors=Object.entries(runtime.miniApps?.errors||{}), detailErrors=Object.entries(runtime.miniApps?.detailErrors||{});
    if(runtime.miniApps?.lastError||miniErrors.length)health.push(warn('小程序采集异常'));
    if(detailErrors.length)health.push(warn('机制模板详情异常'));
    const pageErrors=Object.entries(runtime.pageHealth||{}).filter(([,v])=>v.lastError);
    if(pageErrors.length)health.push(warn('页面采集异常 '+pageErrors.length+' 项'));

    const pageStats=keys.map(k=>{
      const f=pages[k]||{};
      const url=f.originalUrl||k;
      const assets=f.assetFiles||[];
      const i18n=f.i18nStrings?Object.keys(f.i18nStrings).length:0;
      return { url, label: pageLabel(url), assets: assets.length, text: (f.textContent||'').length, i18n };
    });
    const totalAssets=pageStats.reduce((sum,p)=>sum+p.assets,0);

    const section=title=>{console.log('---');console.log(title)};
    const gaps=items=>(items||[]).map(v=>v.from+'–'+v.to).join('、')||'无';
    const error=(label,value)=>{if(value)console.log('⚠️ '+label+'：'+warn(cleanLabel(value)))};
    const short=address=>String(address||'未知').slice(0,6)+'…'+String(address||'').slice(-4);
    const factoryLatest=fp.latestBlock??fp.safeLatestBlock??'-';
    const factoryScanned=fp.headLastScannedBlock??'-';
    const headLag=Number.isFinite(Number(factoryLatest))&&Number.isFinite(Number(factoryScanned))?Math.max(0,Number(factoryLatest)-Number(factoryScanned)):'-';
    if(fp.realtimeError??fp.lastError)health.push(warn('Factory 实时扫描异常'));
    if(typeof headLag==='number'&&headLag>20)health.push(warn('Factory 延迟 '+headLag+' 块'));
    for(const [name,h] of Object.entries(es.health||{}))if(h.lastError)health.push(warn('提前信号 '+name+' 异常'));
    const jobLabels={cow:'CoW 订单',assets:'资产配置',positions:'LP 仓位',balances:'余额',discovery:'Safe 关联发现',earlyRealtime:'提前信号实时扫描',earlyHistory:'提前信号历史补扫',earlyFast:'快速回执',registry:'金库实时扫描',registryHistory:'金库历史补扫'};
    const jobWarnings=[];
    for(const [name,job] of Object.entries(runtime.jobs||{})){
      if(job.stopped||!job.lastStartedAtMs)continue;
      const since=job.running?job.lastStartedAtMs:job.lastFinishedAtMs;
      const limit=Math.max(name==='discovery'?600000:name==='cow'?120000:60000,3*(job.intervalMs||0));
      if(since&&Date.now()-since>limit)jobWarnings.push((jobLabels[name]||name)+'已 '+Math.floor((Date.now()-since)/1000)+' 秒'+(job.running?'未完成':'未调度'));
    }
    for(const message of jobWarnings)health.push(warn(message));
    if(runtime.updatedAt&&Date.now()-Date.parse(runtime.updatedAt)>60000)health.push(warn('运行指标已停止更新'));
    const pendingFeed=runtime.registryPending;
    if(pendingFeed&&pendingFeed.status!=='disabled'){
      const age=Date.now()-(pendingFeed.lastTransactionAtMs||pendingFeed.connectedAtMs||0);
      if(pendingFeed.status!=='subscribed'||age>20000||pendingFeed.lastError)health.push(warn('Pending 交易流待恢复'));
    }
    if(runtime.pagePending)health.push(warn('页面待发 '+runtime.pagePending+' 条'));
    const coverage=runtime.sitePages,ui=runtime.publicUi;
    if(coverage?.overflow)health.push(warn('扩展页面达到容量上限'));
    if(coverage?.issues?.length)health.push(warn('扩展页面连续异常 '+coverage.issues.length+' 项'));
    if(ui?.failures>=3)health.push(warn('公开界面连续异常 '+ui.failures+' 次'));
    section('02｜📊 监控概览');
    if(runtime.updatedAt)console.log('运行指标采样：'+fmtTime(runtime.updatedAt));
    if(pendingFeed)console.log('Pending：'+pendingFeed.status+' · 有效交易 '+(pendingFeed.fullTransactions||0)+' · 最近交易 '+(pendingFeed.lastTransactionAtMs?fmtTime(pendingFeed.lastTransactionAtMs):'待接收')+' · 断流 '+(pendingFeed.stalls||0));
    console.log('状态：'+(health.length?warn('需要关注')+'｜'+health.join('｜'):ok('运行正常')));
    console.log('覆盖：页面 '+keys.length+' · 资源 '+totalAssets+' · 金库工厂 '+factoryItems.length+' · 链上金库 '+knownVaults.length);
    console.log('页面：'+(pageStats.map(p=>mdLink(p.label,p.url)).join(' · ')||'暂无快照'));
    if(coverage){
      console.log('扩展页面：成功 '+coverage.success+'/'+coverage.routes+' · 待检 '+coverage.pending+' · 异常 '+coverage.failed+' · 站点地图 '+coverage.sitemap);
      console.log('动态详情样本：'+coverage.samples+' 个 · 需浏览器渲染 '+coverage.renderTargets+' 个 · 渲染成功 '+coverage.rendered+' 个 · 待复核 '+(coverage.renderFailed||0)+' 个');
      for(const issue of (coverage.issues||[]).slice(0,3))console.log(warn('页面 '+cleanLabel(issue)));
    }
    if(ui)console.log('公开界面：'+(ui.issues?.length?'待复核 '+ui.issues.map(cleanLabel).join('、'):'正常')+' · 最近成功 '+(ui.lastSuccess?fmtTime(ui.lastSuccess):'暂无'));
    if(runtime.performance){
      const p=runtime.performance;
      console.log('进程 CPU '+(p.cpuPercent??'-')+'% · 事件循环额外延迟 P99 '+(p.loopExcessP99Ms??'-')+'ms · 飞书卡片分片确认 '+(p.delivery?.acknowledgedParts||0)+' · 最近确认 '+fmtTime(p.delivery?.lastAckAt));
      for(const [k,v] of Object.entries(p.timingsMs||{})) if(v.count)console.log(k+' 耗时 P50/P95/P99 '+[v.p50,v.p95,v.p99].join('/')+'ms · 样本 '+v.count);
    }
    if(runtime.rpc)console.log('RPC：请求 '+runtime.rpc.requested+' · 复用 '+runtime.rpc.reused+' · 冷却 '+runtime.rpc.cooled+' · 排队 '+runtime.rpc.queued+' · 本地预算等待 '+(runtime.rpc.budgetWaits||0)+' · 预算暂拒 '+(runtime.rpc.budgetRejected||0)+' · 上游429 '+(runtime.rpc.upstream429||0)+' · 拒绝 '+(runtime.rpc.denied||0)+' · 超时 '+(runtime.rpc.timeouts||0));

    section('03｜🪙 Factory 底池');
    const factoryStatus=(fp.realtimeError??fp.lastError)||wssNeedsAttention?'需要关注':wssStarting?'连接中':wss.status==='degraded'?'部分可用':typeof headLag==='number'&&headLag>20?'存在延迟':'运行正常';
    console.log('监控状态：'+(factoryStatus==='运行正常'?ok(factoryStatus):warn(factoryStatus))+' · '+mdLink('Factory 合约','https://bscscan.com/address/'+(fp.proxy||'0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0')));
    console.log('实时通道：'+wssStatus+'｜已订阅 '+wssSubscribed+'/'+wssConfigured+'｜最后事件 '+(wss.lastEventAt?fmtTime(wss.lastEventAt):'暂无'));
    console.log('HTTP 兜底：已扫 '+factoryScanned+'｜最新 '+factoryLatest+'｜延迟 '+headLag+' 块');
    console.log('短窗口回扫：'+backfillStatus);
    console.log('历史补扫进度：'+(fp.lastScannedBlock??'未知')+' / '+factoryScanned);
    error('实时扫描',fp.realtimeError??fp.lastError);
    error('历史补扫异常',fp.catchupError);error('实时通道异常',wss.lastError);error('短窗口回扫异常',wss.backfill?.lastError);
    console.log('资产数量：'+poolAssets.length+' 个｜支持创建 '+enabledPoolAssets+' 个｜暂停创建 '+pausedPoolAssets+' 个｜已停用 '+disabledPoolAssets+' 个');
    for(const [title,items] of [['✅ 支持创建',poolAssets.filter(v=>poolConfigured(v)&&!poolPaused(v))],['⏸️ 暂停创建',poolAssets.filter(poolPaused)],['⛔ 已停用',poolAssets.filter(v=>!poolConfigured(v))]]){
      if(!items.length)continue;
      console.log(title+'（'+items.length+'）');
      const links=items.map(v=>{const address=v.quoteToken||'';const name=/^0x0{40}$/i.test(address)?'BNB':(v.name||v.symbol||'名称同步中');const link=mdLink(name,'https://bscscan.com/address/'+address);return title.includes('已停用')?'~~'+link+'~~':link});
      for(let i=0;i<links.length;i+=4)console.log(links.slice(i,i+4).join(' · '));
    }
    if(!poolAssets.length)console.log('尚未发现已配置的 Factory 底池资产');

    section('04｜🏦 金库目录与注册');
    console.log('目录：可见 '+visibleFactories+' / 启用 '+enabledVisibleFactories+' / 总计 '+factoryItems.length+' · '+mdLink('Vault Portal','https://bscscan.com/address/'+registryAddress));
    for(const [index,v] of factoryItems.entries()){
      const factory=v.factory||v.address||'';
      console.log(String(index+1).padStart(2,'0')+'　'+(factory?mdLink(v.name||v.id||'未命名金库','https://bscscan.com/address/'+factory):cleanLabel(v.name||v.id||'未知金库'))+'｜状态 '+(v.enabled?ok('启用'):warn('停用'))+' / '+(v.showInCAStore?'可见':'隐藏')+'｜入口 '+(factory?vaultLink(factory):'-'));
    }
    console.log('扫描进度：已扫 '+lastBlock+'｜确认 '+safeLatest+'｜最新 '+latest+'｜延迟 '+lag+' 块');
    console.log('历史补扫：'+(registry.historyLastBlock??'无')+' / '+(registry.historyEndBlock??'无')+' · 待补 '+gaps(registry.realtimeGaps));
    error('实时查询异常',registry.lastError);error('历史查询异常',registry.historyError);
    console.log('已知链上金库：'+knownVaults.length+' 个');
    for(const addr of knownVaults)console.log(mdLink(short(addr),'https://bscscan.com/address/'+addr)+' · '+vaultLink(addr));

    console.log('金库 UI 模块：'+(vaultUi.enabled?'启用':'未启用')+' · 工厂 '+(vaultUi.factories||0)+' · 游标 '+(vaultUi.lastBlock??'未建立')+' · 延迟 '+(vaultUi.lag||0)+' 块');
    console.log('UI 待发：'+(vaultUi.pending||0)+' · 扫描 '+fmtTime(vaultUi.lastScanAt));
    error('金库 UI',vaultUi.error);

    section('05｜🛡️ 合约完整性');
    const integrityLag=Math.max(0,(ci.latestBlock||0)-(ci.httpRealtimeLastBlock||ci.latestBlock||0));
    const coreAge=Date.now()-(Date.parse(ci.lastCoreScanAt||'')||0);
    const coreLimit=Math.max(30000,Number(ci.coreIntervalMs||10000)*3);
    const integrityStatus=ci.lastError||staleChecks.length||integrityLag>50||ci.lastCoreScanAt&&coreAge>coreLimit?'需要关注':ci.lastCoreScanAt?'运行正常':'尚未建立';
    console.log('监控状态：'+(integrityStatus==='运行正常'?ok(integrityStatus):warn(integrityStatus)));
    console.log('合约目录：'+integrityCatalog+' 个｜已知资产 '+integrityAssets+' 个｜待发送变更 '+((ci.pendingChanges||[]).length)+' 项');
    console.log('精准地址 WSS：'+(wssStatusMap[integrityWss.status]||integrityWss.status||'尚未建立')+'｜已订阅 '+(Number(integrityWss.subscribedCount)||0)+'/'+(Number(integrityWss.configuredCount)||0));
    console.log('事件实时扫描：'+(ci.httpRealtimeLastBlock??'未建立')+' · 延迟 '+integrityLag+' 块 · 历史 '+(ci.httpEventLastBlock??'未建立')+' / '+(ci.eventHistoryEndBlock??'未知'));
    console.log('待补区间：'+gaps(ci.realtimeGaps));
    if(ci.historyAbandonments?.length) console.log('已放弃旧补扫：'+gaps(ci.historyAbandonments)+' · 未扫描；后续缺口仍自动补扫');
    console.log('核心校验：'+fmtTime(ci.lastCoreScanAt)+' · 扩展 '+fmtTime(ci.lastExtendedScanAt)+' · 代码 '+fmtTime(ci.lastCodeAuditAt));
    if(ci.lastCoreScanAt&&coreAge>coreLimit)console.log(warn('⚠️ 核心校验已 '+Math.floor(coreAge/1000)+' 秒未成功'));
    if(runtime.scans?.health)console.log('核验进度 '+Object.entries(runtime.scans.health).map(([k,v])=>k+' '+v).join(' · ')+' · 落后 '+runtime.scans.integrityLag+' 块');
    for(const [label,h] of Object.entries(ci.scanHealth||{}))if(h.lastError)console.log(warn('核验 '+label+' 连续失败 '+h.failures+' 次 · 最近成功 '+fmtTime(h.lastSuccessAt)));
    error('历史查询',ci.eventHistoryError);error('最近异常',ci.lastError);

    section('06｜✍️ Safe 提案');
    const safeStatus=sp.lastError?'部分异常':safeStates.length&&safeStates.every(v=>v.baselineEstablished)?'运行正常':'尚未建立';
    console.log('监控状态：'+(safeStatus==='运行正常'?ok(safeStatus):warn(safeStatus)));
    console.log('健康 Safe：'+healthySafes+'/'+safeStates.length+'｜跟踪中目标 '+activeSafeProposals.length+' 个｜待发送变更 '+((sp.pendingChanges||[]).length)+' 项');
    for(const [index,v] of safeStates.entries())console.log(String(index+1).padStart(2,'0')+'　'+mdLink(short(v.address),'https://app.safe.global/transactions/queue?safe=bnb:'+v.address)+'｜nonce '+(v.currentNonce??'未知')+'｜状态 '+(v.lastError||v.lastNonceError?warn('异常'):v.baselineEstablished?'基线完成':'等待基线'));
    if(sp.lastSuccessAt)console.log('最后成功：'+fmtTime(sp.lastSuccessAt));
    if(sp.apiQuota)console.log('Safe 月度额度：'+sp.apiQuota.remaining+'/'+sp.apiQuota.limit+' · 重置 '+fmtTime(sp.apiQuota.resetsAt));
    for(const [index,id] of (sp.apiAccountIds||[]).entries()){
      const account=sp.apiAccounts?.[id]||{};const next=account.apiNextAttemptAtMs||0;
      const quota=account.apiQuota;const state=quota?.remaining===0?warn('耗尽'):next>Date.now()?warn('冷却'):ok('可用');
      console.log('Key '+(index+1)+' · '+state+' · 剩余 '+(quota?quota.remaining+'/'+quota.limit:'待查询')+(next>Date.now()?' · 恢复 '+fmtTime(next):''));
    }
    if(sp.apiNextAttemptAtMs>Date.now())console.log('下次尝试：'+fmtTime(sp.apiNextAttemptAtMs));
    error('最近异常',sp.lastError);
    for(const p of executionPending.slice(0,3))error('执行补查 nonce '+p.nonce,p.executionError);

    section('07｜🔎 底池提前信号');
    console.log('实时扫描：'+(es.realtimeCursor??'未建立')+' · 最新 '+(es.latestBlock??'未知')+' · 候选资产 '+Object.keys(es.tokens||{}).length+' · 待推送 '+(es.pendingChanges||[]).length);
    console.log(es.historyPolicy?.enabled===false?'钱包资金历史：用户已停用；保留断点 '+(es.cursor??'未建立')+' / '+(es.historyEndBlock??'未知')+' · 实时缺口 '+gaps(es.realtimeGaps):'历史补扫：'+(es.cursor??'未建立')+' / '+(es.historyEndBlock??'未知')+' · 待补 '+gaps(es.realtimeGaps));
    if(runtime.publicPoolArchive?.count)console.log('公共池历史归档：'+runtime.publicPoolArchive.count+' 条 · 摘要 '+(runtime.publicPoolArchive.summarySentAt?fmtTime(runtime.publicPoolArchive.summarySentAt):'待送达'));
    if(Number.isInteger(runtime.miniApps?.catalog))console.log('小程序目录：'+runtime.miniApps.catalog+' 项 · '+(runtime.miniApps.lastError||runtime.miniApps.lastSuccess||'待检查'));
    const directory=runtime.miniApps?.directory;
    if(directory){
      const source=({api:'接口',page:'官网页面',cache:'沿用上次完整目录',none:'尚无可用目录'})[directory.source]||'待检查';
      const age=directory.ageMs==null?'暂无成功记录':Math.round(directory.ageMs/1000)+' 秒前更新';
      const recovery=directory.alerted&&!runtime.miniApps.lastError?' · 恢复观察中':'';
      console.log('目录来源：'+source+' · '+age+' · 连续失败 '+directory.failures+' 轮'+recovery);
      const rate=directory.requests?(100*directory.ok/directory.requests).toFixed(1)+'%':'暂无';
      const errors=Object.entries(directory.httpErrors||{}).map(([k,n])=>(k==='network'?'网络异常':'HTTP '+k)+' × '+n).join('，');
      console.log('本次运行目录请求：'+directory.ok+'/'+directory.requests+' 成功（'+rate+'） · 退避跳过 '+directory.skipped+' 轮'+(directory.durationMs==null?'':' · 上轮耗时 '+directory.durationMs+' ms')+(errors?' · '+errors:''));
      if(directory.retryAtMs>Date.now())console.log('目录最早重试：'+fmtTime(directory.retryAtMs));
    }
    for(const [key,e] of miniErrors.slice(0,3))error('小程序 '+key,(e.message||e)+(e.retryAtMs>Date.now()?' · 下次复查 '+fmtTime(e.retryAtMs):''));
    for(const [key,e] of detailErrors.slice(0,3))error('机制模板 '+key,e.message||e);
    for(const [url,e] of pageErrors.slice(0,3))error('页面 '+url,e.lastError);
    if(runtime.miniApps?.retiredErrors)console.log('已移除小程序历史异常：'+runtime.miniApps.retiredErrors+' 项已归档');
    const cowHealth=Object.entries(es.health||{}).filter(([name])=>name.startsWith('cow:')).map(([,h])=>h);
    const cowTimes=cowHealth.map(h=>Date.parse(h.lastSuccessAt||'')).filter(Number.isFinite);
    if(cowHealth.length)console.log('CoW 订单：'+cowHealth.length+' 个地址｜最近成功范围 '+(cowTimes.length?fmtTime(Math.min(...cowTimes))+' — '+fmtTime(Math.max(...cowTimes)):'暂无'));
    for(const message of jobWarnings)console.log(warn('⚠️ '+message));
    for(const [name,h] of Object.entries(es.health||{}))if(h.lastError)error(name,h.lastError+(h.nextAttemptAtMs>0?'；重试 '+fmtTime(h.nextAttemptAtMs):'；等待下轮检测'));
    console.log('---');
    console.log('更新时间：'+fmtTime(new Date()));
  " 2>/dev/null
  echo ""
  LASTPOLL="/root/monitor-suite/flap-monitor/lastpoll.txt"
  [ -f "$LASTPOLL" ] || LASTPOLL="/root/flap-monitor/lastpoll.txt"
  [ -f "$LASTPOLL" ] && echo "最后检测：$(cat "$LASTPOLL" | _monitor-format)"
  echo "快照更新：$(TZ=Asia/Shanghai date -r "$SNAP" '+%Y/%-m/%-d %H:%M:%S.%3N' 2>/dev/null)"
else
  echo ""
  echo "02｜数据状态"
  echo "快照：未找到"
  echo ""
  echo "更新时间：$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
fi
EOF

cat > "$BIN_DIR/cas-status" << 'EOF'
#!/bin/sh
echo "CAS20｜BSC Mainnet"
pm2 jlist 2>/dev/null | _pm2-proc-info cas20-monitor
exec node /root/monitor-suite/cas20-monitor/monitor.mjs --status
EOF

cat > "$BIN_DIR/cas-log" << 'EOF'
#!/bin/sh
LINES=${1:-80}
case "$LINES" in
  [1-9]|[1-9][0-9]|[1-9][0-9][0-9]|1000) ;;
  *) echo "用法：cas-log [1-1000]" >&2; exit 2 ;;
esac
pm2 logs cas20-monitor --lines "$LINES" --nostream 2>&1 | tac | _monitor-format
EOF

cat > "$BIN_DIR/cas-restart" << 'EOF'
#!/bin/sh
exec pm2 restart cas20-monitor
EOF

cat > "$BIN_DIR/cas-stop" << 'EOF'
#!/bin/sh
exec pm2 stop cas20-monitor
EOF

cat > "$BIN_DIR/fl-log" << 'EOF'
#!/bin/sh
LINES=${1:-80}
echo "====== flap-monitor 日志 (最近 ${LINES} 行, 倒序) ======"
echo "时间: $(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
PM2_HOME="${PM2_HOME:-/root/.pm2}"
echo "日志文件: $(ls -la $PM2_HOME/logs/flap-monitor-out*.log 2>/dev/null | awk '{print $NF, $5}' | head -1)"
echo "错误日志: $(ls -la $PM2_HOME/logs/flap-monitor-err*.log 2>/dev/null | awk '{print $NF, $5}' | head -1)"
echo "========================================="
pm2 logs flap-monitor --lines "$LINES" --nostream 2>&1 | tac | _monitor-format
EOF

cat > "$BIN_DIR/fl-restart" << 'EOF'
#!/bin/sh
echo "====== 重启 flap-monitor ======"
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 正在重启..."
pm2 restart flap-monitor
echo ""
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 重启完成，当前状态："
pm2 jlist 2>/dev/null | _pm2-proc-info flap-monitor --brief
echo "========================================="
EOF

cat > "$BIN_DIR/fl-stop" << 'EOF'
#!/bin/sh
pm2 stop flap-monitor
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] flap-monitor 已停止"
EOF

cat > "$BIN_DIR/fl-check" << 'EOF'
#!/bin/sh
echo "====== 触发 flap 全量检测 ======"
PID=$(pm2 pid flap-monitor 2>/dev/null)
if [ -n "$PID" ] && [ "$PID" != "0" ]; then
  kill -USR1 "$PID" || exit 1
  echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 已向 PID $PID 发送 SIGUSR1"
  echo "提示: 使用 fl-log 查看检测结果"
else
  echo "flap-monitor 未运行，使用 fl-restart 启动" >&2
  exit 1
fi
echo "========================================="
EOF

# Existing shortcut now signals the resident process instead of starting a second writer.
cat > "$BIN_DIR/fl-check-manual" << 'EOF'
#!/bin/sh
exec /usr/local/bin/fl-check
EOF

cat > "$BIN_DIR/bot-status" << 'EOF'
#!/bin/sh
echo "飞书机器人状态"
echo ""
echo "01｜运行状态"
pm2 jlist 2>/dev/null | _pm2-proc-info feishu-bot
echo ""
echo "02｜服务能力"
echo "模式：WebSocket 长连接｜无需公网 IP"
echo "能力：命令执行｜状态查询｜日志附件｜卡片交互｜AI 助手"
echo ""
echo "更新时间：$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
EOF

cat > "$BIN_DIR/bot-log" << 'EOF'
#!/bin/sh
LINES=${1:-80}
echo "====== feishu-bot 日志 (最近 ${LINES} 行, 倒序) ======"
echo "时间: $(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
echo "========================================="
pm2 logs feishu-bot --lines "$LINES" --nostream 2>&1 | tac | _monitor-format
EOF

cat > "$BIN_DIR/bot-restart" << 'EOF'
#!/bin/sh
echo "====== 重启 feishu-bot ======"
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 正在重启..."
pm2 restart feishu-bot
echo ""
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 重启完成，当前状态："
pm2 jlist 2>/dev/null | _pm2-proc-info feishu-bot --brief
echo "========================================="
EOF

cat > "$BIN_DIR/bot-stop" << 'EOF'
#!/bin/sh
pm2 stop feishu-bot
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] feishu-bot 已停止"
EOF

# 全局
cat > "$BIN_DIR/mon-status" << 'EOF'
#!/bin/sh
echo "Monitor Suite 状态总览"
echo ""
echo "01｜主机状态"
echo "主机：$(hostname)｜内核 $(uname -r)"
echo "负载：$(cat /proc/loadavg 2>/dev/null | awk '{print $1, $2, $3}' || echo '未知')"
echo ""
echo "02｜进程状态"
pm2 jlist 2>/dev/null | node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
  let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{
    try{
      const clean=d.replace(/\u001b\[[0-?]*[ -\/]*[@-~]/g,'').trim();
      const start=clean.indexOf('['),end=clean.lastIndexOf(']');
      const list=JSON.parse(start>=0&&end>=start?clean.slice(start,end+1):'[]');
      const statusText=(status)=>({
        online:'在线',
        stopped:'已停止',
        errored:'异常',
        launching:'启动中',
        stopping:'停止中',
        waiting:'等待中',
      }[status]||'未知');
      const services=[
        {name:'fourmeme-monitor', label:'Four.meme 监控', desc:'OpenFour + 多模块全面监控'},
        {name:'flap-monitor',     label:'Flap.sh 监控',   desc:'页面/metadata/合约完整性监控'},
        {name:'cas20-monitor',    label:'CAS20 监控',     desc:'发行开关与新代币'},
        {name:'feishu-bot',       label:'飞书交互机器人',   desc:'WebSocket 长连接'},
      ];
      for(const svc of services){
        const p=list.find(x=>x.name===svc.name);
        if(!p){console.log(svc.label+'｜未部署');continue}
        const env=p.pm2_env||{};
        const mem=p.monit?.memory?(p.monit.memory/1024/1024).toFixed(1)+'MB':'?';
        const cpu=(p.monit?.cpu??0)+'%';
        const up=env.pm_uptime?Math.floor((Date.now()-env.pm_uptime)/1000):0;
        const d=Math.floor(up/86400),h=Math.floor((up%86400)/3600),m=Math.floor((up%3600)/60);
        const upStr=d>0?d+'d '+h+'h '+m+'m':h+'h '+m+'m';
        const restarts=env.restart_time||0;
        console.log(svc.label+'｜'+statusText(env.status)+'｜PID '+String(p.pid)+'｜内存 '+mem+'｜CPU '+cpu+'｜运行 '+upStr+'｜重启 '+restarts+' 次');
      }
    }catch(e){console.log('  解析失败: '+e.message)}
  })
" 2>/dev/null
echo ""
# 快照摘要
echo "03｜数据摘要"
FM_SNAP="/root/monitor-suite/fourmeme-monitor/snapshot.json"
[ -f "$FM_SNAP" ] || FM_SNAP="/root/fourmeme-monitor/snapshot.json"
FL_SNAP="/root/monitor-suite/flap-monitor/snapshot.json"
[ -f "$FL_SNAP" ] || FL_SNAP="/root/flap-monitor/snapshot.json"
if [ -f "$FM_SNAP" ]; then
  node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
    const s=require('/root/monitor-suite/shared/snapshot-store.cjs').readStatusSnapshot('$FM_SNAP','fourmeme');
    const pools=(s.poolConfig||[]).length;
    const nets={};for(const p of s.poolConfig||[]){const n=p.networkCode||'?';nets[n]=(nets[n]||0)+1}
    const netStr=Object.entries(nets).map(([k,v])=>k+':'+v).join(' ');
    const pages=Object.keys(s.frontendPages||{}).length;
    const apis=Object.keys(s.apiStructure||{}).length;
    const templates=Object.keys(s.openFourTemplates||{}).length;
    const published=Object.values(s.openFourTemplates||{}).filter(t=>String(t?.status||'').toUpperCase()==='PUBLISHED').length;
    const ofMods=Object.keys((s.openFourModules||{}).byAddress||{}).length;
    const ofPresets=((s.openFourModules||{}).presetIds||[]).length;
    const sha=s.githubMonitor?.repos?'按仓库追踪':(s.githubSha||'-');
    const repos=Object.keys(s.githubMonitor?.repos||s.githubRepos||{}).length;
    const contracts=Object.keys(s.contractFingerprints||{}).length;
    const actor=s.chainActorMonitor?.realtime||s.chainActorMonitor||{};
    const actors=actor.actionActorCount??Object.values(actor.actors||{}).filter(a=>a&&a.actionWatched).length;
    if(s.fourmemeAddresses)console.log('独立地址实时游标 '+s.fourmemeAddresses.cursor+' · '+s.fourmemeAddresses.health?.status+' · 历史缺口 '+(s.fourmemeAddresses.realtimeGaps?.length||0)+' 段');
    const nfts=(s.onchainParams||{}).agentNftCount??'-';
    console.log('Four.meme');
    console.log('底池：'+pools+' 个（'+netStr+'）｜前端 '+pages+' 页面｜API '+apis+' 端点');
    console.log('OpenFour：模板 '+templates+' 个（PUBLISHED '+published+'）｜Preset '+ofPresets+'｜模块 '+ofMods);
    console.log('GitHub：'+sha+'｜仓库 '+repos+'｜合约 '+contracts+'｜创建者 '+actors+'｜AgentNFT '+nfts);
  " 2>/dev/null
  FM_LASTPOLL="/root/monitor-suite/fourmeme-monitor/lastpoll.txt"
  [ -f "$FM_LASTPOLL" ] || FM_LASTPOLL="/root/fourmeme-monitor/lastpoll.txt"
  if [ -f "$FM_LASTPOLL" ]; then
    echo "最后检测：$(cat "$FM_LASTPOLL" | _monitor-format)"
  fi
  echo "快照：$(TZ=Asia/Shanghai date -r "$FM_SNAP" '+%Y/%-m/%-d %H:%M:%S.%3N' 2>/dev/null)"
else
  echo "Four.meme"
  echo "快照：无（首次启动中）"
fi
if [ -f "$FL_SNAP" ]; then
  node -e "
  const displayText=require('/root/monitor-suite/shared/display-format.cjs').formatDisplayText;
  const print=console.log;console.log=(...values)=>print(...values.map(displayText));
    const s=require('/root/monitor-suite/shared/snapshot-store.cjs').readStatusSnapshot('$FL_SNAP','flap');
    const pages=Object.keys(s.pages||{}).length;
    const factories=Object.values(s.vaultFactories||{}).filter(v=>v&&v.showInCAStore).length;
    const registry=Object.keys((s.registryMonitor||{}).knownVaults||{}).length;
    console.log('');
    console.log('Flap.sh');
    console.log('页面：'+pages+' 个｜CAStore 金库工厂 '+factories+' 个｜链上金库 '+registry+' 个');
  " 2>/dev/null
  FL_LASTPOLL="/root/monitor-suite/flap-monitor/lastpoll.txt"
  [ -f "$FL_LASTPOLL" ] || FL_LASTPOLL="/root/flap-monitor/lastpoll.txt"
  if [ -f "$FL_LASTPOLL" ]; then
    echo "最后检测：$(cat "$FL_LASTPOLL" | _monitor-format)"
  fi
  echo "快照：$(TZ=Asia/Shanghai date -r "$FL_SNAP" '+%Y/%-m/%-d %H:%M:%S.%3N' 2>/dev/null)"
else
  echo ""
  echo "Flap.sh"
  echo "快照：无（首次启动中）"
fi
echo ""
# 磁盘和日志
node /root/monitor-suite/cas20-monitor/monitor.mjs --status || echo 'CAS20 快照读取失败'
echo "04｜磁盘占用"
FM_DIR="/root/monitor-suite/fourmeme-monitor"
[ -d "$FM_DIR" ] || FM_DIR="/root/fourmeme-monitor"
FL_DIR="/root/monitor-suite/flap-monitor"
[ -d "$FL_DIR" ] || FL_DIR="/root/flap-monitor"
FM_SIZE=$(du -sh "$FM_DIR" 2>/dev/null | awk '{print $1}' || echo '?')
FL_SIZE=$(du -sh "$FL_DIR" 2>/dev/null | awk '{print $1}' || echo '?')
PM2_HOME="${PM2_HOME:-/root/.pm2}"
LOG_SIZE=$(du -sh $PM2_HOME/logs 2>/dev/null | awk '{print $1}' || echo '?')
echo "Four.meme：$FM_SIZE｜Flap：$FL_SIZE｜PM2 日志：$LOG_SIZE"
echo ""
echo "更新时间：$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
EOF

cat > "$BIN_DIR/mon-log" << 'EOF'
#!/bin/sh
LINES=${1:-80}
echo "====== 项目日志 (每个进程最近 ${LINES} 行, 倒序) ======"
echo "时间: $(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')"
echo "========================================="
for service in fourmeme-monitor flap-monitor feishu-bot cas20-monitor; do
  pm2 logs "$service" --lines "$LINES" --nostream 2>&1 | tac | _monitor-format
done
EOF

cat > "$BIN_DIR/mon-restart" << 'EOF'
#!/bin/sh
echo "====== 重启全部进程 ======"
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 正在重启所有监控进程..."
pm2 restart fourmeme-monitor flap-monitor feishu-bot cas20-monitor || exit 1
echo ""
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 重启完成"
echo ""
pm2 jlist 2>/dev/null | _pm2-proc-info fourmeme-monitor --brief
pm2 jlist 2>/dev/null | _pm2-proc-info flap-monitor --brief
pm2 jlist 2>/dev/null | _pm2-proc-info feishu-bot --brief
pm2 jlist 2>/dev/null | _pm2-proc-info cas20-monitor --brief
echo "========================================="
EOF

cat > "$BIN_DIR/mon-stop" << 'EOF'
#!/bin/sh
pm2 stop fourmeme-monitor flap-monitor feishu-bot cas20-monitor || exit 1
echo "[$(TZ=Asia/Shanghai date '+%Y/%-m/%-d %H:%M:%S.%3N')] 全部进程已停止"
EOF

cat > "$BIN_DIR/fl-safe-api" << 'EOF'
#!/bin/sh
exec node /root/monitor-suite/shared/safe-api-setup.mjs "$@"
EOF

cat > "$BIN_DIR/mon-ai" << 'AIEOF'
#!/usr/bin/env node
// mon-ai — AI 模型管理命令（仅显示已配置 Key 的提供商）
const fs = require("fs");
const path = require("path");

// ── .env 加载 ──
const ENV_PATHS = ["/root/monitor-suite/.env", "/root/fourmeme-monitor/../.env"];
for (const envPath of ENV_PATHS) {
  if (fs.existsSync(envPath)) {
    try {
      for (const line of fs.readFileSync(envPath, "utf-8").split("\n")) {
        const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
        if (m && !(m[1] in process.env)) {
          process.env[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
        }
      }
    } catch {}
    break;
  }
}

function loadConfig() {
  const paths = [
    "/root/monitor-suite/ai-models.json",
    "/root/fourmeme-monitor/../ai-models.json",
  ];
  for (const p of paths) {
    try {
      if (fs.existsSync(p)) return { data: JSON.parse(fs.readFileSync(p, "utf-8")), path: p };
    } catch {}
  }
  console.log("  错误：未找到 ai-models.json");
  process.exit(1);
}

function resolveKey(raw) {
  if (!raw) return "";
  if (raw.startsWith("ENV:")) return process.env[raw.slice(4)] || "";
  return raw;
}

function getAvailable(providers) {
  return Object.entries(providers).filter(([, cfg]) => !!resolveKey(cfg.apiKey));
}

const arg = process.argv[2] || "";
const modelOverride = process.argv[3] || "";

if (!arg) {
  const { data, path: cfgPath } = loadConfig();
  const current = data.current || "(未设置)";
  const providers = data.providers || {};
  const available = getAvailable(providers);
  const p = providers[current];
  console.log("====== AI 模型管理 ======");
  console.log("");
  if (p && resolveKey(p.apiKey)) {
    console.log("当前: " + current + " (" + p.model + ") — " + (p.label || ""));
  } else {
    console.log("当前: (无可用提供商)");
  }
  console.log("");
  if (available.length === 0) {
    console.log("⚠ 未配置任何 API Key，请编辑 .env");
  } else {
    console.log("可用提供商（已配置 Key）:");
    for (const [name, cfg] of available) {
      const icon = name === current ? "●" : "○";
      const label = (cfg.label || "").padEnd(12);
      const model = cfg.model || "";
      const models = (cfg.models || []).slice(0, 4).join(", ");
      const fmt = cfg.format === "anthropic" ? " [Anthropic]" : "";
      console.log("  " + icon + " " + name.padEnd(12) + label + "当前: " + model + fmt);
      if (models) console.log("    " + "".padEnd(12) + "可选: " + models);
    }
  }
  console.log("");
  console.log("用法:");
  console.log("  mon-ai <提供商>              切换提供商");
  console.log("  mon-ai <提供商> <模型名>     切换并指定模型");
  console.log("  mon-ai list                 列出所有可用提供商");
  console.log("");
  console.log("配置文件: " + cfgPath);
  console.log("切换即时生效（5s 内），无需重启。");
  console.log("=========================================");
} else if (arg === "list") {
  const { data } = loadConfig();
  const available = getAvailable(data.providers || {});
  if (available.length === 0) {
    console.log("⚠ 无可用提供商（未配置 API Key）");
  } else {
    for (const [name, cfg] of available) {
      const models = (cfg.models || [cfg.model]).join(", ");
      console.log(name + " — " + (cfg.label || "") + " (当前: " + cfg.model + ", 可选: " + models + ")");
    }
  }
} else {
  const { data, path: cfgPath } = loadConfig();
  // 模糊匹配
  let providerName = arg;
  if (!data.providers[providerName]) {
    const match = Object.keys(data.providers).find(k => k.toLowerCase() === providerName.toLowerCase());
    if (match) providerName = match;
  }
  if (!data.providers[providerName]) {
    console.log("未知提供商: " + arg);
    const available = getAvailable(data.providers).map(([n]) => n);
    console.log("可用: " + (available.join(", ") || "(无，请先配置 API Key)"));
    process.exit(1);
  }
  const cfg = data.providers[providerName];
  if (!resolveKey(cfg.apiKey)) {
    console.log("⚠ " + providerName + " 未配置 API Key，无法切换");
    console.log("请在 .env 中设置对应的 Key 变量");
    process.exit(1);
  }
  data.current = providerName;
  if (modelOverride) {
    data.providers[providerName].model = modelOverride;
  }
  fs.writeFileSync(cfgPath, JSON.stringify(data, null, 2), "utf-8");
  const model = modelOverride || cfg.model;
  console.log("[" + require('/root/monitor-suite/shared/display-format.cjs').formatBeijingTime() + "] 已切换为: " + providerName + " (" + model + ") — " + (cfg.label || ""));
  if (cfg.models && cfg.models.length > 1) {
    console.log("可选模型: " + cfg.models.join(", "));
  }
  console.log("已即时生效，无需重启。");
  console.log("=========================================");
}
AIEOF

cat > "$BIN_DIR/mon-help" << 'HELPEOF'
#!/bin/sh
cat << 'INNER'
╔══════════════════════════════════════════════════════╗
║            Monitor Suite 快捷命令                    ║
╚══════════════════════════════════════════════════════╝

── 全局 (mon-*) ─────────────────────────────────────
  mon-status          所有进程 + 数据摘要 + 磁盘占用
  mon-log [N]         所有进程日志（默认 80 行, 倒序）
  mon-restart         重启全部进程
  mon-stop            停止全部进程
  mon-ai              查看/切换 AI 模型（支持 10+ 模型，动态配置）
  mon-help            显示此帮助

── fourmeme (fm-*) ──────────────────────────────────
  fm-status           进程 + OpenFour/底池/前端/API/GitHub/合约/链上/创建者数据摘要
  fm-log [N]          日志（默认 80 行, 倒序）
  fm-restart          重启
  fm-stop             停止
  fm-check            SIGUSR1 触发全量检测

── flap (fl-*) ──────────────────────────────────────
  fl-status           进程 + 页面/资源/i18n 摘要
  fl-safe-api         逐个隐藏录入 Safe API Key，空回车保存并生效
  fl-log [N]          日志（默认 80 行, 倒序）
  fl-restart          重启
  fl-stop             停止
  fl-check            SIGUSR1 触发检测
  fl-check-manual     fl-check 兼容别名

── CAS20 (cas-*，飞书与服务器终端) ─────────────────
  cas-status          进程、最近扫描、订阅和队列状态
  cas-log [N]         日志（默认 80 行，1–1000 行，倒序）
  cas-restart         单独重启 CAS20
  cas-stop            单独停止 CAS20

── feishu-bot (bot-*) ───────────────────────────────
  bot-status          进程 + 端口状态
  bot-log [N]         日志（默认 80 行, 倒序）
  bot-restart         重启
  bot-stop            停止

── 飞书 bot 内置指令 ────────────────────────────────
  help / ai <问题> / history [N]
  route list / add / ignore，管理命令限项目状态、日志、检查、重启与停止

══════════════════════════════════════════════════════
INNER
HELPEOF

# 给所有命令加执行权限
chmod +x "$BIN_DIR"/fm-* "$BIN_DIR"/fl-* "$BIN_DIR"/bot-* "$BIN_DIR"/mon-* "$BIN_DIR"/cas-{status,log,restart,stop}

# 清理旧版 alias 文件（如果存在）
rm -f /etc/profile.d/monitor-aliases.sh

echo ""
echo "========================================="
echo "  安装完成"
echo "========================================="
echo ""
pm2 status
echo ""
echo "输入 mon-help 查看所有快捷命令"
echo "（飞书 bot 仅支持 help 列出的项目管理命令）"
echo ""
