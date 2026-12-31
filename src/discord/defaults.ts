// Which CLI, model and effort a new agent gets: what was asked for, else the person's own default, else the relay's.
// They are settled when it is created and kept on its record, so a default that changes later changes no agent.
import { findModel, refuseEffort, type Model } from '../core/backend.ts';
import type { Context } from './commands/context.ts';

type Sources = Pick<Context, 'config' | 'fleet' | 'settings'>;

export interface Chosen {
  model?: string;
  effort?: string;
}

/** What was typed, unless it is "default". */
export const given = (typed: string | undefined): string | undefined => (typed?.toLowerCase() === 'default' ? undefined : typed);

export const defaultAgent = ({ config, settings }: Omit<Sources, 'fleet'>, user: string): string =>
  settings.data.userPrefs[user]?.agent ?? config.defaultAgent;

const ownOf = ({ settings }: Omit<Sources, 'fleet'>, user: string | undefined, backend: string) =>
  user === undefined ? undefined : settings.data.userPrefs[user]?.agents?.[backend];

export const defaultModel = (s: Omit<Sources, 'fleet'>, user: string | undefined, backend: string): string | undefined =>
  ownOf(s, user, backend)?.model ?? s.config.defaults[backend]?.model;

/** An effort belongs to a model: the same level means something else on another one. */
function defaultEffort(s: Sources, user: string | undefined, backend: string, model: string): string | undefined {
  const all = s.config.defaults[backend];
  return ownOf(s, user, backend)?.efforts?.[model] ?? all?.efforts?.[model] ?? all?.effort;
}

/**
 * The model as the CLI expects it. Discord may submit the label of a suggestion ("name — description")
 * instead of its value, and older names contain the effort.
 */
function named(models: readonly Model[], typed: string): Chosen {
  const clean = typed.replace(/\s+[—–-]\s.*$/, '').trim();
  const known = findModel(models, typed);
  if (!known) return { model: clean };
  return { model: known.value, ...(known.label !== typed && known.value !== clean && { effort: clean.slice(known.value.length + 1) }) };
}

const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];

/** A default effort on a model that does not have it: the next lower one that it has. */
function fitting({ efforts = [] }: Model, wanted: string): string | undefined {
  return efforts.includes(wanted) ? wanted : LEVELS.slice(0, LEVELS.indexOf(wanted) + 1).findLast((level) => efforts.includes(level));
}

/** What is missing in `typed` comes from the defaults. Without any, it stays open and the CLI decides. */
export async function choose(s: Sources, user: string | undefined, backend: string, typed: Chosen): Promise<Chosen> {
  const models = await s.fleet.backend(backend).models().catch((): Model[] => []);
  const wanted = typed.model?.trim() || defaultModel(s, user, backend);
  const { model, effort: within } = wanted ? named(models, wanted) : {};
  let effort = typed.effort?.trim().toLowerCase() || within;
  if (effort) refuseEffort(models, model, effort);
  else if (model) {
    const [known, usual] = [findModel(models, model), defaultEffort(s, user, backend, model)];
    effort = known && usual ? fitting(known, usual) : usual;
  }
  return { ...(model && { model }), ...(effort && { effort }) };
}
