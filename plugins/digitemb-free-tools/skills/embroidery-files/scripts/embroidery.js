#!/usr/bin/env node
// DigitEMB stitch files: info | convert | preview (SVG) | pdf. Runs locally, sends nothing.
"use strict";
const fs = require("fs"), path = require("path");
const L = new Function(fs.readFileSync(path.join(__dirname, "lib.js"), "utf8") + "\nreturn DEEmb;")();
const [cmd, file, ...rest] = process.argv.slice(2);
const opt = n => { const i = rest.indexOf("--" + n); return i < 0 ? undefined : rest[i + 1]; };
const die = m => { console.error(m); process.exit(1); };
if (!["info", "convert", "preview", "pdf"].includes(cmd) || !file)
  die("usage: embroidery.js info|convert|preview|pdf FILE [--to dst|pes|jef|exp] [--out PATH]");
const buf = fs.readFileSync(file);
let e; try { e = L.read(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length), path.basename(file)); } catch (x) { die(x.message); }
const d = e.design, colors = L.drawColors(d, e.colors), stem = path.basename(file).replace(/\.[^.]+$/, "");
const info = { format: L.formatName(e), stitches: d.commands.filter(c => c[2] === L.CMD_STITCH).length,
  colorBlocks: d.colorChanges + 1, size: L.sizeText(d), fileHoldsColors: L.hasOwnColors(e.colors), hoop: L.hoopNote(L.needleBox(d).widthMm, L.needleBox(d).heightMm) };
function save(out, data) {
  if (path.resolve(out) === path.resolve(file)) die("Refusing to overwrite the source file.");
  if (fs.existsSync(out)) die(out + " already exists; give another --out.");
  fs.writeFileSync(out, data); console.log("saved " + out);
}
// pen-down line segments per color block, in 0.1 mm, y up
function runs() {
  const out = []; let block = 0, cur = null, prev = [0, 0];
  for (const c of d.commands) {
    if (c[2] === L.CMD_STITCH) { if (!cur) { cur = { block, pts: [prev] }; out.push(cur); } cur.pts.push(c); }
    else { cur = null; if (c[2] === L.CMD_COLOR_CHANGE) block++; }
    prev = c;
  }
  return out;
}
const css = k => colors[k % colors.length].css;
if (cmd === "info") console.log(JSON.stringify(info, null, 2));
if (cmd === "convert") {
  const to = String(opt("to") || "").toLowerCase();
  if (!L.FORMATS.includes(to)) die("--to must be one of " + L.FORMATS.join(", "));
  const bytes = L.convert(d, to, path.basename(file));
  const back = L.read(new Uint8Array(bytes).buffer, "x." + to);        // read the new file back before handing it over
  const cmp = L.compare(d, back.design);
  if (!cmp.same) die("The new file does not match the source stitches; nothing was saved.");
  save(opt("out") || path.join(path.dirname(file), stem + "." + to), Buffer.from(bytes));
}
if (cmd === "preview") {
  const w = Math.max(1, d.maxX - d.minX), h = Math.max(1, d.maxY - d.minY);
  const body = runs().map(r => `<polyline fill="none" stroke="${css(r.block)}" stroke-width="3" stroke-linecap="round" points="${r.pts.map(p => (p[0] - d.minX) + "," + (d.maxY - p[1])).join(" ")}"/>`).join("\n");
  save(opt("out") || stem + "-preview.svg", `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-20 -20 ${w + 40} ${h + 40}" width="1000">\n${body}\n</svg>\n`);
}
if (cmd === "pdf") {
  const W = 612, H = 792, M = 48, w = Math.max(1, d.maxX - d.minX), h = Math.max(1, d.maxY - d.minY), s = Math.min((W - 2 * M) / w, 520 / h);
  const rgb = k => css(k).match(/[0-9a-f]{2}/gi) && css(k)[0] === "#" ? css(k).slice(1).match(/../g).map(x => (parseInt(x, 16) / 255).toFixed(3)).join(" ")
    : css(k).match(/\d+/g).slice(0, 3).map(x => (x / 255).toFixed(3)).join(" ");
  const clean = t => String(t).replace(/×/g, "x").replace(/[^\x20-\x7e]/g, "?").replace(/[\\()]/g, "\\$&");
  let g = "1 J 1 j 0.8 w\n";
  for (const r of runs()) g += `${rgb(r.block)} RG ` + r.pts.map((p, i) => `${(M + (p[0] - d.minX) * s).toFixed(1)} ${(200 + (p[1] - d.minY) * s).toFixed(1)} ${i ? "l" : "m"}`).join(" ") + " S\n";
  const lines = [path.basename(file), "Format: " + info.format, "Stitches: " + info.stitches, "Color blocks: " + info.colorBlocks, "Size: " + info.size,
    info.fileHoldsColors ? "Colors are from the file palette; check against real thread." : "This file holds no thread colors; colors shown are stand-ins."];
  lines.forEach((t, i) => g += `BT /F1 ${i ? 10 : 14} Tf 0 g ${M} ${160 - i * 18} Td (${clean(t)}) Tj ET\n`);
  const objs = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Kids[3 0 R]/Count 1>>",
    `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${W} ${H}]/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R>>`,
    `<</Length ${g.length}>>\nstream\n${g}endstream`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
  let out = "%PDF-1.4\n"; const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + at.map(a => String(a).padStart(10, "0") + " 00000 n \n").join("") + `trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${x}\n%%EOF\n`;
  save(opt("out") || stem + ".pdf", Buffer.from(out, "latin1"));
}
