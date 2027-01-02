# Raspberry Pi als Sender (mit DMX und Licht-Brücke)

Der **Raspberry Pi 2 B** übernimmt die Rolle des Pico 2W: Er hält die Pattern-Bank, bestimmt Tempo und
Beat und schickt jeder Wand über **UART** ihr Bild. Die Wände haben wie früher einen **RP2040 Zero**
als Empfänger. Zusätzlich steuert der Pi:

- ein **DMX-Universum** über einen USB-DMX-Adapter (Szenen und bis zu 20 Regler aus der App),
- auf Wunsch die **Licht-Brücke** (Relais-Rig und HUB75-Wand 128 × 96 per UDP, wie bisher die Mac-App).

```
Mac: LED Pattern Studio ──WLAN/LAN──► Raspberry Pi 2 B ──UART (GPIO14)──► RP2040 Zero ─► Wand 64 × 48
                                        │                 └──────────────► weitere Zeros (gleiche Leitung)
                                        ├──USB──► DMX-Adapter ──► DMX-Geräte (512 Kanäle)
                                        └──UDP──► Relais-Rig, HUB75-Wand (Licht-Brücke)
Handy ──► http://ledwall-pi.local  (Webseite: Patterns, Tempo, DMX, Relais)
```

## Anschluss

| Raspberry Pi | | RP2040 Zero (Empfänger) |
|---|---|---|
| **Pin 8** (GPIO14, TXD) | → | **GP1** (RX) |
| **Pin 6** (GND) | ↔ | **GND** |

Beide arbeiten mit 3,3 V. Mehrere Zeros hängen an derselben Leitung (Adressen im Tab Raum). Standard
sind 2 MBaud, wie beim Pico-Sender; Pi und Zeros müssen gleich eingestellt sein.

**DMX:** USB-DMX-Adapter an einen USB-Port. Erkannt werden **Enttec DMX USB Pro** (und kompatible
„Pro“-Adapter) sowie einfache **FTDI-Adapter („Open DMX USB“)**. Der Dienst findet sie automatisch.

## Einrichten

1. Raspberry Pi OS (Lite reicht, **Bookworm oder neuer**) mit dem Raspberry Pi Imager auf die SD-Karte,
   SSH und Netzwerk einstellen. Der Pi 2 B hat kein eingebautes WLAN: LAN-Kabel oder USB-WLAN-Stick.
2. Auf dem Pi:
   ```bash
   git clone https://github.com/JohannesJulius/LEDWall.git
   sudo LEDWall/pi/install.sh --hostname ledwall-pi
   sudo reboot
   ```
   Das Skript richtet den Dienst `ledwall-pi` ein, schaltet die serielle Schnittstelle frei (Login-Konsole
   darauf aus) und installiert die Webseite. Aktualisieren: `cd LEDWall && git pull && sudo pi/install.sh`.
3. In der App: **Geräte → „+ Raspberry Pi per WLAN verbinden“** → `ledwall-pi.local`.
4. **Patterns & Wiedergabe → „Aktuelles Projekt auf den Pi laden“.** Die Bank enthält auch das Raum-Setup
   (Adressen, Ausschnitte). Danach spielt der Pi selbstständig ab, auch ohne Mac.

## Ausgabe

Unter **Geräte → Raspberry Pi → Ausgang** wählst du, wohin der Pi die Bilder schickt:

| Ausgabe | Was passiert |
|---|---|
| **Sender: UART an die Empfänger** (Standard) | Bilder über GPIO14 an die RP2040-Zero-Empfänger der Wände |
| **Panels direkt am Pi** | Panels hängen am Seengreat-Adapter auf dem Pi |
| **Beides** | UART an die Zeros **und** gleichzeitig die Panels am Seengreat-Adapter |

Bei **Beides** zeigen die Panels am Pi die Wand mit der **Adresse des Pi** (Karte „Adresse & Name“,
gleiche Adresse wie die Wand im Tab Raum). Wiedergabe, Tempo, Ableton Link, DMX, Licht-Brücke, Webseite
und Live-Vorschau funktionieren in allen drei Arten gleich. Nach dem Umschalten startet der Dienst neu.

**Flackern der Panels am Pi:** `install.sh` reserviert einen Prozessorkern für die Bildwiederholung
(`isolcpus=3` in `cmdline.txt`, danach einmal `sudo reboot`). Bleibt es unruhig, hilft eine feste
Bildwiederholrate: `SET refresh=120` (Hz, 0 = frei), ggf. zusätzlich `SET pwm_bits=8` oder ein anderer `div`.

## Steuern

- **App, Tab Geräte → Raspberry Pi:** Pattern (zum nächsten Takt oder sofort), BPM, Tap, Sync, Play/Stop,
  Weiterschalten; unter **Ausgang** Baudrate, Helligkeit der Wände, Testbilder und Identifizieren
  (werden an die Zeros weitergegeben), Blackout.
- **Ableton Link:** Knopf „Link“ oben in der App – der Pi bekommt Tempo, Beat und Start/Stop vom Mac.
- **Webseite:** `http://ledwall-pi.local` auf dem Handy – Wiedergabe, DMX-Szenen und -Regler, Relais.
- **Tab Licht:** Der Pi erscheint wie früher der Pico 2W (aktives/Idle-Pattern je nach Play/Stop).

## DMX

Im Tab **DMX** der App:

- **Kanäle** anlegen, einzeln oder als Gerät (Dimmer, RGB, RGBW, Dimmer + RGB …).
- **Szenen**: Wert je Kanal und Überblendzeit. „Auf dem Pi zeigen“ schaltet sie sofort.
- **Regler** (bis 20): Name, Kanäle (z. B. `1, 5, 9-12`) und Modus
  - **Max (HTP):** hebt die Kanäle mindestens auf den Reglerwert (Dimmer),
  - **Setzen:** überschreibt die Kanäle,
  - **Master:** dimmt die Kanäle anteilig.
- **„Auf den Pi laden“** überträgt alles; mit „beim Bearbeiten sofort live“ sieht man jede Änderung direkt.
- **Live:** Szenen, „Szene aus“, DMX-Blackout und die Regler – auch auf der Webseite des Pi.

Die Daten liegen im Projekt (`.ledproj.json`) und auf dem Pi in `/var/lib/ledwall-pi/dmx.json`.
Der Pi sendet das Universum ca. 30-mal pro Sekunde.

## Licht-Brücke auf dem Pi

Im Tab **Licht** unter **Sendet** wählst du **Mac** oder **Raspberry Pi**:

- **Raspberry Pi:** Der Pi schickt die Nachricht an Relais-Rig und HUB75-Wand selbst (gleiches Format,
  gleiche Glättung, Tempo-Faktor und Pattern-Auswahl wie in der App). Sein Takt kommt von Ableton Link
  über den Mac oder – ohne Mac – von seinem eigenen Tempo/Tap. Der Mac pausiert solange.
- **Ist der Pi nicht erreichbar, sendet der Mac automatisch wieder selbst.** Die Relais hängen also nicht
  vom Pi ab. Es sendet immer nur einer.

## Panels direkt am Pi (wie vorher)

Unter **Ausgang → Ausgabe** lässt sich der Pi wieder auf **„Panels direkt am Pi (Adapter)“** stellen
(Seengreat-Adapter, rpi-rgb-led-matrix, Belegung `regular`). Dann erscheinen die Panel-Einstellungen.

## Technik

- Programm `pi/ledwall_pi.py` (Python 3, numpy, pyserial, Pillow), Webseite `pi/web/index.html`,
  Dienst `pi/ledwall-pi.service`, Tests `python3 pi/test_ledwall_pi.py`
- **UART:** LEDWall-Pakete wie beim Pico-Sender (`docs/protocol.md`): eine Wand mit ganzer Leinwand →
  ein Paket an alle (`0xFF`), sonst je Wand ihr Ausschnitt an ihre Adresse; danach `SHOW`. Die Sendezeit
  wird beim Beat vorweggenommen. Live-Vorschau aus der App geht als RGB565 an alle.
- **HTTP (Port 80):** `GET /api/state`, `GET /api/cmd?c=…`, `POST /api/upload` (Bank), `POST /api/frame`
  (Live-Vorschau), `GET/POST /api/dmx`, `GET/POST /api/bridge`, `GET /` (Webseite).
- **Befehle:** `BPM`, `TAP`, `SYNC`, `NUDGE`, `LINK <bpm> <beat> [playing]`, `PATTERN n [now]`, `NEXT`, `PREV`,
  `PLAY`, `STOP`, `AUTO n`, `BRIGHT`, `BLACKOUT`, `TEST`, `IDENT`, `SET k=v …` (u. a. `output=uart|hub75|both`,
  `baud`, `dmx_type=auto|enttec-pro|open-dmx|off`), `SAVE`, `SCENE n|OFF`, `FADER i v|off`, `DMXBLACKOUT 0|1`,
  `BRIDGE enabled=… multiplier=… relayActive=… …`
- Dateien: `/etc/ledwall-pi/config.json`, `/var/lib/ledwall-pi/{bank.lwb,player.json,dmx.json,bridge.json}`
- Protokoll: `journalctl -u ledwall-pi -f`
