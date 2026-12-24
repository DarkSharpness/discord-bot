// A message between agents appears in two threads, and each copy links to the
// other. The one that is posted first can only link to the other's thread; it gets
// the exact link once the other copy is there. That is all that can go missing.
export interface Copy {
  side: 'sent' | 'received';
  /** Link to this copy. */
  url: string;
  /** What it links to: the other copy, or its thread. */
  to: string;
  replace(old: string, by: string): Promise<void>;
}

const KEEP = 200;

export class Links {
  /** Copies whose counterpart is not posted yet, by the message's id. */
  private readonly single = new Map<string, Copy>();

  /** Link to the other copy, if it was posted already. */
  to(id: string, side: Copy['side']): string | undefined {
    const other = this.single.get(id);
    return other?.side === side ? other.url : undefined;
  }

  async posted(id: string, copy: Copy): Promise<void> {
    const other = this.single.get(id);
    if (!other || other.side === copy.side) {
      this.single.set(id, copy);
      if (this.single.size > KEEP) this.single.delete(this.single.keys().next().value!);
      return;
    }
    this.single.delete(id);
    for (const [one, its] of [[other, copy], [copy, other]] as const) {
      if (one.to !== its.url) await one.replace(`(${one.to})`, `(${its.url})`);
    }
  }
}

/** The same text whatever its links lead to. */
export const withoutLinks = (content: string): string => content.replace(/\(https:\/\/discord\.com\/channels\/[\d/]+\)/g, '()');
