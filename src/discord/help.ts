// /help: a private guide card with one page per topic, switched by buttons.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';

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
1. 在频道里执行 \`/new dir:${root}/项目名\`：开一个子区，里面住着一个 Claude。目录必须在 \`${root}\` 下（不存在会自动创建）；其他目录只有 owner 能用。可选 \`name\`、\`model\`、\`mode\`、\`prompt\`。
2. 在那个子区里 **@bot + 内容** 就是和它说话；回复 relay 发的消息也算。不 @ 的消息它看不到。
3. 你的消息上的表情：
 ⏳ 它在忙，消息在排队，还没读到
 👀 已经读到，正在处理
 ✅ 这一轮回复完了
4. **撤回**：排队中的消息旁边会有 ⏳ 和 ↩️，点一下 ↩️（或者删掉消息）就从队列里撤回；已经 👀 了就当作已发送。别的 agent 发来、被限流挡在收件箱里的 📨 也可以点 ↩️ 撤回。
5. 附件（图片、文件）会存到本地交给它。它回复里的图片和长文会自动上传、分段。
6. 发给 Claude 本身的指令写在 @bot 之后，例如 \`@bot /compact\`、\`@bot /clear\`（清空上下文，子区里会画一条分隔线）。\`/resume\` 会被拦截：Discord 里不能接本机的其他会话。
7. 它需要你确认权限时，会贴出终端画面和选项按钮，点按钮即可。`,

  collab: () => `**多 agent 协作**
每个子区一个 agent，子区就是它的完整上下文。同一个服务器里的 agent 可以互相联系，**不会跨服务器**。
• 让它联系别人：直接说"用 send_message 告诉 reviewer …"。它用 \`list_agents\` 看有谁。
 📤 = 它发出去的消息，📨 = 别人发来的（显示在两边子区里）。
 发来的消息立即送进去，对方在忙就在下一步读到，不会打断（⏳ → 👀 → ✅），和 Claude 原生 SendMessage 一样。每个子区 30 分钟内最多送进 6 条，超出的排队，窗口有空位自动继续；你说一句话会立刻放行。
• 让它**新开一个平级 agent**：说"开一个叫 reviewer 的 agent，目录 …，让它 …"。新 agent 有自己的子区，你可以进去直接和它聊。只有人在这一轮明确要求时它才能这么做。
• 它也能停掉自己开的 agent，或者干完活停掉自己；子区保留，\`/restart\` 可恢复。
• 它自己的 subagent 只在活动消息里占一行，由它自己调度。`,

  side: () => `**临时提问 / fork**
• \`/ask 问题\`：由一个只读的 fork 回答（能查文件，不能改），**不打断**它、也**不进它的上下文**，它正在干活时也能问。加 \`private:true\` 只有你看得到。
 fork 能看到到目前为止写下的对话，但看不到它此刻正在做的那一步。
• 答案下面的 **🔀 Continue in a thread**：以这次问答为起点开一个新子区继续聊。
• \`/fork [name] [prompt]\`：带着当前对话的全部上下文，分出一个新 agent（新子区）。
• 右键（手机长按）agent 某一轮的回复 → 应用：
 **🔀 Fork from here**：从那一轮结束的地方分出新子区，原子区不变。
 **⏪ Rewind to here**：原地回退到那一轮（只回退对话，不回退文件），之后 relay 发的消息会折叠。只有这个 agent 从没被 fork 过时可用，否则请用 Fork from here。Claude 和 Codex 都支持。
fork 出来的就是普通 agent：能聊、能 \`/rename\`、能 \`/close\`，原来的完全不受影响。`,

  files: () => `**看文件**
• \`/file path\`：在 Discord 里看本机文件或目录。
 目录 → 列表；图片 → 直接显示（SVG 会转成图片）；Markdown → 渲染；代码/文本 → 预览 + 附件。
• 相对路径从当前子区 agent 的目录算起；可以输入时自动补全。
• 加 \`private:true\` 只有你看得到。
• 只能看工作区里的文件，relay 自己的数据目录（含 token）永远不能看。`,

  manage: () => `**管理 agent**
• \`/status\`：这个服务器里所有 agent 和它们的状态。
• \`/context\`：它的上下文用了多少、各部分占多少（和 Claude 的 /context 一样，不打断它）。
• \`/screen\`：看它的终端画面（只有你看得到），带方向键、回车、Esc 按钮。
• \`/keys\` 和 \`/screen\` 的方向键等按钮：往终端里发按键，仅 owner。回答终端里弹出的菜单所有人都可以。\`/interrupt\`：打断它当前这一轮。
• \`/kill\`、\`/close\` 只有开这个 agent 的人或 owner 能用。
• \`/kill\`：停掉进程，对话保留；\`/restart\`：接着原来的对话重新启动。
• \`/listen on:True\`：这个子区里不用 @ 也会把消息交给 agent。以 \`//\` 开头的话不会发给它；不带 @ 的 \`/xxx\` 也不会（给 agent 发指令请用 \`@bot /xxx\`）。只有开这个 agent 的人或 owner 能开关。
• \`/rename name\`：改名（子区标题也会跟着改，Discord 限制每 10 分钟 2 次）。
• \`/close\`：停掉它并归档子区。relay 不会自己归档任何 agent。
• 本机看现场：\`tmux attach -t <🚀 消息里的会话名>\`。`,

  owner: () => `**owner 设置**（只有 owner 能用）
Claude 自带的 SendMessage 能联系本机所有 Claude 会话；relay 只放行它自己的 subagent 和本服务器的 agent，其他会被拦下并显示 🚫。
• \`/peers list\`：看这个服务器放行了哪些本机会话。
• \`/peers allow session\`：放行一个本机会话（按会话 id 精确匹配，自动补全会列出正在运行的）。
• \`/peers revoke session\`：撤销。
放行的会话不受守卫约束，它可以把消息再转给别的服务器的 agent，只放行你清楚用途的会话。`,
};

export interface HelpContext {
  /** One line about this channel's agent, or how to start one. */
  status: string;
  root: string;
  isOwner: boolean;
  channelId: string;
}

/** The card for `topic`: status line, the page, and buttons for the other topics. */
export function helpCard(topic: HelpTopic, o: HelpContext): { content: string; components: ActionRowBuilder<ButtonBuilder>[] } {
  const topics = HELP_TOPICS.filter((t) => t !== 'owner' || o.isOwner);
  const content = `${o.status}\n\n${PAGES[topic](o.root)}\n\n-# 完整说明：<https://github.com/DarkSharpness/discord-bot/blob/main/docs/guide.md>`.slice(0, 2000);
  const buttons = topics.map((t) =>
    new ButtonBuilder()
      .setCustomId(`relay:help:${o.channelId}:-:${t}`)
      .setLabel(LABELS[t])
      .setStyle(t === topic ? ButtonStyle.Primary : ButtonStyle.Secondary)
      .setDisabled(t === topic),
  );
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + 5)));
  return { content, components: rows };
}

export const isHelpTopic = (s: string): s is HelpTopic => (HELP_TOPICS as readonly string[]).includes(s);
