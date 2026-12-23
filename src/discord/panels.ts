import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { screenExcerpt, type MenuOption } from '../screen.ts';
import type { Post } from './poster.ts';

/** Buttons encode `relay:<action>:<channelId>:<handle>:<arg>`. */
export type PanelAction = 'key' | 'refresh' | 'restart' | 'fork' | 'help' | 'tools' | 'subagents' | 'stopsub';

export function buttonId(action: PanelAction, channelId: string, handle: string, arg = ''): string {
  return ['relay', action, channelId, handle, arg].join(':');
}

export function parseButtonId(id: string): { action: PanelAction; channelId: string; handle: string; arg: string } | null {
  const [prefix, action, channelId, handle, arg = ''] = id.split(':');
  if (prefix !== 'relay' || !action || !channelId || !handle) return null;
  return { action: action as PanelAction, channelId, handle, arg };
}

/** Named keys offered under every terminal view, with their tmux key names. */
export const CONTROL_KEYS: Record<string, { label: string; key: string }> = {
  up: { label: '↑', key: 'Up' },
  down: { label: '↓', key: 'Down' },
  enter: { label: 'Enter', key: 'Enter' },
  esc: { label: 'Esc', key: 'Escape' },
  tab: { label: 'Tab', key: 'Tab' },
};

/** A terminal snapshot with buttons for an open menu's options and common keys. */
export function terminalPanel(o: {
  channelId: string;
  handle: string;
  screen: string;
  token: string;
  menu: MenuOption[] | null;
  title: string;
  ping?: string[];
}): Post {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  const options = (o.menu ?? []).slice(0, 10);
  for (let i = 0; i < options.length; i += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        options.slice(i, i + 5).map((opt) =>
          new ButtonBuilder()
            .setCustomId(buttonId('key', o.channelId, o.handle, opt.key + '.' + o.token))
            .setLabel(`${opt.key}. ${opt.label}`.slice(0, 80))
            .setStyle(opt.key === '1' ? ButtonStyle.Primary : ButtonStyle.Secondary),
        ),
      ),
    );
  }
  rows.push(
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      ...Object.entries(CONTROL_KEYS).slice(0, 4).map(([name, k]) =>
        new ButtonBuilder().setCustomId(buttonId('key', o.channelId, o.handle, name + '.' + o.token)).setLabel(k.label).setStyle(ButtonStyle.Secondary),
      ),
      new ButtonBuilder().setCustomId(buttonId('refresh', o.channelId, o.handle)).setLabel('⟳').setStyle(ButtonStyle.Secondary),
    ),
  );
  const mention = o.ping?.map((id) => `<@${id}> `).join('') ?? '';
  const excerpt = screenExcerpt(o.screen, 30, 1700);
  return {
    content: `${mention}${o.title}\n\`\`\`\n${excerpt || ' '}\n\`\`\``,
    components: rows,
    ping: o.ping,
  };
}

export function restartButton(channelId: string, handle: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(buttonId('restart', channelId, handle)).setLabel(`Resume @${handle}`).setStyle(ButtonStyle.Primary),
  );
}
