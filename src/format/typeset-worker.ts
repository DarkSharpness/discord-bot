// Typesets formulas with MathJax. It runs as a process of its own (typeset.ts),
// so that an expensive formula cannot stall the relay. Only the TeX packages
// `base` and `ams` are there: nothing in them loads files, makes links or
// defines macros.
import { mathjax } from 'mathjax-full/js/mathjax.js';
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js';
import type { MathDocument } from 'mathjax-full/js/core/MathDocument.js';
import { STATE } from 'mathjax-full/js/core/MathItem.js';
import type { MmlNode } from 'mathjax-full/js/core/MmlTree/MmlNode.js';
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js';
import { TeX } from 'mathjax-full/js/input/tex.js';
import 'mathjax-full/js/input/tex/ams/AmsConfiguration.js';
import { SVG } from 'mathjax-full/js/output/svg.js';
import type { Formula } from './formulas.ts';
import { plainMath } from './plain-math.ts';
import type { Typeset } from './typeset.ts';

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);

const document: MathDocument<unknown, unknown, unknown> = mathjax.document('', {
  InputJax: new TeX({
    packages: ['base', 'ams'], maxMacros: 500, maxBuffer: 5000,
    formatError: (_: unknown, error: Error) => { throw error; },
  }),
  OutputJax: new SVG({ fontCache: 'none' }),
});

/** Only shapes: whatever refers to something else is refused. */
const UNSAFE = /<(?!\/?(?:g|path|rect|line|svg|polygon|polyline|circle|ellipse|text|tspan)\b)|\b(?:xlink:)?href\s*=|\bon\w+\s*=|url\(/i;

function typeset({ tex, display }: Formula): Typeset | null {
  try {
    const root = document.convert(tex, { display, end: STATE.CONVERT }) as MmlNode;
    root.setTeXclass(null as never); // it has nothing before it
    const plain = plainMath(root);
    const svg = adaptor.firstChild(document.convert(tex, { display, em: 16, ex: 8, containerWidth: 1e6 }) as never) as never;
    const shapes = adaptor.innerHTML(svg);
    const [left, top, width, height] = adaptor.getAttribute(svg, 'viewBox').split(/\s+/).map(Number) as [number, number, number, number];
    if (UNSAFE.test(shapes) || ![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
    return { shapes, left, top, width, height, ...(plain && { plain }) };
  } catch {
    return null; // not LaTeX, or not the part of it that is supported
  }
}

let input = '';
for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
process.stdout.write(JSON.stringify((JSON.parse(input) as Formula[]).map(typeset)));
