export const languages = { en: 'English', zh: '中文', ja: '日本語' };

export function normalizeLanguage(value) {
  return Object.hasOwn(languages, value) ? value : 'en';
}

const copy = {
  'Hide the desktop overlay temporarily': ['点击暂隐桌面悬浮', 'クリックしてデスクトップ表示を一時的に隠す'],
  'Show the desktop overlay': ['点击开启桌面悬浮', 'クリックしてデスクトップ表示をオンにする'],
  'Show the desktop pet': ['点击显示桌宠', 'クリックしてデスクトップペットを表示する'],
  'Settings': ['设置', '設定'],
  'Close': ['关闭', '閉じる'],
  'Sidebar': ['侧边栏', 'サイドバー'],
  'General': ['通用', '一般'],
  'Show Desktop Controls': ['显示桌宠控件', 'デスクトップ操作を表示'],
  'Show Context Card': ['显示上下文卡片', 'コンテキストカードを表示'],
  'Context Ring Readout': ['上下文圆盘主读数', 'コンテキストメーターの主表示'],
  'Percentage': ['百分比', '割合'],
  'Tokens': ['Token 数', 'トークン数'],
  'Gemini · 5h': ['Gemini · 5 小时', 'Gemini · 5 時間'],
  'Gemini · Weekly': ['Gemini · 每周', 'Gemini · 週間'],
  'Claude / GPT · 5h': ['Claude / GPT · 5 小时', 'Claude / GPT · 5 時間'],
  'Claude / GPT · Weekly': ['Claude / GPT · 每周', 'Claude / GPT · 週間'],
  'Details': ['明细', '詳細'],
  'Default model': ['默认模型', '既定のモデル'],
  'Conversation Messages': ['对话消息', '会話メッセージ'],
  'Agent Replies': ['智能体回复', 'エージェントの応答'],
  'Tool Calls': ['工具调用', 'ツール呼び出し'],
  'System & Extensions': ['系统提示与扩展', 'システム指示と拡張機能'],
  '{category}: {tokens} tokens ({percent}%)': ['{category}：{tokens} tokens（{percent}%）', '{category}：{tokens} トークン（{percent}%）'],
  'Cache hit {percent}% ({tokens})': ['缓存命中 {percent}% ({tokens})', 'キャッシュヒット {percent}%（{tokens}）'],
  'Cache {percent}%': ['缓存 {percent}%', 'キャッシュ {percent}%'],
  '{tokens} free': ['剩余 {tokens}', '残り {tokens}'],
  'Compacted {count} · Saved {tokens}': ['已压缩 {count} 次 · 省 {tokens}', '圧縮 {count} 回 · {tokens} 節約'],
  '{skills} skills · {mcp} MCP': ['{skills} 项技能 · {mcp} 个 MCP', 'スキル {skills} 件 · MCP {mcp} 件'],
  'Could not change the desktop toy.': ['无法切换桌面玩具。', 'デスクトップのおもちゃを切り替えられませんでした。'],
  'Actions': ['动作', 'アクション'],
  'Companion': ['看板娘', 'マスコット'],
  'Companion actions': ['看板娘动作', 'マスコットのアクション'],
  'Desktop Pet': ['桌宠', 'デスクトップペット'],
  'Desktop Display': ['桌面显示', 'デスクトップ表示'],
  'Pet': ['桌宠', 'ペット'],
  'Pet {name}': ['摸摸{name}', '{name}をなでる'],
  '{count} pets': ['摸了 {count} 次', 'なでた回数 {count} 回'],
  'Click to pet · Drag to move · Right-click for actions': ['点击摸头 · 拖动移动 · 右键打开菜单', 'クリックでなでる · ドラッグで移動 · 右クリックでメニュー'],
  'Click to pet & toggle rings · Drag to move · Right-click for actions': ['点击摸头并切换圆环 · 拖动移动 · 右键打开菜单', 'クリックでなでる・メーター切替 · ドラッグで移動 · 右クリックでメニュー'],
  'Always Show': ['常显', '常に表示'],
  'Click to Show': ['单击显示', 'クリックで表示'],
  'Hide': ['隐藏', '非表示'],
  'Show Pet': ['显示桌宠', 'ペットを表示'],
  'Show Quota Ring': ['显示额度圆盘', '利用枠メーターを表示'],
  'Show Context Ring': ['显示上下文圆盘', '文脈メーターを表示'],
  'Quota Ring': ['额度圆盘', '利用枠メーター'],
  'Quota': ['额度', '利用枠'],
  'CTX': ['上下文', '文脈'],
  'Language': ['语言', '言語'],
  'Auto': ['自动', '自動'],
  'Manual': ['手动', '手動'],
  'Auto · Follow Agent': ['自动 · 跟随智能体', '自動 · エージェントに連動'],
  'Auto · Follow Antigravity': ['自动 · 跟随 Antigravity', '自動 · Antigravity に連動'],
  'Resume Auto · Follow Agent': ['恢复自动 · 跟随智能体', '自動に戻す · エージェントに連動'],
  'Choose an action': ['选择动作', 'アクションを選ぶ'],
  '{count} active': ['{count} 项进行中', '{count} 件が実行中'],
  'Pinned: {action}': ['已固定：{action}', '固定中：{action}'],
  'Work States': ['工作状态', '作業中のしぐさ'],
  'Reactions & Specials': ['互动与特效', 'リアクション・特別演出'],
  'Chill & Vibes': ['休闲时刻', 'リラックス'],
  'Model Quotas': ['模型额度', 'モデルの利用枠'],
  'Refresh Quota': ['刷新额度', '利用枠を更新'],
  'Checking quotas…': ['正在查询额度…', '利用枠を確認中…'],
  'Quota unavailable': ['暂无额度数据', '利用枠の情報なし'],
  'Weekly limit': ['每周额度', '週間の上限'],
  '5h limit': ['5 小时额度', '5 時間の上限'],
  'Weekly': ['每周', '週間'],
  '5h': ['5 小时', '5 時間'],
  'Gemini Models': ['Gemini 模型', 'Gemini モデル'],
  'Claude and GPT models': ['Claude 和 GPT 模型', 'Claude と GPT のモデル'],
  'Reset due': ['等待重置', 'リセット待ち'],
  'Resets in {time}': ['{time}后重置', 'あと {time} でリセット'],
  'Ring': ['圆盘', 'メーター'],
  '{percent} remaining': ['剩余 {percent}', '残り {percent}'],
  'Show model quotas': ['展开模型额度', 'モデルの利用枠を表示'],
  'Context': ['上下文', 'コンテキスト'],
  'Context: {usage}': ['上下文：{usage}', 'コンテキスト：{usage}'],
  'Context: unavailable': ['暂无上下文数据', 'コンテキストの情報なし'],
  'Usage unavailable': ['暂无用量数据', '使用量の情報なし'],
  'Toggle context details': ['展开或收起上下文详情', 'コンテキストの詳細を切り替え'],
  'Play with toy': ['用玩具逗猫', 'おもちゃで遊ぶ'],
  'Lock Selected Action': ['锁定所选动作', '選択したアクションを固定'],
  'Always on Top': ['窗口置顶', '常に手前に表示'],
  'Quiet Bubbles': ['减少闲聊气泡', 'ひとりごとを控えめに'],
  'Play Toy': ['逗猫玩具', 'おもちゃで遊ぶ'],
  'Feed Tokens': ['投喂 Token', 'トークンをあげる'],
  'Feather Wand': ['羽毛逗猫棒', '猫じゃらし'],
  'Yarn Ball': ['毛线球', '毛糸玉'],
  'Put Away': ['收起玩具', 'おもちゃを片付ける'],
  'Automatic Bubbles': ['自动气泡', '自動でふきだしを表示'],
  'Sound Effects': ['音效', '効果音'],
  'Check for updates': ['检查新版本', 'アップデート確認'],
  'Check now': ['立即检查', '今すぐ確認'],
  'Checking for updates…': ['正在检查新版本…', 'アップデートを確認中…'],
  'You’re up to date.': ['已是最新版本。', '最新版です。'],
  'Update check failed.': ['检查失败。', 'アップデートを確認できませんでした。'],
  'New version {version}': ['发现新版本 {version}', '新バージョン {version}'],
  'Copy command': ['复制命令', 'コマンドをコピー'],
  'Copy update command': ['复制更新命令', '更新コマンドをコピー'],
  'Update command': ['更新命令', '更新コマンド'],
  'Release notes': ['发布说明', 'リリースノート'],
  'Ignore this version': ['忽略此版本', 'このバージョンを無視'],
  'Copied': ['已复制', 'コピーしました'],
  'Show Quota Card': ['显示额度卡片', '利用枠カードを表示'],
  'Layout Side': ['布局位置', 'レイアウト位置'],
  'Left': ['左侧', '左'],
  'Right': ['右侧', '右'],
  'Size': ['大小', 'サイズ'],
  'Small (60%)': ['小号（60%）', '小さめ（60%）'],
  'Compact (80%)': ['紧凑（80%）', 'コンパクト（80%）'],
  'Normal (100%)': ['标准（100%）', '標準（100%）'],
  'Large (120%)': ['放大（120%）', '大きめ（120%）'],
  'Extra Large (140%)': ['超大（140%）', '特大（140%）'],
  'Hide Desktop Window': ['隐藏桌面窗口', 'デスクトップウィンドウを隠す'],
  'Show Desktop Window': ['显示桌面窗口', 'デスクトップウィンドウを表示'],
  'Quit': ['退出', '終了'],
  'Desktop install command': ['桌宠安装命令', 'デスクトップペットのインストールコマンド'],
  'Copy desktop install command': ['复制桌宠安装命令', 'インストールコマンドをコピー'],
  'Copied. Run in a terminal.': ['已复制，请在终端运行', 'コピーしました。ターミナルで実行してください。'],
  'Pop speech bubble': ['戳破气泡', '吹き出しを割る'],
  'Could not close the desktop pet. Try its tray menu.': ['无法关闭桌宠，请试试菜单栏图标。', 'デスクトップペットを終了できませんでした。トレイメニューからお試しください。'],
  'Could not start the desktop pet. Try again.': ['无法启动桌宠，请重试。', 'デスクトップペットを起動できませんでした。もう一度お試しください。'],
  'Could not reach the desktop pet controls. Try again.': ['无法连接桌宠控制，请重试。', 'デスクトップペットを操作できませんでした。もう一度お試しください。'],
  'Could not change the desktop ring. Try again.': ['无法切换桌面圆盘额度，请重试。', 'デスクトップのメーターを切り替えられませんでした。もう一度お試しください。'],
  'Quota refresh could not reach Gemini-chan.': ['无法联系 Gemini-chan 刷新额度。', 'Gemini-chan に接続できず、利用枠を更新できませんでした。'],
  'Gemini-chan could not save the change.': ['Gemini-chan 没能保存这次修改。', 'Gemini-chan が変更を保存できませんでした。'],
  'Gemini-chan could not load its actions. Reopen the panel to try again.': ['动作加载失败，请重新打开面板。', 'アクションを読み込めませんでした。パネルを開き直してください。'],
  'Reconnecting to Gemini-chan…': ['正在重新连接 Gemini-chan…', 'Gemini-chan に再接続中…']
};

const actionCopy = {
  idle: ['待机', '待機'], thinking: ['思考', '考え中'], coding: ['写代码', 'コーディング'],
  reading: ['读资料', '読書中'], running: ['运行中', '実行中'], done: ['任务完成', '作業完了'],
  error: ['报错慌张', 'エラーであたふた'], low_quota: ['额度告急', '利用枠わずか'],
  petting: ['摸摸头', 'なでなで'], reset_hype: ['额度回满', '利用枠が回復'],
  searching: ['寻找线索', '調べ物'], sweat: ['赶工', '追い込み'], sleeping: ['打个盹', 'お昼寝'],
  coffee: ['咖啡时间', 'コーヒー休憩'], proud: ['得意一下', 'ドヤ顔'],
  music: ['听歌摇摆', '音楽にノる'], waiting: ['等一会儿', '待ち時間'],
  magic: ['星光魔法', '星の魔法'], spin: ['转个圈', 'ひと回り'], wave: ['挥手打招呼', '手を振る'],
  wrench: ['扳手修理', 'レンチで修理'], notes: ['记笔记', 'メモを取る'],
  brainstorm: ['灵光一闪', 'ひらめき'], dangling: ['悬空晃脚', 'ぶら下がる'],
  eat_tokens: ['吃 Token', 'トークンのおやつ'], edge_peek: ['贴边探头', '端からひょっこり'],
  holo_desk: ['全息工作台', 'ホログラム作業机'], holo_panels: ['悬浮面板', '空中パネル'],
  pout_turn: ['傲娇转身', 'ぷいっとそっぽ']
};

function entryFor(entries, language) {
  return entries?.[['zh', 'ja'].indexOf(language)];
}

export function t(language, key, values = {}) {
  return (entryFor(copy[key], language) ?? key)
    .replace(/\{(\w+)\}/g, (match, name) => values[name] ?? match);
}

export function actionLabel(language, action) {
  return entryFor(actionCopy[action?.id], language) ?? action?.label ?? 'Idle';
}

export function quotaName(language, name) {
  const normalized = name.replace('Claude & GPT', 'Claude / GPT');
  return Object.hasOwn(copy, normalized) ? t(language, normalized)
    : normalized.replace(/ · (Weekly|5h)$/, (_, period) => ' · ' + t(language, period));
}

export function contextTooltip(language, context) {
  return context?.details?.[0]
    ? t(language, 'Context: {usage}', { usage: context.details[0] })
    : t(language, 'Context: unavailable');
}

