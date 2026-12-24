// /help: a private guide card with one page per topic, switched by buttons.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { componentId } from './ui.ts';

export const HELP_TOPICS = ['start', 'collab', 'side', 'files', 'manage', 'owner'] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];

const LABELS: Record<HelpTopic, string> = {
  start: '快速上手',
  collab: '多 agent 协作',
  side: '临时提问 / fork',
  files: '看文件',
  manage: '管理 agent',
  owner: 'owner 设置',
};

const PAGES: Record<HelpTopic, (root: string) => string> = {
  start: (root) => `**快速上手**
1. 在频道里执行 \`/new dir:${root}/项目名\`：开一个子区，里面住着一个 agent（支持 \`claude\` / \`codex\` / \`agy\`，自带各自头像）。目录必须在 \`${root}\` 下（不存在会自动创建）；其他目录只有 owner 能用。可选 \`agent\`、\`name\`、\`model\`、\`mode\`、\`mcps\`（如 \`discord-reader\`）、\`prompt\`。
2. 在子区里 **@bot + 内容** 就是和它说话；回复 relay 发的消息也算。想省掉每次 @，可用 \`/listen on:True\` 或在 \`/prefs listen:True\` 设为个人默认。
3. 你的消息上的表情：⏳ 排队中 · 👀 已读到处理中 · ✅ 本轮回复完成 · 📤 命令已发送 · ❌ 拒绝 · ❓ 未确认，先查 /status 和 /screen
4. **撤回**：Claude 排队中的消息旁边会有 ⏳ 和 ↩️，点 ↩️（或删消息）即可撤回；已经 👀 就当作已发送。被限流挡在收件箱里的 📨 也可点 ↩️ 撤回。
5. **工具调用**：连续工具调用折叠成一行；点 **Show N steps** 打开单条私密卡片（一级 Summary 简览 → 二级 Details 完整参数，支持翻页与 \`↩ Back to message\`）。
6. 附件（图片、文件）会存到本地交给它；它回复里的图片和长文会自动上传、分段。
7. 可用 \`@bot /compact\` 压缩上下文。原生 /clear、/reset、/new、/resume、/rewind 已禁用。新会话请在父频道执行 Discord 的 /new。
8. 需要确认权限时，会贴出终端画面和选项按钮，点按钮即可。`,

  collab: () => `**多 agent 协作**
每个子区一个 agent，子区就是它的完整上下文。默认**按 Discord 服务器严格隔离**，仅同服 agent 可互通（跨服需 owner 用 \`/peers allow\` 显式授权）。
• 让它联系别人：直接说“用 send_message 告诉 reviewer …”。它用 \`list_agents\` 看可达对象。
  - 📤 = 它发出去的消息，📨 = 别人发来的（两边子区可见）。
  - 发来的消息立即送进去，对方在忙就在下一步读到，不会打断（⏳ → 👀 → ✅）。触发滑动窗口限流时会排队等待，你说一句话立刻放行。
• 让它**新开平级 agent**：说“开一个叫 reviewer 的 agent，目录 …，让它 …”。仅在人在这一轮明确要求时允许；它也能停掉自己开的 agent 或干完活停掉自己。
• **可选 MCP（\`/new mcps:...\`）**：开新 agent 时可按需挂载可选 MCP（支持逗号分隔多选，\`/fork\` 自动继承）。内置 \`discord-reader\` 可让 agent 只读同服**公开** agent 子区的可见消息，并附带 \`session_id\` 与本地 \`transcript\` 路径（私有子区与跨服会话不可读）。
• **subagent 进度**：Claude / Codex / agy 的 subagent 启动和结束都会在子区留一行提示（带 \`Show N steps\`）；随时执行 \`/subagents\` 可私密查看所有运行中/近期 subagent 的实时进度并刷新。
• **指定模型的 subagent**：说“用 codex 开个 subagent 审一遍这个改动”，它会开一个私有 subagent（claude / codex / agy）。子区只显示开始和结束，答案只交给它。想自己看过程，就让它用 spawn_agent 开新 agent。`,

  side: () => `**临时提问 / fork**
• \`/ask 问题\`：由 fork 回答（agy 使用 plan 模式，无法保证系统级只读），**不打断**主会话、也**不进主上下文**，干活时也能问。加 \`private:true\` 仅自己可见。Claude、Codex、agy 均支持。
• 答案下面的 **🔀 Continue in a thread**：以这次问答为起点开一个新子区继续聊。
• \`/fork [name] [prompt] [channel]\`：带着当前对话的全部上下文分出一个新 agent（继承会话管理者、\`model\`、\`mode\`、\`mcps\`、\`listen\`）：
  - 不选 \`channel\` 就在当前频道下开新子区；
  - 选 \`channel\` 可选本服可见且允许在子区发言的频道，非 owner 的私有会话限原频道（仅 owner 可跨服 fork 到其他服务器的频道），新旧子区自动互链方便回看历史。
• 右键（手机长按）agent 某一轮回复 → 应用（Claude / Codex 支持）：
  - **🔀 Fork from here**：从那一轮结束处分出新子区，原子区不变。`,

  files: () => `**看文件**
• \`/file path\`：在 Discord 里看本机文件或目录。
  - 目录 → 列表；图片 → 直接显示（SVG 转成图片并附原文件）；Markdown → 渲染；代码/文本 → 预览 + 附件。
• 相对路径从当前子区 agent 的目录算起，支持自动补全。
• 加 \`private:true\` 只有你看得到。
• 只能看工作区里的文件，relay 自己的数据目录（含 token）永远不能看。`,

  manage: () => `**管理 agent**
• \`/status\`：查看当前子区或本服所有 agent 的状态。
• \`/subagents\`：私密查看当前 agent 运行中与近期的 subagent 进度（带刷新和步骤查看）。
• \`/context\`：查看上下文占用进度条、分类明细与账号额度（Claude / Codex / agy 均支持）。
• \`/prefs [listen]\`：查看或设置你的个人默认偏好（如新建 agent 时默认开启 \`/listen\`）。
• \`/listen on:True/False\`：切换当前子区免 @ 监听（\`//\` 开头不发给 agent；裸 \`/xxx\` 不发送，请用 \`@bot /xxx\`）。仅会话管理者或 owner 可改。
• \`/screen\`：看终端画面（私密）与按钮；\`/keys\` 与方向键等仅 owner；\`/interrupt\` 打断当前一轮。
• /kill 停进程保对话，/restart 恢复会话，/close 停止并归档。仅会话管理者或 owner 可用。
• /new 和 /restart 的 mode 可选 trusted（Claude auto，Codex 和 agy bypass）或 plan（Claude 和 agy 计划模式，Codex 只读）。跨 CLI 派生也继承档位，/status 可查看启动模式。
• \`/rename name\`：仅会话管理者或 owner 可改名（子区标题同步改，Discord 限每 10 分钟 2 次）。
• 本机看现场：\`tmux attach -t <🚀 消息里的会话名>\`。`,

  owner: () => `**owner 设置**（只有 owner 能用）
relay 给 Claude 原生 \`SendMessage\` 和 agy 原生 \`send_message\` 都装了 \`PreToolUse\` 护栏，默认只放行自己的 subagent 和同服 agent，拦截外部目标。
• \`/peers list\`：查看本服已放行的**跨服 relay agent（仅 MCP）**与**本地非 relay 会话（仅原生工具）**。
• \`/peers allow session [bidirectional]\`：
  - 选 \`[server]\` 跨服 agent：仅通过 Relay MCP 的 \`list_agents\` / \`send_message\` 互通（以 \`服务器名/agent名\` 标识），默认单向 \`→\`，\`bidirectional:true\` 开启双向 \`↔\`；
  - 选 \`[local claude]\` / \`[local agy]\`：单向放行原生消息工具。
• \`/peers revoke session [bidirectional]\`：撤销放行。
• \`/fork channel:...\`：仅 owner 可选择其他服务器的文字频道跨服 fork。`,
};

/** What differs in threads of the rewritten relay (docs/design.md). */
const NEW_PAGES: Partial<typeof PAGES> = {
  start: (root) => `**快速上手**
1. 在频道里执行 \`/new dir:${root}/项目名\`：开一个子区，里面住着一个 agent（\`claude\` / \`codex\` / \`agy\`）。目录必须在 \`${root}\` 下（不存在会自动创建）；其他目录只有 owner 能用。可选 \`agent\`、\`name\`、\`model\`、\`mode\`、\`mcps\`、\`prompt\`。
2. 在子区里 **@bot + 内容** 就是和它说话；回复 relay 发的消息也算。\`/listen on:True\` 可省掉每次 @，\`/prefs listen:True\` 设为个人默认。
3. 消息上的表情：⏳ 还在等 · 📬 已交给 CLI · 👀 已读到 · ✅ 这一轮完成 · ⏹️ 被打断 · 🗑️ 已撤回 · ❌ 没有送达 · ❓ 不确定是否送达，按提示里的按钮决定，后面的消息会等着。
4. **撤回**：消息旁边有 ↩️ 时点它（别的 agent 发来的 📨 也行），或删掉自己的消息。**插队**：点 ⏩ 打断当前这一轮，先处理这一条。
5. agent 停着时也能发消息，会排队，恢复后依次送达。agent 之间的长消息（📤 📨）折叠成一行标题，点 **Show message** 看全文。
6. **工具调用**折叠成一行，点 **Show N steps** 看步骤和完整参数。久没动静时会写明在想（💭）还是在等命令（⏱️）。
7. **提问、权限、计划确认**直接显示为按钮，也可以自己写答案；终端和 Discord 谁先答算谁的。约 10 分钟没人答会提醒一次。
8. 附件会存到本地交给它；它回复里的图片和长文会自动上传、分段；宽表格和公式画成图片，点 **Show text** 看原文。
9. \`@bot /compact\` 压缩上下文。/clear、/reset、/new、/resume、/rewind 已禁用，新会话请在频道里用 Discord 的 /new。`,

  manage: () => `**管理 agent**
• \`/status\`：当前子区或本服所有 agent 的状态，等人回答的排在前面。\`/subagents\`：近期 subagent 和步骤。\`/context\`：上下文占用和额度。
• \`/interrupt\`：打断当前这一轮和它正在等的命令，然后继续处理排队的消息。
• \`/kill\` 停进程保对话，\`/restart\` 恢复，\`/close\` 停止并归档。\`/restart\` 和 \`/new\` 的 \`mode\` 可选 trusted 或 plan。以上和 \`/rename\`、\`/avatar\`、\`/listen\` 限会话管理者或 owner。
• \`/prefs\`：你新建 agent 时的默认设置。
• \`/screen\` 看 Claude、Codex 的终端，\`/keys\` 按键（仅 owner）。平时用不到，只有登录、额度这类 CLI 自己的菜单才需要。
• **在本机终端里用**：
  - Claude、Codex：\`tmux attach -t <会话名>\`（会话名见 owner 的 /status），和 Discord 同时可用。
  - agy：先 \`/kill\`，点 **Terminal command**（仅 owner）运行里面的命令，用完退出，再 \`/restart\`。`,
};

export interface HelpContext {
  /** The thread's agent belongs to the rewritten relay. */
  rewrite?: boolean;
  /** One line about this channel's agent, or how to start one. */
  status: string;
  root: string;
  isOwner: boolean;
  channelId: string;
}

/** The card for `topic`: status line, the page, a compact TOC, and single-row prev/next buttons. */
export function helpCard(topic: HelpTopic, o: HelpContext): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  const topics = HELP_TOPICS.filter((t) => t !== 'owner' || o.isOwner);
  const idx = Math.max(0, topics.indexOf(topic));
  const current = topics[idx]!;
  const prev = topics[(idx - 1 + topics.length) % topics.length]!;
  const next = topics[(idx + 1) % topics.length]!;
  const toc = topics.map((t, n) => (t === current ? `**${n + 1}.${LABELS[t]}**` : `${n + 1}.${LABELS[t]}`)).join(' · ');
  const content = `${o.status}\n\n${((o.rewrite && NEW_PAGES[current]) || PAGES[current])(o.root)}\n\n-# ${toc}\n-# 完整说明：<https://github.com/DarkSharpness/discord-bot/blob/main/docs/guide.md>`.slice(0, 2000);
  const id = (page: string) => (o.rewrite ? componentId('help', page) : `relay:help:${o.channelId}:-:${page}`);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(id(prev)).setLabel('◀ 上一页').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(id('cur'))
      .setLabel(`${idx + 1} / ${topics.length} · ${LABELS[current]}`)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(true),
    new ButtonBuilder().setCustomId(id(next)).setLabel('下一页 ▶').setStyle(ButtonStyle.Secondary),
  );
  return { content, components: [row] };
}

export const isHelpTopic = (s: string): s is HelpTopic => (HELP_TOPICS as readonly string[]).includes(s);
