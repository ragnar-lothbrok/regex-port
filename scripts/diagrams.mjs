/**
 * Draws docs/diagrams/*.drawio as SVG files for the README and the docs pages.
 * It knows boxes, text and straight or bent arrows, which is all these diagrams use.
 * Save the files from draw.io uncompressed (File > Properties > Compressed: off).
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const dir = new URL('../docs/diagrams/', import.meta.url);
const plain = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#10;/g, '\n').replace(/&amp;/g, '&');
const attrs = (tag) => Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map(([, k, v]) => [k, plain(v)]));
const styleOf = (s = '') => Object.fromEntries(s.split(';').filter(Boolean).map((p) => (p.includes('=') ? [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)] : [p, '1'])));
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** A label is HTML: line breaks and bold lines are kept, other tags are dropped. */
const lines = (html = '') => html.split(/<br\s*\/?>/).map((l) => ({ bold: /<b>/.test(l), text: plain(l.replace(/<[^>]+>/g, '')) }));

export const render = (xml) => {
  if (!xml.includes('<mxGraphModel')) throw new Error('This file is compressed. Save it from draw.io with compression switched off.');
  const model = attrs(/<mxGraphModel[^>]*>/.exec(xml)[0]);
  const [w, h] = [Number(model.pageWidth), Number(model.pageHeight)];
  const name = attrs(/<diagram[^>]*>/.exec(xml)[0]).name;
  const cells = [...xml.matchAll(/<mxCell ([^>]*?)(?:\/>|>([\s\S]*?)<\/mxCell>)/g)].map(([, a, body = '']) => ({ ...attrs(a), body }));
  const boxes = new Map();
  for (const c of cells)
    if (c.vertex) {
      const g = attrs(/<mxGeometry[^>]*>/.exec(c.body)[0]);
      boxes.set(c.id, { x: Number(g.x ?? 0), y: Number(g.y ?? 0), w: Number(g.width), h: Number(g.height) });
    }
  const shapes = [];
  const labels = [];
  const text = (rows, x, y, anchor, size, color, halo, bold) =>
    rows.map((l, i) => `<text x="${x}" y="${y + i * (size + 4)}" text-anchor="${anchor}" font-size="${size}" fill="${color}"${bold || l.bold ? ' font-weight="600"' : ''}${halo ? ' stroke="#fff" stroke-width="4" stroke-linejoin="round" paint-order="stroke"' : ''}>${esc(l.text)}</text>`).join('');
  for (const c of cells) {
    const s = styleOf(c.style);
    const size = Number(s.fontSize ?? 12);
    const color = s.fontColor ?? '#1f2937';
    if (c.vertex) {
      const b = boxes.get(c.id);
      if (s.strokeColor !== 'none') shapes.push(`<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${s.rounded === '1' ? 7 : 0}" fill="${s.fillColor ?? '#fff'}" stroke="${s.strokeColor ?? '#000'}"${s.dashed === '1' ? ' stroke-dasharray="5 4"' : ''}/>`);
      const rows = lines(c.value);
      const [x, anchor] = s.align === 'left' ? [b.x + Number(s.spacingLeft ?? 2), 'start'] : s.align === 'right' ? [b.x + b.w - Number(s.spacingRight ?? 2), 'end'] : [b.x + b.w / 2, 'middle'];
      const y = s.verticalAlign === 'top' ? b.y + Number(s.spacingTop ?? 0) + size + 3 : b.y + b.h / 2 - ((rows.length - 1) * (size + 4)) / 2 + size * 0.36;
      (s.strokeColor === 'none' ? labels : shapes).push(text(rows, x, y, anchor, size, color, false, s.fontStyle === '1'));
    } else if (c.edge) {
      const points = [...c.body.matchAll(/<mxPoint[^>]*>/g)].map(([p]) => attrs(p));
      const at = (id, fx, fy, as) => {
        const b = boxes.get(id);
        const p = b ? null : points.find((q) => q.as === as);
        return b ? [b.x + b.w * Number(fx ?? 0.5), b.y + b.h * Number(fy ?? 0.5)] : [Number(p.x), Number(p.y)];
      };
      const line = [at(c.source, s.exitX, s.exitY, 'sourcePoint'), ...points.filter((p) => !p.as).map((p) => [Number(p.x), Number(p.y)]), at(c.target, s.entryX, s.entryY, 'targetPoint')];
      shapes.push(`<polyline points="${line.map((p) => p.map((v) => Math.round(v * 10) / 10).join(',')).join(' ')}" fill="none" stroke="${s.strokeColor ?? '#000'}"${s.dashed === '1' ? ' stroke-dasharray="5 4"' : ''}${s.endArrow === 'none' ? '' : ' marker-end="url(#a)"'}${s.startArrow === 'block' ? ' marker-start="url(#a)"' : ''}/>`);
      if (c.value) {
        // Halfway along the line, as draw.io does, then moved by the label's own offset.
        const parts = line.slice(1).map((p, i) => Math.hypot(p[0] - line[i][0], p[1] - line[i][1]));
        let left = parts.reduce((a, b) => a + b, 0) / 2;
        const i = parts.findIndex((l) => (left <= l ? true : ((left -= l), false)));
        const t = left / (parts[i] || 1);
        const off = points.find((p) => p.as === 'offset') ?? { x: 0, y: 0 };
        labels.push(text(lines(c.value), line[i][0] + (line[i + 1][0] - line[i][0]) * t + Number(off.x ?? 0), line[i][1] + (line[i + 1][1] - line[i][1]) * t + Number(off.y ?? 0) + 4, 'middle', size, color, true, false));
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" font-family="system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n<title>${esc(name)}</title>\n<defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0 0 10 5 0 10z" fill="#4b5563"/></marker></defs>\n<rect width="${w}" height="${h}" fill="#fff"/>\n${[...shapes, ...labels].join('\n')}\n</svg>\n`;
};

if (process.argv[1] === import.meta.filename)
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.drawio'))) {
    writeFileSync(new URL(f.replace(/\.drawio$/, '.svg'), dir), render(readFileSync(new URL(f, dir), 'utf8')));
    console.log(`docs/diagrams/${f.replace(/\.drawio$/, '.svg')}`);
  }
