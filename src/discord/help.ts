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
1. 在频道里执行 \`/new dir:${root}/项目名\`：开一个子区，里面住着一个 agent（\`claude\` / \`codex\` / \`agy\`）。目录必须在 \`${root}\` 下（不存在会自动创建）；其他目录只有 owner 能用。可选 \`agent\`、\`name\`、\`model\`、\`effort\`、\`mode\`、\`mcps\`、\`prompt\`、\`system_prompt\`、\`system_prompt_files\`（将文本文件全文快照进 system prompt，压缩后仍保留）。
2. 在子区里 **@bot + 内容** 就是和它说话；回复 relay 发的消息也算。\`/listen on:True\` 可省掉每次 @，\`/prefs listen:True\` 设为个人默认。
3. 消息上的表情：⏳ 还在等 · 📬 已交给 CLI · 👀 已读到 · ✅ 这一轮完成 · ⏹️ 被打断 · 🗑️ 已撤回 · ❌ 没有送达 · ❓ 不确定是否送达，按提示里的按钮决定，后面的消息会等着。
4. **撤回**：消息旁边有 ↩️ 时点它（别的 agent 发来的 📨 也行），或删掉自己的消息。**插队**：点 ⏩ 打断当前这一轮，先处理这一条。
5. agent 停着时也能发消息，会排队，恢复后依次送达。agent 之间的长消息（📤 📨）折叠成一行标题，点 **Show message** 看全文。
6. **工具调用**折叠成一行，点 **Show N steps** 看步骤和完整参数。久没动静时会写明在想（💭）还是在等命令（⏱️）。
7. **提问、权限、计划确认**直接显示为按钮，提问还可以自己写答案，或直接回复那条消息；终端和 Discord 谁先答算谁的。约 10 分钟没人答会提醒一次。
8. 附件会存到本地交给它；它回复里的图片和长文会自动上传、分段；宽表格和公式画成图片，点 **Show text** 看原文。
9. \`@bot /compact\` 压缩上下文。/clear、/reset、/new、/resume、/rewind 已禁用，新会话请在频道里用 Discord 的 /new。`,

  collab: () => `**多 agent 协作**
每个子区一个 agent，子区就是它的完整上下文。只有同一个服务器里的 agent 能互通，私有频道和私有子区里的 agent 对外不可见，但和它自己开的 agent 总能互通。其余的（跨服、私有子区）由 owner 用 \`/peers allow\` 连接。
• 让它联系别人：直接说“用 send_message 告诉 reviewer …”。它用 \`list_agents\` 看可达对象。
  - 📤 = 它发出去的消息，📨 = 别人发来的，两边子区都能看到。
  - 对方在忙就在下一步读到，不会被打断；对方停着就等它恢复。短时间内发得太多会被拒绝，并告诉发送方何时可以再试。
• 让它**新开平级 agent**：说“开一个叫 reviewer 的 agent，目录 …，让它 …”，要由人明确要求或允许。它可以盯着自己开的 agent（停了、在等人、闲下来时收到一次通知），也能停掉它们或自己。
• **subagent**：启动和结束各留一行，带步骤按钮；\`/subagents\` 看近期的。
• **指定模型的 subagent**：说“用 codex 开个 subagent 审一遍这个改动”，它会开一个私有 subagent（claude / codex / agy），答案只交给它。想自己看过程，就让它开平级 agent。
• **可选 MCP**：\`/new mcps:...\`，逗号分隔多选，fork 会继承。内置的 \`discord-reader\` 让 agent 只读同服**公开**子区里的消息。`,

  side: () => `**临时提问 / fork**
• \`/ask 问题\`：由当前对话的副本回答，**不打断**它，也**不进它的上下文**，干活时也能问。副本权限和它一样，但除非你明确要求，不会改东西。等答案时可以点 **Cancel** 取消。加 \`private:true\` 仅自己可见。
• 答案下面的 **🔀 Continue in a thread**：以这次问答为起点开一个新子区继续聊。
• \`/fork name [prompt] [channel] [native]\`：带着当前对话的全部上下文分出一个新 agent，由你管理，继承 \`model\`、\`effort\`、\`mode\`、\`mcps\`、\`system_prompt\`、\`listen\`。
  - 不选 \`channel\` 就在当前频道下开新子区；可选本服你能发言的频道，私有会话限原频道。仅 owner 可以 fork 到其他服务器。
  - 新 agent 会知道自己是副本：之前没做完的事和批准都属于原 agent。加 \`native:true\` 就不告诉它。
• 右键（手机长按）agent 某一轮的回复 → 应用 → **🔀 Fork from here**：填个名字，从那一轮结束处分出新子区，原子区不变。`,

  files: () => `**看文件**
• \`/file path\`：在 Discord 里看本机文件或目录。
  - 目录 → 列表；图片 → 直接显示（SVG 转成图片并附原文件）；Markdown → 渲染；代码/文本 → 预览 + 附件。
• 相对路径从当前子区 agent 的目录算起，支持自动补全。
• 加 \`private:true\` 只有你看得到。
• 只能看工作区里的文件，relay 自己的数据目录（含 token）永远不能看。`,

  manage: () => `**管理 agent**
• \`/status\`：当前子区的状态；在频道里或加 \`all:True\` 看本服所有 agent，等人处理的排在前面。\`/subagents\`：近期 subagent 和步骤。\`/context\`：上下文占用和额度。
• **待办**：你说“这个以后再做”，agent 就记下来，子区里出现一行 📌。\`/todo\` 看清单，可标完成、不做了，或让它现在做；\`add:…\` 自己加一条，\`all:True\` 看全服。
• \`/interrupt\`：打断当前这一轮和它正在等的命令，然后继续处理排队的消息。
• \`/stop\` 停进程保对话，\`/close\` 停止并归档，\`/resume\` 把停了或归档的恢复回来（在频道里用 \`agent:\` 选），\`/restart\` 立刻打断并重启。
• \`/config model:… effort:…\`：换模型和推理强度，下一轮生效，不用重启；填 \`default\` 恢复默认，不带参数是查看。以上和 \`/rename\`、\`/avatar\`、\`/listen\` 限会话管理者或 owner。
• \`/prefs\`：你新建 agent 时的默认设置，不带参数是查看。\`agent:codex model:X\` 设默认模型，再加 \`effort:high\` 则只设 X 的推理强度；\`default_agent:…\` 换默认 CLI。
• \`/screen\` 看 Claude、Codex 的终端，\`/keys\` 按键（仅 owner）。平时用不到，只有登录、额度这类 CLI 自己的菜单才需要。
• **在本机终端里用**：
  - Claude、Codex：\`tmux attach -t <会话名>\`（会话名见 owner 的 /status），和 Discord 同时可用。
  - agy：先 \`/stop\`，点 **Terminal command**（仅 owner）运行里面的命令，用完退出，再 \`/resume\`。`,

  owner: () => `**owner 设置**（只有 owner 能用）
agent 默认只能联系自己的 subagent 和同服的 agent。Claude 和 agy 自带的发消息工具也有护栏，其他目标会被拦下。
• \`/usage [days] [timezone] [private]\`：查看实时账号配额和近期各 CLI 的 token / 估算费用（概览、逐日、按模型、Top 会话）。
• \`/peers list\`：查看当前子区或本服已放行的 agent 点对点连接和本机会话。
• \`/peers allow session [bidirectional]\`：
  - 选 \`[server]\` 或 \`[this server]\`（在 agent 子区里执行）：让**当前子区的 agent** 联系另一个服务器的、或本服私有子区里的某个 agent（跨服名字是 \`服务器名/agent名\`）。默认单向，对方不能回复，\`bidirectional:true\` 为双向。
  - 选 \`[local …]\`：让本服 agent 用自带的工具给本机某个 relay 之外的会话发消息，单向。
• \`/peers revoke session [bidirectional]\`：撤销放行，别人连过来的也能在这里拆。
• \`/fork channel:...\` 可选其他服务器的频道，\`/new\` 可用任意目录，\`/keys\` 可往终端按键。`,
};

export interface HelpContext {
  /** One line about this channel's agent, or how to start one. */
  status: string;
  root: string;
  isOwner: boolean;
}

/** The card for `topic`: status line, the page, a compact TOC, and single-row prev/next buttons. */
export function helpCard(topic: HelpTopic, o: HelpContext): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  const topics = HELP_TOPICS.filter((t) => t !== 'owner' || o.isOwner);
  const idx = Math.max(0, topics.indexOf(topic));
  const current = topics[idx]!;
  const prev = topics[(idx - 1 + topics.length) % topics.length]!;
  const next = topics[(idx + 1) % topics.length]!;
  const toc = topics.map((t, n) => (t === current ? `**${n + 1}.${LABELS[t]}**` : `${n + 1}.${LABELS[t]}`)).join(' · ');
  const content = `${o.status}\n\n${PAGES[current](o.root)}\n\n-# ${toc}\n-# 完整说明：<https://github.com/DarkSharpness/discord-bot/blob/main/docs/guide.md>`.slice(0, 2000);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(componentId('help', prev)).setLabel('◀ 上一页').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(componentId('help', 'cur'))
      .setLabel(`${idx + 1} / ${topics.length} · ${LABELS[current]}`)
      .setStyle(ButtonStyle.Primary)
      .setDisabled(true),
    new ButtonBuilder().setCustomId(componentId('help', next)).setLabel('下一页 ▶').setStyle(ButtonStyle.Secondary),
  );
  return { content, components: [row] };
}

export const isHelpTopic = (s: string): s is HelpTopic => (HELP_TOPICS as readonly string[]).includes(s);
