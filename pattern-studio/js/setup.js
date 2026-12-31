/*
 * Raum-Setup: wo stehen die LED-Wände, welche Adresse haben sie und was zeigen sie.
 * Wird im Projekt gespeichert (project.setup). Koordinaten in Metern, y zeigt nach oben,
 * Ursprung = Mitte des Bodens. Drehung in Grad.
 */
(function (root, factory) {
  const api = factory(typeof module === 'object' && module.exports ? require('./renderer.js') : root.LEDRenderer);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LEDSetup = api;
})(typeof self !== 'undefined' ? self : this, function (R) {
  'use strict';

  const MAX_CANVAS = 1024; // größte Leinwand im Modus "verteilt" (Pixel je Richtung)

  function makeWall(n, overrides) {
    return Object.assign({
      id: R.newId('wall'),
      name: 'Wand ' + n,
      address: n,
      uid: '',             // verknüpfter Empfänger (USB-Seriennummer)
      width: 64,
      height: 48,
      pitch: 4,            // Pixelabstand in mm
      channel: 0,          // Ausgang am Sender (0 = GP0, 1 = GP4)
      pos: { x: 0, y: 1.2, z: 0 },
      rot: { x: 0, y: 0, z: 0 },
    }, overrides || {});
  }

  function defaultSetup() {
    return { room: { w: 6, d: 4, h: 3 }, mode: 'copy', walls: [makeWall(1, { pos: { x: 0, y: 1.2, z: -1.9 } })], group: { members: [] } };
  }

  /*
   * Verbund (Modus "group"): ausgewählte Wände per Software zu einer großen Wand zusammengesetzt,
   * unabhängig davon, wo sie im Raum stehen. members: [{ id, x, y }] mit x/y = Lage der Wand im
   * Verbund in Pixeln (oben links 0,0).
   */
  function normalizeGroup(g, walls) {
    const ids = new Set(walls.map((w) => w.id));
    const seen = new Set();
    const members = (g && Array.isArray(g.members) ? g.members : []).filter((m) => {
      if (!m || !ids.has(m.id) || seen.has(m.id)) return false;
      seen.add(m.id);
      return true;
    }).map((m) => ({ id: m.id, x: Math.max(0, Math.round(num(m.x, 0))), y: Math.max(0, Math.round(num(m.y, 0))) }));
    return { members };
  }

  // Wände des Verbunds in Reihenfolge der Liste nebeneinander ('row') oder übereinander ('column') legen
  function arrangeGroup(setup, how) {
    let x = 0, y = 0;
    const byId = Object.fromEntries(setup.walls.map((w) => [w.id, w]));
    for (const m of setup.group.members) {
      const w = byId[m.id];
      if (!w) continue;
      m.x = how === 'row' ? x : 0;
      m.y = how === 'row' ? 0 : y;
      x += w.width;
      y += w.height;
    }
  }

  function groupLayout(setup) {
    const byId = Object.fromEntries(setup.walls.map((w) => [w.id, w]));
    const members = ((setup.group && setup.group.members) || []).filter((m) => byId[m.id]);
    if (!members.length) return null;
    const minX = Math.min(...members.map((m) => m.x)), minY = Math.min(...members.map((m) => m.y));
    let W = 1, H = 1;
    const regions = {};
    for (const m of members) {
      const w = byId[m.id];
      const r = regions[m.id] = { x: m.x - minX, y: m.y - minY, w: w.width, h: w.height };
      W = Math.max(W, r.x + r.w);
      H = Math.max(H, r.y + r.h);
    }
    W = Math.min(MAX_CANVAS, W);
    H = Math.min(MAX_CANVAS, H);
    // Wände außerhalb des Verbunds: ganzes Bild, mittig zugeschnitten auf ihr Seitenverhältnis
    for (const w of setup.walls) {
      if (regions[w.id]) continue;
      const a = w.width / w.height;
      const rw = a > W / H ? W : H * a, rh = a > W / H ? W / a : H;
      regions[w.id] = { x: (W - rw) / 2, y: (H - rh) / 2, w: rw, h: rh };
    }
    return { W, H, regions };
  }

  // Leinwand + Ausschnitte für die Modi "verteilt" und "Verbund" (null bei "gleiches Bild")
  function layoutFor(setup) {
    if (setup.mode === 'span') return spanLayout(setup);
    if (setup.mode === 'group') return groupLayout(setup);
    return null;
  }

  // Leinwandgröße, die das Projekt im Verbund-Modus haben muss (sonst null)
  function groupCanvas(setup) {
    if (!setup || setup.mode !== 'group') return null;
    const L = groupLayout(setup);
    return L ? { width: L.W, height: L.H } : null;
  }

  function num(v, d) { v = +v; return isFinite(v) ? v : d; }

  function normalizeSetup(s) {
    const d = defaultSetup();
    if (!s || typeof s !== 'object') return d;
    const out = {
      room: { w: num(s.room && s.room.w, 6), d: num(s.room && s.room.d, 4), h: num(s.room && s.room.h, 3) },
      mode: s.mode === 'span' || s.mode === 'group' ? s.mode : 'copy',
      walls: Array.isArray(s.walls) ? s.walls.map((w, i) => {
        const base = makeWall(i + 1);
        return Object.assign(base, w, {
          address: Math.max(1, Math.min(254, Math.round(num(w.address, i + 1)))),
          width: Math.max(1, Math.round(num(w.width, 64))),
          height: Math.max(1, Math.round(num(w.height, 48))),
          pitch: Math.max(0.5, num(w.pitch, 4)),
          channel: w.channel === 1 ? 1 : 0,
          pos: { x: num(w.pos && w.pos.x, 0), y: num(w.pos && w.pos.y, 1.2), z: num(w.pos && w.pos.z, 0) },
          rot: { x: num(w.rot && w.rot.x, 0), y: num(w.rot && w.rot.y, 0), z: num(w.rot && w.rot.z, 0) },
          id: w.id || base.id,
        });
      }) : d.walls,
    };
    out.group = normalizeGroup(s.group, out.walls);
    return out;
  }

  // Größe einer Wand in Metern
  function wallSize(w) { return { w: (w.width * w.pitch) / 1000, h: (w.height * w.pitch) / 1000 }; }

  /*
   * Modus "verteilt": alle Wände bilden zusammen eine große Leinwand, von vorne gesehen
   * (x/y-Position, Drehung wird ignoriert). Rasterweite = kleinster Pixelabstand.
   */
  function spanLayout(setup) {
    const walls = setup.walls;
    if (!walls.length) return null;
    const cp = Math.min(...walls.map((w) => w.pitch)) / 1000;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const w of walls) {
      const s = wallSize(w);
      minX = Math.min(minX, w.pos.x - s.w / 2); maxX = Math.max(maxX, w.pos.x + s.w / 2);
      minY = Math.min(minY, w.pos.y - s.h / 2); maxY = Math.max(maxY, w.pos.y + s.h / 2);
    }
    const W = Math.min(MAX_CANVAS, Math.max(1, Math.round((maxX - minX) / cp)));
    const H = Math.min(MAX_CANVAS, Math.max(1, Math.round((maxY - minY) / cp)));
    const regions = {};
    for (const w of walls) {
      const s = wallSize(w);
      regions[w.id] = { x: (w.pos.x - s.w / 2 - minX) / cp, y: (maxY - (w.pos.y + s.h / 2)) / cp, w: s.w / cp, h: s.h / cp };
    }
    return { W, H, regions };
  }

  /*
   * Rendert das Pattern für jede Wand. Ergebnis: { [wallId]: Float32Array(width*height*3) }
   */
  function renderWalls(pattern, beat, setup, cache) {
    cache = cache || {};
    const out = {};
    if (!pattern) return out;
    const L = layoutFor(setup);
    if (L) {
      const key = setup.mode + L.W + 'x' + L.H;
      const big = cache[key] = R.renderPattern(pattern, beat, L.W, L.H, cache[key]);
      for (const w of setup.walls) {
        const r = L.regions[w.id];
        const buf = out[w.id] = cache['w' + w.id] && cache['w' + w.id].length === w.width * w.height * 3
          ? cache['w' + w.id] : (cache['w' + w.id] = new Float32Array(w.width * w.height * 3));
        for (let y = 0; y < w.height; y++) {
          const sy = Math.floor(r.y + ((y + 0.5) * r.h) / w.height);
          for (let x = 0; x < w.width; x++) {
            const sx = Math.floor(r.x + ((x + 0.5) * r.w) / w.width);
            const o = (y * w.width + x) * 3;
            if (sx < 0 || sy < 0 || sx >= L.W || sy >= L.H) { buf[o] = buf[o + 1] = buf[o + 2] = 0; continue; }
            const i = (sy * L.W + sx) * 3;
            buf[o] = big[i]; buf[o + 1] = big[i + 1]; buf[o + 2] = big[i + 2];
          }
        }
      }
    } else {
      for (const w of setup.walls) {
        const key = 'copy' + w.width + 'x' + w.height;
        if (!cache['_done_' + key]) {
          cache[key] = R.renderPattern(pattern, beat, w.width, w.height, cache[key]);
          cache['_done_' + key] = true;
        }
        out[w.id] = cache[key];
      }
      for (const k of Object.keys(cache)) if (k.startsWith('_done_')) delete cache[k];
    }
    return out;
  }

  /*
   * Geometrie für den Bank-Export: Leinwandgröße und pro Wand der Ausschnitt.
   * Ohne Wände: nur die Leinwand (W x H des Projekts), Bilder gehen an alle Wände.
   */
  function bankGeometry(project) {
    const setup = project.setup;
    if (!setup || !setup.walls.length) return { width: project.width, height: project.height, walls: [], mode: 'copy' };
    const L = layoutFor(setup);
    if (L) {
      return {
        width: L.W, height: L.H, mode: setup.mode,
        walls: setup.walls.map((w) => ({ address: w.address, channel: w.channel, width: w.width, height: w.height, name: w.name, region: L.regions[w.id] })),
      };
    }
    const first = setup.walls[0];
    return {
      width: first.width, height: first.height, mode: 'copy',
      walls: setup.walls.map((w) => ({ address: w.address, channel: w.channel, width: w.width, height: w.height, name: w.name,
        region: { x: 0, y: 0, w: first.width, h: first.height } })),
    };
  }

  return { makeWall, defaultSetup, normalizeSetup, wallSize, spanLayout, groupLayout, layoutFor, groupCanvas, arrangeGroup,
    renderWalls, bankGeometry };
});
