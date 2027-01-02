#!/usr/bin/env python3
"""
LEDWall auf dem Raspberry Pi: Sender (wie früher der Pico 2W) mit DMX.

Ausgabe (Einstellung „output“):
  uart   Sender: spielt die Pattern-Bank ab und schickt die Bilder über UART (GPIO14 / Pin 8)
         an die RP2040-Zero-Empfänger der Wände, wie der Pico-2W-Sender (Standard).
  hub75  Panels direkt am Pi über ein Adapterboard (Seengreat) mit rpi-rgb-led-matrix.
DMX: ein Universum über einen USB-DMX-Adapter (Enttec DMX USB Pro oder FTDI „Open DMX“). Szenen
und bis zu 20 Regler kommen aus der App (POST /api/dmx), live gesteuert per App oder Webseite.

  UDP 4210   LEDWall-Pakete (FRAME_PART, FRAME_RGB888/565, SHOW, FILL, BRIGHTNESS, TEST, IDENT, BLACKOUT)
  HTTP 80    GET /api/state            Zustand als JSON (wie INFO beim Zero, dazu Wiedergabe und Bank)
             POST /api/frame           Live-Vorschau: LEDWall-Pakete im Rumpf (wie per UDP)
             POST /api/upload?size=&crc=   Pattern-Bank (.lwb) hochladen, CRC-32 wird geprüft
             GET/POST /api/dmx         DMX-Setup (Kanäle, Szenen, Regler) lesen / setzen
             GET /                     Webseite zum Steuern (Handy)
  DMX-Befehle: SCENE n|OFF, FADER i v, DMXBLACKOUT 0|1
             GET/POST /api/bridge      Licht-Brücke (Relais-Rig + HUB75-Wand per UDP, wie in der Mac-App)
  Licht-Brücke: BRIDGE enabled=1 multiplier=2 relayActive=3 …; LINK <bpm> <beat> [playing]
  Wiedergabe wie beim Pico-2W-Sender: BPM, TAP, SYNC, NUDGE, LINK <bpm> <beat>, PATTERN n [now],
  NEXT, PREV, PLAY, STOP, AUTO n. Die Live-Vorschau hat Vorrang, solange Bilder kommen.
             GET /api/cmd?c=<befehl>   SET k=v …, SAVE, TEST n, IDENT s, BLACKOUT 0|1, DEFAULTS, REBOOT

Einstellungen: /etc/ledwall-pi/config.json (gespeichert), /run/ledwall-pi.json (ausprobiert,
bis zum nächsten Neustart des Pi). Ändern sich Panelgröße, Kettenlänge, Pinbelegung oder Takt,
startet sich der Dienst neu, weil rpi-rgb-led-matrix dann neu eingerichtet werden muss.
"""
import json
import math
import os
import socket
import struct
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote_plus, urlparse

import numpy as np

VERSION = '2.1.1'
CONFIG_PATH = os.environ.get('LEDWALL_PI_CONFIG', '/etc/ledwall-pi/config.json')
RUNTIME_PATH = os.environ.get('LEDWALL_PI_RUNTIME', '/run/ledwall-pi.json')
BANK_PATH = os.environ.get('LEDWALL_PI_BANK', '/var/lib/ledwall-pi/bank.lwb')
PLAYER_PATH = os.environ.get('LEDWALL_PI_PLAYER', '/var/lib/ledwall-pi/player.json')
BANK_MAX = 256 * 1024 * 1024
DMX_PATH = os.environ.get('LEDWALL_PI_DMX', '/var/lib/ledwall-pi/dmx.json')
BRIDGE_PATH = os.environ.get('LEDWALL_PI_BRIDGE', '/var/lib/ledwall-pi/bridge.json')
WEB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'web')
MAX_FADERS = 20

SYNC0, SYNC1, ADDR_ALL = 0xA5, 0x5A, 0xFF
FRAME_RGB888, FRAME_RGB565, SHOW, FILL, BRIGHTNESS, TEST, IDENT, BLACKOUT, FRAME_PART = 1, 2, 3, 4, 5, 6, 7, 8, 9
FLAG_SHOW = 0x01
(TEST_OFF, TEST_COLORS, TEST_GRADIENT, TEST_PANELS, TEST_GRID, TEST_WHITE,
 TEST_RED, TEST_GREEN, TEST_BLUE, TEST_CHECKER, TEST_SCAN, TEST_COUNT) = range(12)
ORDERS = ['RGB', 'RBG', 'GRB', 'GBR', 'BRG', 'BGR']
MAPPINGS = ['regular', 'adafruit-hat', 'adafruit-hat-pwm', 'regular-pi1', 'classic', 'classic-pi1']
# Felder, deren Änderung eine neue Einrichtung der Panels braucht (Dienst startet neu)
HW_KEYS = ('output', 'baud', 'uart_device', 'pw', 'ph', 'order', 'mapping', 'div', 'pwm_bits', 'multiplexing', 'row_addr', 'no_hw_pulse',
           'refresh')


def default_config():
    # Wand 64 × 48 aus 6 Panels 32 × 16, Kette beginnt unten links (wie bei der Wand des Nutzers)
    return {
        'name': 'Wand', 'addr': 1, 'w': 64, 'h': 48, 'pw': 32, 'ph': 16,
        'panels': [[0, 32, 0], [32, 32, 0], [0, 16, 0], [32, 16, 0], [0, 0, 0], [32, 0, 0]],
        'order': 0, 'bright': 255, 'gamma': 22,
        'mapping': 'regular', 'div': 2, 'pwm_bits': 11, 'multiplexing': 0, 'row_addr': 0, 'no_hw_pulse': False,
        'refresh': 0,  # Bildwiederholrate der Panels begrenzen (Hz, 0 = frei): gleichmäßiger, weniger Flackern
        'udp_port': 4210, 'http_port': 80,
        'output': 'uart', 'uart_device': '/dev/serial0', 'baud': 2000000,
        'dmx_type': 'auto', 'dmx_device': 'auto', 'dmx_fps': 30,
    }


# ---------------------------------------------------------------- Protokoll

_CRC_TABLE = []
for _i in range(256):
    _c = _i << 8
    for _ in range(8):
        _c = ((_c << 1) ^ 0x1021) & 0xFFFF if _c & 0x8000 else (_c << 1) & 0xFFFF
    _CRC_TABLE.append(_c)


def crc16(data, crc=0xFFFF):
    for b in data:
        crc = ((crc << 8) & 0xFFFF) ^ _CRC_TABLE[((crc >> 8) ^ b) & 0xFF]
    return crc


def packet(addr, typ, payload=b''):
    body = bytes([addr, typ, len(payload) & 0xFF, len(payload) >> 8]) + bytes(payload)
    c = crc16(body)
    return bytes([SYNC0, SYNC1]) + body + bytes([c & 0xFF, c >> 8])


def parse_packets(data):
    """Alle gültigen LEDWall-Pakete in einem Datagramm: Liste von (addr, type, payload)."""
    out, i, n = [], 0, len(data)
    while i + 8 <= n:
        if data[i] != SYNC0 or data[i + 1] != SYNC1:
            i += 1
            continue
        ln = data[i + 4] | (data[i + 5] << 8)
        end = i + 6 + ln
        if end + 2 > n:
            break
        rx = data[end] | (data[end + 1] << 8)
        if crc16(data[i + 2:end]) == rx:
            out.append((data[i + 2], data[i + 3], bytes(data[i + 6:end])))
            i = end + 2
        else:
            i += 1
    return out


def decode_pixels(raw, bpp):
    """RGB888 oder RGB565 (Little Endian) -> uint8-Array (n, 3)."""
    if bpp == 3:
        return np.frombuffer(raw, dtype=np.uint8).reshape(-1, 3)
    v = np.frombuffer(raw, dtype='<u2').astype(np.uint32)
    r = ((v >> 11) & 0x1F) * 255 // 31
    g = ((v >> 5) & 0x3F) * 255 // 63
    b = (v & 0x1F) * 255 // 31
    return np.stack([r, g, b], axis=1).astype(np.uint8)


# ---------------------------------------------------------------- Abbildung Wandbild -> Panelkette

def build_map(cfg):
    """Index-Arrays: für jedes Pixel der Kette (ph × pw·n) die Quelle im Wandbild (oder -1)."""
    pw, ph, panels, W, H = cfg['pw'], cfg['ph'], cfg['panels'], cfg['w'], cfg['h']
    n = max(1, len(panels))
    sy = np.full((ph, pw * n), -1, dtype=np.int32)
    sx = np.full((ph, pw * n), -1, dtype=np.int32)
    for p, (x0, y0, flags) in enumerate(panels):
        for ly in range(ph):
            for lx in range(pw):
                x = x0 + (pw - 1 - lx if flags & 1 else lx)
                y = y0 + (ph - 1 - ly if flags & 2 else ly)
                if 0 <= x < W and 0 <= y < H:
                    sy[ly, p * pw + lx] = y
                    sx[ly, p * pw + lx] = x
    valid = sy >= 0
    return np.where(valid, sy, 0), np.where(valid, sx, 0), valid


def map_frame(canvas, m):
    sy, sx, valid = m
    out = canvas[sy, sx]
    out[~valid] = 0
    return out


# ---------------------------------------------------------------- Testbilder

def hue(i):
    H = [(255, 0, 0), (0, 255, 0), (0, 80, 255), (255, 200, 0), (255, 0, 255), (0, 255, 255), (255, 120, 0), (160, 255, 160)]
    return H[i % len(H)]


def draw_text(img, x, y, text, color):
    try:
        from PIL import ImageDraw
        ImageDraw.Draw(img).text((x, y), text, fill=color)
    except Exception:
        pass


def test_image(cfg, mode, step=None):
    W, H = cfg['w'], cfg['h']
    c = np.zeros((H, W, 3), dtype=np.uint8)
    if mode == TEST_COLORS:
        for x in range(W):
            q = x * 4 // W
            c[:, x] = [(255, 0, 0), (0, 255, 0), (0, 0, 255), (255, 255, 255)][q]
    elif mode == TEST_GRADIENT:
        xs = (np.arange(W) * 255 // max(1, W - 1)).astype(np.uint8)
        ys = (np.arange(H) * 255 // max(1, H - 1)).astype(np.uint8)
        c[:, :, 0] = xs[None, :]
        c[:, :, 1] = ys[:, None]
        c[:, :, 2] = 40
    elif mode == TEST_PANELS:
        from PIL import Image
        img = Image.new('RGB', (W, H))
        px = np.zeros((H, W, 3), dtype=np.uint8)
        pw, ph = cfg['pw'], cfg['ph']
        for p, (x0, y0, _f) in enumerate(cfg['panels']):
            r, g, b = hue(p)
            px[y0:y0 + ph, x0:x0 + pw] = (r // 6, g // 6, b // 6)
            px[y0, x0:x0 + pw] = (r, g, b)
            px[min(H - 1, y0 + ph - 1), x0:x0 + pw] = (r, g, b)
            px[y0:y0 + ph, x0] = (r, g, b)
            px[y0:y0 + ph, min(W - 1, x0 + pw - 1)] = (r, g, b)
        img = Image.fromarray(px)
        for p, (x0, y0, _f) in enumerate(cfg['panels']):
            draw_text(img, x0 + 3, y0 + 2, str(p + 1) + ' >', (255, 255, 255))
        c = np.array(img, dtype=np.uint8)
    elif mode == TEST_GRID:
        c[::8, :] = 60
        c[:, ::8] = 60
        c[-1, :] = 60
        c[:, -1] = 60
        c[0:3, 0:3] = (255, 0, 0)
        c[0:3, W - 3:W] = (0, 255, 0)
        c[H - 3:H, 0:3] = (0, 80, 255)
        c[H - 3:H, W - 3:W] = (255, 255, 255)
    elif mode == TEST_WHITE:
        c[:] = 255
    elif mode in (TEST_RED, TEST_GREEN, TEST_BLUE):
        c[:, :, mode - TEST_RED] = 255
    elif mode == TEST_CHECKER:
        yy, xx = np.indices((H, W))
        c[(xx + yy) & 1 == 1] = 255
    elif mode == TEST_SCAN:
        # Lauflinie wie in der Firmware (display.c): erst Zeilen nach unten, dann Spalten nach rechts
        if step is None:
            step = int(time.time() * 25)
        s = step % (W + H)
        col = hue(step // (W + H))
        if s < H:
            c[s, :] = col
        else:
            c[:, s - H] = col
    return c


def local_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('10.255.255.255', 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return ''


def info_image(cfg, text_lines):
    from PIL import Image
    img = Image.new('RGB', (cfg['w'], cfg['h']))
    for i, t in enumerate(text_lines):
        draw_text(img, 1, 1 + i * 11, t, (0, 160, 255) if i else (255, 255, 255))
    return np.array(img, dtype=np.uint8)


# ---------------------------------------------------------------- DMX

def normalize_dmx(setup):
    """DMX-Setup aus der App prüfen: Kanäle (Namen), Szenen (Werte, Überblendzeit), Regler."""
    setup = setup if isinstance(setup, dict) else {}
    chans = []
    for c in setup.get('channels', [])[:512]:
        ch = int(c.get('ch', 0))
        if 1 <= ch <= 512:
            chans.append({'ch': ch, 'name': str(c.get('name', ''))[:32]})
    scenes = []
    for sc in setup.get('scenes', [])[:128]:
        vals = {}
        for k, v in (sc.get('values') or {}).items():
            ch = int(k)
            if 1 <= ch <= 512:
                vals[str(ch)] = max(0, min(255, int(v)))
        scenes.append({'name': str(sc.get('name', ''))[:32], 'fade': max(0.0, min(60.0, float(sc.get('fade', 0)))), 'values': vals})
    faders = []
    for f in setup.get('faders', [])[:MAX_FADERS]:
        chs = [int(x) for x in f.get('channels', []) if 1 <= int(x) <= 512][:64]
        mode = f.get('mode', 'max')
        faders.append({'name': str(f.get('name', ''))[:32], 'channels': chs, 'mode': mode if mode in ('max', 'set', 'master') else 'max'})
    return {'channels': chans, 'scenes': scenes, 'faders': faders}


class Dmx:
    """Ein DMX-Universum: aktive Szene (mit Überblendung), Regler, Blackout."""
    def __init__(self, setup=None):
        self.setup = normalize_dmx(setup)
        self.scene = -1
        self.base = np.zeros(512, dtype=np.float32)      # Ausgangspunkt der Überblendung
        self.target = np.zeros(512, dtype=np.float32)
        self.t0 = 0.0
        self.fade = 0.0
        self.faders = [None] * MAX_FADERS                 # None = nicht angefasst
        self.blackout = False
        self.lock = threading.Lock()

    def set_setup(self, setup):
        with self.lock:
            self.setup = normalize_dmx(setup)
            if self.scene >= len(self.setup['scenes']):
                self.scene = -1
            self.faders = [None] * MAX_FADERS
            if self.scene >= 0:
                self.target = self._scene_values(self.scene)

    def _scene_values(self, i):
        v = np.zeros(512, dtype=np.float32)
        if 0 <= i < len(self.setup['scenes']):
            for k, val in self.setup['scenes'][i]['values'].items():
                v[int(k) - 1] = val
        return v

    def _scene_now(self, now):
        if self.fade <= 0:
            return self.target
        k = min(1.0, max(0.0, (now - self.t0) / self.fade))
        return self.base + (self.target - self.base) * k

    def select(self, i, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            self.base = self._scene_now(now).copy()
            if i is None or not 0 <= i < len(self.setup['scenes']):
                self.scene, self.target = -1, np.zeros(512, dtype=np.float32)
                self.fade = 1.0
            else:
                self.scene, self.target = i, self._scene_values(i)
                self.fade = self.setup['scenes'][i]['fade']
            self.t0 = now

    def set_fader(self, i, v):
        if 0 <= i < MAX_FADERS:
            self.faders[i] = None if v is None else max(0, min(255, int(v)))

    def output(self, now=None):
        now = time.monotonic() if now is None else now
        with self.lock:
            out = self._scene_now(now).copy()
            masters = []
            for i, f in enumerate(self.setup['faders']):
                v = self.faders[i]
                if v is None or not f['channels']:
                    continue
                idx = [c - 1 for c in f['channels']]
                if f['mode'] == 'max':
                    out[idx] = np.maximum(out[idx], v)
                elif f['mode'] == 'set':
                    out[idx] = v
                else:
                    masters.append((idx, v / 255.0))
            for idx, k in masters:
                out[idx] *= k
            if self.blackout:
                out[:] = 0
        return np.clip(out + 0.5, 0, 255).astype(np.uint8)

    def state(self):
        return {'scene': self.scene, 'faders': [0 if v is None else v for v in self.faders[:len(self.setup['faders'])]],
                'blackout': self.blackout}


def find_dmx_device(kind, device):
    """(Typ, Gerätedatei) des USB-DMX-Adapters; bei 'auto' anhand der Namen unter /dev/serial/by-id."""
    if device != 'auto':
        return (kind if kind != 'auto' else 'open-dmx'), device
    try:
        names = sorted(os.listdir('/dev/serial/by-id'))
    except OSError:
        names = []
    for n in names:
        up = n.upper()
        if 'ENTTEC' in up or 'DMX_USB_PRO' in up:
            return (kind if kind != 'auto' else 'enttec-pro'), '/dev/serial/by-id/' + n
    for n in names:
        if 'FTDI' in n.upper() or 'FT232' in n.upper():
            return (kind if kind != 'auto' else 'open-dmx'), '/dev/serial/by-id/' + n
    return None, None


def enttec_pro_packet(data):
    """Enttec DMX USB Pro: Label 6 (DMX senden), Startcode 0 + 512 Kanäle."""
    body = b'\x00' + bytes(data)
    return bytes([0x7E, 6, len(body) & 0xFF, len(body) >> 8]) + body + b'\xE7'


class DmxPort:
    def __init__(self, kind, device, serial_module=None):
        self.kind, self.device = kind, device
        ser = serial_module
        if ser is None:
            import serial as ser
        if kind == 'enttec-pro':
            self.ser = ser.Serial(device, 57600, timeout=0, write_timeout=1)
        else:
            self.ser = ser.Serial(device, 250000, bytesize=8, parity='N', stopbits=2, timeout=0, write_timeout=1)

    def send(self, data):
        if self.kind == 'enttec-pro':
            self.ser.write(enttec_pro_packet(data))
        else:
            # Open DMX (FTDI): Break ≥ 88 µs, Mark-after-Break, dann Startcode + 512 Kanäle
            self.ser.break_condition = True
            time.sleep(0.0002)
            self.ser.break_condition = False
            time.sleep(0.00002)
            self.ser.write(b'\x00' + bytes(data))
            self.ser.flush()

    def close(self):
        try:
            self.ser.close()
        except Exception:
            pass


# ---------------------------------------------------------------- Licht-Brücke (Relais-Rig, HUB75-Wand)

class BeatSmoother:
    """Exakte Portierung von BeatSmoother aus LightBridge.swift (DJ Light Bridge)."""
    JITTER = 0.05

    def __init__(self):
        self.anchor_beat, self.anchor_time, self.anchor_bpm = 0.0, None, 0.0

    def smoothed(self, raw_bpm, raw_beat, playing, now):
        if not playing or self.anchor_time is None:
            self.anchor_beat, self.anchor_time, self.anchor_bpm = raw_beat, now, raw_bpm
            return raw_beat
        predicted = self.anchor_beat + (now - self.anchor_time) * (self.anchor_bpm / 60.0)
        if abs(raw_beat - predicted) > self.JITTER:
            self.anchor_beat, self.anchor_time, self.anchor_bpm = raw_beat, now, raw_bpm
            return raw_beat
        self.anchor_bpm = raw_bpm
        return predicted


def bridge_message(bpm, beat, playing, mult, apat, ipat, wapat, wipat):
    sb, sbeat = bpm * mult, beat * mult
    return 'BPM=%.2f,BEAT=%.4f,PHASE=%.4f,PLAYING=%d,APAT=%d,IPAT=%d,WAPAT=%d,WIPAT=%d' % (
        sb, sbeat, sbeat % 4.0, 1 if playing else 0, apat, ipat, wapat, wipat)


def normalize_bridge(b):
    b = b if isinstance(b, dict) else {}
    out = {'enabled': bool(b.get('enabled', False)),
           'multiplier': int(b.get('multiplier', 1)) if int(b.get('multiplier', 1)) in (1, 2, 4, 8) else 1}
    for k, d in (('relayActive', 1), ('relayIdle', 5), ('wallActive', 1), ('wallIdle', 5)):
        v = int(b.get(k, d))
        out[k] = v if 1 <= v <= 16 else d
    dests = []
    for x in b.get('destinations', [])[:32]:
        host = str(x.get('host', '')).strip()
        port = int(x.get('port', 5005))
        if host and 1 <= port <= 65535:
            dests.append({'id': str(x.get('id', host)), 'kind': 'wall' if x.get('kind') == 'wall' else 'relay',
                          'name': str(x.get('name', host))[:32], 'host': host, 'port': port})
    out['destinations'] = dests
    return out


def encode565(img):
    """uint8-RGB (…, 3) -> RGB565 Little Endian (bytes)."""
    r = img[..., 0].astype(np.uint16)
    g = img[..., 1].astype(np.uint16)
    b = img[..., 2].astype(np.uint16)
    return (((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)).astype('<u2').tobytes()


# ---------------------------------------------------------------- Pattern-Bank (.lwb, siehe docs/lwb-format.md)

class Bank:
    def __init__(self, data):
        d = memoryview(data)
        if len(d) < 32 or bytes(d[0:4]) != b'LWB1':
            raise ValueError('keine Bank')
        self.data = data
        self.w, self.h, rb = struct.unpack_from('<HHH', d, 4)
        self.ref_bpm = rb / 10.0
        self.fpb = d[10]
        self.bpp = 2 if d[11] == 1 else 3
        count = struct.unpack_from('<H', d, 12)[0]
        table, setup, total = struct.unpack_from('<III', d, 16)
        if total != len(d):
            raise ValueError('Größe stimmt nicht')
        if not self.w or not self.h or not self.fpb or d[11] > 1:
            raise ValueError('Kopf ungültig')
        if not 0 < count <= 1024 or table < 32 or table + 32 * count > len(d):
            raise ValueError('Tabelle')
        self.fb = self.w * self.h * self.bpp
        self.patterns = []
        for i in range(count):
            e = table + 32 * i
            name = bytes(d[e:e + 20]).split(b'\0')[0].decode('utf-8', 'replace')
            loop, flags, frames, off = struct.unpack_from('<HHII', d, e + 20)
            if not loop or not frames or off + frames * self.fb > len(d):
                raise ValueError('Pattern ' + str(i + 1) + ' ungültig')
            self.patterns.append({'name': name, 'beats': loop, 'frames': frames, 'offset': off})
        self.walls = []
        if setup:
            if setup + 8 > len(d) or bytes(d[setup:setup + 4]) != b'LWS1':
                raise ValueError('Setup ungültig')
            n = struct.unpack_from('<H', d, setup + 4)[0]
            self.mode = d[setup + 6]
            for i in range(n):
                e = setup + 8 + 32 * i
                addr, ch = d[e], d[e + 1]
                ww, wh, rx, ry, rw, rh = struct.unpack_from('<HHHHHH', d, e + 2)
                self.walls.append({'addr': addr, 'w': ww, 'h': wh, 'rx': rx, 'ry': ry, 'rw': rw, 'rh': rh})

    def frame_index(self, pattern, beat):
        p = self.patterns[pattern]
        lb = beat % p['beats']
        return int(math.floor(lb * self.fpb)) % p['frames']

    def raw_frame(self, pattern, index):
        o = self.patterns[pattern]['offset'] + index * self.fb
        return bytes(self.data[o:o + self.fb])

    def broadcast(self):
        """Jede Wand zeigt genau die ganze Leinwand -> ein Paket an alle (wie im Pico-Sender)."""
        return all(w['w'] == self.w and w['h'] == self.h and not w['rx'] and not w['ry'] and
                   w['rw'] == self.w * 16 and w['rh'] == self.h * 16 for w in self.walls)

    def wall_raw(self, pattern, index, wall):
        """Ausschnitt einer Wand im Format der Bank (bytes), wie bank_sample_wall."""
        key = ('s', wall['addr'], wall['w'], wall['h'], wall['rx'], wall['ry'], wall['rw'], wall['rh'])
        smp = self.__dict__.setdefault('_samplers', {})
        if key not in smp:
            W, H = wall['w'], wall['h']
            ys = (wall['ry'] + ((2 * np.arange(H) + 1) * wall['rh']) // (2 * H)) >> 4
            xs = (wall['rx'] + ((2 * np.arange(W) + 1) * wall['rw']) // (2 * W)) >> 4
            sy = np.repeat(ys[:, None], W, axis=1)
            sx = np.repeat(xs[None, :], H, axis=0)
            valid = (sy >= 0) & (sy < self.h) & (sx >= 0) & (sx < self.w)
            smp[key] = (np.where(valid, sy, 0), np.where(valid, sx, 0), valid)
        sy, sx, valid = smp[key]
        o = self.patterns[pattern]['offset'] + index * self.fb
        raw = np.frombuffer(self.data[o:o + self.fb], dtype=np.uint8).reshape(self.h, self.w, self.bpp)
        out = raw[sy, sx]
        out[~valid] = 0
        return out.tobytes()

    def frame(self, pattern, index):
        o = self.patterns[pattern]['offset'] + index * self.fb
        return decode_pixels(self.data[o:o + self.fb], self.bpp).reshape(self.h, self.w, 3)

    def sampler(self, addr, W, H):
        """Index-Arrays: welches Leinwandpixel jedes Wandpixel (W × H) zeigt (wie bank_sample_wall)."""
        wall = next((w for w in self.walls if w['addr'] == addr), self.walls[0] if self.walls else None)
        if wall is None:
            wall = {'rx': 0, 'ry': 0, 'rw': self.w * 16, 'rh': self.h * 16}
        ys = (wall['ry'] + ((2 * np.arange(H) + 1) * wall['rh']) // (2 * H)) >> 4
        xs = (wall['rx'] + ((2 * np.arange(W) + 1) * wall['rw']) // (2 * W)) >> 4
        sy = np.repeat(ys[:, None], W, axis=1)
        sx = np.repeat(xs[None, :], H, axis=0)
        valid = (sy >= 0) & (sy < self.h) & (sx >= 0) & (sx < self.w)
        return np.where(valid, sy, 0), np.where(valid, sx, 0), valid


class Player:
    """Beat-Uhr und Pattern-Auswahl, wie player.c im Pico-2W-Sender (Zeit in Sekunden)."""
    def __init__(self, bpm=120.0):
        self.bpm = bpm
        self.t0 = time.monotonic()
        self.beat0 = 0.0
        self.playing = True
        self.pattern = 0
        self.next = -1
        self.auto_bars = 0
        self.last_bar = 0
        self.switch_bar = 0
        self.taps = []
        self.link_until = 0.0

    def beat(self, now=None):
        now = time.monotonic() if now is None else now
        return self.beat0 + (now - self.t0) * self.bpm / 60.0 if self.playing else self.beat0

    def _anchor(self, now):
        self.beat0 = self.beat(now)
        self.t0 = now

    def set_bpm(self, bpm, now=None):
        now = time.monotonic() if now is None else now
        self._anchor(now)
        self.bpm = max(20.0, min(300.0, bpm))

    def set_playing(self, on, now=None):
        now = time.monotonic() if now is None else now
        self._anchor(now)
        self.playing = on

    def tap(self, now=None):
        now = time.monotonic() if now is None else now
        if self.taps and now - self.taps[-1] > 2.0:
            self.taps = []
        self.taps = (self.taps + [now])[-8:]
        if len(self.taps) >= 2:
            avg = (self.taps[-1] - self.taps[0]) / (len(self.taps) - 1)
            self.set_bpm(60.0 / avg, now)
            self.beat0 = round(self.beat0)

    def sync(self, now=None):
        now = time.monotonic() if now is None else now
        b = self.beat(now)
        self.beat0 = math.floor(b / 4.0 + 0.5) * 4.0
        if self.beat0 < b - 2:
            self.beat0 += 4
        self.t0 = now

    def nudge(self, beats, now=None):
        now = time.monotonic() if now is None else now
        self._anchor(now)
        self.beat0 += beats

    def link(self, bpm, beat, now=None):
        now = time.monotonic() if now is None else now
        bpm = max(20.0, min(300.0, bpm))
        cur = self.beat(now)
        diff = beat - cur
        self.bpm = bpm
        self.t0 = now
        self.playing = True
        self.taps = []
        self.beat0 = beat if abs(diff) > 0.5 else cur + diff * 0.3
        self.link_until = now + 3.0

    def select(self, index, immediately, count):
        if count <= 0:
            return
        index %= count
        if immediately:
            self.pattern, self.next, self.switch_bar = index, -1, self.last_bar
        else:
            self.next = index

    def update(self, count, now=None):
        if count <= 0:
            return False
        if self.pattern >= count:
            self.pattern = 0
        bar = int(math.floor(self.beat(now) / 4.0))
        if bar == self.last_bar:
            return False
        self.last_bar = bar
        if self.next >= 0:
            self.pattern = self.next if self.next < count else 0
            self.next = -1
            self.switch_bar = bar
            return True
        if self.auto_bars > 0 and bar - self.switch_bar >= self.auto_bars:
            self.pattern = (self.pattern + 1) % count
            self.switch_bar = bar
            return True
        return False


# ---------------------------------------------------------------- Ausgabe (rpi-rgb-led-matrix)

class Output:
    def __init__(self, cfg):
        from rgbmatrix import RGBMatrix, RGBMatrixOptions
        o = RGBMatrixOptions()
        opts = {
            'rows': cfg['ph'], 'cols': cfg['pw'], 'chain_length': max(1, len(cfg['panels'])), 'parallel': 1,
            'hardware_mapping': cfg['mapping'], 'gpio_slowdown': int(cfg['div']), 'pwm_bits': int(cfg['pwm_bits']),
            'multiplexing': int(cfg['multiplexing']), 'row_address_type': int(cfg['row_addr']),
            'led_rgb_sequence': ORDERS[cfg['order'] % 6], 'disable_hardware_pulsing': bool(cfg['no_hw_pulse']),
            'limit_refresh_rate_hz': int(cfg.get('refresh', 0)),
            'drop_privileges': False, 'brightness': max(1, min(100, round(cfg['bright'] * 100 / 255))),
        }
        for k, v in opts.items():
            try:
                setattr(o, k, v)
            except (AttributeError, TypeError):
                print('Option nicht unterstützt:', k, file=sys.stderr)  # ältere Bibliothek
        self.matrix = RGBMatrix(options=o)
        self.off = self.matrix.CreateFrameCanvas()

    def brightness(self, b255):
        self.matrix.brightness = max(0, min(100, round(b255 * 100 / 255)))

    def show(self, chain_rgb):
        from PIL import Image
        self.off.SetImage(Image.fromarray(chain_rgb, 'RGB'))
        self.off = self.matrix.SwapOnVSync(self.off)


class UartLink:
    """Serielle Schnittstelle zu den Empfängern (GPIO14 = TXD, Pin 8)."""
    def __init__(self, cfg):
        import serial
        self.ser = serial.Serial(cfg['uart_device'], int(cfg['baud']), timeout=0, write_timeout=2)

    def write(self, data):
        self.ser.write(data)

    def drain(self):
        self.ser.flush()


# ---------------------------------------------------------------- Sender / Empfänger

class Receiver:
    def __init__(self, cfg, saved, output_factory=Output, uart_factory=UartLink):
        self.cfg = cfg
        self.saved = saved
        self.lock = threading.Lock()
        self.map = build_map(cfg)
        self.canvas = np.zeros((cfg['h'], cfg['w'], 3), dtype=np.uint8)   # wird von FRAME_PART gefüllt
        self.shown = None          # letztes angezeigtes Wandbild
        self.dirty = threading.Event()
        self.test = TEST_OFF
        self.ident_until = 0.0
        self.blackout = False
        self.frames = 0
        self.packets = 0
        self.crc_errors = 0
        self.last_frame = 0.0
        self.started = time.time()
        self.fps = 0.0
        self.restart = False
        self.player = Player()
        self.bank = None
        self.bank_err = 'keine Bank'
        self.bank_size = 0
        self.sample = None
        self.last_key = None       # zuletzt per UART gesendetes Bild
        self.img_key = None        # zuletzt auf den eigenen Panels gezeigtes Bank-Bild
        self.load_player()
        self.load_bank_file()
        self.dmx = Dmx(read_json(DMX_PATH))
        self.bridge = normalize_bridge(read_json(BRIDGE_PATH))
        self.bridge_status = {}
        self.bridge_msg = ''
        self.link_playing = True
        self.dmx_port = None
        self.dmx_status = 'aus'
        # Ausgabe: 'uart' = Sender an die Zeros, 'hub75' = Panels am Seengreat-Adapter,
        # 'both' = beides gleichzeitig (eigene Panels zeigen die Wand mit der Adresse des Pi)
        out_mode = cfg.get('output', 'uart')
        self.sender = out_mode in ('uart', 'both')
        self.local = out_mode in ('hub75', 'both')
        self.uart = None
        self.uart_err = ''
        self.uart_factory = uart_factory
        self.ctrl = []                 # Steuerpakete an die Empfänger (UART)
        self.sent = 0
        self.tx_time = 0.03
        self.out = output_factory(cfg) if self.local else None
        if self.sender:
            self.open_uart()
            self.queue_ctrl(BRIGHTNESS, bytes([cfg['bright']]))

    # -- UART (Sender) ------------------------------------------------------
    def open_uart(self):
        try:
            self.uart = self.uart_factory(self.cfg)
            self.uart_err = ''
        except Exception as e:  # z. B. /dev/serial0 fehlt -> später erneut versuchen
            self.uart, self.uart_err = None, str(e)

    def queue_ctrl(self, typ, payload=b''):
        with self.lock:
            self.ctrl.append(packet(ADDR_ALL, typ, payload))

    def reset_keys(self):
        self.last_key = None
        self.img_key = None

    def set_brightness(self, b):
        self.cfg['bright'] = b
        if self.sender:
            self.queue_ctrl(BRIGHTNESS, bytes([b]))
        if self.out:
            self.out.brightness(b)

    def build_frame_packets(self, now_mono):
        """Pakete für das aktuelle Bild (oder None, wenn sich nichts geändert hat)."""
        live = self.shown is not None and time.time() - self.last_frame < 1.5
        if live:
            key = ('live', self.frames)
            if key == self.last_key:
                return None
            self.last_key = key
            with self.lock:
                img = self.shown.copy()
            return [packet(ADDR_ALL, FRAME_RGB565, bytes([0]) + encode565(img)), packet(ADDR_ALL, SHOW)]
        b = self.bank
        if not b:
            return None
        pl = self.player
        if pl.update(len(b.patterns), now_mono):
            self.save_player()
        fi = b.frame_index(pl.pattern, pl.beat(now_mono + self.tx_time))  # Sendezeit vorwegnehmen
        key = (pl.pattern, fi)
        if key == self.last_key and now_mono - self.last_sent < 0.5:
            return None
        self.last_key = key
        typ = FRAME_RGB888 if b.bpp == 3 else FRAME_RGB565
        if b.broadcast():
            pk = [packet(ADDR_ALL, typ, bytes([0]) + b.raw_frame(pl.pattern, fi))]
        else:
            pk = [packet(w['addr'], typ, bytes([0]) + b.wall_raw(pl.pattern, fi, w)) for w in b.walls]
        pk.append(packet(ADDR_ALL, SHOW))
        return pk

    def sender_loop(self, stop):
        self.last_sent = 0.0
        retry = 0.0
        while not stop.is_set():
            now = time.monotonic()
            if self.uart is None:
                if now > retry:
                    self.open_uart()
                    retry = now + 3
                time.sleep(0.1)
                continue
            try:
                with self.lock:
                    ctrl, self.ctrl = self.ctrl, []
                for c in ctrl:
                    self.uart.write(c)
                if self.blackout:
                    time.sleep(0.02)
                    continue
                pk = self.build_frame_packets(now)
                if pk is None:
                    time.sleep(0.003)
                    continue
                t0 = time.monotonic()
                for x in pk:
                    self.uart.write(x)
                self.uart.drain()
                self.tx_time = self.tx_time * 0.8 + 0.2 * (time.monotonic() - t0)
                self.last_sent = time.monotonic()
                self.sent += 1
            except Exception as e:
                self.uart, self.uart_err = None, str(e)
                retry = time.monotonic() + 3

    # -- Licht-Brücke --------------------------------------------------------
    def bridge_playing(self):
        if time.monotonic() < self.player.link_until:
            return self.link_playing
        return self.player.playing

    def bridge_tick(self, smoother, now):
        b = self.bridge
        pl = self.player
        playing = self.bridge_playing()
        beat = smoother.smoothed(pl.bpm, pl.beat(now), playing, now)
        self.bridge_msg = bridge_message(pl.bpm, beat, playing, b['multiplier'],
                                         b['relayActive'], b['relayIdle'], b['wallActive'], b['wallIdle'])
        return self.bridge_msg.encode()

    def bridge_loop(self, stop, sock=None):
        sock = sock or socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        smoother = BeatSmoother()
        addrs = {}       # Host -> (IP, Zeit der Auflösung)
        while not stop.is_set():
            t0 = time.monotonic()
            if not self.bridge['enabled'] or not self.bridge['destinations']:
                time.sleep(0.2)
                continue
            data = self.bridge_tick(smoother, t0)
            for d in self.bridge['destinations']:
                try:
                    ip, at = addrs.get(d['host'], (None, 0))
                    if ip is None or t0 - at > 30:
                        ip = socket.gethostbyname(d['host'])
                        addrs[d['host']] = (ip, t0)
                    sock.sendto(data, (ip, d['port']))
                    self.bridge_status[d['id']] = 'ok'
                except OSError as e:
                    addrs.pop(d['host'], None)
                    self.bridge_status[d['id']] = str(e)
            time.sleep(max(0.0, 1 / 30 - (time.monotonic() - t0)))

    def set_bridge(self, b):
        self.bridge = normalize_bridge(b)
        self.bridge_status = {}
        write_json(BRIDGE_PATH, self.bridge)

    # -- DMX ----------------------------------------------------------------
    def dmx_loop(self, stop, port_factory=DmxPort):
        retry = 0.0
        while not stop.is_set():
            t0 = time.monotonic()
            if self.cfg.get('dmx_type') == 'off':
                self.dmx_status = 'aus'
                time.sleep(0.5)
                continue
            if self.dmx_port is None and t0 > retry:
                kind, dev = find_dmx_device(self.cfg.get('dmx_type', 'auto'), self.cfg.get('dmx_device', 'auto'))
                retry = t0 + 3
                if dev:
                    try:
                        self.dmx_port = port_factory(kind, dev)
                        self.dmx_status = kind + ' · ' + dev
                    except Exception as e:
                        self.dmx_status = 'Fehler: ' + str(e)
                else:
                    self.dmx_status = 'kein USB-DMX-Adapter gefunden'
            if self.dmx_port is not None:
                try:
                    self.dmx_port.send(self.dmx.output())
                except Exception as e:
                    self.dmx_port.close()
                    self.dmx_port, self.dmx_status = None, 'Fehler: ' + str(e)
            time.sleep(max(0.0, 1.0 / max(1, int(self.cfg.get('dmx_fps', 30))) - (time.monotonic() - t0)))

    # -- Bank & Wiedergabe --------------------------------------------------
    def set_bank(self, data):
        try:
            b = Bank(data)
        except ValueError as e:
            self.bank, self.bank_err, self.sample = None, str(e), None
            return str(e)
        self.bank, self.bank_err, self.bank_size = b, '', len(data)
        self.sample = b.sampler(self.cfg['addr'], self.cfg['w'], self.cfg['h'])
        if self.player.pattern >= len(b.patterns):
            self.player.pattern = 0
        self.reset_keys()
        self.dirty.set()
        return None

    def load_bank_file(self):
        try:
            with open(BANK_PATH, 'rb') as f:
                self.set_bank(f.read())
        except OSError:
            pass

    def upload(self, data, crc):
        if not 64 <= len(data) <= BANK_MAX:
            return 'ERR Größe'
        if crc is not None and (zlib.crc32(data) & 0xFFFFFFFF) != crc:
            return 'ERR Prüfsumme'
        try:
            Bank(data)
        except ValueError as e:
            return 'ERR ' + str(e)
        os.makedirs(os.path.dirname(BANK_PATH), exist_ok=True)
        tmp = BANK_PATH + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(data)
        os.replace(tmp, BANK_PATH)
        self.player.select(0, True, 1)
        self.set_bank(data)
        self.save_player()
        return 'OK'

    def load_player(self):
        p = read_json(PLAYER_PATH) or {}
        self.player.bpm = float(p.get('bpm', 120.0))
        self.player.pattern = int(p.get('pattern', 0))
        self.player.auto_bars = int(p.get('auto', 0))

    def save_player(self):
        write_json(PLAYER_PATH, {'bpm': round(self.player.bpm, 2), 'pattern': self.player.pattern, 'auto': self.player.auto_bars})

    def bank_image(self):
        """Aktuelles Bild der Bank für diese Wand, oder None (keine neue Zeichnung nötig)."""
        b = self.bank
        if not b:
            return None
        pl = self.player
        if pl.update(len(b.patterns)):
            self.save_player()
        fi = b.frame_index(pl.pattern, pl.beat())
        key = (pl.pattern, fi)
        if key == self.img_key:
            return None
        self.img_key = key
        sy, sx, valid = self.sample
        img = b.frame(pl.pattern, fi)[sy, sx]
        img[~valid] = 0
        return img

    # -- Pakete -------------------------------------------------------------
    def on_datagram(self, data):
        pk = parse_packets(data)
        if not pk:
            self.crc_errors += 1
            return
        for addr, typ, pl in pk:
            self.packets += 1
            if addr not in (ADDR_ALL, self.cfg['addr']):
                continue
            self.on_packet(typ, pl)

    def on_packet(self, typ, pl):
        W, H = self.cfg['w'], self.cfg['h']
        if typ == FRAME_PART and len(pl) >= 6:
            bpp = 2 if pl[1] == 1 else 3
            y0 = pl[2] | (pl[3] << 8)
            rows = pl[4] | (pl[5] << 8)
            if y0 + rows > H or len(pl) != 6 + rows * W * bpp:
                return
            with self.lock:
                self.canvas[y0:y0 + rows] = decode_pixels(pl[6:], bpp).reshape(rows, W, 3)
        elif typ in (FRAME_RGB888, FRAME_RGB565) and pl:
            bpp = 3 if typ == FRAME_RGB888 else 2
            if len(pl) != 1 + W * H * bpp:
                return
            with self.lock:
                self.canvas[:] = decode_pixels(pl[1:], bpp).reshape(H, W, 3)
            if pl[0] & FLAG_SHOW:
                self.present()
        elif typ == SHOW:
            self.present()
        elif typ == FILL and len(pl) >= 4:
            with self.lock:
                self.canvas[:] = (pl[1], pl[2], pl[3])
            if pl[0] & FLAG_SHOW:
                self.present()
        elif typ == BRIGHTNESS and pl:
            self.set_brightness(pl[0])
        elif typ == TEST and pl:
            self.test = pl[0] if pl[0] < TEST_COUNT else 0
            self.dirty.set()
        elif typ == IDENT:
            self.ident(pl[0] if pl else 5)
        elif typ == BLACKOUT:
            self.blackout = True
            self.dirty.set()

    def present(self):
        now = time.time()
        with self.lock:
            self.shown = self.canvas.copy()
        if self.last_frame:
            dt = now - self.last_frame
            if dt > 0:
                self.fps = self.fps * 0.9 + 0.1 / dt
        self.last_frame = now
        self.frames += 1
        self.blackout = False
        self.dirty.set()

    def ident(self, secs):
        self.ident_until = time.time() + max(1, min(60, int(secs)))
        self.dirty.set()

    # -- Anzeige ------------------------------------------------------------
    def current_image(self):
        now = time.time()
        if now < self.ident_until:
            return info_image(self.cfg, [self.cfg['name'][:10], 'Adr ' + str(self.cfg['addr']), local_ip()[-12:]])
        if self.test:
            return test_image(self.cfg, self.test)
        if self.blackout:
            return np.zeros((self.cfg['h'], self.cfg['w'], 3), dtype=np.uint8)
        if self.shown is not None and now - self.last_frame < 1.5:
            return self.shown
        if self.bank:
            img = self.bank_image()
            if img is not None:
                self.bank_frame = img
            return getattr(self, 'bank_frame', None)
        # wartet auf Bilder: Name, Adresse und IP anzeigen (wie die Adresse beim Zero)
        return info_image(self.cfg, ['LEDWall Pi', 'Adr ' + str(self.cfg['addr']), local_ip()[-12:]])

    def display_loop(self, stop):
        last_idle = 0.0
        while not stop.is_set():
            live = self.shown is not None and time.time() - self.last_frame < 1.5
            if self.bank and not live and not self.test and not self.blackout and time.time() >= self.ident_until:
                # Bank abspielen: neues Bild, sobald sich die Beat-Position ändert
                self.dirty.clear()
                img = self.current_image()
                if img is not None and self.img_key != getattr(self, 'shown_key', None):
                    self.shown_key = self.img_key
                    self.out.show(map_frame(img, self.map))
                else:
                    time.sleep(0.004)
                continue
            self.shown_key = None
            anim = self.test == TEST_SCAN   # Lauflinie: 25 Bilder pro Sekunde
            woke = self.dirty.wait(0.04 if anim else 0.5)
            self.dirty.clear()
            now = time.time()
            # Wartebild / Ident nur gelegentlich neu zeichnen
            if not woke and not anim and now - last_idle < 2 and not (now < self.ident_until):
                continue
            last_idle = now
            img = self.current_image()
            self.out.show(map_frame(img, self.map))

    # -- Befehle ------------------------------------------------------------
    def state(self):
        c = self.cfg
        return {
            'fw': 'ledwall-rx', 'kind': 'pi', 'ver': VERSION, 'uid': socket.gethostname(), 'board': 'raspberry-pi',
            'addr': c['addr'], 'name': c['name'], 'w': c['w'], 'h': c['h'], 'pw': c['pw'], 'ph': c['ph'],
            'panels': c['panels'], 'order': c['order'], 'bright': c['bright'], 'gamma': c['gamma'], 'div': c['div'],
            'baud': c.get('baud', 2000000), 'mapping': c['mapping'], 'mappings': MAPPINGS, 'ip': local_ip(), 'udpPort': c['udp_port'],
            'saved': c == self.saved, 'test': self.test, 'frames': self.frames, 'packets': self.packets,
            'crcErrors': self.crc_errors, 'fps': round(self.fps, 1), 'uptime': int(time.time() - self.started),
            'bpm': round(self.player.bpm, 2), 'beat': round(self.player.beat(), 3), 'playing': self.player.playing,
            'pattern': self.player.pattern, 'next': self.player.next, 'auto': self.player.auto_bars,
            'patternName': self.bank.patterns[self.player.pattern]['name'] if self.bank else '',
            'link': time.monotonic() < self.player.link_until, 'blackout': self.blackout,
            'live': self.shown is not None and time.time() - self.last_frame < 1.5,
            'bank': {'ok': bool(self.bank), 'error': self.bank_err, 'patterns': len(self.bank.patterns) if self.bank else 0,
                     'w': self.bank.w if self.bank else 0, 'h': self.bank.h if self.bank else 0,
                     'refBpm': self.bank.ref_bpm if self.bank else 0, 'fpb': self.bank.fpb if self.bank else 0,
                     'walls': len(self.bank.walls) if self.bank else 0, 'size': self.bank_size, 'max': BANK_MAX},
            'patterns': [{'name': p['name'], 'beats': p['beats']} for p in self.bank.patterns] if self.bank else [],
            'output': self.cfg.get('output', 'uart'), 'sender': self.sender, 'local': self.local, 'uartOk': self.uart is not None,
            'uartError': self.uart_err, 'sent': self.sent,
            'bridge': dict(self.bridge, running=bool(self.bridge['enabled'] and self.bridge['destinations']),
                           message=self.bridge_msg, status=self.bridge_status),
            'dmx': dict(self.dmx.state(), port=self.dmx_status, ok=self.dmx_port is not None,
                        scenes=[sc['name'] for sc in self.dmx.setup['scenes']],
                        faderNames=[f['name'] for f in self.dmx.setup['faders']]),
        }

    def command(self, line):
        line = line.strip()
        cmd, _, arg = line.partition(' ')
        cmd = cmd.upper()
        if cmd in ('INFO', 'PATTERNS', ''):
            return 'OK'
        if cmd == 'SET':
            new, err = apply_settings(self.cfg, arg)
            if err:
                return 'ERR ' + err
            hw = any(new[k] != self.cfg[k] for k in HW_KEYS) or len(new['panels']) != len(self.cfg['panels'])
            self.cfg.clear()
            self.cfg.update(new)
            write_json(RUNTIME_PATH, self.cfg)
            if hw:
                self.restart = True      # Hauptschleife startet den Dienst neu
                return 'OK'
            self.map = build_map(self.cfg)
            if self.bank:
                self.sample = self.bank.sampler(self.cfg['addr'], self.cfg['w'], self.cfg['h'])
                self.reset_keys()
            with self.lock:
                if self.canvas.shape[:2] != (self.cfg['h'], self.cfg['w']):
                    self.canvas = np.zeros((self.cfg['h'], self.cfg['w'], 3), dtype=np.uint8)
                    self.shown = None
            self.set_brightness(self.cfg['bright'])
            self.dirty.set()
            return 'OK'
        if cmd == 'SAVE':
            write_json(CONFIG_PATH, self.cfg)
            self.saved = json.loads(json.dumps(self.cfg))
            return 'OK'
        if cmd == 'DEFAULTS':
            d = default_config()
            d['udp_port'], d['http_port'] = self.cfg['udp_port'], self.cfg['http_port']
            self.cfg.clear()
            self.cfg.update(d)
            write_json(RUNTIME_PATH, self.cfg)
            self.restart = True
            return 'OK'
        if cmd == 'TEST':
            try:
                m = int(arg or 0)
            except ValueError:
                m = 0
            self.test = m if 0 <= m < TEST_COUNT else 0
            if self.sender:
                self.queue_ctrl(TEST, bytes([self.test]))
            self.dirty.set()
            return 'OK'
        if cmd == 'IDENT':
            try:
                secs = int(arg or 5)
            except ValueError:
                secs = 5
            self.ident(secs)
            if self.sender:
                self.queue_ctrl(IDENT, bytes([max(1, min(60, secs))]))
            return 'OK'
        if cmd == 'BLACKOUT':
            self.blackout = arg.strip() not in ('', '0')
            if self.sender:
                self.reset_keys()
                if self.blackout:
                    self.queue_ctrl(BLACKOUT)
            self.dirty.set()
            return 'OK'
        if cmd == 'SCENE':
            a = arg.strip().upper()
            if a in ('OFF', '-1', ''):
                self.dmx.select(None)
                return 'OK'
            try:
                i = int(a)
            except ValueError:
                return 'ERR SCENE <n>|OFF'
            if not 0 <= i < len(self.dmx.setup['scenes']):
                return 'ERR keine Szene ' + str(i)
            self.dmx.select(i)
            return 'OK'
        if cmd == 'FADER':
            try:
                i, v = arg.split()[:2]
                self.dmx.set_fader(int(i), None if v.lower() == 'off' else int(v))
            except ValueError:
                return 'ERR FADER <i> <0..255|off>'
            return 'OK'
        if cmd == 'BRIDGE':
            b = dict(self.bridge)
            for tok in arg.split():
                k, _, v = tok.partition('=')
                if k == 'enabled':
                    b['enabled'] = v not in ('0', 'false', '')
                elif k in ('multiplier', 'relayActive', 'relayIdle', 'wallActive', 'wallIdle'):
                    try:
                        b[k] = int(v)
                    except ValueError:
                        return 'ERR Zahl erwartet bei ' + k
                else:
                    return 'ERR unbekannter Schlüssel ' + k
            self.set_bridge(b)
            return 'OK'
        if cmd == 'DMXBLACKOUT':
            self.dmx.blackout = arg.strip() not in ('', '0')
            return 'OK'
        if cmd == 'BRIGHT':
            try:
                b = max(0, min(255, int(arg)))
            except ValueError:
                return 'ERR BRIGHT 0..255'
            self.set_brightness(b)
            return 'OK'
        pl, count = self.player, len(self.bank.patterns) if self.bank else 0
        if cmd == 'BPM':
            try:
                v = float(arg)
            except ValueError:
                return 'ERR BPM 20..300'
            if not 20 <= v <= 300:
                return 'ERR BPM 20..300'
            pl.set_bpm(v)
            self.save_player()
            return 'OK'
        if cmd == 'LINK':
            parts = arg.split()
            try:
                bpm, beat = float(parts[0]), float(parts[1])
            except (ValueError, IndexError):
                return 'ERR LINK <bpm> <beat> [playing]'
            pl.link(bpm, beat)
            self.link_playing = len(parts) < 3 or parts[2] not in ('0', 'false')
            return 'OK'
        if cmd in ('TAP', 'SYNC'):
            pl.tap() if cmd == 'TAP' else pl.sync()
            return 'OK'
        if cmd == 'NUDGE':
            try:
                pl.nudge(float(arg))
            except ValueError:
                return 'ERR NUDGE <beats>'
            return 'OK'
        if cmd in ('PATTERN', 'NEXT', 'PREV'):
            if not count:
                return 'ERR keine Bank'
            if cmd == 'PATTERN':
                try:
                    i = int(arg.split()[0])
                except (ValueError, IndexError):
                    return 'ERR PATTERN <n> [now]'
            else:
                i = (pl.next if pl.next >= 0 else pl.pattern) + (1 if cmd == 'NEXT' else -1)
            pl.select(i, 'now' in arg, count)
            self.reset_keys()
            self.save_player()
            return 'OK'
        if cmd in ('PLAY', 'STOP'):
            pl.set_playing(cmd == 'PLAY')
            return 'OK'
        if cmd == 'AUTO':
            try:
                pl.auto_bars = max(0, int(arg))
            except ValueError:
                return 'ERR AUTO <takte>'
            pl.switch_bar = pl.last_bar
            self.save_player()
            return 'OK'
        if cmd == 'REBOOT':
            self.restart = True
            return 'OK'
        return 'ERR unbekannter Befehl'


def apply_settings(cfg, args):
    """'key=value key=value …' wie beim Zero. Liefert (neue Einstellungen, Fehler)."""
    t = json.loads(json.dumps(cfg))
    for tok in args.split():
        if '=' not in tok:
            return None, 'key=value erwartet'
        k, v = tok.split('=', 1)
        v = unquote_plus(v)
        try:
            if k == 'name':
                t['name'] = v[:23]
            elif k in ('addr', 'w', 'h', 'pw', 'ph', 'order', 'bright', 'gamma', 'div', 'pwm_bits', 'multiplexing', 'row_addr', 'refresh'):
                t[k] = int(v)
            elif k == 'panels':
                t['panels'] = [[int(a) for a in p.split(',')[:3]] + [0] * (3 - len(p.split(','))) for p in v.split(';') if p]
            elif k == 'mapping':
                t['mapping'] = v
            elif k == 'no_hw_pulse':
                t['no_hw_pulse'] = v not in ('0', 'false', '')
            elif k == 'baud':
                t['baud'] = int(v)
            elif k == 'output':
                t['output'] = v
            elif k in ('dmx_type', 'dmx_device'):
                t[k] = v
            elif k == 'out':
                pass  # nur beim Zero
            else:
                return None, 'unbekannter Schlüssel ' + k
        except ValueError:
            return None, 'Zahl erwartet bei ' + k
    if not 1 <= t['addr'] <= 254:
        return None, 'addr muss 1..254 sein'
    if not (1 <= t['w'] <= 256 and 1 <= t['h'] <= 256):
        return None, 'w/h 1..256'
    if t['pw'] < 8 or t['ph'] < 8 or not t['panels'] or len(t['panels']) > 16:
        return None, 'Panels ungültig'
    if t.get('output', 'uart') not in ('uart', 'hub75', 'both'):
        return None, 'output: uart, hub75 oder both'
    if not 9600 <= int(t.get('baud', 2000000)) <= 4000000:
        return None, 'baud 9600..4000000'
    if t.get('dmx_type', 'auto') not in ('auto', 'enttec-pro', 'open-dmx', 'off'):
        return None, 'dmx_type: auto, enttec-pro, open-dmx, off'
    if t['mapping'] not in MAPPINGS:
        return None, 'mapping: ' + ', '.join(MAPPINGS)
    if not 0 <= int(t.get('refresh', 0)) <= 1000:
        return None, 'refresh 0..1000 Hz (0 = frei)'
    if not 0 <= t['div'] <= 5:
        return None, 'div 0..5 (gpio_slowdown)'
    t['bright'] = max(0, min(255, t['bright']))
    for x, y, _f in t['panels']:
        if x + t['pw'] > t['w'] or y + t['ph'] > t['h']:
            return None, 'Panel liegt außerhalb des Bildes'
    return t, None


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return None


def write_json(path, data):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(data, f, indent=1)
        os.replace(tmp, path)
    except Exception as e:
        print('Speichern fehlgeschlagen:', path, e, file=sys.stderr)


def load_config():
    base = default_config()
    saved = read_json(CONFIG_PATH)
    if isinstance(saved, dict):
        base.update(saved)
    saved_cfg = json.loads(json.dumps(base))
    run = read_json(RUNTIME_PATH)
    cfg = json.loads(json.dumps(base))
    if isinstance(run, dict):
        cfg.update(run)
    return cfg, saved_cfg


# ---------------------------------------------------------------- Netzwerk

def udp_loop(rx, stop):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)
    s.bind(('0.0.0.0', rx.cfg['udp_port']))
    s.settimeout(0.5)
    while not stop.is_set():
        try:
            data, _ = s.recvfrom(65535)
        except socket.timeout:
            continue
        except OSError:
            break
        rx.on_datagram(data)
    s.close()


def make_http(rx):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, obj, code=200):
            body = json.dumps(obj).encode()
            self.send_response(code)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_OPTIONS(self):
            # CORS-Vorabanfrage: Browser schicken sie z. B. bei Uploads mit Fortschrittsanzeige
            self.send_response(204)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            self.send_header('Access-Control-Allow-Private-Network', 'true')
            self.send_header('Access-Control-Max-Age', '600')
            self.send_header('Content-Length', '0')
            self.end_headers()

        def do_POST(self):
            # Live-Vorschau per HTTP: Rumpf = ein oder mehrere LEDWall-Pakete (wie per UDP)
            u = urlparse(self.path)
            n = int(self.headers.get('Content-Length') or 0)
            body = self.rfile.read(n) if 0 < n <= BANK_MAX else b''
            if u.path == '/api/frame' and body:
                rx.on_datagram(body)
                self._send({'ok': True, 'frames': rx.frames})
            elif u.path == '/api/dmx':
                try:
                    setup = json.loads(body.decode('utf-8'))
                    rx.dmx.set_setup(setup)
                    write_json(DMX_PATH, rx.dmx.setup)
                    self._send({'reply': 'OK', 'dmx': rx.dmx.setup})
                except (ValueError, TypeError, AttributeError) as e:
                    self._send({'reply': 'ERR ' + str(e)})
            elif u.path == '/api/bridge':
                try:
                    rx.set_bridge(json.loads(body.decode('utf-8')))
                    self._send({'reply': 'OK', 'bridge': rx.bridge})
                except (ValueError, TypeError, AttributeError) as e:
                    self._send({'reply': 'ERR ' + str(e)})
            elif u.path == '/api/upload':
                q = parse_qs(u.query)
                try:
                    crc = int(q.get('crc', [''])[0]) if q.get('crc') else None
                except ValueError:
                    crc = None
                self._send({'reply': rx.upload(body, crc)})
            else:
                self._send({'ok': False}, 400)

        def do_GET(self):
            u = urlparse(self.path)
            if u.path == '/api/state':
                self._send(rx.state())
            elif u.path == '/api/dmx':
                self._send(dict(rx.dmx.setup, live=rx.dmx.state()))
            elif u.path == '/api/bridge':
                self._send(dict(rx.bridge, message=rx.bridge_msg, status=rx.bridge_status))
            elif u.path in ('/', '/index.html'):
                try:
                    with open(os.path.join(WEB_DIR, 'index.html'), 'rb') as f:
                        page = f.read()
                except OSError:
                    page = b'<h1>LEDWall Pi</h1><p>Webseite fehlt (web/index.html).</p>'
                self.send_response(200)
                self.send_header('Content-Type', 'text/html; charset=utf-8')
                self.send_header('Content-Length', str(len(page)))
                self.end_headers()
                self.wfile.write(page)
            elif u.path == '/api/cmd':
                c = parse_qs(u.query).get('c', [''])[0]
                reply = rx.command(c)
                st = rx.state()
                st['reply'] = reply
                self._send(st)
            else:
                self._send({'fw': 'ledwall-rx', 'kind': 'pi', 'hint': 'GET /api/state, /api/cmd?c=…'})
    return H


def main():
    cfg, saved = load_config()
    rx = Receiver(cfg, saved)
    stop = threading.Event()
    threading.Thread(target=udp_loop, args=(rx, stop), daemon=True).start()
    httpd = ThreadingHTTPServer(('0.0.0.0', cfg['http_port']), make_http(rx))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    if rx.sender:
        threading.Thread(target=rx.sender_loop, args=(stop,), daemon=True).start()
    if rx.local:
        threading.Thread(target=rx.display_loop, args=(stop,), daemon=True).start()
    threading.Thread(target=rx.dmx_loop, args=(stop,), daemon=True).start()
    threading.Thread(target=rx.bridge_loop, args=(stop,), daemon=True).start()
    print('LEDWall Pi', VERSION, '· UDP', cfg['udp_port'], '· HTTP', cfg['http_port'], '·', local_ip(), flush=True)
    try:
        while not rx.restart:
            time.sleep(0.2)
    except KeyboardInterrupt:
        pass
    stop.set()
    httpd.shutdown()
    if rx.restart:
        time.sleep(0.3)  # Antwort an die App ist raus
        os.execv(sys.executable, [sys.executable] + sys.argv)


if __name__ == '__main__':
    main()
