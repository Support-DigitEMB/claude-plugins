/* Shared stitch-file library of the Embroidery File Converter and the Embroidery File Viewer (one file for both pages).
   PART 1 is a port of the site's own stitch-file code (readers for DST, PES, EXP, JEF; writers for the same four; the two palette
   tables). Only the type notes were removed: the logic is line for line the code the per-pair converters and per-format viewers run.
   tests/lib_tests.py proves it: same stitch lists as that code for every test file, and byte-identical DST, PES, JEF and EXP output.
   PART 2 is new for these two pages: file checks, the color list a file holds, drawing, a ZIP writer, a sample design.
   Coordinates: units of 0.1 mm, +y UP. DST, EXP and JEF store y the same way up; only PES (its PEC block) is y-down, so only the PES
   reader and writer turn y over. Screens flip y once when drawing. */
var DEEmb = (function () {
  "use strict";

  /* ================================================================== PART 1a: readers (port of stitch-formats.ts) */
  var CMD_STITCH = 0;
  var CMD_JUMP = 1;
  var CMD_COLOR_CHANGE = 2;

  /* Accumulates stitches/moves into runs, blocks and a flat command list. */
  class Builder {
    constructor() {
      this.x = 0;
      this.y = 0;
      this.minX = 0;
      this.maxX = 0;
      this.minY = 0;
      this.maxY = 0;
      this.stitchCount = 0;
      this.jumpCount = 0;
      this.colorChanges = 0;
      this.blocks = [];
      this.commands = [];
      this.block = [];
      this.run = [[0, 0]];
    }

    track() {
      if (this.x < this.minX) this.minX = this.x;
      if (this.x > this.maxX) this.maxX = this.x;
      if (this.y < this.minY) this.minY = this.y;
      if (this.y > this.maxY) this.maxY = this.y;
    }

    stitch(dx, dy) {
      this.x += dx;
      this.y += dy;
      this.track();
      this.stitchCount++;
      this.run.push([this.x, this.y]);
      this.commands.push([this.x, this.y, CMD_STITCH]);
    }

    jump(dx, dy) {
      this.x += dx;
      this.y += dy;
      this.track();
      this.jumpCount++;
      this.closeRun();
      this.commands.push([this.x, this.y, CMD_JUMP]);
    }

    colorChange(dx, dy) {
      if (dx === undefined) dx = 0;
      if (dy === undefined) dy = 0;
      this.x += dx;
      this.y += dy;
      this.colorChanges++;
      this.closeBlock();
      this.commands.push([this.x, this.y, CMD_COLOR_CHANGE]);
    }

    closeRun() {
      if (this.run.length > 1) this.block.push({ points: this.run });
      this.run = [[this.x, this.y]];
    }

    closeBlock() {
      this.closeRun();
      if (this.block.length) this.blocks.push(this.block);
      this.block = [];
    }

    finalize(format, label, version) {
      this.closeBlock();
      if (this.stitchCount === 0) return null;
      return {
        format: format,
        stitchCount: this.stitchCount,
        jumpCount: this.jumpCount,
        colorChanges: this.colorChanges,
        blocks: this.blocks,
        commands: this.commands,
        minX: this.minX,
        maxX: this.maxX,
        minY: this.minY,
        maxY: this.maxY,
        widthMm: Math.round(((this.maxX - this.minX) / 10) * 10) / 10,
        heightMm: Math.round(((this.maxY - this.minY) / 10) * 10) / 10,
        label: label,
        version: version,
        machineCount: this.stitchCount + this.jumpCount + this.colorChanges,
      };
    }
  }

  var signed8 = function (b) { return b > 127 ? b - 256 : b; };

  /* Detect and parse. `filenameOrExt` tells the formats without a signature apart (EXP has none; JEF only a plausible header). */
  function parseStitchFile(buf, filenameOrExt) {
    var name = filenameOrExt === undefined || filenameOrExt === null ? "" : filenameOrExt;
    var last = name.toLowerCase().split(".").pop();
    var ext = last === undefined || last === null ? "" : last;
    if (buf.byteLength > 16) {
      var head = new Uint8Array(buf, 0, 4);
      if (head[0] === 0x23 && head[1] === 0x50 && head[2] === 0x45 && head[3] === 0x53) {
        return parsePes(buf); // "#PES"
      }
    }
    if (ext === "exp") return parseExp(buf);
    if (ext === "jef") return parseJef(buf);
    if (ext === "dst") return parseDst(buf);
    // No extension hint: try DST (validates its ASCII header), then JEF.
    var d = parseDst(buf);
    return d !== null && d !== undefined ? d : parseJef(buf);
  }

  /* DST: 512-byte ASCII header, then 3-byte records. Movement bit table:
       b1: 7:y+1 6:y-1 5:y+9 4:y-9 3:x-9 2:x+9 1:x-1 0:x+1
       b2: 7:y+3 6:y-3 5:y+27 4:y-27 3:x-27 2:x+27 1:x-3 0:x+3
       b3: 7:jump 6:color-change 5:y+81 4:y-81 3:x-81 2:x+81 (1,0 always set)
     End record: 0x00 0x00 0xF3. */
  function parseDst(buf) {
    if (buf.byteLength < 512 + 3) return null;
    var bytes = new Uint8Array(buf);

    var headerText = asciiSlice(bytes, 0, 512);
    var laMatch = headerText.match(/LA:([^\r\x1a]*)/);
    var label = laMatch ? laMatch[1].trim() || null : null;
    if (!headerText.includes("ST:") && !laMatch) return null;

    var b = new Builder();
    for (var off = 512; off + 3 <= bytes.length; off += 3) {
      var b1 = bytes[off];
      var b2 = bytes[off + 1];
      var b3 = bytes[off + 2];
      if (b3 === 0xf3) break; // end of design

      var dx = 0;
      var dy = 0;
      if (b1 & 0x01) dx += 1;
      if (b1 & 0x02) dx -= 1;
      if (b1 & 0x04) dx += 9;
      if (b1 & 0x08) dx -= 9;
      if (b1 & 0x10) dy -= 9;
      if (b1 & 0x20) dy += 9;
      if (b1 & 0x40) dy -= 1;
      if (b1 & 0x80) dy += 1;
      if (b2 & 0x01) dx += 3;
      if (b2 & 0x02) dx -= 3;
      if (b2 & 0x04) dx += 27;
      if (b2 & 0x08) dx -= 27;
      if (b2 & 0x10) dy -= 27;
      if (b2 & 0x20) dy += 27;
      if (b2 & 0x40) dy -= 3;
      if (b2 & 0x80) dy += 3;
      if (b3 & 0x04) dx += 81;
      if (b3 & 0x08) dx -= 81;
      if (b3 & 0x10) dy -= 81;
      if (b3 & 0x20) dy += 81;

      if (b3 & 0x40) b.colorChange(dx, dy);
      else if (b3 & 0x80) b.jump(dx, dy);
      else b.stitch(dx, dy);
    }
    return b.finalize("dst", label, null);
  }

  /* PES: the stitches live in the PEC block inside the file. */
  function parsePes(buf) {
    var bytes = new Uint8Array(buf);
    var dv = new DataView(buf);
    if (bytes.length < 12) return null;
    var version = asciiSlice(bytes, 4, 8);
    var pecStart = dv.getUint32(8, true);
    if (pecStart <= 0 || pecStart + 528 >= bytes.length) return null;

    // PEC stitch bytes begin at +528 from the PEC block start: a 512-byte header (label, icon size, color list,
    // padding), then 16 bytes (0x00 0x00, 24-bit block length, 0x31 0xFF 0xF0, width, height, two constants).
    var i = pecStart + 528;
    var b = new Builder();

    // A long-form (0x80-flagged) delta is 12-bit signed, and carries jump/trim flags in bits 0x10/0x20 of its first
    // byte. A long delta WITHOUT those flags is just a large normal stitch.
    var readDelta = function () {
      if (i >= bytes.length) return null;
      var first = bytes[i++];
      if (first & 0x80) {
        if (i >= bytes.length) return null;
        var v = ((first & 0x0f) << 8) | bytes[i++];
        if (v & 0x800) v -= 0x1000;
        return { v: v, flags: first & 0x30 };
      }
      var v2 = first;
      if (v2 > 63) v2 -= 128;
      return { v: v2, flags: 0 };
    };

    while (i < bytes.length) {
      var b0 = bytes[i];
      var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      if (b0 === 0xff && b1 === 0x00) break; // end
      if (b0 === 0xfe && b1 === 0xb0) {
        i += 3; // color change: 0xFE 0xB0 <index>
        b.colorChange();
        continue;
      }
      var dxr = readDelta();
      if (!dxr) break;
      var dyr = readDelta();
      if (!dyr) break;
      var flags = dxr.flags | dyr.flags;
      // PEC y is down-positive; negate into our +y-up space.
      if (flags & 0x30) b.jump(dxr.v, -dyr.v); // jump (0x10) or trim-move (0x20)
      else b.stitch(dxr.v, -dyr.v);
    }
    return b.finalize("pes", null, version);
  }

  /* EXP: no header, 2-byte records. Same y-up space as DST: y is NOT negated here. */
  function parseExp(buf) {
    var bytes = new Uint8Array(buf);
    var b = new Builder();
    var i = 0;
    while (i + 2 <= bytes.length) {
      var b0 = bytes[i];
      var b1 = bytes[i + 1];
      i += 2;
      if (b0 !== 0x80) {
        b.stitch(signed8(b0), signed8(b1));
        continue;
      }
      if (i + 2 > bytes.length) break;
      var x = signed8(bytes[i]);
      var y = signed8(bytes[i + 1]);
      i += 2;
      if (b1 === 0x80) continue; // trim: no movement
      if (b1 === 0x02) {
        b.stitch(x, y);
        continue;
      }
      if (b1 === 0x04) {
        b.jump(x, y);
        continue;
      }
      if (b1 === 0x01) {
        b.colorChange();
        if (x !== 0 || y !== 0) b.jump(x, y);
        continue;
      }
      break; // unknown control = end
    }
    return b.finalize("exp", null, null);
  }

  /* JEF: u32le stitch offset at 0, color count at +24, stitches as 2-byte records. Same y-up space as DST: y is NOT negated. */
  function parseJef(buf) {
    if (buf.byteLength < 120) return null;
    var dv = new DataView(buf);
    var bytes = new Uint8Array(buf);
    var stitchOffset = dv.getUint32(0, true);
    if (stitchOffset < 116 || stitchOffset >= bytes.length) return null;

    var b = new Builder();
    var i = stitchOffset;
    while (i + 2 <= bytes.length) {
      var b0 = bytes[i];
      var b1 = bytes[i + 1];
      i += 2;
      if (b0 !== 0x80) {
        b.stitch(signed8(b0), signed8(b1));
        continue;
      }
      if (i + 2 > bytes.length) break;
      var x = signed8(bytes[i]);
      var y = signed8(bytes[i + 1]);
      i += 2;
      if (b1 === 0x02) {
        b.jump(x, y);
        continue;
      }
      if (b1 === 0x01) {
        b.colorChange();
        continue;
      }
      break; // 0x10 = end, anything else = stop parsing
    }
    return b.finalize("jef", null, null);
  }

  function asciiSlice(bytes, start, end) {
    var s = "";
    for (var i = start; i < Math.min(end, bytes.length); i++) {
      var c = bytes[i];
      if (c === 0) break;
      if (c >= 32 && c < 127) s += String.fromCharCode(c);
      else if (c === 0x0d || c === 0x0a || c === 0x1a) s += "\r";
    }
    return s;
  }

  /* ================================================================== PART 1b: palettes (port of stitch-palettes.ts)
     The two formats' own palette tables (index -> red, green, blue), used to write valid files and to tell color stops apart,
     never as thread matches. The color names of the source table are left out: nothing reads them. */
  /* PEC palette (inside PES files): index 0 is unused, 1..64 are the format's colors. */
  var PEC_PALETTE = [
    null,
    [14, 31, 124], [10, 85, 163], [0, 135, 119], [75, 107, 175], [237, 23, 31], [209, 92, 0], [145, 54, 151], [228, 154, 203],
    [145, 95, 172], [158, 214, 125], [232, 169, 0], [254, 186, 53], [255, 255, 0], [112, 188, 31], [186, 152, 0], [168, 168, 168],
    [125, 111, 0], [255, 255, 179], [79, 85, 86], [0, 0, 0], [11, 61, 145], [119, 1, 118], [41, 49, 51], [42, 19, 1],
    [246, 74, 138], [178, 118, 36], [252, 187, 197], [254, 55, 15], [240, 240, 240], [106, 28, 138], [168, 221, 196], [37, 132, 187],
    [254, 179, 67], [255, 243, 107], [208, 166, 96], [209, 84, 0], [102, 186, 73], [19, 74, 70], [135, 135, 135], [216, 204, 198],
    [67, 86, 7], [253, 217, 222], [249, 147, 188], [0, 56, 34], [178, 175, 212], [104, 106, 176], [239, 227, 185], [247, 56, 102],
    [181, 75, 100], [19, 43, 26], [199, 1, 86], [254, 158, 50], [168, 222, 235], [0, 103, 62], [78, 41, 144], [47, 126, 32],
    [255, 204, 204], [255, 217, 17], [9, 91, 166], [240, 249, 112], [227, 243, 91], [255, 153, 0], [255, 240, 141], [255, 200, 200],
  ];

  /* JEF palette: index 0 is unused, 1..78 are the format's colors. */
  var JEF_PALETTE = [
    null,
    [0, 0, 0], [255, 255, 255], [255, 255, 23], [255, 102, 0], [47, 89, 51], [35, 115, 54], [101, 194, 200], [171, 90, 150],
    [246, 105, 160], [255, 0, 0], [177, 112, 78], [11, 47, 132], [228, 195, 93], [72, 26, 5], [172, 156, 199], [252, 242, 148],
    [249, 153, 183], [250, 179, 129], [201, 164, 128], [151, 5, 51], [160, 184, 204], [127, 194, 28], [229, 229, 229], [136, 155, 155],
    [152, 214, 189], [178, 225, 227], [54, 139, 160], [79, 131, 171], [56, 106, 145], [7, 22, 80], [249, 153, 162], [249, 103, 107],
    [227, 49, 31], [226, 161, 136], [181, 148, 116], [228, 207, 153], [255, 203, 0], [225, 173, 212], [195, 0, 126], [128, 0, 75],
    [84, 5, 113], [177, 5, 37], [202, 224, 192], [137, 152, 86], [92, 148, 26], [0, 49, 20], [93, 174, 148], [76, 191, 143],
    [0, 119, 114], [89, 91, 97], [255, 255, 242], [177, 88, 24], [203, 138, 7], [152, 108, 128], [152, 105, 45], [77, 52, 25],
    [76, 51, 11], [51, 32, 10], [82, 58, 151], [13, 33, 126], [30, 119, 172], [178, 221, 83], [243, 54, 137], [222, 100, 158],
    [152, 65, 97], [76, 86, 18], [76, 136, 31], [228, 222, 121], [203, 138, 26], [203, 162, 28], [255, 152, 5], [252, 178, 87],
    [255, 229, 5], [240, 51, 31], [26, 132, 45], [56, 108, 174], [227, 196, 180], [227, 172, 129],
  ];

  /* The empty 48 x 38 one-bit PEC preview icon (6 bytes per row) with its frame. */
  var PEC_BLANK_ICON = [0, 0, 0, 0, 0, 0, 240, 255, 255, 255, 255, 15, 8, 0, 0, 0, 0, 16, 4, 0, 0, 0, 0, 32, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 2, 0, 0, 0, 0, 64, 4, 0, 0, 0, 0, 32, 8, 0, 0, 0, 0, 16, 240, 255, 255, 255, 255, 15, 0, 0, 0, 0, 0, 0];

  /* Color order for designs without colors: well separated, then the rest of the palette in order. */
  var PEC_FIRST = [2, 5, 37, 13, 20, 12, 7, 29, 39, 32, 26, 54, 25, 11, 22, 1, 28, 14, 9, 35, 59, 43, 41, 30];
  var JEF_FIRST = [12, 10, 6, 3, 1, 4, 8, 2, 24, 7, 11, 48, 9, 13, 41, 30, 33, 22, 15, 19, 61, 17, 44, 20];

  function order(first, size) {
    var rest = [];
    for (var i = 1; i < size; i++) if (!first.includes(i)) rest.push(i);
    return first.concat(rest);
  }

  /* PEC palette indexes in the order they are given to color block 1, 2, 3 ... (repeats after 64). */
  var PEC_DEFAULT_ORDER = order(PEC_FIRST, PEC_PALETTE.length);
  /* JEF palette indexes in the order they are given to color block 1, 2, 3 ... (repeats after 78). */
  var JEF_DEFAULT_ORDER = order(JEF_FIRST, JEF_PALETTE.length);

  /* ================================================================== PART 1c: writers (port of stitch-write.ts)
     They consume the flat command list the readers make (same +y-up 0.1 mm space), so a conversion is stitch for stitch:
     never rescaled, never re-densified. */
  var DST_MAX = 121; // largest delta one 3-byte DST record can carry
  var EXP_MAX = 127;

  function dstRecord(dx, dy, jump) {
    var b0 = 0;
    var b1 = 0;
    var b2 = 0x03; // bits 0,1 always set
    if (jump) b2 |= 0x80;
    var x = dx;
    var y = dy;
    if (x > 40) { b2 |= 0x04; x -= 81; }
    if (x < -40) { b2 |= 0x08; x += 81; }
    if (x > 13) { b1 |= 0x04; x -= 27; }
    if (x < -13) { b1 |= 0x08; x += 27; }
    if (x > 4) { b0 |= 0x04; x -= 9; }
    if (x < -4) { b0 |= 0x08; x += 9; }
    if (x > 1) { b1 |= 0x01; x -= 3; }
    if (x < -1) { b1 |= 0x02; x += 3; }
    if (x > 0) { b0 |= 0x01; x -= 1; }
    if (x < 0) { b0 |= 0x02; x += 1; }
    if (y > 40) { b2 |= 0x20; y -= 81; }
    if (y < -40) { b2 |= 0x10; y += 81; }
    if (y > 13) { b1 |= 0x20; y -= 27; }
    if (y < -13) { b1 |= 0x10; y += 27; }
    if (y > 4) { b0 |= 0x20; y -= 9; }
    if (y < -4) { b0 |= 0x10; y += 9; }
    if (y > 1) { b1 |= 0x80; y -= 3; }
    if (y < -1) { b1 |= 0x40; y += 3; }
    if (y > 0) { b0 |= 0x80; y -= 1; }
    if (y < 0) { b0 |= 0x40; y += 1; }
    if (x !== 0 || y !== 0) throw new Error("DST delta out of range");
    return [b0, b1, b2];
  }

  /* Emit dx/dy, splitting anything beyond one record's range into jumps. */
  function pushDstMove(out, dx, dy, jump) {
    while (Math.abs(dx) > DST_MAX || Math.abs(dy) > DST_MAX) {
      var sx = Math.max(-DST_MAX, Math.min(DST_MAX, dx));
      var sy = Math.max(-DST_MAX, Math.min(DST_MAX, dy));
      out.push.apply(out, dstRecord(sx, sy, true));
      dx -= sx;
      dy -= sy;
    }
    out.push.apply(out, dstRecord(dx, dy, jump));
  }

  function encodeDst(design, label) {
    var body = [];
    var x = 0;
    var y = 0;
    for (var n = 0; n < design.commands.length; n++) {
      var cx = design.commands[n][0];
      var cy = design.commands[n][1];
      var cmd = design.commands[n][2];
      var dx = cx - x;
      var dy = cy - y;
      x = cx;
      y = cy;
      if (cmd === CMD_COLOR_CHANGE) {
        body.push(0, 0, 0xc3);
        if (dx !== 0 || dy !== 0) pushDstMove(body, dx, dy, true);
      } else {
        pushDstMove(body, dx, dy, cmd === CMD_JUMP);
      }
    }
    body.push(0, 0, 0xf3); // end

    // 512-byte ASCII header
    var pad = function (v, w) { return String(Math.round(v)).padStart(w, " "); };
    var la = (label || "Untitled").slice(0, 16).padEnd(16, " ");
    var header =
      "LA:" + la + "\r" +
      "ST:" + pad(design.commands.length, 7) + "\r" +
      "CO:" + pad(design.colorChanges, 3) + "\r" +
      "+X:" + pad(Math.abs(design.maxX), 5) + "\r" +
      "-X:" + pad(Math.abs(design.minX), 5) + "\r" +
      "+Y:" + pad(Math.abs(design.maxY), 5) + "\r" +
      "-Y:" + pad(Math.abs(design.minY), 5) + "\r" +
      "AX:" + (x >= 0 ? "+" : "-") + pad(Math.abs(x), 5) + "\r" +
      "AY:" + (y >= 0 ? "+" : "-") + pad(Math.abs(y), 5) + "\r" +
      "MX:+" + pad(0, 5) + "\r" +
      "MY:+" + pad(0, 5) + "\r" +
      "PD:******\r";
    var bytes = new Uint8Array(512 + body.length);
    for (var i = 0; i < header.length; i++) bytes[i] = header.charCodeAt(i);
    bytes[header.length] = 0x1a;
    bytes.fill(0x20, header.length + 1, 512);
    bytes.set(body, 512);
    return bytes;
  }

  var s8 = function (v) { return v < 0 ? v + 256 : v; };

  function pushExpMove(out, dx, dy, jump) {
    // EXP stores y the same way up as DST, so nothing is negated here.
    var ex = dx;
    var ey = dy;
    while (Math.abs(ex) > EXP_MAX || Math.abs(ey) > EXP_MAX) {
      var sx = Math.max(-EXP_MAX, Math.min(EXP_MAX, ex));
      var sy = Math.max(-EXP_MAX, Math.min(EXP_MAX, ey));
      out.push(0x80, 0x04, s8(sx), s8(sy));
      ex -= sx;
      ey -= sy;
    }
    if (jump) out.push(0x80, 0x04, s8(ex), s8(ey));
    else out.push(s8(ex), s8(ey));
  }

  function encodeExp(design) {
    var out = [];
    var x = 0;
    var y = 0;
    for (var n = 0; n < design.commands.length; n++) {
      var cx = design.commands[n][0];
      var cy = design.commands[n][1];
      var cmd = design.commands[n][2];
      var dx = cx - x;
      var dy = cy - y;
      x = cx;
      y = cy;
      if (cmd === CMD_COLOR_CHANGE) {
        out.push(0x80, 0x01, 0, 0);
        if (dx !== 0 || dy !== 0) pushExpMove(out, dx, dy, true);
      } else {
        pushExpMove(out, dx, dy, cmd === CMD_JUMP);
      }
    }
    return new Uint8Array(out);
  }

  /* PES (version 1 + PEC) and JEF. These follow the open reference writers step by step, fed the same stream that reference builds
     when it reads a DST: y DOWN, trims inferred after 3 jumps in a row, zero-displacement jump runs clipped, END appended. */
  var C_STITCH = CMD_STITCH;
  var C_JUMP = CMD_JUMP;
  var C_COLOR = CMD_COLOR_CHANGE;
  var C_TRIM = 3; // internal only: a trim the reference reader infers
  var C_END = 4; // internal only

  /* Our y-up command list -> the stream the reference READER builds from a DST (y down, trims, clipping, END). */
  function readStream(design) {
    var st = design.commands.map(function (c) { return [c[0], -c[1], c[2]]; });
    var last = st.length ? st[st.length - 1] : [0, 0, C_STITCH];
    st.push([last[0], last[1], C_END]);
    var i = -1;
    var ie = st.length - 1;
    var x = 0;
    var y = 0;
    var jumpCount = 0;
    var jumpStart = 0;
    var jumpDx = 0;
    var jumpDy = 0;
    var jumping = false;
    var trimmed = true;
    while (i < ie) {
      i += 1;
      var s = st[i];
      var dx = s[0] - x;
      var dy = s[1] - y;
      x = s[0];
      y = s[1];
      var c = s[2];
      if (c === C_STITCH) {
        trimmed = false;
        jumping = false;
      } else if (c === C_COLOR || c === C_TRIM) {
        trimmed = true;
        jumping = false;
      }
      if (c === C_JUMP) {
        if (!jumping) {
          jumpDx = 0;
          jumpDy = 0;
          jumpCount = 0;
          jumpStart = i;
          jumping = true;
        }
        jumpCount += 1;
        jumpDx += dx;
        jumpDy += dy;
        if (!trimmed && jumpCount === 3) {
          var prev = jumpStart > 0 ? st[jumpStart - 1] : null;
          st.splice(jumpStart, 0, prev ? [prev[0], prev[1], C_TRIM] : [0, 0, C_TRIM]);
          jumpStart += 1;
          i += 1;
          ie += 1;
          trimmed = true;
        }
        if (jumpDx === 0 && jumpDy === 0) {
          st.splice(jumpStart, i + 1 - jumpStart);
          i = jumpStart - 1;
          ie = st.length - 1;
        }
      }
    }
    return st;
  }

  /* The reference encoder's main pass with the PES/JEF writer settings (full jump, round, no tie-on/off, implicit trims, color
     changes kept): a jump to the first stitch after every start, trim or color change, gaps longer than the format allows split
     into jumps, and one thread per color sequence. Returns the stream and the thread count. */
  function normalize(src, maxJump, maxStitch) {
    var out = [];
    var trimmed = true;
    var nx = 0;
    var ny = 0;
    var ord = -1;
    var threads = 0;
    var nextChange = function () {
      ord += 1;
      threads += 1;
      if (ord !== 0) out.push([nx, ny, C_COLOR]);
      trimmed = true;
    };
    var gap = function (x1, y1, maxLength) {
      var dx = x1 - nx;
      var dy = y1 - ny;
      if (Math.abs(dx) > maxLength || Math.abs(dy) > maxLength) {
        var stepsX = Math.ceil(Math.abs(dx / (maxLength * 1.0)));
        var stepsY = Math.ceil(Math.abs(dy / (maxLength * 1.0)));
        var steps = stepsX > stepsY ? stepsX : stepsY;
        var sx = dx / steps;
        var sy = dy / steps;
        var qx = nx;
        var qy = ny;
        for (var q = 1; q < steps; q++) {
          qx += sx;
          qy += sy;
          out.push([qx, qy, C_JUMP]);
          nx = qx;
          ny = qy;
        }
      }
    };
    var put = function (x, y, c) {
      out.push([x, y, c]);
      nx = x;
      ny = y;
    };
    var flags = -1;
    for (var n = 0; n < src.length; n++) {
      var s = src[n];
      var x = pyRound(s[0]);
      var y = pyRound(s[1]);
      flags = s[2];
      if (flags === C_STITCH) {
        if (trimmed) {
          if (ord === -1) nextChange();
          trimmed = false;
          gap(x, y, maxJump);
          if (nx !== x || ny !== y) put(x, y, C_JUMP);
          put(x, y, C_STITCH);
        } else {
          gap(x, y, maxStitch);
          put(x, y, C_STITCH);
        }
      } else if (flags === C_TRIM) {
        if (!trimmed) {
          out.push([nx, ny, C_TRIM]);
          trimmed = true;
        }
      } else if (flags === C_JUMP) {
        gap(x, y, maxJump);
        put(x, y, C_JUMP);
      } else if (flags === C_COLOR) {
        nextChange();
        trimmed = true;
      } else if (flags === C_END) {
        out.push([nx, ny, C_END]);
        trimmed = true;
        break;
      }
    }
    if (flags !== C_END) out.push([nx, ny, C_END]);
    return { st: out, threads: threads };
  }

  function bounds(st) {
    var minX = Infinity;
    var minY = Infinity;
    var maxX = -Infinity;
    var maxY = -Infinity;
    for (var n = 0; n < st.length; n++) {
      var x = st[n][0];
      var y = st[n][1];
      if (x > maxX) maxX = x;
      if (x < minX) minX = x;
      if (y > maxY) maxY = y;
      if (y < minY) minY = y;
    }
    return [minX, minY, maxX, maxY];
  }

  /* Rounding where halves go to the even neighbour (the reference's rounding). */
  function pyRound(v) {
    var f = Math.floor(v);
    var d = v - f;
    if (d > 0.5) return f + 1;
    if (d < 0.5) return f;
    return f % 2 === 0 ? f : f + 1;
  }

  class ByteWriter {
    constructor() {
      this.buf = new Uint8Array(1 << 16);
      this.length = 0;
      this.dv = new DataView(this.buf.buffer);
    }
    need(n) {
      if (this.length + n <= this.buf.length) return;
      var size = this.buf.length * 2;
      while (size < this.length + n) size *= 2;
      var nb = new Uint8Array(size);
      nb.set(this.buf.subarray(0, this.length));
      this.buf = nb;
      this.dv = new DataView(nb.buffer);
    }
    u8(v) {
      this.need(1);
      this.buf[this.length++] = v & 0xff;
    }
    bytes(list) {
      for (var k = 0; k < list.length; k++) this.u8(list[k]);
    }
    i16(v) {
      this.u8(v);
      this.u8(v >> 8);
    }
    i24(v) {
      this.u8(v);
      this.u8(v >> 8);
      this.u8(v >> 16);
    }
    i32(v) {
      this.u8(v);
      this.u8(v >> 8);
      this.u8(v >> 16);
      this.u8(v >> 24);
    }
    f32(v) {
      this.need(4);
      this.dv.setFloat32(this.length, v, true);
      this.length += 4;
    }
    ascii(text) {
      for (var k = 0; k < text.length; k++) this.u8(text.charCodeAt(k));
    }
    set16(at, v) {
      this.buf[at] = v & 0xff;
      this.buf[at + 1] = (v >> 8) & 0xff;
    }
    set24(at, v) {
      this.buf[at] = v & 0xff;
      this.buf[at + 1] = (v >> 8) & 0xff;
      this.buf[at + 2] = (v >> 16) & 0xff;
    }
    set32(at, v) {
      this.set24(at, v);
      this.buf[at + 3] = (v >> 24) & 0xff;
    }
    done() {
      return this.buf.slice(0, this.length);
    }
  }

  /* Printable ASCII only, for the 8-character PEC label. */
  function pecLabel(name) {
    var clean = (name || "Untitled").replace(/[^\x20-\x7e]/g, "").trim() || "Untitled";
    return clean.slice(0, 8);
  }

  var pecIndex = function (k) { return PEC_DEFAULT_ORDER[k % PEC_DEFAULT_ORDER.length]; };

  function pecValue(w, value, long, flag) {
    if (!long && -64 < value && value < 63) {
      w.u8(value & 0x7f);
      return;
    }
    var v = value & 0x0fff;
    v |= 0x8000;
    v |= flag << 8;
    w.u8((v >> 8) & 0xff);
    w.u8(v & 0xff);
  }
  var pecStitch = function (w, dx, dy) {
    pecValue(w, dx, false, 0);
    pecValue(w, dy, false, 0);
  };
  var pecJump = function (w, dx, dy) {
    pecValue(w, dx, true, 0x10);
    pecValue(w, dy, true, 0x10);
  };
  var pecTrimJump = function (w, dx, dy) {
    pecValue(w, dx, true, 0x20);
    pecValue(w, dy, true, 0x20);
  };

  function pecEncode(w, st) {
    var colorTwo = true;
    var jumping = true;
    var init = true;
    var xx = 0;
    var yy = 0;
    for (var n = 0; n < st.length; n++) {
      var x = st[n][0];
      var y = st[n][1];
      var c = st[n][2];
      var dx = pyRound(x - xx);
      var dy = pyRound(y - yy);
      xx += dx;
      yy += dy;
      if (c === C_STITCH) {
        if (jumping) {
          if (dx !== 0 && dy !== 0) pecStitch(w, 0, 0);
          jumping = false;
        }
        pecStitch(w, dx, dy);
      } else if (c === C_JUMP) {
        jumping = true;
        if (init) pecJump(w, dx, dy);
        else pecTrimJump(w, dx, dy);
      } else if (c === C_COLOR) {
        if (jumping) {
          pecStitch(w, 0, 0);
          jumping = false;
        }
        w.u8(0xfe);
        w.u8(0xb0);
        w.u8(colorTwo ? 0x02 : 0x01);
        colorTwo = !colorTwo;
      } else if (c === C_END) {
        w.u8(0xff);
        break;
      }
      init = false;
    }
  }

  /* The reference's scaled icon drawing, with its index rules (a negative index counts from the end). */
  function drawScaled(ext, points, g, stride, buffer) {
    var left = ext[0];
    var top = ext[1];
    var right = ext[2];
    var bottom = ext[3];
    var dw = right - left;
    var dh = bottom - top;
    var gw = stride * 8;
    var gh = g.length / stride;
    if (dw === 0) dw = 1;
    if (dh === 0) dh = 1;
    var scale = Math.min((gw - buffer) / dw, (gh - buffer) / dh);
    var cx = (right + left) / 2;
    var cy = (bottom + top) / 2;
    var tx = -cx;
    var ty = -cy;
    tx *= scale;
    ty *= scale;
    tx += gw / 2;
    ty += gh / 2;
    for (var n = 0; n < points.length; n++) {
      var p = points[n];
      var px = Math.floor(p[0] * scale + tx);
      var py = Math.floor(p[1] * scale + ty);
      var idx = py * stride + Math.trunc(px / 8);
      if (idx < 0) idx += g.length;
      if (idx < 0 || idx >= g.length) continue;
      g[idx] |= 1 << (((px % 8) + 8) % 8);
    }
  }

  function pecGraphics(w, st, ext) {
    var all = PEC_BLANK_ICON.slice();
    var run = [];
    for (var n = 0; n < st.length; n++) {
      var s = st[n];
      if (s[2] === C_STITCH) run.push(s);
      else {
        if (run.length) drawScaled(ext, run, all, 6, 4);
        run = [];
      }
    }
    if (run.length) drawScaled(ext, run, all, 6, 4);
    w.bytes(all);
    // one icon per color block (a block ends WITH its color change)
    var start = 0;
    var blocks = [];
    for (var k = 0; k < st.length; k++) {
      if (st[k][2] === C_COLOR) {
        blocks.push(st.slice(start, k + 1));
        start = k + 1;
      }
    }
    if (start !== st.length) blocks.push(st.slice(start));
    for (var m = 0; m < blocks.length; m++) {
      var icon = PEC_BLANK_ICON.slice();
      drawScaled(ext, blocks[m].filter(function (q) { return q[2] === C_STITCH; }), icon, 6, 5);
      w.bytes(icon);
    }
  }

  function writePec(w, st, threads, name) {
    var ext = bounds(st);
    // header
    w.ascii("LA:" + pecLabel(name).padEnd(16, " ") + "\r");
    w.bytes([0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0x20, 0xff, 0x00]);
    w.u8(6);
    w.u8(38);
    if (threads !== 0) {
      w.bytes(new Array(12).fill(0x20));
      if (threads - 1 >= 255) throw new Error("This design has more color changes than a PES file can hold.");
      w.u8(threads - 1);
      for (var k = 0; k < threads; k++) w.u8(pecIndex(k));
    } else {
      w.bytes([0x20, 0x20, 0x20, 0x20, 0x64, 0x20, 0x00, 0x20, 0x00, 0x20, 0x20, 0x20, 0xff]);
    }
    for (var j = threads; j < 463; j++) w.u8(0x20);
    // stitch block
    var start = w.length;
    w.u8(0);
    w.u8(0);
    w.i24(0);
    w.bytes([0x31, 0xff, 0xf0]);
    w.i16(pyRound(ext[2] - ext[0]));
    w.i16(pyRound(ext[3] - ext[1]));
    w.i16(0x1e0);
    w.i16(0x1b0);
    pecEncode(w, st);
    w.set24(start + 2, w.length - start);
    pecGraphics(w, st, ext);
  }

  /* .PES, version 1 (the version the reference writes by default), with its PEC block. */
  function encodePes(design, name) {
    var norm = normalize(readStream(design), 2047, 2047);
    var st = norm.st;
    var threads = norm.threads;
    var w = new ByteWriter();
    w.ascii("#PES0001");
    var ext = bounds(st);
    var cx = (ext[2] + ext[0]) / 2.0;
    var cy = (ext[3] + ext[1]) / 2.0;
    var left = ext[0] - cx;
    var top = ext[1] - cy;
    var right = ext[2] - cx;
    var bottom = ext[3] - cy;
    var pecPlaceholder = w.length;
    w.i32(0);
    if (st.length === 0) {
      // never: the stream always ends with END, so the reference always takes the branch below
      w.i16(0x01);
      w.i16(0x01);
      w.i16(0);
      w.i16(0x0000);
      w.i16(0x0000);
    } else {
      w.i16(0x01); // scale to fit
      w.i16(0x01); // 130 x 180 hoop
      w.i16(1); // one block object
      w.i16(0xffff);
      w.i16(0x0000);
      // CEmbOne + sew segment header
      w.i16("CEmbOne".length);
      w.ascii("CEmbOne");
      var width = right - left;
      var height = bottom - top;
      for (var z = 0; z < 8; z++) w.i16(0);
      var tx = 0;
      var ty = 0;
      tx += 350;
      ty += 100 + height;
      tx += 1300 / 2;
      ty += 1800 / 2;
      tx += -width / 2;
      ty += -height / 2;
      w.f32(1);
      w.f32(0);
      w.f32(0);
      w.f32(1);
      w.f32(tx);
      w.f32(ty);
      w.i16(1);
      w.i16(0);
      w.i16(0);
      w.i16(Math.trunc(width));
      w.i16(Math.trunc(height));
      w.bytes([0, 0, 0, 0, 0, 0, 0, 0]);
      var sectionPlaceholder = w.length;
      w.i16(0);
      w.i16(0xffff);
      w.i16(0x0000);
      w.i16("CSewSeg".length);
      w.ascii("CSewSeg");
      // segments
      var ax = left + cx;
      var ay = bottom + cy;
      var colorIndex = 1;
      var colorCode = pecIndex(0);
      var sx = 0;
      var sy = 0;
      var section = 0;
      var colorlog = [];
      var previous = -1;
      var flag = -1;
      var k = 0;
      while (k < st.length) {
        var e = k + 1;
        while (e < st.length && st[e][2] === st[k][2]) e++;
        var blk = st.slice(k, e);
        k = e;
        var cmd = blk[0][2];
        var pts;
        var f;
        if (cmd === C_JUMP) {
          var lastPos = blk[blk.length - 1];
          pts = [
            [sx - ax, sy - ay],
            [lastPos[0] - ax, lastPos[1] - ay],
          ];
          f = 1;
        } else if (cmd === C_COLOR) {
          colorCode = pecIndex(colorIndex);
          colorIndex += 1;
          continue;
        } else if (cmd === C_STITCH) {
          pts = [];
          for (var q = 0; q < blk.length; q++) {
            sx = blk[q][0];
            sy = blk[q][1];
            pts.push([sx - ax, sy - ay]);
          }
          f = 0;
        } else continue;
        if (flag !== -1) w.i16(0x8003);
        flag = f;
        if (previous !== colorCode) {
          colorlog.push([section, colorCode]);
          previous = colorCode;
        }
        w.i16(flag);
        w.i16(colorCode);
        w.i16(pts.length);
        for (var p = 0; p < pts.length; p++) {
          w.i16(Math.trunc(pts[p][0]));
          w.i16(Math.trunc(pts[p][1]));
        }
        section += 1;
      }
      w.i16(colorlog.length);
      for (var c = 0; c < colorlog.length; c++) {
        w.i16(colorlog[c][0]);
        w.i16(colorlog[c][1]);
      }
      w.set16(sectionPlaceholder, section);
      w.i16(0x0000);
      w.i16(0x0000);
    }
    w.set32(pecPlaceholder, w.length);
    writePec(w, st, threads, name);
    return w.done();
  }

  function jefHoop(width, height) {
    if (width < 500 && height < 500) return 1; // 50 x 50 mm
    if (width < 1260 && height < 1100) return 3; // 126 x 110 mm
    if (width < 1400 && height < 2000) return 2; // 140 x 200 mm
    if (width < 2000 && height < 2000) return 4; // 200 x 200 mm
    return 0; // 110 x 110 mm
  }

  function jefHoopEdge(w, xEdge, yEdge) {
    if (Math.min(xEdge, yEdge) >= 0) {
      w.i32(xEdge);
      w.i32(yEdge);
      w.i32(xEdge);
      w.i32(yEdge);
    } else {
      w.i32(-1);
      w.i32(-1);
      w.i32(-1);
      w.i32(-1);
    }
  }

  function jefDate(d) {
    var p = function (n) { return String(n).padStart(2, "0"); };
    return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  /* .JEF. `date` is the 14-digit YYYYMMDDHHMMSS stamp (defaults to now). */
  function encodeJef(design, date) {
    var norm = normalize(readStream(design), 127, 127);
    var st = norm.st;
    var threads = norm.threads;
    var palette = [];
    var colorCount = 0;
    var threadIndex = 0;
    for (var a = 0; a < st.length; a++) {
      if (st[a][2] === C_COLOR || threadIndex === 0) {
        if (threadIndex >= threads) throw new Error("This design has more color changes than threads.");
        palette.push(JEF_DEFAULT_ORDER[threadIndex % JEF_DEFAULT_ORDER.length]);
        threadIndex += 1;
        colorCount += 1;
      }
    }
    var pointCount = 1; // END
    for (var b = 0; b < st.length; b++) {
      var cc = st[b][2];
      if (cc === C_STITCH) pointCount += 1;
      else if (cc === C_JUMP) pointCount += 2;
      else if (cc === C_COLOR) pointCount += 2;
      else if (cc === C_END) break;
    }
    var w = new ByteWriter();
    w.i32(0x74 + colorCount * 8);
    w.i32(0x14);
    w.ascii((date === undefined || date === null ? jefDate(new Date()) : date).slice(0, 14).padEnd(14, "0"));
    w.u8(0);
    w.u8(0);
    w.i32(colorCount);
    w.i32(pointCount);
    var ext = bounds(st);
    var dw = pyRound(ext[2] - ext[0]);
    var dh = pyRound(ext[3] - ext[1]);
    w.i32(jefHoop(dw, dh));
    var hw = pyRound(dw / 2);
    var hh = pyRound(dh / 2);
    w.i32(hw);
    w.i32(hh);
    w.i32(hw);
    w.i32(hh);
    jefHoopEdge(w, 550 - hw, 550 - hh);
    jefHoopEdge(w, 250 - hw, 250 - hh);
    jefHoopEdge(w, 700 - hw, 1000 - hh);
    jefHoopEdge(w, 700 - hw, 1000 - hh);
    for (var t = 0; t < palette.length; t++) w.i32(palette[t]);
    for (var k = 0; k < colorCount; k++) w.i32(0x0d);
    var xx = 0;
    var yy = 0;
    for (var n = 0; n < st.length; n++) {
      var x = st[n][0];
      var y = st[n][1];
      var c = st[n][2];
      var dx = pyRound(x - xx);
      var dy = pyRound(y - yy);
      xx += dx;
      yy += dy;
      if (c === C_STITCH) {
        w.u8(dx);
        w.u8(-dy);
      } else if (c === C_COLOR) {
        w.bytes([0x80, 0x01]);
        w.u8(dx);
        w.u8(-dy);
      } else if (c === C_JUMP) {
        w.bytes([0x80, 0x02]);
        w.u8(dx);
        w.u8(-dy);
      } else if (c === C_END) break;
    }
    w.bytes([0x80, 0x10]);
    return w.done();
  }

  /* ================================================================== PART 2: new for the two pages (not in the app code) */
  var FORMATS = ["dst", "pes", "jef", "exp"];
  var MAX_BYTES = 5 * 1024 * 1024;                                 // far above any real stitch file (1.6 million DST moves)
  var SEW_MAX = { dst: 121, exp: 127, jef: 127, pes: 2047 };    // longest single stitch, in 0.1 mm, each writer keeps whole

  function extOf(name) {
    var m = /\.([A-Za-z0-9]+)$/.exec(String(name || ""));
    return m ? m[1].toLowerCase() : "";
  }
  function baseOf(name) {
    var b = String(name || "").replace(/\.[^.\\\/]+$/, "").replace(/[\\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[\s.]+|[\s.]+$/g, "");
    return b || "design";
  }

  /* What the first bytes say a file is, when it is clearly not a stitch file. */
  function otherKind(u) {
    var s4 = String.fromCharCode(u[0] || 0, u[1] || 0, u[2] || 0, u[3] || 0);
    if (u[0] === 0x89 && s4.slice(1) === "PNG") return "a PNG picture";
    if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return "a JPG picture";
    if (s4 === "GIF8") return "a GIF picture";
    if (s4 === "RIFF" && String.fromCharCode(u[8] || 0, u[9] || 0, u[10] || 0, u[11] || 0) === "WEBP") return "a WEBP picture";
    if (s4.slice(0, 2) === "BM" && u.length > 14 && (u[2] | (u[3] << 8) | (u[4] << 16) | (u[5] << 24)) === u.length) return "a BMP picture";
    if (s4 === "%PDF") return "a PDF";
    if (s4 === "PK\u0003\u0004") return "a ZIP file";
    if (s4 === "8BPS") return "a layered picture file";
    var n = Math.min(u.length, 512), text = n > 0;
    for (var i = 0; i < n; i++) { var c = u[i]; if (!(c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127))) { text = false; break; } }
    if (text) {
      var t = ""; for (var k = 0; k < Math.min(n, 200); k++) t += String.fromCharCode(u[k]);
      if (/^\s*<(\?xml|svg|!doctype|html)/i.test(t)) return /<svg/i.test(t) ? "an SVG drawing" : "a web or XML file";
      if (t.slice(0, 3) !== "LA:") return "a text file";
    }
    return "";
  }
  function looksDst(u) {
    if (u.length < 515) return false;
    var h = asciiSlice(u, 0, 512);
    return /LA:([^\r\x1a]*)/.test(h) || h.includes("ST:");
  }
  function jefHeader(u) {            // 2 = the usual header (stitches start right after the color list), 1 = the reader's own minimum, 0 = no
    if (u.length < 120) return 0;
    var dv = new DataView(u.buffer, u.byteOffset, u.byteLength), off = dv.getUint32(0, true), n = dv.getUint32(24, true);
    if (off < 116 || off >= u.length) return 0;
    return n >= 1 && n <= 1024 && off === 116 + 8 * n ? 2 : 1;
  }
  function expShare(u) {             // how much of the file reads as EXP records before an unknown control (1 = all of it)
    var i = 0;
    while (i + 2 <= u.length) {
      if (u[i] !== 0x80) { i += 2; continue; }
      var c = u[i + 1];
      if (c !== 0x80 && c !== 0x02 && c !== 0x04 && c !== 0x01) break;
      i += 4;
    }
    return u.length ? Math.min(1, i / u.length) : 0;
  }

  /* Decide what a file is from its name AND its bytes. -> { format } or { error } (a sentence for the visitor). */
  function sniff(u, name) {
    var ext = extOf(name), known = FORMATS.indexOf(ext) >= 0, E = ext.toUpperCase();
    var bad = sizeProblem(u.length, name);
    if (bad) return { error: bad };
    if (u.length > 16 && u[0] === 0x23 && u[1] === 0x50 && u[2] === 0x45 && u[3] === 0x53) return { format: "pes" };
    var kind = otherKind(u);
    if (kind) {
      return { error: name + " is " + kind + (known ? " named ." + ext : "") + ", not a stitch file. " +
        (/picture|drawing|PDF/.test(kind) ? "A picture holds no stitches to read; turning artwork into stitches is digitizing." :
          "This tool reads DST, PES, JEF and EXP stitch files.") };
    }
    if (looksDst(u)) return { format: "dst" };
    var jh = jefHeader(u);
    if (jh === 2 || (jh === 1 && ext === "jef")) return { format: "jef" };
    if (ext === "exp") {
      if (expShare(u) >= 0.9) return { format: "exp" };
      return { error: name + " could not be read as an EXP stitch file: it is broken or is another kind of file." };
    }
    if (known) return { error: name + " could not be read as a " + E + " stitch file: its " + (ext === "dst" ? "header" : "start") +
      " is not what a " + E + " file has. The file is broken or is another kind of file." };
    return { error: name + " is not a file this tool reads. It reads DST, PES, JEF and EXP stitch files." };
  }

  /* Read one file: -> { design, format, named, colors } or throws an Error with a sentence for the visitor. */
  function read(buf, name) {
    var u = new Uint8Array(buf), s = sniff(u, name);
    if (s.error) throw new Error(s.error);
    var design = parseStitchFile(buf, "x." + s.format);
    if (!design) throw new Error(name + " has no stitches in it. The file is broken or cut short; export the design again.");
    return { design: design, format: design.format, named: extOf(name), colors: fileColors(u, design) };
  }

  /* The color list a file itself holds: PES and JEF name one palette color for each color stop; DST and EXP hold none.
     -> one [r, g, b] (or null) for each color block 0..colorChanges, in sewing order. */
  function fileColors(u, design) {
    var out = [], n = design.colorChanges + 1, k, dv = new DataView(u.buffer, u.byteOffset, u.byteLength);
    for (k = 0; k < n; k++) out.push(null);
    if (design.format === "pes" && u.length > 12) {
      var pec = dv.getUint32(8, true);
      if (pec > 0 && pec + 49 < u.length && u[pec + 48] !== 0xff) {
        var count = u[pec + 48] + 1;
        for (k = 0; k < n && k < count && pec + 49 + k < u.length; k++) out[k] = PEC_PALETTE[u[pec + 49 + k] % PEC_PALETTE.length];
      }
    } else if (design.format === "jef" && u.length >= 120) {
      var cnt = dv.getUint32(24, true);
      for (k = 0; k < n && k < cnt && 116 + 4 * k + 4 <= u.length; k++) out[k] = JEF_PALETTE[Math.abs(dv.getInt32(116 + 4 * k, true)) % JEF_PALETTE.length];
    }
    return out;
  }
  /* The color each block is drawn in: the file's own where it has one, else the standard order the PES writer uses. */
  function drawColors(design, own) {
    var out = [];
    for (var k = 0; k <= design.colorChanges; k++) {
      var c = own && own[k] ? own[k] : PEC_PALETTE[pecIndex(k)];
      out.push({ rgb: c, own: !!(own && own[k]), css: "rgb(" + c[0] + "," + c[1] + "," + c[2] + ")", hex: hex(c) });
    }
    return out;
  }
  function hex(c) { return "#" + c.map(function (v) { return (v < 16 ? "0" : "") + v.toString(16).toUpperCase(); }).join(""); }
  function hasOwnColors(colors) { return colors.some(function (c) { return !!c; }); }

  /* Numbers for each color block: stitches and jumps, in sewing order. */
  function colorBlocks(design) {
    var out = [{ stitches: 0, jumps: 0 }], cur = out[0];
    for (var i = 0; i < design.commands.length; i++) {
      var c = design.commands[i][2];
      if (c === CMD_COLOR_CHANGE) { cur = { stitches: 0, jumps: 0 }; out.push(cur); }
      else if (c === CMD_STITCH) cur.stitches++;
      else cur.jumps++;
    }
    return out;
  }
  /* How many single stitches are longer than a target format keeps whole (they are written as a jump plus a stitch). */
  function longStitches(design, to) {
    var max = SEW_MAX[to], n = 0, x = 0, y = 0;
    for (var i = 0; i < design.commands.length; i++) {
      var c = design.commands[i];
      if (c[2] === CMD_STITCH && (Math.abs(c[0] - x) > max || Math.abs(c[1] - y) > max)) n++;
      x = c[0]; y = c[1];
    }
    return n;
  }
  /* The smallest common home hoop (sewing field) a design fits, as the site's own PES and JEF converters name it. */
  function hoopNote(w, h) {
    var hoops = [[100, 100, "4 × 4 in (100 × 100 mm)"], [130, 180, "5 × 7 in (130 × 180 mm)"], [160, 260, "6 × 10 in (160 × 260 mm)"],
                 [200, 200, "8 × 8 in (200 × 200 mm)"], [200, 300, "8 × 12 in (200 × 300 mm)"]];
    for (var i = 0; i < hoops.length; i++) {
      if (w <= hoops[i][0] && h <= hoops[i][1]) return "fits " + hoops[i][2];
      if (w <= hoops[i][1] && h <= hoops[i][0]) return "fits " + hoops[i][2] + " turned 90°";
    }
    return "larger than 8 × 12 in: check your machine";
  }

  /* Write a design in another format, exactly as the site's per-pair converters call the writers. */
  function convert(design, to, name, date) {
    var base = String(name || "").replace(/\.[^.]+$/, "");       // the file name without its ending, as those converters take it
    if (to === "dst") return encodeDst(design, base.slice(0, 16));
    if (to === "pes") return encodePes(design, design.label === undefined || design.label === null ? base : design.label);
    if (to === "jef") return encodeJef(design, date);
    if (to === "exp") return encodeExp(design);
    throw new Error("Unknown format");
  }

  /* ---------------------------------------------------------------- drawing */
  function inches(mm) { return (mm / 25.4).toFixed(2); }
  /* The size of the sewn design: the box around its needle points. Jumps and the start point are travel, not design, so they are
     left out here; a format change never moves a needle point, so this size is the same before and after converting. */
  function needleBox(design) {
    if (design.nb) return design.nb;
    var a = Infinity, b = Infinity, c = -Infinity, e = -Infinity;
    for (var i = 0; i < design.commands.length; i++) {
      var q = design.commands[i];
      if (q[2] !== CMD_STITCH) continue;
      if (q[0] < a) a = q[0];
      if (q[0] > c) c = q[0];
      if (q[1] < b) b = q[1];
      if (q[1] > e) e = q[1];
    }
    design.nb = { minX: a, minY: b, maxX: c, maxY: e, widthMm: Math.round(c - a) / 10, heightMm: Math.round(e - b) / 10 };
    return design.nb;
  }
  function sizeText(d) {
    var n = needleBox(d);
    return inches(n.widthMm) + " × " + inches(n.heightMm) + " in (" + n.widthMm.toFixed(1) + " × " + n.heightMm.toFixed(1) + " mm)";
  }
  function blockIndex(design) {      // the color block each command belongs to
    if (design.ci) return design.ci;
    var ci = new Uint16Array(design.commands.length), k = 0;
    for (var i = 0; i < design.commands.length; i++) { if (design.commands[i][2] === CMD_COLOR_CHANGE) k++; ci[i] = k; }
    design.ci = ci;
    return ci;
  }
  /* The bitmap size and scale for a design drawn `target` px on its longest side. */
  function frame(design, target) {
    var pad = Math.max(2, Math.round(target * 0.03)), w = Math.max(1, design.maxX - design.minX), h = Math.max(1, design.maxY - design.minY);
    var scale = (target - 2 * pad) / Math.max(w, h);
    return { pad: pad, scale: scale, w: Math.max(1, Math.round(w * scale) + 2 * pad), h: Math.max(1, Math.round(h * scale) + 2 * pad) };
  }
  /* Draw commands [from, to) as thread lines; a stitch is a line from the point before it, a jump or a color change lifts the pen. */
  function strokes(ctx, design, colors, fr, from, to) {
    var cmds = design.commands, ci = blockIndex(design), pen = false, cur = -1;
    ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.lineWidth = Math.max(1.2, fr.scale * 3);
    var X = function (x) { return (x - design.minX) * fr.scale + fr.pad; };
    var Y = function (y) { return (design.maxY - y) * fr.scale + fr.pad; };     // the stitch y axis points up
    ctx.beginPath();
    for (var i = from; i < to; i++) {
      var c = cmds[i];
      if (c[2] !== CMD_STITCH) { pen = false; continue; }
      if (ci[i] !== cur) { if (cur >= 0) ctx.stroke(); cur = ci[i]; ctx.strokeStyle = colors[cur % colors.length].css; ctx.beginPath(); pen = false; }
      if (!pen) { var p = i > 0 ? cmds[i - 1] : [0, 0]; ctx.moveTo(X(p[0]), Y(p[1])); pen = true; }
      ctx.lineTo(X(c[0]), Y(c[1]));
    }
    if (cur >= 0) ctx.stroke();
  }
  /* Size the canvas for the design and draw it (all of it, or the first `upto` commands) on a background color. */
  function draw(canvas, design, colors, target, bg, upto) {
    var fr = frame(design, target);
    canvas.width = fr.w; canvas.height = fr.h;
    var ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = bg; ctx.fillRect(0, 0, fr.w, fr.h);
    strokes(ctx, design, colors, fr, 0, upto === undefined ? design.commands.length : Math.max(0, Math.min(design.commands.length, upto)));
    return fr;
  }

  /* ---------------------------------------------------------------- a store-only ZIP (no compression) */
  var CRC = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(u) {
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < u.length; i++) crc = CRC[(crc ^ u[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  function zipParts(items, d) {       // items: [{name, data: Uint8Array}] -> the parts of a ZIP file, in order
    var parts = [], central = [], offset = 0, enc = new TextEncoder();
    var time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    var date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    items.forEach(function (it) {
      var name = enc.encode(it.name), crc = crc32(it.data), size = it.data.length;
      var lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true); lh.setUint32(18, size, true);
      lh.setUint32(22, size, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), name, it.data);
      var ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, size, true); ch.setUint32(24, size, true); ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + size;
    });
    var cd = central.reduce(function (n, p) { return n + p.byteLength; }, 0), end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, items.length, true); end.setUint16(10, items.length, true);
    end.setUint32(12, cd, true); end.setUint32(16, offset, true);
    return parts.concat(central, [new Uint8Array(end.buffer)]);
  }
  function uniqueNames(names) {       // logo.pes, logo-2.pes, ... (two files may share a name)
    var seen = {};
    return names.map(function (n) {
      var dot = n.lastIndexOf("."), b = dot > 0 ? n.slice(0, dot) : n, e = dot > 0 ? n.slice(dot) : "", k = 2, out = n;
      while (seen[out.toLowerCase()]) out = b + "-" + (k++) + e;
      seen[out.toLowerCase()] = 1; return out;
    });
  }

  /* ---------------------------------------------------------------- a sample design of our own (a zigzag ring, a ten-point outline, a filled dot) */
  function sample() {
    var b = new Builder(), x = 0, y = 0, k, a, r;
    var go = function (nx, ny, jump) {
      nx = Math.round(nx); ny = Math.round(ny);
      if (jump) { b.jump(nx - x, ny - y); x = nx; y = ny; return; }
      var n = Math.max(1, Math.ceil(Math.max(Math.abs(nx - x), Math.abs(ny - y)) / 45)), sx = x, sy = y;
      for (var q = 1; q <= n; q++) { var px = Math.round(sx + (nx - sx) * q / n), py = Math.round(sy + (ny - sy) * q / n); b.stitch(px - x, py - y); x = px; y = py; }
    };
    go(100, 0, true); go(205, 0, true);
    for (k = 0; k <= 300; k++) { a = k / 300 * 2 * Math.PI; r = k % 2 ? 240 : 205; go(r * Math.cos(a), r * Math.sin(a)); }   // ring, satin
    b.colorChange(); go(140, 80, true); go(0, 175, true);
    for (k = 1; k <= 10; k++) { a = Math.PI / 2 + k * Math.PI / 5; r = k % 2 ? 78 : 175; go(r * Math.cos(a), r * Math.sin(a)); }   // ten-point outline, run stitch
    for (k = 1; k <= 10; k++) { a = Math.PI / 2 + k * Math.PI / 5; r = k % 2 ? 70 : 163; go(r * Math.cos(a), r * Math.sin(a)); }
    b.colorChange(); go(0, 80, true); go(-20, 44, true);
    for (k = -44; k <= 44; k += 4) { r = Math.sqrt(48 * 48 - k * k) || 0; go(((k / 4) % 2 ? 1 : -1) * r, -k); }   // dot, fill rows
    return encodeDst(b.finalize("dst", "sample", null), "sample");
  }

  /* How a converted file reads back against its source: the needle points in order, a point repeated straight after itself counted
     once. -> { same, extra }: `extra` = needle points only the new file has (PES gets one where a short jump lands). */
  function compare(src, back) {
    var a = src.commands, b = back.commands, i = 0, j = 0, extra = 0, la = null, lb = null, pa, pb;
    var next = function (list, k, last) {
      while (k < list.length && (list[k][2] !== CMD_STITCH || (last && list[k][0] === last[0] && list[k][1] === last[1]))) k++;
      return k;
    };
    for (;;) {
      i = next(a, i, la); j = next(b, j, lb);
      if (j >= b.length) break;
      pb = b[j];
      if (i < a.length && a[i][0] === pb[0] && a[i][1] === pb[1]) { la = a[i]; i++; } else extra++;
      lb = pb; j++;
    }
    return { same: i >= a.length, extra: extra };
  }
  function sizeProblem(size, name) {
    if (!size) return name + " is empty (0 bytes). Save or export the design again and add the new file.";
    if (size > MAX_BYTES) return name + " is larger than 5 MB. Stitch files are far smaller; this tool reads files up to 5 MB.";
    return "";
  }
  function pesVersion(v) {
    var n = parseInt(v, 10);
    return isFinite(n) && n > 0 ? String(n >= 10 ? n / 10 : n) : "";
  }
  function formatName(e) { return e.format.toUpperCase() + (e.format === "pes" && pesVersion(e.design.version) ? " (version " + pesVersion(e.design.version) + ")" : ""); }
  function int(n) { return Math.round(n).toLocaleString("en-US"); }
  function plural(n, one, many) { return int(n) + " " + (n === 1 ? one : many); }
  function bytesText(n) { return n < 1024 ? int(n) + " bytes" : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB" : (n / 1048576).toFixed(1) + " MB"; }

  /* ================================================================== PART 3: what the two pages' screens share
     (file reading, the file list rows, saving, and keeping the pinned preview below the site menu) */
  function page(root, pre, MAX_FILES) {
    var $ = function (id) { return document.getElementById(pre + "-" + id); };
    var busy = 0, seq = 0;
    function setBusy(d) { busy = Math.max(0, busy + d); root.dataset.busy = busy ? "1" : "0"; }
    function status(t) { $("status").textContent = t; }
    function errors(list) {
      var box = $("error"); box.textContent = "";
      list.forEach(function (t) { var p = document.createElement("p"); p.textContent = t; box.appendChild(p); });
      box.hidden = !list.length;
    }
    function save(blob, name) {
      var url = URL.createObjectURL(blob), a = document.createElement("a");
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
    }
    /* one File (or the sample's bytes) -> an entry for the list, or an Error with a sentence for the visitor */
    function entry(buf, name) {
      var r = read(buf, name);
      r.design.blocks = null;          // the pages draw from the command list; the run lists are not needed, so their memory is given back
      var e = { key: ++seq, name: name, base: baseOf(name), design: r.design, format: r.format, named: r.named, own: hasOwnColors(r.colors),
                colors: drawColors(r.design, r.colors), blocks: colorBlocks(r.design), bytes: buf.byteLength, note: "" };
      if (e.named !== e.format) e.note = name + " is a " + e.format.toUpperCase() + " file by its content" +
        (FORMATS.indexOf(e.named) >= 0 ? " (its name says " + e.named.toUpperCase() + ")" : "") + ", so it is read as " + e.format.toUpperCase() + ".";
      return e;
    }
    function readFile(f) {
      var name = f.name || "design";
      var bad = sizeProblem(f.size, name);
      if (bad) return Promise.reject(new Error(bad));
      var bytes = f.arrayBuffer ? f.arrayBuffer() : new Promise(function (done, fail) {
        var fr = new FileReader();
        fr.onload = function () { done(fr.result); }; fr.onerror = function () { fail(new Error("read")); };
        fr.readAsArrayBuffer(f);
      });
      return bytes.then(function (buf) { return entry(buf, name); }).catch(function (err) {
        // our own refusals are plain Errors that carry a sentence; anything else means the file could not be taken in
        throw new Error(err && err.constructor === Error && err.message !== "read" ? err.message :
          name + " could not be read. The file is broken, or your browser could not open it; try adding it again.");
      });
    }
    /* read a list of Files one after another -> { ok: [entries], errs: [sentences] }; `have` = files already in the list */
    function readFiles(list, have) {
      list = Array.prototype.slice.call(list || []);
      var errs = [], ok = [], room = Math.max(0, MAX_FILES - have), chain = Promise.resolve();
      if (list.length > room) {
        errs.push("Up to " + MAX_FILES + " files at a time: " + plural(list.length - room, "file was", "files were") + " left out.");
        list = list.slice(0, room);
      }
      list.forEach(function (f) {
        chain = chain.then(function () { return readFile(f).then(function (e) { ok.push(e); }, function (err) { errs.push(err.message); }); });
      });
      return chain.then(function () { return { ok: ok, errs: errs }; });
    }
    /* a small picture of a design for its row in the list */
    function thumb(e) {
      var c = document.createElement("canvas");
      c.className = "ef-thumb"; c.setAttribute("aria-hidden", "true");
      draw(c, e.design, e.colors, 112, "#FFFFFF");
      return c;
    }
    function wire(onFiles) {
      var input = $("file"), drop = $("drop");
      input.addEventListener("change", function () { onFiles(this.files); this.value = ""; });
      ["dragenter", "dragover"].forEach(function (t) {
        drop.addEventListener(t, function (ev) { ev.preventDefault(); drop.classList.add("ef-over"); });
      });
      ["dragleave", "drop"].forEach(function (t) { drop.addEventListener(t, function () { drop.classList.remove("ef-over"); }); });
      drop.addEventListener("drop", function (ev) { ev.preventDefault(); onFiles(ev.dataTransfer && ev.dataTransfer.files); });
      root.addEventListener("dragover", function (ev) { ev.preventDefault(); });          // a file dropped next to the box is not opened
      root.addEventListener("drop", function (ev) { if (!drop.contains(ev.target)) { ev.preventDefault(); onFiles(ev.dataTransfer && ev.dataTransfer.files); } });
    }
    /* keep the preview below the site's pinned menu */
    function menuBottom() {
      var hd = document.getElementById("dt-site-header") || document.querySelector("header");
      if (!hd) return 0;
      var pos = getComputedStyle(hd).position;
      if (pos !== "sticky" && pos !== "fixed") return 0;
      return Math.max(0, Math.round(hd.getBoundingClientRect().bottom));
    }
    function fitPreview() {             // desktop: the preview box takes the room left under the menu, so the pinned column fits
      var pinned = root.querySelector(".pm-pinned"), stage = root.querySelector(".pm-stage");
      if (window.innerWidth <= 860 || !pinned || !stage) { root.style.removeProperty("--ef-maxh"); return; }
      var cs = getComputedStyle(stage), pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + 2;
      var room = window.innerHeight - menuBottom() - 24 - (pinned.offsetHeight - stage.offsetHeight) - pad;
      var v = Math.max(120, Math.min(440, Math.floor(room))) + "px";
      if (root.style.getPropertyValue("--ef-maxh") !== v) root.style.setProperty("--ef-maxh", v);
    }
    function pinFits() {
      var side = root.querySelector(".pm-side"), pinned = root.querySelector(".pm-pinned");
      if (!side || !pinned) return;
      fitPreview();
      side.classList.toggle("pm-stick", window.innerWidth > 860 && pinned.offsetHeight + menuBottom() + 24 <= window.innerHeight);
    }
    var topFrame = 0;
    function setTop() { topFrame = 0; root.style.setProperty("--pm-top", menuBottom() + "px"); pinFits(); }
    window.addEventListener("scroll", function () { if (!topFrame) topFrame = requestAnimationFrame(setTop); }, { passive: true });
    window.addEventListener("resize", function () { if (!topFrame) topFrame = requestAnimationFrame(setTop); });
    return { $: $, setBusy: setBusy, status: status, errors: errors, save: save, entry: entry, readFiles: readFiles, thumb: thumb, wire: wire,
             pinFits: pinFits, setTop: setTop };
  }

  return {
    CMD_STITCH: CMD_STITCH, CMD_JUMP: CMD_JUMP, CMD_COLOR_CHANGE: CMD_COLOR_CHANGE,
    parseStitchFile: parseStitchFile, parseDst: parseDst, parsePes: parsePes, parseExp: parseExp, parseJef: parseJef,
    encodeDst: encodeDst, encodeExp: encodeExp, encodePes: encodePes, encodeJef: encodeJef,
    PEC_PALETTE: PEC_PALETTE, JEF_PALETTE: JEF_PALETTE, PEC_DEFAULT_ORDER: PEC_DEFAULT_ORDER, JEF_DEFAULT_ORDER: JEF_DEFAULT_ORDER,
    PEC_BLANK_ICON: PEC_BLANK_ICON,
    FORMATS: FORMATS, MAX_BYTES: MAX_BYTES, SEW_MAX: SEW_MAX, extOf: extOf, baseOf: baseOf, sniff: sniff, read: read,
    fileColors: fileColors, drawColors: drawColors, hasOwnColors: hasOwnColors, colorBlocks: colorBlocks, longStitches: longStitches,
    hoopNote: hoopNote, convert: convert, inches: inches, needleBox: needleBox, sizeText: sizeText, frame: frame, strokes: strokes, draw: draw,
    crc32: crc32, zipParts: zipParts, uniqueNames: uniqueNames, sample: sample, compare: compare, sizeProblem: sizeProblem,
    formatName: formatName, int: int, plural: plural, bytesText: bytesText, page: page
  };
})();
