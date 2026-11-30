# Raspberry Pi als Empfänger (per WLAN)

Vorübergehend übernimmt ein **Raspberry Pi 2 B** die Rolle des RP2040 Zero: Er bekommt die Bilder
**per WLAN direkt vom LED Pattern Studio** auf dem Mac und steuert die HUB75-Panels über ein
**Seengreat RGB Matrix Adapter Board für den Raspberry Pi** (40-polige Stiftleiste). Die Panels
steuert die bewährte Bibliothek [rpi-rgb-led-matrix](https://github.com/hzeller/rpi-rgb-led-matrix) an.

```
Mac: LED Pattern Studio ──WLAN (HTTP/UDP)──► Raspberry Pi 2 B ──Seengreat-Adapter──► 6 × 32×16-Panels (64 × 48)
                        ──HTTP (Port 80)───►  Einstellungen, Testbilder
```

Langfristig soll der Pi auch die Aufgabe des Senders übernehmen. Im Moment spielt er nur ab,
was die App schickt: Tab **Patterns** abspielen, beim Pi **Live-Vorschau** einschalten. Mit
**Ableton Link** läuft die Vorschau im Takt.

## Einrichten

1. **Raspberry Pi OS** (Lite reicht) mit dem Raspberry Pi Imager auf die SD-Karte schreiben, dabei
   SSH, Benutzer und Netzwerk einstellen.
2. **Netzwerk:** Der Pi 2 B hat kein eingebautes WLAN. Entweder ein **LAN-Kabel zum Router** oder ein
   **USB-WLAN-Stick**. Der Mac muss im selben Netz sein.
3. **Adapter** auf die Stiftleiste stecken, das HUB75-Kabel an den **Eingang** des ersten Panels,
   die Panels über ihr eigenes 5-V-Netzteil versorgen.
4. Auf dem Pi (per SSH):
   ```bash
   git clone https://github.com/JohannesJulius/LEDWall.git
   sudo LEDWall/pi/install.sh --hostname ledwall-pi
   sudo reboot
   ```
   Das Skript installiert die Bibliothek (braucht Raspberry Pi OS Bookworm oder neuer, Python ≥ 3.11),
   den Dienst `ledwall-pi` (startet automatisch) und schaltet
   die Tonausgabe ab, weil sie die Bildwiederholung stört.
5. Nach dem Start zeigt die Wand **„LEDWall Pi“** mit Adresse und IP. In der App: **Geräte →
   „+ Raspberry Pi per WLAN verbinden“** → `ledwall-pi.local` (oder die IP).
6. In der App die **Panel-Anordnung** einstellen (Vorlage, z. B. „6 × 32×16, Kette beginnt unten“),
   **Ausprobieren**, mit **Testbild → Panels** prüfen, **Auf Gerät speichern**.

Aktualisieren (nach App-Updates, die den Pi betreffen): `cd LEDWall && git pull && sudo pi/install.sh`.

## Pinbelegung

Der Dienst nutzt standardmäßig die Belegung **`regular`** von rpi-rgb-led-matrix. Diese verwenden die
Seengreat-Adapter für den Raspberry Pi:

| HUB75 | Raspberry Pi (GPIO / Pin) | | HUB75 | Raspberry Pi (GPIO / Pin) |
|---|---|---|---|---|
| R1 | GPIO 11 / Pin 23 | | A | GPIO 22 / Pin 15 |
| G1 | GPIO 27 / Pin 13 | | B | GPIO 23 / Pin 16 |
| B1 | GPIO 7 / Pin 26 | | C | GPIO 24 / Pin 18 |
| R2 | GPIO 8 / Pin 24 | | D | GPIO 25 / Pin 22 (bei 1/8-Scan unbenutzt) |
| G2 | GPIO 9 / Pin 21 | | CLK | GPIO 17 / Pin 11 |
| B2 | GPIO 10 / Pin 19 | | LAT / STB | GPIO 4 / Pin 7 |
| GND | GND | | OE | GPIO 18 / Pin 12 |

Erscheint gar nichts oder nur Unsinn, in der App unter **Darstellung & Anschluss → Adapter-Pinbelegung**
eine andere Belegung probieren (`adafruit-hat`, `adafruit-hat-pwm`, …). Bei Flackern oder Bildfehlern
die **GPIO-Verlangsamung** erhöhen (Pi 2: 2, sonst 3 oder 4).

## Technik

- Programm: `pi/ledwall_pi.py` (Python 3, numpy, Pillow, rgbmatrix), Dienst: `pi/ledwall-pi.service`
- **UDP 4210:** dieselben Pakete wie beim Zero (`docs/protocol.md`), vor allem `FRAME_PART`
  (Zeilenblöcke, RGB565) und `SHOW`; außerdem `FRAME_RGB888/565`, `FILL`, `BRIGHTNESS`, `TEST`,
  `IDENT`, `BLACKOUT`. Pakete mit falscher Prüfsumme oder fremder Adresse werden verworfen.
- **Live-Vorschau** der App: ganzes Bild (RGB565, `FRAME_RGB565` mit SHOW) per `POST /api/frame`, also
  über denselben Weg wie die Einstellungen. UDP 4210 bleibt als Alternative.
- **HTTP 80:** `GET /api/state` (Zustand wie `INFO` beim Zero), `GET /api/cmd?c=…` mit `SET k=v …`
  (gleiche Schlüssel wie beim Zero, dazu `mapping`), `SAVE`, `TEST n`, `IDENT s`, `BLACKOUT 0|1`,
  `BRIGHT n`, `DEFAULTS`, `REBOOT` (startet den Dienst neu).
- Einstellungen: `/etc/ledwall-pi/config.json` (gespeichert), `/run/ledwall-pi.json` (ausprobiert).
  Ändern sich Panelgröße, Anzahl Panels, Farbreihenfolge, Pinbelegung oder Verlangsamung, startet
  sich der Dienst kurz neu.
- Kommen 5 s lang keine Bilder, zeigt die Wand wieder „LEDWall Pi“ mit der IP.
- Tests ohne Pi: `python3 pi/test_ledwall_pi.py`
- Protokoll auf dem Pi: `journalctl -u ledwall-pi -f`
