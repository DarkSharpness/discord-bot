// Writes a formula in plain Unicode, if that is possible without a loss:
// x_i^2 ≤ α becomes xᵢ² ≤ α. A formula that needs more than one line of
// characters has no such form.
import { TEXCLASS, type MmlNode } from 'mathjax-full/js/core/MmlTree/MmlNode.js';

const pairs = (from: string, to: string): Map<string, string> => {
  const target = [...to];
  return new Map([...from].map((char, i) => [char, target[i]!]));
};
const SUBSCRIPT = pairs('0123456789+-−=()aehijklmnoprstuvxβγρφχ', '₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓᵦᵧᵨᵩᵪ');
const SUPERSCRIPT = pairs(
  '0123456789+-−=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVWβγδθφχ′″∗∘',
  '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂᵝᵞᵟᶿᵠᵡ′″*°');

/** Letters of these styles are characters of their own; some of them are older than the rest. */
const SCRIPT = { upper: 0x1d49c, lower: 0x1d4b6, other: pairs('BEFHILMRego', 'ℬℰℱℋℐℒℳℛℯℊℴ') };
const STYLES: Record<string, typeof SCRIPT> = {
  'double-struck': { upper: 0x1d538, lower: 0x1d552, other: pairs('CHNPQRZ', 'ℂℍℕℙℚℝℤ') },
  script: SCRIPT,
  '-tex-calligraphic': SCRIPT,
  bold: { upper: 0x1d400, lower: 0x1d41a, other: new Map() },
};

/** There is no such form. */
class None extends Error {}

function styled(text: string, variant: unknown): string {
  if (!variant || variant === 'normal' || variant === 'italic') return text;
  const style = STYLES[String(variant)];
  if (!style) throw new None();
  return [...text].map((char) => {
    const code = char.charCodeAt(0);
    const letter = style.other.get(char)
      ?? (/^[A-Z]$/.test(char) ? String.fromCodePoint(style.upper + code - 65) : /^[a-z]$/.test(char) ? String.fromCodePoint(style.lower + code - 97) : undefined);
    if (!letter) throw new None();
    return letter;
  }).join('');
}

function script(node: MmlNode | undefined, to: Map<string, string>): string {
  if (!node) return '';
  return [...write(node, true)].map((char) => {
    const small = to.get(char);
    if (!small) throw new None();
    return small;
  }).join('');
}

/** One symbol, number or name, to which a script or a root clearly belongs. */
function single(node: MmlNode): string {
  const text = write(node, true);
  const inner = (n: MmlNode): MmlNode => (n.childNodes.length === 1 && !n.isToken ? inner(n.childNodes[0] as MmlNode) : n);
  if (!text || !inner(node).isToken) throw new None();
  return text;
}

/** `tight`: without spaces around operators, as within a script. */
function write(node: MmlNode, tight: boolean): string {
  const child = (n: number) => node.childNodes[n] as MmlNode | undefined;
  switch (node.kind) {
    case 'math': case 'mrow': case 'inferredMrow': case 'TeXAtom': case 'mstyle': return sequence(node.childNodes as MmlNode[], tight);
    case 'mspace':
      if (node.attributes.getExplicit('linebreak')) throw new None();
      return parseFloat(String(node.attributes.get('width'))) > 0 && !tight ? ' ' : '';
    case 'mi': case 'mn': case 'mo': case 'mtext':
      return styled((node as unknown as { getText(): string }).getText(), node.attributes.getExplicit('mathvariant')).replace(/\u00A0/g, ' ').replace(/∣/g, '|');
    case 'msub': return single(child(0)!) + script(child(1), SUBSCRIPT);
    case 'msup': return single(child(0)!) + script(child(1), SUPERSCRIPT);
    case 'msubsup': return single(child(0)!) + script(child(1), SUBSCRIPT) + script(child(2), SUPERSCRIPT);
    // The limits of a sum. Accents have the same form, but not over an operator.
    case 'munder': case 'mover': case 'munderover': {
      if (!child(0)!.attributes.get('movablelimits')) throw new None();
      const over = node.kind === 'mover' ? child(1) : child(2);
      return single(child(0)!) + script(node.kind === 'mover' ? undefined : child(1), SUBSCRIPT) + script(over, SUPERSCRIPT);
    }
    case 'msqrt': return `√${single(child(0)!)}`;
    default: throw new None();
  }
}

function sequence(nodes: readonly MmlNode[], tight: boolean): string {
  let out = '';
  for (const node of nodes) {
    const text = write(node, tight);
    const operator = node.coreMO?.() ?? node;
    const between = !tight && (node.texClass === TEXCLASS.REL || node.texClass === TEXCLASS.BIN);
    if (text === '\u2061') continue; // "log" is applied to what follows
    if (between) out += ` ${text} `;
    else if (!tight && node.texClass === TEXCLASS.PUNCT && operator.kind === 'mo') out += `${text} `;
    // Names such as "log" and large operators stand apart from letters and digits.
    else if (!tight && node.texClass === TEXCLASS.OP) out += `${/[\p{L}\p{N})\]]$/u.test(out) ? ' ' : ''}${text}\u2061`;
    else out += (out.endsWith('\u2061') && /^[\p{L}\p{N}√∑∏∫]/u.test(text) ? ' ' : '') + text;
  }
  return out;
}

export function plainMath(root: MmlNode): string | undefined {
  try {
    return write(root, false).replace(/\u2061|[\u2062-\u2064]/g, '').replace(/\s+/g, ' ').trim() || undefined;
  } catch (error) {
    if (error instanceof None) return undefined;
    throw error;
  }
}
