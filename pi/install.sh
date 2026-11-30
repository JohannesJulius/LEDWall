#!/bin/bash
# Richtet den Raspberry Pi als LEDWall-Empfänger ein (Raspberry Pi OS, als root ausführen):
#   git clone https://github.com/JohannesJulius/LEDWall.git && sudo LEDWall/pi/install.sh
# Optional: sudo LEDWall/pi/install.sh --hostname ledwall-pi   (Name im Netz: ledwall-pi.local)
set -euo pipefail
cd "$(dirname "$0")"
[ "$(id -u)" = 0 ] || { echo "Bitte mit sudo ausführen"; exit 1; }

HOSTNAME_NEW=""
[ "${1:-}" = "--hostname" ] && HOSTNAME_NEW="${2:-ledwall-pi}"

echo "== Pakete"
apt-get update -qq
apt-get install -y -qq git build-essential cmake ninja-build python3-dev python3-pip python3-pil python3-numpy cython3

echo "== rpi-rgb-led-matrix"
LIB=/opt/rpi-rgb-led-matrix
if [ -d "$LIB/.git" ]; then git -C "$LIB" pull -q --ff-only || true
else git clone --depth 1 https://github.com/hzeller/rpi-rgb-led-matrix.git "$LIB"; fi
if ! python3 -c "import rgbmatrix" 2>/dev/null; then
  if [ -f "$LIB/pyproject.toml" ]; then
    # aktuelle Fassung: Python-Bindung per pip aus dem Hauptordner (scikit-build, braucht Python ≥ 3.11)
    python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || {
      echo "Python $(python3 -V) ist zu alt für rpi-rgb-led-matrix. Bitte Raspberry Pi OS Bookworm (oder neuer) verwenden."; exit 1; }
    python3 -m pip install --break-system-packages "$LIB"
  else
    # ältere Fassungen: Makefile-Ziele
    make -C "$LIB" build-python install-python PYTHON="$(command -v python3)"
  fi
fi
python3 -c "import rgbmatrix; print('rgbmatrix ok')"

echo "== LEDWall Pi"
install -d /opt/ledwall-pi /etc/ledwall-pi
install -m 755 ledwall_pi.py /opt/ledwall-pi/ledwall_pi.py
install -m 644 ledwall-pi.service /etc/systemd/system/ledwall-pi.service

# Die Tonausgabe des Pi stört die Bildwiederholung (gleiche Hardware) -> abschalten
echo "blacklist snd_bcm2835" > /etc/modprobe.d/ledwall-no-sound.conf
CFG=/boot/firmware/config.txt; [ -f "$CFG" ] || CFG=/boot/config.txt
if [ -f "$CFG" ] && grep -q "^dtparam=audio=on" "$CFG"; then sed -i 's/^dtparam=audio=on/dtparam=audio=off/' "$CFG"; fi

if [ -n "$HOSTNAME_NEW" ]; then
  hostnamectl set-hostname "$HOSTNAME_NEW"
  sed -i "s/127.0.1.1.*/127.0.1.1\t$HOSTNAME_NEW/" /etc/hosts
fi

systemctl daemon-reload
systemctl enable ledwall-pi.service
systemctl restart ledwall-pi.service || true
echo
echo "Fertig. Status: systemctl status ledwall-pi   ·   Protokoll: journalctl -u ledwall-pi -f"
echo "In der App: Geräte → „+ Raspberry Pi per WLAN“ → $(hostname).local oder $(hostname -I | awk '{print $1}')"
echo "Falls die Tonausgabe noch aktiv war: einmal neu starten (sudo reboot)."
