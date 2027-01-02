"""Tests für ledwall_pi.py ohne Raspberry Pi (Ausgabe wird ersetzt). Start: python3 pi/test_ledwall_pi.py"""
import json, os, sys, tempfile
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
tmp = tempfile.mkdtemp()
os.environ['LEDWALL_PI_CONFIG'] = os.path.join(tmp, 'config.json')
os.environ['LEDWALL_PI_RUNTIME'] = os.path.join(tmp, 'run.json')
os.environ['LEDWALL_PI_BANK'] = os.path.join(tmp, 'bank.lwb')
os.environ['LEDWALL_PI_PLAYER'] = os.path.join(tmp, 'player.json')
os.environ['LEDWALL_PI_DMX'] = os.path.join(tmp, 'dmx.json')
os.environ['LEDWALL_PI_BRIDGE'] = os.path.join(tmp, 'bridge.json')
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


def hub75_config():
    cfg, saved = L.load_config()
    cfg['output'] = 'hub75'
    return cfg, saved


def test_frame_part_and_mapping():
    cfg, saved = hub75_config()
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
    cfg, saved = hub75_config()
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
    cfg, saved = hub75_config()
    for m in range(L.TEST_COUNT):
        img = L.test_image(cfg, m)
        assert img.shape == (cfg['h'], cfg['w'], 3)
    assert (L.test_image(cfg, L.TEST_GREEN)[:, :, 1] == 255).all()
    assert L.test_image(cfg, L.TEST_CHECKER)[0, 1].tolist() == [255, 255, 255]
    scan = L.test_image(cfg, L.TEST_SCAN, step=3)
    assert scan[3].any() and not scan[2].any()
    scan = L.test_image(cfg, L.TEST_SCAN, step=cfg['h'] + 5)
    assert scan[:, 5].any() and not scan[:, 4].any()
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
    cfg, saved = hub75_config()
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


class FakeUart:
    def __init__(self, cfg): self.out = bytearray()
    def write(self, d): self.out += d
    def drain(self): pass


def test_sender_uart_frames_and_ctrl():
    import zlib, threading, time
    cfg, saved = L.load_config()
    cfg['output'] = 'uart'
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    assert rx.sender and rx.out is None and isinstance(rx.uart, FakeUart)
    data = make_bank()
    assert rx.upload(data, zlib.crc32(data)) == 'OK'
    rx.command('STOP'); rx.player.beat0 = 1.5
    rx.command('BRIGHT 100'); rx.command('IDENT 3')
    stop = threading.Event()
    t = threading.Thread(target=rx.sender_loop, args=(stop,), daemon=True); t.start()
    time.sleep(0.3); stop.set(); t.join(1)
    pk = L.parse_packets(bytes(rx.uart.out))
    types = [p[1] for p in pk]
    assert L.BRIGHTNESS in types and L.IDENT in types and L.FRAME_RGB888 in types and L.SHOW in types, types
    fr = next(p for p in pk if p[1] == L.FRAME_RGB888)
    assert fr[0] == 0xFF and len(fr[2]) == 1 + 64 * 48 * 3 and fr[2][1:4] == bytes([255, 6, 0])
    assert rx.state()['sender'] and rx.state()['uartOk']


def test_sender_per_wall_and_live():
    import struct
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    # Bank 128x48 mit zwei Wänden (links Adresse 1, rechts Adresse 2)
    data = bytearray(make_bank(W=128, H=48, colors=((10, 0, 0),), loop=1, fpb=1))
    off = 64
    for y in range(48):
        for x in range(64, 128):
            o = off + (y * 128 + x) * 3
            data[o:o + 3] = bytes([0, 0, 200])
    setup = len(data)
    w = lambda a, rx_: bytes([a, 0]) + struct.pack('<HHHHHH', 64, 48, rx_ * 16, 0, 64 * 16, 48 * 16) + bytes(18)
    data += b'LWS1' + struct.pack('<HBB', 2, 1, 0) + w(1, 0) + w(2, 64)
    struct.pack_into('<II', data, 20, setup, len(data))
    assert rx.set_bank(bytes(data)) is None and not rx.bank.broadcast()
    pk = [L.parse_packets(x)[0] for x in rx.build_frame_packets(0.0)]
    assert [(p[0], p[1]) for p in pk] == [(1, L.FRAME_RGB888), (2, L.FRAME_RGB888), (0xFF, L.SHOW)]
    assert pk[0][2][1:4] == bytes([10, 0, 0]) and pk[1][2][1:4] == bytes([0, 0, 200])
    # Live-Vorschau geht als RGB565 an alle
    W, H = cfg['w'], cfg['h']
    rx.on_datagram(L.packet(0xFF, L.FRAME_RGB888, bytes([L.FLAG_SHOW]) + bytes([255, 255, 255]) * (W * H)))
    pk = [L.parse_packets(x)[0] for x in rx.build_frame_packets(0.0)]
    assert pk[0][1] == L.FRAME_RGB565 and pk[0][2][1:3] == b'\xff\xff'


def test_both_uart_and_panels():
    """Modus 'both': Bilder per UART an die Zeros und gleichzeitig auf die Panels am Adapter."""
    import zlib, threading, time
    cfg, saved = L.load_config()
    cfg['output'] = 'both'
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    assert rx.sender and rx.local and isinstance(rx.out, FakeOut) and isinstance(rx.uart, FakeUart)
    st = rx.state()
    assert st['output'] == 'both' and st['sender'] and st['local']
    data = make_bank()
    assert rx.upload(data, zlib.crc32(data)) == 'OK'
    rx.command('STOP'); rx.player.beat0 = 1.5
    rx.command('BRIGHT 90')
    assert rx.out.b == 90
    stop = threading.Event()
    threads = [threading.Thread(target=f, args=(stop,), daemon=True) for f in (rx.sender_loop, rx.display_loop)]
    for t in threads: t.start()
    time.sleep(0.4); stop.set()
    for t in threads: t.join(1)
    pk = L.parse_packets(bytes(rx.uart.out))
    fr = [p for p in pk if p[1] == L.FRAME_RGB888]
    assert fr and fr[0][2][1:4] == bytes([255, 6, 0])
    assert L.BRIGHTNESS in [p[1] for p in pk]
    # die eigenen Panels zeigen dasselbe Bankbild (beide Wege stören sich nicht)
    assert rx.out.frames, 'keine Bilder auf den Panels'
    assert tuple(rx.out.frames[-1].reshape(-1, 3)[0]) == (255, 6, 0)
    assert L.apply_settings(dict(cfg), 'output=both')[1] is None
    assert L.apply_settings(dict(cfg), 'output=foo')[1].startswith('output')



def test_scan_animates_on_panels():
    """Lauflinie am Pi: die Panels bekommen laufend neue Bilder (nicht nur alle 2 s)."""
    import threading, time
    cfg, saved = L.load_config()
    cfg['output'] = 'hub75'
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    rx.command('TEST %d' % L.TEST_SCAN)
    stop = threading.Event()
    t = threading.Thread(target=rx.display_loop, args=(stop,), daemon=True)
    t.start(); time.sleep(0.5); stop.set(); t.join(1)
    assert len(rx.out.frames) >= 6, len(rx.out.frames)
    assert L.apply_settings(dict(cfg), 'refresh=120')[0]['refresh'] == 120
    assert L.apply_settings(dict(cfg), 'refresh=-1')[1].startswith('refresh')


def test_dmx_scenes_faders():
    d = L.Dmx({'channels': [{'ch': 1, 'name': 'Rot'}],
               'scenes': [{'name': 'A', 'fade': 0, 'values': {'1': 200, '3': 50}},
                          {'name': 'B', 'fade': 2.0, 'values': {'1': 0, '2': 100}}],
               'faders': [{'name': 'Dimmer', 'channels': [3], 'mode': 'max'},
                          {'name': 'Fix', 'channels': [5], 'mode': 'set'},
                          {'name': 'Master', 'channels': [1, 2, 3], 'mode': 'master'}]})
    d.select(0, now=10.0)
    o = d.output(now=10.0)
    assert o[0] == 200 and o[2] == 50 and o[1] == 0
    d.set_fader(0, 180); d.set_fader(1, 77)
    o = d.output(now=10.0)
    assert o[2] == 180 and o[4] == 77
    d.set_fader(2, 128)  # Master halbiert
    o = d.output(now=10.0)
    assert o[0] == 100 and o[2] == 90
    d.set_fader(2, None)
    d.select(1, now=20.0)  # 2 s Überblendung
    o = d.output(now=21.0)
    assert o[0] == 100 and o[1] == 50, o[:3]
    o = d.output(now=23.0)
    assert o[0] == 0 and o[1] == 100
    d.blackout = True
    assert d.output(now=23.0).max() == 0
    pkt = L.enttec_pro_packet(bytes(512))
    assert pkt[0] == 0x7E and pkt[1] == 6 and pkt[2] | pkt[3] << 8 == 513 and pkt[-1] == 0xE7 and len(pkt) == 518


def test_dmx_commands_and_port():
    import threading, time
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    rx.dmx.set_setup({'scenes': [{'name': 'Hell', 'fade': 0, 'values': {'10': 255}}], 'faders': [{'name': 'F', 'channels': [11]}]})
    assert rx.command('SCENE 0') == 'OK' and rx.command('SCENE 5').startswith('ERR')
    assert rx.command('FADER 0 99') == 'OK'
    sent = []

    class FakePort:
        def __init__(self, kind, dev): self.kind = kind
        def send(self, data): sent.append(bytes(data))
        def close(self): pass
    rx.cfg['dmx_device'] = '/dev/fake'; rx.cfg['dmx_type'] = 'enttec-pro'
    stop = threading.Event()
    t = threading.Thread(target=rx.dmx_loop, args=(stop, FakePort), daemon=True); t.start()
    time.sleep(0.2); stop.set(); t.join(1)
    assert sent and sent[-1][9] == 255 and sent[-1][10] == 99
    st = rx.state()['dmx']
    assert st['ok'] and st['scene'] == 0 and st['scenes'] == ['Hell'] and st['faders'] == [99]


def test_bridge_message_and_loop():
    import socket, threading, time
    # gleiches Format und gleiche Glättung wie LightBridge.swift
    assert L.bridge_message(128, 5.5, True, 2, 3, 5, 1, 5) == 'BPM=256.00,BEAT=11.0000,PHASE=3.0000,PLAYING=1,APAT=3,IPAT=5,WAPAT=1,WIPAT=5'
    sm = L.BeatSmoother()
    assert sm.smoothed(120, 0.0, True, 0.0) == 0.0
    assert abs(sm.smoothed(120, 1.003, True, 0.5) - 1.0) < 1e-9
    assert sm.smoothed(120, 2.2, True, 1.0) == 2.2
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); srv.bind(('127.0.0.1', 0)); srv.settimeout(2)
    port = srv.getsockname()[1]
    rx.set_bridge({'enabled': True, 'multiplier': 2, 'relayActive': 7, 'destinations': [{'id': 'r', 'host': '127.0.0.1', 'port': port, 'kind': 'relay'}]})
    assert rx.command('LINK 125 8 0') == 'OK' and rx.bridge_playing() is False
    assert rx.command('BRIDGE wallIdle=9') == 'OK' and rx.bridge['wallIdle'] == 9
    stop = threading.Event()
    t = threading.Thread(target=rx.bridge_loop, args=(stop,), daemon=True); t.start()
    msg = srv.recv(256).decode(); stop.set(); t.join(1)
    assert msg.startswith('BPM=250.00,') and ',PLAYING=0,APAT=7,IPAT=5,WAPAT=1,WIPAT=9' in msg, msg
    assert rx.state()['bridge']['status']['r'] == 'ok'
    # gespeichert
    assert L.normalize_bridge(L.read_json(os.environ['LEDWALL_PI_BRIDGE']))['relayActive'] == 7


def test_http_cors_preflight_and_upload():
    import threading, zlib, urllib.request
    cfg, saved = L.load_config()
    rx = L.Receiver(cfg, saved, FakeOut, FakeUart)
    httpd = L.ThreadingHTTPServer(('127.0.0.1', 0), L.make_http(rx))
    port = httpd.server_address[1]
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        req = urllib.request.Request('http://127.0.0.1:%d/api/upload' % port, method='OPTIONS',
                                     headers={'Origin': 'null', 'Access-Control-Request-Method': 'POST'})
        r = urllib.request.urlopen(req)
        assert r.status == 204 and r.headers['Access-Control-Allow-Origin'] == '*' and 'POST' in r.headers['Access-Control-Allow-Methods']
        data = make_bank()
        req = urllib.request.Request('http://127.0.0.1:%d/api/upload?size=%d&crc=%d' % (port, len(data), zlib.crc32(data)),
                                     data=data, method='POST', headers={'Content-Type': 'text/plain'})
        r = urllib.request.urlopen(req)
        assert json.loads(r.read())['reply'] == 'OK' and r.headers['Access-Control-Allow-Origin'] == '*'
    finally:
        httpd.shutdown()


if __name__ == '__main__':
    for name, fn in list(globals().items()):
        if name.startswith('test_'):
            fn(); print('ok', name)
    print('alle Pi-Tests bestanden')
