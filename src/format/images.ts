import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import sharp from 'sharp';
import type { OutFile } from './render.ts';

/** Longest side of a rasterized SVG, in pixels. */
const TARGET_SIDE = 1600;

export const isSvg = (path: string) => extname(path).toLowerCase() === '.svg';

/**
 * Discord cannot preview SVG, so render it to PNG. Small drawings are scaled
 * up for legibility, and transparency is flattened onto white because most
 * SVGs assume a light page (black text vanishes on Discord's dark theme).
 * Returns null if the file cannot be rendered.
 */
export async function svgToPng(path: string): Promise<OutFile | null> {
  try {
    const svg = await readFile(path);
    const { width = 0, height = 0 } = await sharp(svg).metadata();
    const side = Math.max(width, height) || TARGET_SIDE;
    const density = Math.min(600, Math.max(72, (72 * TARGET_SIDE) / side));
    const png = await sharp(svg, { density }).flatten({ background: '#ffffff' }).png().toBuffer();
    return { attachment: png, name: basename(path, extname(path)) + '.png' };
  } catch {
    return null;
  }
}
