const test = require('node:test');
const assert = require('node:assert');
const R = require('../js/renderer.js');
const S = require('../js/setup.js');
const P = require('../js/protocol.js');

test('Setup normalisieren füllt Lücken und begrenzt Werte', () => {
  const s = S.normalizeSetup({ mode: 'span', walls: [{ address: 999, pos: { x: 1 } }] });
  assert.strictEqual(s.mode, 'span');
  assert.strictEqual(s.walls[0].address, 254);
  assert.deepStrictEqual(s.walls[0].pos, { x: 1, y: 1.2, z: 0 });
  assert.strictEqual(S.normalizeSetup(null).walls.length, 1);
});

test('Verteilt: zwei Wände nebeneinander ergeben eine 128x48-Leinwand', () => {
  const s = S.defaultSetup();
  const w = (S.wallSize(s.walls[0]).w);
  s.mode = 'span';
  s.walls = [S.makeWall(1, { pos: { x: -w / 2, y: 1, z: 0 } }), S.makeWall(2, { pos: { x: w / 2, y: 1, z: 0 } })];
  const L = S.spanLayout(s);
  assert.strictEqual(L.W, 128);
  assert.strictEqual(L.H, 48);
  assert.ok(Math.abs(L.regions[s.walls[1].id].x - 64) < 1e-6);
  // Verlauf läuft über beide Wände: rechte Wand setzt die linke fort
  const pat = R.makePattern('g', [R.makeLayer('gradient', { params: { size: 1000, speed: 0 }, paletteBlend: 'smooth', palette: ['#000000', '#ffffff'] })], 4);
  const frames = S.renderWalls(pat, 0, s);
  const big = R.renderPattern(pat, 0, 128, 48);
  const right = frames[s.walls[1].id];
  assert.strictEqual(right[(10 * 64 + 0) * 3], big[(10 * 128 + 64) * 3]);
});

test('Gleiches Bild: jede Wand bekommt das ganze Pattern', () => {
  const s = S.defaultSetup();
  s.walls.push(S.makeWall(2));
  const pat = R.makePattern('p', [R.makeLayer('plasma')], 4);
  const f = S.renderWalls(pat, 1, s);
  assert.deepStrictEqual(Array.from(f[s.walls[0].id]), Array.from(R.renderPattern(pat, 1, 64, 48)));
});

test('Protokoll: CRC-Prüfwert und Paketaufbau', () => {
  assert.strictEqual(P.crc16(Buffer.from('123456789')), 0x29b1);
  assert.strictEqual(P.crc32(Buffer.from('123456789')), 0xcbf43926);
  const pk = P.packet(5, P.TYPE.IDENT, Uint8Array.from([3]));
  assert.deepStrictEqual(Array.from(pk.subarray(0, 7)), [0xa5, 0x5a, 5, 7, 1, 0, 3]);
  const f = P.frame(1, new Float32Array(64 * 48 * 3), 'rgb565', P.FLAG_SHOW);
  assert.strictEqual(f.length, 8 + 1 + 64 * 48 * 2);
});

test('Bank mit Raum-Setup: Kopf enthält Setup-Offset und Gesamtgröße', () => {
  const proj = R.makeProject();
  proj.patterns = [R.makePattern('a', [R.makeLayer('plasma')], 1)];
  proj.setup = S.normalizeSetup({ mode: 'copy', walls: [S.makeWall(3, { channel: 1 }), S.makeWall(4)] });
  const g = S.bankGeometry(proj);
  const buf = R.buildBank(proj, Object.assign({ refBpm: 120, fps: 10, format: 'rgb565' }, g));
  const dv = new DataView(buf.buffer);
  const setup = dv.getUint32(20, true);
  assert.strictEqual(dv.getUint32(24, true), buf.length);
  assert.strictEqual(String.fromCharCode(...buf.subarray(setup, setup + 4)), 'LWS1');
  assert.strictEqual(dv.getUint16(setup + 4, true), 2);
  assert.strictEqual(buf[setup + 8], 3);      // Adresse Wand 1
  assert.strictEqual(buf[setup + 9], 1);      // Ausgang 2
  assert.strictEqual(dv.getUint16(setup + 8 + 10, true), 64 * 16);
});

test('Live-Vorschau per WLAN: Zeilenblöcke passen in ein UDP-Paket und decken das Bild ab', () => {
  const W = 64, H = 48;
  const img = new Float32Array(W * H * 3);
  img[(47 * W + 63) * 3 + 2] = 1; // letztes Pixel blau
  const pks = P.framePartPackets(img, W, H);
  const parts = pks.slice(0, -1);
  assert.strictEqual(pks[pks.length - 1][3], P.TYPE.SHOW);
  let rows = 0;
  for (const pk of parts) {
    assert.ok(pk.length <= 1472, 'Paket zu groß: ' + pk.length);
    assert.strictEqual(pk[3], P.TYPE.FRAME_PART);
    const len = pk[4] | (pk[5] << 8);
    assert.strictEqual(pk.length, 8 + len);
    const crc = P.crc16(pk.subarray(2, 6 + len));
    assert.strictEqual(pk[6 + len] | (pk[7 + len] << 8), crc);
    const y0 = pk[8] | (pk[9] << 8), n = pk[10] | (pk[11] << 8);
    assert.strictEqual(y0, rows);
    rows += n;
  }
  assert.strictEqual(rows, H);
  const last = parts[parts.length - 1];
  assert.strictEqual(last[last.length - 4] | (last[last.length - 3] << 8), 0x001f); // RGB565 blau
});

test('Verbund: Wände 1 und 3 nebeneinander ergeben eine Leinwand, Wand 2 zeigt einen Ausschnitt', () => {
  const s = S.normalizeSetup({
    mode: 'group',
    walls: [S.makeWall(1, { id: 'w1' }), S.makeWall(2, { id: 'w2' }), S.makeWall(3, { id: 'w3', width: 32, height: 48 })],
    group: { members: [{ id: 'w1' }, { id: 'w3' }, { id: 'weg' }, { id: 'w1' }] },
  });
  assert.deepStrictEqual(s.group.members.map((m) => m.id), ['w1', 'w3']); // unbekannte und doppelte raus
  S.arrangeGroup(s, 'row');
  assert.deepStrictEqual(S.groupCanvas(s), { width: 96, height: 48 });
  const L = S.groupLayout(s);
  assert.deepStrictEqual(L.regions.w3, { x: 64, y: 0, w: 32, h: 48 });
  assert.deepStrictEqual(L.regions.w2, { x: 16, y: 0, w: 64, h: 48 }); // gleiches Seitenverhältnis, mittig
  S.arrangeGroup(s, 'column');
  assert.deepStrictEqual(S.groupCanvas(s), { width: 64, height: 96 });

  // Bank: Leinwand = Verbund, Ausschnitte pro Wand, Modusbyte 1 (Ausschnitte)
  S.arrangeGroup(s, 'row');
  const proj = R.makeProject();
  proj.patterns.push(R.makePattern('A', [R.makeLayer('solid', { palette: ['#ff0000'] })], 1));
  proj.setup = s;
  const geo = S.bankGeometry(proj);
  assert.strictEqual(geo.width, 96);
  assert.strictEqual(geo.mode, 'group');
  const buf = R.buildBank(proj, Object.assign({ refBpm: 120, fps: 10, format: 'rgb565' }, geo));
  const dv = new DataView(buf.buffer);
  assert.strictEqual(dv.getUint16(4, true), 96);
  const setup = dv.getUint32(20, true);
  assert.strictEqual(buf[setup + 6], 1);
  assert.strictEqual(dv.getUint16(setup + 8 + 2 * 32 + 6, true), 64 * 16); // Wand 3 ab x = 64

  // Vorschau pro Wand: jede Wand bekommt ihre eigene Größe
  const fr = S.renderWalls(proj.patterns[0], 0, s, {});
  assert.strictEqual(fr.w3.length, 32 * 48 * 3);
  assert.ok(fr.w1[0] > 0.9);

  // ohne Mitglieder: wie "gleiches Bild"
  s.group.members = [];
  assert.strictEqual(S.groupCanvas(s), null);
  assert.strictEqual(S.bankGeometry(proj).mode, 'copy');
});
