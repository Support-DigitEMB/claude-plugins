// Raw RGBA file -> SVG with DigitEMB's tracer. Called by image.py.
"use strict";
const fs = require("fs"), path = require("path");
const make = new Function(fs.readFileSync(path.join(__dirname, "engine.js"), "utf8") + "\nreturn TracerEngine;")();
const [raw, w, h, opt, out] = process.argv.slice(2);
const E = make();
E.setPicture(new Uint8ClampedArray(fs.readFileSync(raw)), +w, +h);
const r = E.trace(JSON.parse(opt), () => {});
if (!r.layers.length) { console.error("Nothing to trace in this picture."); process.exit(1); }
const paths = r.layers.map((l, i) => `<path id="color-${i + 1}" fill="${l.hex}" fill-rule="evenodd" d="${l.d}"/>`).join("\n");
fs.writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(r.w)}" height="${Math.round(r.h)}" viewBox="0 0 ${Math.round(r.w)} ${Math.round(r.h)}">\n${paths}\n</svg>\n`, { flag: "wx" });
console.log(`saved ${out} (${r.layers.length} colors)`);
