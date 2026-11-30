"""Tests für ledwall_pi.py ohne Raspberry Pi (Ausgabe wird ersetzt). Start: python3 pi/test_ledwall_pi.py"""
import json, os, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp()
os.environ['LEDWALL_PI_CONFIG'] = os.path.join(tmp, 'config.json')
os.environ['LEDWALL_PI_RUNTIME'] = os.path.join(tmp, 'run.json')
os.environ['LEDWALL_PI_BANK'] = os.path.join(tmp, 'bank.lwb')
os.environ['LEDWALL_PI_PLAYER'] = os.path.join(tmp, 'player.json')
import numpy as np
import ledwall_pi as L


class FakeOut:
    def __init__(self, cfg): self.frames = []; self.b = None
    def brightness(self, b): self.b = b
    def show(self, chain): self.frames.append(chain.copy())


def rgb565(r, g, b):
    v = ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)
    return bytes([v & 0xFF, v >> 8])


def test_crc_matches_app():
    # gleiches Paket wie protocol.js packet(0xff, SHOW): A5 5A FF 03 00 00 + CRC
    p = L.packet(0xFF, L.SHOW)
    assert p[:6] == bytes([0xA5, 0x5A, 0xFF, 0x03, 0, 0])
    assert L.parse_packets(p) == [(0xFF, L.SHOW, b'')]
    bad = bytearray(p); bad[-1] ^= 1
    assert L.parse_packets(bytes(bad)) == []


def test_frame_part_and_mapping():
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut)
    W, H = cfg['w'], cfg['h']
    # Wandbild: Pixel (x, y) bekommt Rot = x*4, Grün = y*5
    rows = 10
    for y0 in range(0, H, rows):
        n = min(rows, H - y0)
        pl = bytes([0, 1, y0 & 0xFF, y0 >> 8, n, 0]) + b''.join(rgb565(x * 4, y * 5, 0) for y in range(y0, y0 + n) for x in range(W))
        rx.on_datagram(L.packet(0xFF, L.FRAME_PART, pl))
    rx.on_datagram(L.packet(0xFF, L.SHOW))
    assert rx.frames == 1 and rx.shown is not None
    chain = L.map_frame(rx.current_image(), rx.map)
    assert chain.shape == (cfg['ph'], cfg['pw'] * len(cfg['panels']), 3)
    # Panel 1 (Kette beginnt unten links): erstes Pixel = Wandpixel (0, 32)
    def red(x): return (x * 4) >> 3 << 3
    assert abs(int(chain[0, 0, 1]) - 32 * 5) <= 4, chain[0, 0]
    # Panel 6 = oben rechts (32, 0): Kettenspalte 5*32, Zeile 0
    assert abs(int(chain[0, 5 * 32, 0]) - red(32) * 255 // 248) <= 8, chain[0, 160]
    assert int(chain[0, 5 * 32, 1]) <= 4


def test_full_frame_888_and_commands():
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut)
    W, H = cfg['w'], cfg['h']
    px = bytes([10, 20, 30]) * (W * H)
    rx.on_datagram(L.packet(0xFF, L.FRAME_RGB888, bytes([L.FLAG_SHOW]) + px))
    assert rx.frames == 1 and tuple(rx.shown[5, 5]) == (10, 20, 30)
    # falsche Adresse wird ignoriert
    rx.on_datagram(L.packet(7, L.FRAME_RGB888, bytes([L.FLAG_SHOW]) + px))
    assert rx.frames == 1
    assert rx.command('TEST 5') == 'OK' and rx.current_image().min() == 255
    assert rx.command('TEST 0') == 'OK'
    # Lage ändern (ohne Neustart), dann Panelgröße (mit Neustart)
    assert rx.command('SET panels=0,0,0;32,0,0;0,16,0;32,16,0;0,32,0;32,32,0') == 'OK' and not rx.restart
    assert rx.cfg['panels'][0] == [0, 0, 0]
    assert rx.command('SET pw=64 panels=0,0,0;0,16,0;0,32,0') == 'OK' and rx.restart
    assert rx.command('SET panels=60,0,0') .startswith('ERR')
    assert rx.command('SET mapping=quatsch').startswith('ERR')
    assert rx.command('SAVE') == 'OK' and json.load(open(os.environ['LEDWALL_PI_CONFIG']))['pw'] == 64
    st = rx.state()
    for k in ('fw', 'addr', 'name', 'w', 'h', 'pw', 'ph', 'panels', 'order', 'bright', 'gamma', 'div', 'baud', 'saved'):
        assert k in st, k
    assert st['saved'] is True


def test_idle_and_test_images():
    cfg, saved = L.load_config()
    for m in range(6):
        img = L.test_image(cfg, m)
        assert img.shape == (cfg['h'], cfg['w'], 3)
    rx = L.Receiver(cfg, saved, FakeOut)
    assert rx.current_image().shape == (cfg['h'], cfg['w'], 3)


def make_bank(W=64, H=48, fpb=4, colors=((255, 0, 0), (0, 0, 255)), loop=4):
    """Kleine RGB888-Bank wie R.buildBank: je Pattern eine Farbe, Bild k hat Grün = k."""
    import struct
    count = len(colors)
    fb = W * H * 3
    frames = loop * fpb
    total = 32 + 32 * count + count * frames * fb
    d = bytearray(total)
    d[0:4] = b'LWB1'
    struct.pack_into('<HHHBBH', d, 4, W, H, 1200, fpb, 0, count)
    struct.pack_into('<III', d, 16, 32, 0, total)
    off = 32 + 32 * count
    for i, (r, g, b) in enumerate(colors):
        e = 32 + 32 * i
        name = ('P%d' % i).encode()
        d[e:e + len(name)] = name
        struct.pack_into('<HHII', d, e + 20, loop, 1, frames, off)
        for k in range(frames):
            d[off:off + fb] = bytes([r, k, b]) * (W * H)
            off += fb
    return bytes(d)


def test_bank_upload_and_playback():
    import zlib
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut)
    data = make_bank()
    assert rx.upload(data, zlib.crc32(data) + 1) == 'ERR Prüfsumme'
    assert rx.upload(data, zlib.crc32(data)) == 'OK'
    st = rx.state()
    assert st['bank']['ok'] and st['bank']['patterns'] == 2 and st['patterns'][1]['name'] == 'P1'
    # Takt festlegen: Beat 1,5 bei 4 Bildern pro Beat -> Bild 6
    rx.command('STOP')
    rx.player.beat0 = 1.5
    img = rx.bank_image()
    assert tuple(img[10, 10]) == (255, 6, 0), img[10, 10]
    # sofortiger Wechsel auf Pattern 2 (blau)
    assert rx.command('PATTERN 1 now') == 'OK'
    assert tuple(rx.bank_image()[0, 0]) == (0, 6, 255)
    # Wechsel zum nächsten Takt
    assert rx.command('PATTERN 0') == 'OK' and rx.player.next == 0
    rx.player.beat0 = 4.25
    assert tuple(rx.bank_image()[0, 0]) == (255, 1, 0) and rx.player.pattern == 0
    # Ableton Link übernimmt Tempo und Beat
    assert rx.command('LINK 128 33.0') == 'OK'
    assert rx.player.playing and abs(rx.player.bpm - 128) < 1e-9 and rx.state()['link']
    assert rx.command('BPM 500').startswith('ERR') and rx.command('BPM 140') == 'OK'
    # Bank bleibt nach Neustart erhalten
    rx2 = L.Receiver(cfg, saved, FakeOut)
    assert rx2.bank is not None and len(rx2.bank.patterns) == 2
    # Live-Vorschau hat Vorrang vor der Bank
    W, H = cfg['w'], cfg['h']
    rx2.on_datagram(L.packet(0xFF, L.FRAME_RGB888, bytes([L.FLAG_SHOW]) + bytes([1, 2, 3]) * (W * H)))
    assert tuple(rx2.current_image()[0, 0]) == (1, 2, 3)


def test_bank_wall_region():
    # Leinwand 128x48, Wand zeigt die rechte Hälfte (Region in 1/16 Pixel)
    import struct
    data = bytearray(make_bank(W=128, H=48, colors=((10, 0, 0),), loop=1, fpb=1))
    fb = 128 * 48 * 3
    off = 32 + 32
    for y in range(48):
        for x in range(64, 128):
            o = off + (y * 128 + x) * 3
            data[o:o + 3] = bytes([0, 0, 200])
    setup = len(data)
    data += b'LWS1' + struct.pack('<HBB', 1, 1, 0) + bytes([1, 0]) + struct.pack('<HHHHHH', 64, 48, 64 * 16, 0, 64 * 16, 48 * 16) + bytes(18)
    struct.pack_into('<II', data, 20, setup, len(data))
    b = L.Bank(bytes(data))
    sy, sx, valid = b.sampler(1, 64, 48)
    img = b.frame(0, 0)[sy, sx]
    assert valid.all() and tuple(img[0, 0]) == (0, 0, 200) and tuple(img[47, 63]) == (0, 0, 200)


if __name__ == '__main__':
    for name, fn in list(globals().items()):
        if name.startswith('test_'):
            fn(); print('ok', name)
    print('alle Pi-Tests bestanden')
