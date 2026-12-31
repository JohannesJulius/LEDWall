/*
 * Geräte: RP2040-Zero-Empfänger erkennen, Firmware aufspielen, Adresse / Name / Panels einstellen,
 * Testbilder und Live-Vorschau über USB. Die USB-Seite übernimmt die Mac-App (DeviceManager.swift).
 */
(function () {
  'use strict';

  const A = window.LEDApp;
  const P = window.LEDProtocol;
  const S = window.LEDSetup;
  const R = window.LEDRenderer;
  const el = A.el;
  const $ = (id) => document.getElementById(id);

  const st = {
    signals: {}, sigEl: {},
    devices: [],          // vom DeviceManager
    firmware: { receiver: { version: '', available: false }, sender: { version: '', available: false } },
    patterns: {},         // Sender-Port -> Patternliste
    piHosts: loadPiHosts(), // Raspberry Pi als Empfänger per WLAN (Adressen)
    netHosts: loadHosts(),// Pico 2W, die per WLAN verbunden werden (Adressen)
    netOffline: {},       // Adresse -> true, wenn nicht erreichbar
    netBusy: {},
    pendingVariant: '',   // welche Firmware ein Update aufspielen soll
    upload: {},           // Sender-Port -> { sent, total, state, error }
    info: {},             // port -> INFO-Objekt der Firmware
    edit: {},             // port -> bearbeitete Einstellungen (noch nicht übertragen)
    dirty: {},            // port -> true, wenn edit vom Gerät abweicht
    waiting: {},          // port -> Warteschlange für OK/ERR
    sel: null,            // ausgewähltes Gerät (id)
    preview: new Set(),   // Ports mit Live-Vorschau
    pendingFlash: 0,      // bis wann ein neues BOOTSEL-Laufwerk automatisch beschrieben wird
    flashing: new Set(),
  };

  const PRESETS = [
    { name: '3 × 64×16 übereinander', pw: 64, ph: 16, panels: [[0, 0, 0], [0, 16, 0], [0, 32, 0]] },
    { name: '3 × 64×16, Schlange (Mitte gedreht)', pw: 64, ph: 16, panels: [[0, 0, 0], [0, 16, 3], [0, 32, 0]] },
    { name: '6 × 32×16 (2 × 3), Zeilen gleich', pw: 32, ph: 16, panels: [[0, 0, 0], [32, 0, 0], [0, 16, 0], [32, 16, 0], [0, 32, 0], [32, 32, 0]] },
    { name: '6 × 32×16 (2 × 3), Schlange', pw: 32, ph: 16, panels: [[0, 0, 0], [32, 0, 0], [32, 16, 3], [0, 16, 3], [0, 32, 0], [32, 32, 0]] },
    { name: '3 × 64×16 übereinander, Kette beginnt unten', pw: 64, ph: 16, panels: [[0, 32, 0], [0, 16, 0], [0, 0, 0]] },
    { name: '6 × 32×16 (2 × 3), Kette beginnt unten', pw: 32, ph: 16, panels: [[0, 32, 0], [32, 32, 0], [0, 16, 0], [32, 16, 0], [0, 0, 0], [32, 0, 0]] },
    { name: '6 × 32×16 (2 × 3), Schlange, Kette beginnt unten', pw: 32, ph: 16, panels: [[0, 32, 0], [32, 32, 0], [32, 16, 3], [0, 16, 3], [0, 0, 0], [32, 0, 0]] },
    { name: '1 × 64×32 + Rest frei', pw: 64, ph: 32, panels: [[0, 0, 0]] },
  ];
  const ORDERS = ['RGB', 'RBG', 'GRB', 'GBR', 'BRG', 'BGR'];
  const TESTS = [[1, 'Farben'], [2, 'Verlauf'], [3, 'Panels'], [4, 'Raster'], [5, 'Weiß'],
    [6, 'Rot'], [7, 'Grün'], [8, 'Blau'], [9, 'Schachbrett'], [10, 'Lauflinie'], [0, 'Aus']];
  // Was die Panel-Testbilder zeigen (ab Empfänger 1.0.9, Sender 1.2.0, Pi-Dienst 2.0.2)
  const TEST_HELP = 'Rot/Grün/Blau: fehlt die Farbe in der oberen oder unteren Hälfte eines Panels, ist R1/G1/B1 bzw. R2/G2/B2 unterbrochen. ' +
    'Schachbrett: jedes zweite Pixel; verschmierte oder verschobene Spalten deuten auf CLK, doppelte Zeilen auf die Adressleitungen. ' +
    'Lauflinie: eine Linie wandert Zeile für Zeile nach unten, dann Spalte für Spalte nach rechts. Springt sie oder leuchten mehrere Zeilen gleichzeitig, hängt eine der Leitungen A–E.';
  const BAUDS = [1000000, 2000000, 3000000, 4000000];
  // Debug-Funktionen (Pin-Test, Handtest, Signale, Bildspeicher, Diagnose-Takt, Ausgabe-Wahl)
  // nur bei eingeschaltetem Debug-Schalter im Tab Geräte zeigen
  let debug = false;
  try { debug = localStorage.getItem('ledwall-debug') === '1'; } catch (e) { /* aus */ }
  const CLOCKS = [[1, 'sehr schnell (13,9 MHz)'], [2, 'normal (6,9 MHz)'], [3, 'langsamer (4,6 MHz)'], [5, 'langsam (2,8 MHz)'], [8, 'sehr langsam (1,7 MHz)'], [31, 'Diagnose (0,45 MHz)']];

  // ---------------------------------------------------------------- Hilfen

  function loadHosts() {
    try { return JSON.parse(localStorage.getItem('ledwall-net-hosts') || '[]'); } catch (e) { return []; }
  }
  function saveHosts() {
    try { localStorage.setItem('ledwall-net-hosts', JSON.stringify(st.netHosts)); } catch (e) { /* egal */ }
  }
  const isNet = (port) => String(port).startsWith('net:');
  const hostOf = (port) => String(port).replace(/^(net|pi):/, '');
  const netDevices = () => st.netHosts.map((h) => ({ id: 'net:' + h, kind: 'sender', port: 'net:' + h, net: true, host: h }))
    .concat(st.piHosts.map((h) => ({ id: 'pi:' + h, kind: 'receiver', port: 'pi:' + h, pi: true, host: h })));
  const isPi = (port) => String(port).startsWith('pi:');
  function loadPiHosts() {
    try { return JSON.parse(localStorage.getItem('ledwall-pi-hosts') || '[]'); } catch (e) { return []; }
  }
  function savePiHosts() {
    try { localStorage.setItem('ledwall-pi-hosts', JSON.stringify(st.piHosts)); } catch (e) { /* egal */ }
  }

  // Raspberry Pi als Empfänger: Befehle per HTTP (/api/cmd), Zustand per /api/state.
  // Antworten wie beim Zero über onLine („OK“/„ERR …“ und „INFO {json}“).
  const piSig = {};
  async function piSend(port, text) {
    const host = String(port).slice(3);
    const isInfo = text === 'INFO';
    if (isInfo && st.netBusy[host]) return;
    const url = 'http://' + host + (isInfo ? '/api/state' : '/api/cmd?c=' + encodeURIComponent(text));
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => ctl && ctl.abort(), 3000);
    if (isInfo) st.netBusy[host] = true;
    try {
      const r = await fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      const j = await r.json();
      const wasOffline = st.netOffline[host];
      st.netOffline[host] = false;
      if (!isInfo) { const reply = j.reply || 'OK'; onLine(port, reply.startsWith('OK') ? 'OK' : reply); }
      delete j.reply;
      st.patterns[port] = j.patterns || [];
      // Nur bei geänderten Einstellungen neu aufbauen; Zähler, Tempo und Pattern still aktualisieren
      const sig = JSON.stringify([j.name, j.addr, j.w, j.h, j.pw, j.ph, j.panels, j.order, j.bright, j.div, j.mapping, j.saved, j.test, j.ver,
        j.bank && [j.bank.ok, j.bank.size], (j.patterns || []).map((p) => p.name), j.output, j.baud, j.uartOk, j.blackout,
        j.dmx && [j.dmx.ok, j.dmx.port], j.bridge && [j.bridge.enabled, (j.bridge.destinations || []).length]]);
      if (st.info[port] && piSig[port] === sig && !wasOffline) {
        Object.assign(st.info[port], j);
        if (selected() && selected().port === port) updatePiLive(port, j);
      } else {
        piSig[port] = sig;
        onLine(port, 'INFO ' + JSON.stringify(j));
      }
      if (wasOffline) renderList();
    } catch (err) {
      if (!st.netOffline[host]) { st.netOffline[host] = true; renderList(); }
      if (!isInfo) onLine(port, 'ERR keine Verbindung zu ' + host);
    } finally {
      clearTimeout(timer);
      if (isInfo) st.netBusy[host] = false;
    }
  }
  const piStatsText = (j) => (j.ip || '') + ' · ' + (j.bpm ? j.bpm.toFixed(1) + ' BPM · ' : '') + (j.frames || 0) + ' Live-Bilder · ' + (j.fps || 0).toFixed(0) + ' fps' +
    (j.crcErrors ? ' · ' + j.crcErrors + ' fehlerhafte Pakete' : '');

  function addPiHost() {
    const raw = prompt('Adresse des Raspberry Pi im WLAN (z. B. ledwall-pi.local oder 192.168.1.60):', 'ledwall-pi.local');
    const h = (raw || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!h) return;
    if (!st.piHosts.includes(h)) st.piHosts.push(h);
    savePiHosts();
    st.devices = st.devices.filter((d) => !d.net && !d.pi).concat(netDevices());
    st.sel = 'pi:' + h;
    piSend('pi:' + h, 'INFO');
    renderList();
    renderDetail();
  }

  function removePiHost(host) {
    st.piHosts = st.piHosts.filter((h) => h !== host);
    savePiHosts();
    const port = 'pi:' + host;
    delete st.info[port];
    st.preview.delete(port);
    st.devices = st.devices.filter((d) => d.port !== port);
    if (st.sel === port) st.sel = null;
    renderList();
    renderDetail();
  }

  // Pico 2W über WLAN: Befehle als HTTP-Anfrage, Antworten wie über USB an onLine weiterreichen
  async function netSend(port, text) {
    const host = hostOf(port);
    const poll = text === 'INFO' || text === 'PATTERNS';
    if (poll && st.netBusy[host]) return;
    const url = 'http://' + host + (text === 'INFO' ? '/api/state' : text === 'PATTERNS' ? '/api/state?full=1' : '/api/cmd?c=' + encodeURIComponent(text));
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = setTimeout(() => ctl && ctl.abort(), 3000);
    if (poll) st.netBusy[host] = true;
    try {
      const r = await fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      const j = await r.json();
      const wasOffline = st.netOffline[host];
      st.netOffline[host] = false;
      if (!poll) {
        const reply = j.reply || 'OK';
        onLine(port, reply.startsWith('OK') ? 'OK' : reply);
      }
      delete j.reply;
      onLine(port, (j.patterns ? 'STATE ' : 'INFO ') + JSON.stringify(j));
      if (wasOffline) renderList();
    } catch (err) {
      if (!st.netOffline[host]) { st.netOffline[host] = true; renderList(); }
      if (!poll) onLine(port, 'ERR keine Verbindung zu ' + host);
    } finally {
      clearTimeout(timer);
      if (poll) st.netBusy[host] = false;
    }
  }

  // Bank per WLAN hochladen (HTTP-POST, Fortschritt über XMLHttpRequest)
  function netUpload(port, data, crc) {
    const host = hostOf(port);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'http://' + host + '/api/upload?size=' + data.length + '&crc=' + crc);
    xhr.setRequestHeader('Content-Type', 'text/plain'); // einfache Anfrage, kein CORS-Preflight
    xhr.timeout = 180000;
    xhr.upload.onprogress = (ev) => onUpload(port, ev.loaded, data.length, 'sending', '');
    xhr.onload = () => {
      let reply = 'ERR ungültige Antwort';
      try { reply = JSON.parse(xhr.responseText).reply || reply; } catch (e) { /* bleibt */ }
      onUpload(port, data.length, data.length, reply === 'OK' ? 'done' : 'error', reply.replace(/^ERR\s*/, ''));
    };
    xhr.onerror = xhr.ontimeout = () => onUpload(port, 0, data.length, 'error', 'keine Verbindung zu ' + host);
    onUpload(port, 0, data.length, 'starting', '');
    xhr.send(data);
  }

  function addNetHost(given, keepSelection) {
    const raw = typeof given === 'string' ? given : prompt('Adresse des Pico 2W im WLAN (z. B. ledwall.local oder 192.168.1.50):', 'ledwall.local');
    const h = (raw || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!h) return;
    if (!st.netHosts.includes(h)) st.netHosts.push(h);
    saveHosts();
    st.devices = st.devices.filter((d) => !d.net && !d.pi).concat(netDevices());
    if (!keepSelection) st.sel = 'net:' + h;
    netSend('net:' + h, 'PATTERNS');
    renderList();
    renderDetail();
  }

  function removeNetHost(host) {
    st.netHosts = st.netHosts.filter((h) => h !== host);
    saveHosts();
    delete st.info['net:' + host];
    st.preview.delete('net:' + host);
    st.devices = st.devices.filter((d) => d.port !== 'net:' + host);
    if (st.sel === 'net:' + host) st.sel = null;
    renderList();
    renderDetail();
  }

  function verCmp(a, b) {
    const pa = String(a || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '0').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    return 0;
  }

  function send(port, text) {
    if (isNet(port)) { netSend(port, text); return; }
    if (isPi(port)) { piSend(port, text); return; }
    A.nativePost('device', { action: 'send', port, text });
  }

  // Befehl senden und auf OK / ERR warten
  function command(port, text) {
    return new Promise((resolve) => {
      (st.waiting[port] = st.waiting[port] || []).push(resolve);
      send(port, text);
      setTimeout(() => {
        const q = st.waiting[port];
        const i = q ? q.indexOf(resolve) : -1;
        if (i >= 0) { q.splice(i, 1); resolve({ ok: false, error: 'keine Antwort' }); }
      }, 4000);
    });
  }

  // Befehl senden und melden, wenn das Gerät nicht antwortet
  function checked(port, text) {
    return command(port, text).then((r) => {
      if (!r.ok) A.toast('Keine Antwort vom Gerät auf „' + text + '“' + (r.error ? ' (' + r.error + ')' : '') + ' – USB-Kabel prüfen oder Gerät neu einstecken', 5000);
      return r;
    });
  }

  const receivers = () => st.devices.filter((d) => d.kind === 'receiver');
  const fwR = () => st.firmware.receiver || {};
  const fwS = () => st.firmware.sender || {};
  const fwD = () => st.firmware.direct || {};
  const selected = () => st.devices.find((d) => d.id === st.sel) || null;

  function wallFor(info) {
    const setup = A.project().setup;
    if (!info) return null;
    return setup.walls.find((w) => w.uid && w.uid === info.uid) || null;
  }

  function editFromInfo(info) {
    return {
      addr: info.addr, name: info.name, w: info.w, h: info.h, pw: info.pw, ph: info.ph,
      panels: info.panels.map((p) => p.slice()), order: info.order, bright: info.bright,
      gamma: info.gamma, div: info.div, baud: info.baud, out: info.out, mapping: info.mapping,
    };
  }

  function setArgs(e) {
    return 'SET addr=' + e.addr + ' name=' + encodeURIComponent(e.name || 'Wand') +
      ' w=' + e.w + ' h=' + e.h + ' pw=' + e.pw + ' ph=' + e.ph +
      ' panels=' + e.panels.map((p) => p.join(',')).join(';') +
      ' order=' + e.order + ' bright=' + e.bright + ' gamma=' + e.gamma + ' div=' + e.div + ' baud=' + e.baud + (e.out === undefined ? '' : ' out=' + e.out) + (e.mapping ? ' mapping=' + e.mapping : '');
  }

  // ---------------------------------------------------------------- Ereignisse von der App

  function onDevices(list, fw) {
    const before = new Set(st.devices.map((d) => d.id));
    st.devices = (list || []).concat(netDevices());
    st.firmware = fw || st.firmware;
    for (const port of Object.keys(st.info)) {
      if (!st.devices.some((d) => d.port === port)) { delete st.info[port]; st.preview.delete(port); }
    }
    // neues BOOTSEL-Laufwerk, nachdem wir ein Update angestoßen haben -> sofort beschreiben
    for (const d of st.devices) {
      if (d.kind === 'bootsel' && !before.has(d.id) && Date.now() < st.pendingFlash) {
        st.pendingFlash = 0;
        flash(d.volume, st.pendingVariant);
        st.pendingVariant = '';
      }
    }
    if (!st.sel || !st.devices.some((d) => d.id === st.sel)) {
      const r = receivers()[0] || st.devices[0];
      st.sel = r ? r.id : null;
    }
    const badge = $('deviceBadge');
    const n = st.devices.filter((d) => d.kind !== 'rp2040').length;
    badge.hidden = !n;
    badge.textContent = n;
    renderList();
    renderDetail();
  }

  function onLine(port, line) {
    if (line.startsWith('STATE ')) { // Sender: Zustand mit Patternliste
      try {
        const s2 = JSON.parse(line.slice(6));
        st.patterns[port] = s2.patterns || [];
        line = 'INFO ' + JSON.stringify(s2);
      } catch (e) { return; }
    }
    if (line.startsWith('INFO ') && line.includes('"ledwall-tx"')) {
      try {
        const info = JSON.parse(line.slice(5));
        const first = !st.info[port];
        const wasDirect = st.info[port] && !!st.info[port].direct;
        st.info[port] = info;
        if (info.direct && (!st.edit[port] || !st.dirty[port])) { st.edit[port] = editFromInfo(info.direct); st.dirty[port] = false; }
        if (first) send(port, 'PATTERNS');
        if (!first && wasDirect !== !!info.direct && selected() && selected().port === port) { renderDetail(); return; }
        renderList();
        if (selected() && selected().port === port) { if (first) renderDetail(); else updateSender(port); }
      } catch (e) { /* unvollständig */ }
      return;
    }
    if (line.startsWith('INFO ')) {
      try {
        const info = JSON.parse(line.slice(5));
        const first = !st.info[port];
        st.info[port] = info;
        if (first || !st.dirty[port]) { st.edit[port] = editFromInfo(info); st.dirty[port] = false; }
        renderList();
        if (selected() && selected().port === port && (first || !st.dirty[port])) renderDetail();
        else updateStatusLine();
      } catch (e) { /* unvollständige Zeile */ }
      return;
    }
    if (line.startsWith('LASTFRAME ')) {
      st.signals[port] = 'Letztes empfangenes Bild:\n' + line.slice(10);
      if (st.sigEl[port]) st.sigEl[port].textContent = st.signals[port];
      return;
    }
    if (line.startsWith('DUMP ')) {
      st.signals[port] = 'Bildspeicher (Testbild Weiß):\n' + line.slice(5);
      if (st.sigEl[port]) st.sigEl[port].textContent = st.signals[port];
      return;
    }
    if (line.startsWith('SIGNALS ')) {
      try {
        const j = JSON.parse(line.slice(8));
        const names = ['R1', 'G1', 'B1', 'R2', 'G2', 'B2', 'A', 'B', 'C', 'D', 'E', 'CLK', 'LAT', 'OE'];
        const pins = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        const rows = names.map((n, i) => n.padEnd(4) + String(j[n]).padStart(8) + ' Wechsel' +
          (((j.pio >> pins[i]) & 1) ? '' : '  (nicht PIO!)') + (((j.oe >> pins[i]) & 1) ? '' : '  (kein Ausgang!)'));
        st.signals[port] = 'Bildwiederholungen: ' + j.refresh + ' · Takt-Teiler ' + j.div + ' · Kette ' + j.chain + ' px · ' + j.rows + ' Zeilen\n' + rows.join('\n') + '\n\nRoh: ' + line.slice(8);
        if (st.sigEl[port]) st.sigEl[port].textContent = st.signals[port];
      } catch (e) { /* unvollständig */ }
      return;
    }
    // Antworten: "OK", "OK <Hinweis>" (z. B. "OK Neustart nötig") oder "ERR <Grund>"
    const okLine = line === 'OK' || line.startsWith('OK ');
    if (okLine || line.startsWith('ERR')) {
      const q = st.waiting[port];
      const resolve = q && q.shift();
      if (resolve) resolve(okLine ? { ok: true, note: line.slice(3) } : { ok: false, error: line.slice(4) });
    }
  }

  function onFlash(r) {
    st.flashing.delete(r.volume);
    if (r.ok) A.toast('Firmware aufgespielt – der Empfänger startet neu …', 3500);
    else A.toast('Aufspielen fehlgeschlagen: ' + (r.error || 'unbekannter Fehler'), 6000);
    renderList();
  }

  function onUpload(port, sent, total, state, error) {
    st.upload[port] = { sent, total, state, error };
    if (state === 'done') { A.toast('Bank auf den Sender geladen'); send(port, 'PATTERNS'); }
    if (state === 'error') A.toast('Upload fehlgeschlagen: ' + error, 6000);
    updateSender(port);
  }

  function flash(volume, variant) {
    const d = st.devices.find((x) => x.volume === volume);
    variant = variant || (d && d.board === 'RP2350' ? 'sender' : 'receiver');
    const fw = variant === 'direct' ? fwD() : variant === 'sender' ? fwS() : fwR();
    if (!fw.available) { A.toast('In dieser App-Version ist diese Firmware nicht enthalten', 5000); return; }
    st.flashing.add(volume);
    A.nativePost('device', { action: 'flash', volume, variant });
    renderList();
  }

  // ---------------------------------------------------------------- Liste

  function renderList() {
    const ul = $('deviceList');
    if (!ul) return;
    ul.innerHTML = '';
    queueMicrotask(() => {
      if (st.devices.length && !ul.querySelector('.add-pi')) {
        ul.append(el('li', { class: 'empty add-pi', style: 'cursor:pointer', onclick: addPiHost },
          el('div', { class: 'dname' }, '+ Raspberry Pi per WLAN verbinden')));
      }
    });
    $('fwInfo').textContent = A.NATIVE
      ? 'Mitgelieferte Firmware: Empfänger ' + (fwR().version || '–') + ' · Sender ' + (fwS().version || '–') : '';
    const addNet = el('li', { class: 'empty', style: 'cursor:pointer', onclick: addNetHost },
      el('div', { class: 'dname' }, '+ Pico 2W per WLAN verbinden'),
      el('div', { class: 'dsub' }, 'Adresse eingeben, z. B. ledwall.local'));
    if (!A.NATIVE) {
      ul.append(el('li', { class: 'empty' }, 'USB-Geräte lassen sich nur in der Mac-App erkennen und einrichten.'));
      st.devices = netDevices();
    }
    const addPi = el('li', { class: 'empty', style: 'cursor:pointer', onclick: addPiHost },
      el('div', { class: 'dname' }, '+ Raspberry Pi per WLAN verbinden'),
      el('div', { class: 'dsub' }, 'Pi als Empfänger, z. B. ledwall-pi.local'));
    if (!st.devices.length) {
      ul.append(addNet, addPi);
    }
    if (!st.devices.length && A.NATIVE) {
      ul.append(el('li', { class: 'empty' },
        el('div', { class: 'dname' }, 'Kein Gerät gefunden'),
        el('div', { class: 'dsub' }, 'RP2040 Zero per USB anschließen. Neuer Zero: BOOT-Taste gedrückt halten und einstecken.')));
      return;
    }
    for (const d of st.devices) {
      const li = el('li', { class: d.id === st.sel ? 'sel' : '', onclick: () => { st.sel = d.id; renderList(); renderDetail(); } });
      if (d.kind === 'receiver' && d.pi) {
        const info = st.info[d.port];
        const pills = [el('span', { class: 'pill ' + (st.netOffline[d.host] ? 'warn' : 'info') }, st.netOffline[d.host] ? 'offline' : 'WLAN')];
        if (info && info.sender) pills.push(el('span', { class: 'pill info' }, 'Sender'));
        if (info && !info.saved) pills.push(el('span', { class: 'pill warn' }, 'ungespeichert'));
        if (st.preview.has(d.port)) pills.push(el('span', { class: 'pill info' }, 'live'));
        li.append(
          el('div', { class: 'dname' }, 'Raspberry Pi · ' + d.host, ...pills),
          el('div', { class: 'dsub' }, info ? info.name + ' · Adresse ' + info.addr + ' · ' + info.w + '×' + info.h + ' · ' + (info.frames || 0) + ' Bilder' : 'verbinde …'));
      } else if (d.kind === 'receiver') {
        const info = st.info[d.port];
        const wall = wallFor(info);
        const pills = [];
        if (info && fwR().available && verCmp(fwR().version, info.ver) > 0) pills.push(el('span', { class: 'pill warn' }, 'Update'));
        if (info && !info.saved) pills.push(el('span', { class: 'pill warn' }, 'ungespeichert'));
        if (st.preview.has(d.port)) pills.push(el('span', { class: 'pill info' }, 'live'));
        li.append(
          el('div', { class: 'dname' }, info ? info.name + ' · Adresse ' + info.addr : 'Empfänger', ...pills),
          el('div', { class: 'dsub' }, info ? 'Firmware ' + info.ver + ' · ' + info.w + '×' + info.h + (wall ? ' · im Raum: ' + wall.name : '') : 'verbinde …'));
      } else if (d.kind === 'sender') {
        const info = st.info[d.port];
        const pills = [];
        if (info && !d.net && fwS().available && verCmp(fwS().version, info.ver) > 0) pills.push(el('span', { class: 'pill warn' }, 'Update'));
        if (info && !info.bank.ok) pills.push(el('span', { class: 'pill warn' }, 'keine Bank'));
        if (d.net) pills.push(el('span', { class: 'pill ' + (st.netOffline[d.host] ? 'warn' : 'info') }, st.netOffline[d.host] ? 'offline' : 'WLAN'));
        if (info && info.direct) pills.push(el('span', { class: 'pill info' }, 'Direkt'));
        if (st.preview.has(d.port)) pills.push(el('span', { class: 'pill info' }, 'live'));
        li.append(
          el('div', { class: 'dname' }, 'Pico 2W' + (d.net ? ' · ' + d.host : ''), ...pills),
          el('div', { class: 'dsub' }, info ? info.bpm.toFixed(1) + ' BPM · ' + (info.bank.ok ? info.patternName : 'keine Bank') +
            (info.direct ? ' · Panels direkt' : '') + ' · WLAN ' + (info.wifi.ip || info.wifi.state) : (d.net ? 'verbinde mit ' + d.host + ' …' : 'verbinde …')));
      } else if (d.kind === 'bootsel') {
        const busy = st.flashing.has(d.volume);
        const sender = d.board === 'RP2350';
        const fw = sender ? fwS() : fwR();
        li.append(
          el('div', { class: 'dname' }, (sender ? 'Pico 2W' : 'RP2040 Zero') + ' im BOOTSEL-Modus'),
          el('div', { class: 'dsub' }, sender ? 'Bereit für die Sender-Firmware' : 'Bereit für die Empfänger-Firmware'),
          el('div', { class: 'dact' },
            el('button', { class: 'accent', disabled: busy || !fw.available, onclick: (e) => { e.stopPropagation(); flash(d.volume); } },
              busy ? 'Spiele auf …' : (sender ? 'Sender-Firmware installieren' : 'Empfänger-Firmware installieren')),
            sender ? el('button', { disabled: busy || !fwD().available, title: 'HUB75-Panels hängen direkt am Pico 2W (Seengreat-Adapter)',
              onclick: (e) => { e.stopPropagation(); flash(d.volume, 'direct'); } }, 'Direktbetrieb installieren') : null));
      } else {
        li.append(
          el('div', { class: 'dname' }, d.product || 'RP2040-Board'),
          el('div', { class: 'dsub' }, 'Läuft mit anderer Software (' + d.port.replace('/dev/', '') + ')'),
          el('div', { class: 'dact' }, el('button', { onclick: (e) => {
            e.stopPropagation();
            if (!confirm('Auf „' + (d.product || 'dieses Board') + '“ die LEDWall-Firmware aufspielen (RP2040 → Empfänger, Pico 2W → Sender)? Die bisherige Software wird ersetzt.')) return;
            st.pendingFlash = Date.now() + 20000;
            A.nativePost('device', { action: 'touch1200', port: d.port });
            A.toast('Starte das Board im BOOTSEL-Modus …');
          } }, 'LEDWall-Firmware aufspielen')));
      }
      ul.append(li);
    }
    if (st.devices.length) ul.append(addNet);
  }

  // ---------------------------------------------------------------- Details

  function row(label, control, extra) {
    return el('div', { class: 'row' }, el('span', { class: 'lbl' }, label), control, extra || el('span'));
  }

  function numInput(obj, key, min, max, onChange) {
    const i = el('input', { type: 'number', min, max, step: 1 });
    i.value = obj[key];
    i.addEventListener('input', () => { obj[key] = Math.round(+i.value); onChange(); });
    return i;
  }

  function selectInput(obj, key, options, onChange) {
    const s = el('select', null, options.map(([v, label]) => el('option', { value: v }, label)));
    s.value = String(obj[key]);
    s.addEventListener('change', () => { obj[key] = +s.value; onChange(); });
    return s;
  }

  function drawDiagram(cv, e) {
    const sc = Math.max(2, Math.floor(Math.min(420 / e.w, 300 / e.h)));
    cv.width = e.w * sc; cv.height = e.h * sc;
    const c = cv.getContext('2d');
    c.fillStyle = '#111'; c.fillRect(0, 0, cv.width, cv.height);
    const colors = ['#ff3d3d', '#3ddc84', '#3d8bff', '#ffd000', '#ff3dff', '#36d1ff', '#ff8a00', '#a0ffa0'];
    e.panels.forEach((p, i) => {
      const [x, y, f] = p;
      c.fillStyle = colors[i % 8] + '33';
      c.strokeStyle = colors[i % 8];
      c.lineWidth = 2;
      c.fillRect(x * sc, y * sc, e.pw * sc, e.ph * sc);
      c.strokeRect(x * sc + 1, y * sc + 1, e.pw * sc - 2, e.ph * sc - 2);
      // Pfeil: Richtung, in der die Daten durchs Panel laufen (lokales x)
      const mx = f & 1, my = f & 2;
      const cy = (y + (my ? e.ph * 0.7 : e.ph * 0.3)) * sc;
      const x0 = (x + e.pw * 0.25) * sc, x1 = (x + e.pw * 0.75) * sc;
      const [from, to] = mx ? [x1, x0] : [x0, x1];
      c.strokeStyle = '#fff';
      c.beginPath(); c.moveTo(from, cy); c.lineTo(to, cy);
      const d = mx ? 1 : -1;
      c.moveTo(to, cy); c.lineTo(to + d * 8, cy - 6); c.moveTo(to, cy); c.lineTo(to + d * 8, cy + 6);
      c.stroke();
      c.fillStyle = '#fff';
      c.font = 'bold ' + Math.min(22, e.ph * sc * 0.4) + 'px -apple-system, sans-serif';
      c.fillText(String(i + 1), x * sc + 6, (y + (my ? e.ph * 0.35 : e.ph * 0.85)) * sc);
    });
  }

  let statusEl = null;
  function updateStatusLine() {
    const d = selected();
    if (!statusEl || !d) return;
    const i0 = st.info[d.port];
    const info = i0 && (i0.direct || i0);
    if (!info) return;
    statusEl.textContent = st.dirty[d.port] ? 'Geändert – noch nicht übertragen'
      : info.saved ? 'Auf dem Gerät gespeichert' : 'Übertragen, aber noch nicht dauerhaft gespeichert';
  }

  function renderDetail() {
    const box = $('deviceDetail');
    if (!box) return;
    box.innerHTML = '';
    statusEl = null;
    const d = selected();
    if (d && d.kind === 'sender' && d.net) { renderSender(box, d); return; }
    if (d && d.pi) { renderPi(box, d); return; }
    if (!A.NATIVE) {
      box.append(el('div', { class: 'card' }, el('h3', null, 'Mac-App benötigt'),
        el('p', null, 'Zum Erkennen, Einrichten und Aufspielen der Empfänger bitte die Mac-App „LED Pattern Studio“ verwenden. Die Verkabelung siehst du unten.')),
        ...wiringCard(true));
      return;
    }
    if (!d) { box.append(...wiringCard(true)); return; }
    if (d.kind === 'sender') { renderSender(box, d); return; }
    if (d.kind !== 'receiver') {
      box.append(el('div', { class: 'card' },
        el('h3', null, d.kind === 'bootsel' ? 'Firmware installieren' : 'Anderes Board'),
        el('p', null, d.kind === 'bootsel'
          ? 'Klicke links auf „… Firmware installieren“. Das Board startet danach neu und erscheint als Empfänger (RP2040 Zero) bzw. als Sender (Pico 2W).'
          : 'Dieses Board läuft mit anderer Software. „Zum Empfänger machen“ spielt die LEDWall-Firmware auf.')),
        ...wiringCard(true));
      return;
    }
    const port = d.port;
    const info = st.info[port];
    if (!info) { box.append(el('div', { class: 'card' }, 'Verbinde mit dem Empfänger …')); return; }
    const e = st.edit[port];
    const markDirty = () => { st.dirty[port] = true; updateStatusLine(); };
    const outdated = fwR().available && verCmp(fwR().version, info.ver) > 0;
    const pc = panelCards(port, info, {
      onApplied: (ed) => {
        // Adresse/Name in die verknüpfte Wand im Raum übernehmen
        const wall = wallFor(info);
        if (wall) { wall.address = ed.addr; wall.width = ed.w; wall.height = ed.h; A.changed(); }
      },
    });


    // Kopf
    const cardHead = (el('div', { class: 'card' },
      el('h1', null, info.name, el('span', { class: 'pill info' }, 'Adresse ' + info.addr)),
      el('div', { class: 'muted' }, 'RP2040 Zero · Seriennummer ' + info.uid + ' · Firmware ' + info.ver),
      el('div', { class: 'actions' },
        el('button', { onclick: () => checked(port, 'IDENT 5') }, 'Identifizieren'),
        el('button', { onclick: () => { send(port, 'REBOOT'); } }, 'Neu starten'),
        outdated ? el('button', { class: 'accent', onclick: () => {
          st.pendingFlash = Date.now() + 20000;
          send(port, 'BOOTSEL');
          A.toast('Update auf Firmware ' + fwR().version + ' …');
        } }, 'Firmware auf ' + fwR().version + ' aktualisieren') : null)));

    // Adresse
    const cardAddr = el('div', { class: 'card' }, el('h3', null, 'Adresse & Name'),
      row('Adresse (1–254)', numInput(e, 'addr', 1, 254, markDirty), el('span', { class: 'muted' }, 'Darauf hört der Empfänger am Sender-Kabel')),
      row('Name', (() => { const i = el('input', { type: 'text', maxlength: 23 }); i.value = e.name; i.addEventListener('input', () => { e.name = i.value; markDirty(); }); return i; })()));

    // Raum
    const setup = A.project().setup;
    const wall = wallFor(info);
    const wallSel = el('select', null, el('option', { value: '' }, '– keine –'),
      setup.walls.map((w) => el('option', { value: w.id }, w.name + ' (Adresse ' + w.address + ')')),
      el('option', { value: '__new' }, '+ neue Wand im Raum anlegen'));
    wallSel.value = wall ? wall.id : '';
    wallSel.addEventListener('change', () => {
      for (const w of setup.walls) if (w.uid === info.uid) w.uid = '';
      let target = setup.walls.find((w) => w.id === wallSel.value);
      if (wallSel.value === '__new') {
        target = S.makeWall(setup.walls.length + 1, { name: info.name, pos: { x: setup.walls.length * 0.4, y: 1.2, z: -setup.room.d / 2 + 0.1 } });
        setup.walls.push(target);
      }
      if (target) { target.uid = info.uid; target.address = info.addr; target.width = info.w; target.height = info.h; if (!target.name) target.name = info.name; }
      A.changed();
      if (window.LEDRoom) window.LEDRoom.refresh();
      renderList();
      renderDetail();
    });
    const cardRoom = el('div', { class: 'card' }, el('h3', null, 'Im Raum'),
      row('Verknüpfte Wand', wallSel, el('span', { class: 'muted' }, 'Position stellst du im Tab „Raum“ ein')));

    box.append(cardHead, cardAddr, ...pc.cards, cardRoom, ...wiringCard(false));
    updateStatusLine();
  }

  // Panels, Darstellung, Speichern und Testen: für Empfänger und für den Pico 2W im Direktbetrieb
  function panelCards(port, info, opts) {
    const e = st.edit[port];
    let diagram = null;
    const markDirty = () => { st.dirty[port] = true; updateStatusLine(); if (diagram) drawDiagram(diagram, e); };
    statusEl = el('span', { class: 'muted' });
    const direct = !!opts.direct;
    const pi = !!opts.pi;

    const apply = async (save) => {
      let r = await command(port, setArgs(e));
      if (!r.ok) { A.toast('Fehler: ' + r.error, 5000); return; }
      if (save) {
        r = await command(port, 'SAVE');
        if (!r.ok) { A.toast('Speichern fehlgeschlagen: ' + r.error, 5000); return; }
      }
      st.dirty[port] = false;
      send(port, 'INFO');
      if (opts.onApplied) opts.onApplied(e);
      A.toast(save ? (direct ? 'Auf dem Pico 2W gespeichert' : 'Auf dem Empfänger gespeichert') : 'Übertragen (noch nicht gespeichert)');
    };

    // Panels
    const presetSel = el('select', null, el('option', { value: '' }, 'Vorlage wählen …'), PRESETS.map((p, i) => el('option', { value: i }, p.name)));
    presetSel.addEventListener('change', () => {
      const p = PRESETS[+presetSel.value];
      if (!p) return;
      e.pw = p.pw; e.ph = p.ph; e.panels = p.panels.map((x) => x.slice());
      st.dirty[port] = true;
      renderDetail();
    });
    const table = el('table', { class: 'panel-table' }, el('tr', null, ['#', 'X', 'Y', '↔ gespiegelt', '↕ gespiegelt', ''].map((h) => el('th', null, h))));
    e.panels.forEach((p, i) => {
      const cell = (k) => { const inp = el('input', { type: 'number', min: 0, max: 1024, step: 1 }); inp.value = p[k]; inp.addEventListener('input', () => { p[k] = Math.max(0, Math.round(+inp.value)); markDirty(); }); return inp; };
      const flag = (bit) => { const c = el('input', { type: 'checkbox' }); c.checked = !!(p[2] & bit); c.addEventListener('change', () => { p[2] = c.checked ? p[2] | bit : p[2] & ~bit; markDirty(); }); return c; };
      table.append(el('tr', null, el('td', null, String(i + 1)), el('td', null, cell(0)), el('td', null, cell(1)),
        el('td', null, flag(1)), el('td', null, flag(2)),
        el('td', null,
          el('button', { title: 'Früher in der Kette', disabled: i === 0, onclick: () => { [e.panels[i - 1], e.panels[i]] = [e.panels[i], e.panels[i - 1]]; st.dirty[port] = true; renderDetail(); } }, '↑'),
          el('button', { title: 'Entfernen', disabled: e.panels.length <= 1, onclick: () => { e.panels.splice(i, 1); st.dirty[port] = true; renderDetail(); } }, '×'))));
    });
    diagram = el('canvas', { class: 'panel-diagram' });
    drawDiagram(diagram, e);
    const cardPanels = el('div', { class: 'card' }, el('h3', null, 'Panels (HUB75)'),
      row('Vorlage', presetSel),
      row('Wandgröße', el('span', null, numInput(e, 'w', 8, 128, markDirty), ' × ', numInput(e, 'h', 8, 64, markDirty), ' Pixel')),
      row('Panelgröße', el('span', null, numInput(e, 'pw', 8, 128, markDirty), ' × ', numInput(e, 'ph', 8, 64, markDirty), ' Pixel')),
      el('div', { class: 'muted', style: 'font-size:12px;margin:6px 0' }, 'Reihenfolge = Kette: Panel 1 hängt direkt am ' + (direct ? 'Adapter' : 'Zero') + ', Panel 2 an dessen Ausgang usw. Position in Pixeln, oben links ist 0,0. Prüfen mit dem Testbild „Panels“: Zahl und Pfeil müssen lesbar nach rechts zeigen.'),
      table,
      el('button', { onclick: () => { const last = e.panels[e.panels.length - 1] || [0, 0, 0]; e.panels.push([last[0], last[1] + e.ph, 0]); st.dirty[port] = true; renderDetail(); } }, '+ Panel'),
      el('div', null, diagram));

    // Darstellung
    const bright = el('input', { type: 'range', min: 0, max: 255, step: 1 });
    bright.value = e.bright;
    const brightVal = el('span', { class: 'val' }, Math.round(e.bright / 2.55) + ' %');
    bright.addEventListener('input', () => { e.bright = +bright.value; brightVal.textContent = Math.round(e.bright / 2.55) + ' %'; markDirty(); });
    const cardLook = el('div', { class: 'card' }, el('h3', null, 'Darstellung & Anschluss'),
      row('Helligkeit', bright, brightVal),
      row('Gamma', selectInput(e, 'gamma', [[18, '1,8'], [20, '2,0'], [22, '2,2 (Standard)'], [25, '2,5'], [28, '2,8']], markDirty)),
      row('Farbreihenfolge', selectInput(e, 'order', ORDERS.map((o, i) => [i, o]), markDirty), el('span', { class: 'muted' }, 'falls Rot und Blau vertauscht sind')),
      pi ? row('Adapter-Pinbelegung', (() => {
        const sel = el('select', null, (info.mappings || ['regular']).map((m) => el('option', { value: m }, m + (m === 'regular' ? ' (Seengreat, Standard)' : ''))));
        sel.value = e.mapping || 'regular';
        sel.addEventListener('change', () => { e.mapping = sel.value; markDirty(); });
        return sel;
      })(), el('span', { class: 'muted' }, 'nur ändern, wenn nichts oder Unsinn erscheint')) : null,
      pi ? row('GPIO-Verlangsamung', selectInput(e, 'div', [[1, '1'], [2, '2 (Standard Pi 2)'], [3, '3'], [4, '4 (langsam)']], markDirty), el('span', { class: 'muted' }, 'höher bei Flackern oder Bildfehlern'))
        : row('Panel-Takt', selectInput(e, 'div', CLOCKS.filter(([v]) => debug || v < 16 || v === e.div), markDirty), el('span', { class: 'muted' }, 'langsamer bei Flackern / langen Kabeln')),
      pi || e.out === undefined || (!debug && !direct) ? null : row('Ausgabe', selectInput(e, 'out', [[0, 'Software (sicher)'], [1, 'PIO (schnell)']], markDirty), el('span', { class: 'muted' }, 'Software arbeitet wie der Handtest')),
      direct || pi ? null : row('UART-Baudrate', selectInput(e, 'baud', BAUDS.map((b) => [b, (b / 1e6) + ' MBaud']), markDirty), el('span', { class: 'muted' }, 'muss zum Sender passen')));

    const cardSave = el('div', { class: 'card' },
      el('div', { class: 'actions', style: 'margin-top:0;align-items:center' },
        el('button', { onclick: () => apply(false) }, 'Ausprobieren'),
        el('button', { class: 'accent', onclick: () => apply(true) }, 'Auf Gerät speichern'),
        el('button', { onclick: () => { st.edit[port] = editFromInfo(info); st.dirty[port] = false; renderDetail(); } }, 'Verwerfen'),
        statusEl));

    // Test & Vorschau
    const live = el('input', { type: 'checkbox' });
    live.checked = st.preview.has(port);
    live.addEventListener('change', () => {
      if (live.checked) { st.preview.add(port); command(port, 'TEST 0'); }
      else st.preview.delete(port);
      renderList();
    });
    const cardTest = el('div', { class: 'card' }, el('h3', null, 'Testen'),
      el('div', { class: 'actions', style: 'margin-top:0' }, TESTS.map(([m, label]) => el('button', { onclick: () => checked(port, 'TEST ' + m) }, label))),
      el('div', { class: 'muted', style: 'margin-top:8px;font-size:12px' }, TEST_HELP),
      opts.noPreview
        ? el('div', { class: 'muted', style: 'margin-top:12px;font-size:12px' }, opts.noPreview)
        : el('label', { class: 'inline', style: 'margin-top:12px;display:flex' }, live,
          ' Live-Vorschau: das aktuelle Pattern ' + (direct || pi ? 'per WLAN' : 'über USB') + ' auf dieser Wand zeigen'));

    // Pin-Test (nur Empfänger): einzelne HUB75-Leitung fest auf High/Low, zum Nachmessen am Panel
    let cardPins = null;
    if (!direct && !pi && debug) {
      const PINS = [['R1', 2, 1], ['G1', 3, 2], ['B1', 4, 3], ['R2', 5, 5], ['G2', 6, 6], ['B2', 7, 7], ['A', 8, 9], ['B', 9, 10],
        ['C', 10, 11], ['D', 11, 12], ['E', 12, 8], ['CLK', 13, 13], ['LAT', 14, 14], ['OE', 15, 15]];
      const sel = el('select', null, PINS.map(([n, gp, hp]) => el('option', { value: gp }, n + ' – GP' + gp + ' – HUB75-Pin ' + hp)));
      const shiftRow = el('select', null, [0, 1, 2, 3, 4, 5, 6, 7].map((r) => el('option', { value: r }, String(r + 1))));
      st.shiftRow = st.shiftRow || {};
      shiftRow.value = st.shiftRow[port] || 0;
      shiftRow.addEventListener('change', () => { st.shiftRow[port] = shiftRow.value; });
      const sigOut = el('pre', { class: 'sig-out' }, st.signals[port] || '');
      st.sigEl[port] = sigOut;
      const set = (v) => checked(port, 'PIN ' + sel.value + ' ' + v).then((r) => { if (r.ok) A.toast('GP' + sel.value + ' = ' + (v ? '3,3 V' : '0 V') + ' – jetzt am Panel nachmessen'); });
      cardPins = el('div', { class: 'card' }, el('h3', null, 'Pin-Test'),
        el('p', { class: 'muted', style: 'font-size:12px;margin-top:0' }, 'Hält die Bildausgabe an und legt die gewählte Leitung fest auf 3,3 V oder 0 V. Mit dem Multimeter an der IN-Buchse des ersten Panels gegen GND messen (Pin 4 oder 16). OE ist sonst immer 3,3 V (Panels aus).'),
        el('div', { class: 'actions', style: 'margin-top:0' }, sel,
          el('button', { onclick: () => set(1) }, '3,3 V (High)'),
          el('button', { onclick: () => set(0) }, '0 V (Low)'),
          el('button', { onclick: () => checked(port, 'PIN OFF') }, 'Pin-Test beenden')),
        el('p', { class: 'muted', style: 'font-size:12px' }, 'Handtest ohne schnelle Ausgabe: schiebt eine Farbe langsam in alle Panels und schaltet eine Zeile ein. Erwartet: in jedem Panel eine farbige Linie oben und eine in der Mitte. Zeile wechseln: die Linie wandert.'),
        el('div', { class: 'actions', style: 'margin-top:0' },
          [['Rot', '1 0 0'], ['Grün', '0 1 0'], ['Blau', '0 0 1'], ['Weiß', '1 1 1']].map(([n, c]) =>
            el('button', { onclick: () => checked(port, 'SHIFT ' + c + ' ' + shiftRow.value) }, n)),
          el('label', { class: 'inline' }, 'Zeile', shiftRow),
          el('button', { onclick: () => checked(port, 'PIN OFF') }, 'Beenden')),
        el('p', { class: 'muted', style: 'font-size:12px' }, 'Signale prüfen: Der Empfänger zählt 50 ms lang, wie oft jede Leitung im normalen Betrieb wechselt (vorher „Beenden“, damit die Bildausgabe läuft). 0 = Leitung steht still.'),
        el('div', { class: 'actions', style: 'margin-top:0' },
          el('button', { onclick: () => { send(port, 'PIN OFF'); send(port, 'TEST 5'); setTimeout(() => send(port, 'SIGNALS'), 300); } }, 'Signale prüfen'),
          el('button', { onclick: () => { send(port, 'PIN OFF'); send(port, 'TEST 5'); setTimeout(() => send(port, 'DUMP'), 300); } }, 'Bildspeicher prüfen'),
          el('button', { title: 'Zuletzt empfangenes Bild vom Sender: Prüfsumme und erste Bytes', onclick: () => send(port, 'LASTFRAME') }, 'Letztes Bild prüfen')),
        sigOut);
    }

    return { cards: [cardPanels, cardLook, cardSave, cardTest, cardPins].filter(Boolean) };
  }

  function wiringCard(open) {
    const pins = [
      ['R1', 'GP2'], ['G1', 'GP3'], ['B1', 'GP4'], ['R2', 'GP5'], ['G2', 'GP6'], ['B2', 'GP7'],
      ['A', 'GP8'], ['B', 'GP9'], ['C', 'GP10'], ['D', 'GP11'], ['E', 'GP12'],
      ['CLK', 'GP13'], ['LAT / STB', 'GP14'], ['OE', 'GP15'], ['GND', 'GND'],
    ];
    const t1 = el('table', { class: 'wiring' }, pins.slice(0, 8).map(([a, b]) => el('tr', null, el('td', null, a), el('td', null, '→ ' + b))));
    const t2 = el('table', { class: 'wiring' }, pins.slice(8).map(([a, b]) => el('tr', null, el('td', null, a), el('td', null, '→ ' + b))));
    const t3 = el('table', { class: 'wiring' },
      el('tr', null, el('td', null, 'Pico 2W TX'), el('td', null, '→ GP1 (RX)')),
      el('tr', null, el('td', null, 'GND'), el('td', null, '→ GND')),
      el('tr', null, el('td', null, 'Status-LED'), el('td', null, 'blau = wartet, grün = Signal, lila = Identifizieren')));
    const det = el('details', { class: 'card' }, el('summary', null, el('h3', { style: 'display:inline' }, 'Verkabelung HUB75 → RP2040 Zero')),
      el('div', { class: 'wiring-grid', style: 'margin-top:10px' },
        el('div', null, el('div', { class: 'muted' }, 'HUB75-Eingang'), el('div', { class: 'wiring-grid', style: 'gap:24px' }, t1, t2)),
        el('div', null, el('div', { class: 'muted' }, 'Vom Sender'), t3)),
      el('p', { class: 'muted', style: 'font-size:12px' }, 'Panels mit eigenem 5-V-Netzteil versorgen, GND von Netzteil, Zero und Sender verbinden. Am Flachbandkabel möglichst alle GND-Adern (Pin 4, 16 und bei 16 Pixel hohen Panels auch 8) mit GND am Zero verbinden. Panels mit nur A–D (1/8 Scan, 16 Pixel hoch) lassen E einfach frei.'));
    if (open) det.open = true;
    return [det];
  }

  // ---------------------------------------------------------------- Live-Vorschau

  let lastPreview = 0;
  const piBusy = {};
  const cache = {};
  A.onFrame((ts, lb) => {
    if (!st.preview.size || ts - lastPreview < 40) return; // ~25 fps
    lastPreview = ts;
    const pat = A.pattern();
    if (!pat) return;
    const setup = A.project().setup;
    const frames = S.renderWalls(pat, lb, setup, cache);
    for (const port of st.preview) {
      const info = st.info[port];
      if (!info) continue;
      if (isPi(port)) {
        // Raspberry Pi: ganzes Bild (RGB565) per HTTP-POST
        const wall = wallFor(info);
        let buf = wall && wall.width === info.w && wall.height === info.h ? frames[wall.id] : null;
        if (!buf) buf = cache['dev' + port] = R.renderPattern(pat, lb, info.w, info.h, cache['dev' + port]);
        // per HTTP (gleicher Weg wie die Einstellungen); ist das vorige Bild noch unterwegs, entfällt dieses
        if (piBusy[port]) continue;
        piBusy[port] = true;
        const pk = P.frame(0xff, buf, 'rgb565', P.FLAG_SHOW);
        fetch('http://' + hostOf(port) + '/api/frame', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: pk, cache: 'no-store' })
          .catch(() => {}).finally(() => { piBusy[port] = false; });
        continue;
      }
      if (isNet(port)) {
        // Pico 2W im Direktbetrieb: Zeilenblöcke per UDP
        if (!info.direct || !A.NATIVE) continue;
        const w = info.direct.w, h = info.direct.h;
        const wall0 = setup.walls[0];
        let buf = wall0 && wall0.width === w && wall0.height === h ? frames[wall0.id] : null;
        if (!buf) buf = cache['dev' + port] = R.renderPattern(pat, lb, w, h, cache['dev' + port]);
        for (const pk of P.framePartPackets(buf, w, h)) A.nativePost('udp', { host: hostOf(port), port: 4210, base64: R.bytesToBase64(pk) });
        continue;
      }
      const wall = wallFor(info);
      let buf = wall && wall.width === info.w && wall.height === info.h ? frames[wall.id] : null;
      if (!buf) buf = R.renderPattern(pat, lb, info.w, info.h, cache['dev' + port]), cache['dev' + port] = buf;
      const pk = P.frame(0, buf, 'rgb565', P.FLAG_SHOW);
      A.nativePost('device', { action: 'frame', port, base64: R.bytesToBase64(pk) });
    }
  });

  A.onView((v) => { if (v === 'devices') { renderList(); renderDetail(); } });

  // ---------------------------------------------------------------- Sender (Pico 2W)

  const senderEls = {};

  // Raspberry Pi als Empfänger (per WLAN): gleiche Einstellungen wie beim Zero, Bilder per UDP
  function renderPi(box, d) {
    const port = d.port;
    const info = st.info[port];
    const remove = el('button', { class: 'danger', onclick: () => removePiHost(d.host) }, 'Aus der Liste entfernen');
    if (!info) {
      box.append(el('div', { class: 'card' }, el('h1', null, 'Raspberry Pi · ' + d.host),
        el('p', null, st.netOffline[d.host] ? 'Keine Verbindung zu ' + d.host + '. Läuft der Pi im selben Netz und ist der Dienst „ledwall-pi“ installiert?' : 'Verbinde …'),
        el('div', { class: 'actions' }, remove)), piSetupCard(true));
      return;
    }
    const pc = panelCards(port, info, {
      pi: true,
      onApplied: (ed) => {
        const wall = wallFor(info);
        if (wall) { wall.address = ed.addr; wall.width = ed.w; wall.height = ed.h; A.changed(); }
      },
    });
    const stats = el('div', { class: 'muted', id: 'piStats' }, piStatsText(info));
    const cardHead = el('div', { class: 'card' },
      el('h1', null, info.name, el('span', { class: 'pill info' }, 'Raspberry Pi'), st.netOffline[d.host] ? el('span', { class: 'pill warn' }, 'offline') : null),
      el('div', { class: 'muted' }, d.host + ' · Dienst ' + info.ver + ' · Pinbelegung ' + info.mapping),
      stats,
      el('div', { class: 'actions' },
        el('button', { onclick: () => checked(port, 'IDENT 5') }, 'Identifizieren'),
        el('button', { onclick: () => checked(port, 'REBOOT') }, 'Dienst neu starten'),
        remove));
    const e = st.edit[port];
    const markDirty = () => { st.dirty[port] = true; updateStatusLine(); };
    const cardAddr = el('div', { class: 'card' }, el('h3', null, 'Adresse & Name'),
      row('Adresse (1–254)', numInput(e, 'addr', 1, 254, markDirty), el('span', { class: 'muted' }, 'wie die Wand im Tab Raum')),
      row('Name', (() => { const i = el('input', { type: 'text', maxlength: 23 }); i.value = e.name; i.addEventListener('input', () => { e.name = i.value; markDirty(); }); return i; })()));
    // Panel-Einstellungen nur, wenn am Pi selbst Panels hängen (Ausgabe „Panels“ oder „Beides“)
    const local = info.local !== undefined ? info.local : !info.sender;
    if (!local) box.append(cardHead, piPlayCard(port, info), piOutputCard(port, info), piSetupCard(false));
    else box.append(cardHead, piPlayCard(port, info), piOutputCard(port, info), cardAddr, ...pc.cards, piSetupCard(false));
    updateStatusLine();
    updatePiLive(port, info);
  }

  // Ausgang des Pi: als Sender per UART an die Zeros oder Panels direkt am Pi; dazu DMX-Zustand
  function piOutputCard(port, info) {
    const out = el('select', null, el('option', { value: 'uart' }, 'Sender: UART an die Empfänger (Zero)'), el('option', { value: 'hub75' }, 'Panels direkt am Pi (Adapter)'),
      el('option', { value: 'both' }, 'Beides: UART an die Zeros und Panels am Pi'));
    out.value = info.output || 'uart';
    out.addEventListener('change', () => checked(port, 'SET output=' + out.value).then((r) => { if (r.ok) A.toast('Pi startet den Dienst neu …'); }));
    const baud = el('select', null, BAUDS.map((b) => el('option', { value: b }, (b / 1e6) + ' MBaud')));
    baud.value = String(info.baud || 2000000);
    baud.addEventListener('change', () => checked(port, 'SET baud=' + baud.value));
    const bright = el('input', { type: 'range', min: 0, max: 255, value: info.bright || 255, style: 'width:200px' });
    bright.addEventListener('change', () => checked(port, 'BRIGHT ' + bright.value));
    const dm = info.dmx || {};
    const br = info.bridge || {};
    return el('div', { class: 'card' }, el('h3', null, 'Ausgang'),
      row('Ausgabe', out),
      info.output === 'both' ? el('div', { class: 'muted', style: 'font-size:12px;margin:-2px 0 8px' },
        'Die Panels am Seengreat-Adapter zeigen die Wand mit der Adresse des Pi (unten unter „Adresse & Name“, wie im Tab Raum). Steuerung, DMX und Licht-Brücke laufen wie gewohnt.') : null,
      info.sender ? row('UART-Baudrate', baud, el('span', { class: 'muted' }, 'muss zu den Empfängern passen')) : null,
      info.sender ? row('UART (GPIO14, Pin 8)', el('span', { class: 'pill ' + (info.uartOk ? 'ok' : 'warn') }, info.uartOk ? 'bereit · ' + (info.sent || 0) + ' Bilder gesendet' : 'Fehler: ' + (info.uartError || '?'))) : null,
      info.sender ? row('Helligkeit (Empfänger)', bright) : null,
      info.sender ? el('div', { class: 'actions' }, TESTS.map(([m, label]) => el('button', { onclick: () => checked(port, 'TEST ' + m) }, label)),
        el('button', { onclick: () => checked(port, 'IDENT 5') }, 'Wände identifizieren'),
        el('button', { onclick: () => checked(port, 'BLACKOUT ' + (info.blackout ? 0 : 1)) }, info.blackout ? 'Blackout aus' : 'Blackout')) : null,
      row('DMX', el('span', { class: 'pill ' + (dm.ok ? 'ok' : 'warn') }, dm.port || '–'), el('button', { onclick: () => A.setView('dmx') }, 'DMX einrichten …')),
      row('Licht-Brücke', el('span', { class: 'pill ' + (br.enabled ? 'ok' : 'info') }, br.enabled ? 'Pi sendet an ' + (br.destinations || []).length + ' Ziele' : 'aus (Mac sendet)'),
        el('button', { onclick: () => A.setView('lights') }, 'Licht …')),
      el('p', { class: 'muted', style: 'font-size:12px;margin-bottom:0' }, 'Webseite zum Steuern per Handy: ', el('code', null, 'http://' + hostOf(port))));
  }

  // Wiedergabe auf dem Pi: Bank hochladen, Pattern, Tempo, Play/Stop (wie beim Pico-2W-Sender)
  const piUp = {};
  function piPlayCard(port, info) {
    const host = hostOf(port);
    const pats = st.patterns[port] || [];
    const bank = info.bank || { ok: false };
    const opts = st.bankOpts = st.bankOpts || { fps: 25, format: 'rgb565' };
    const fps = el('select', null, [15, 20, 25, 30, 40].map((v) => el('option', { value: v }, v + ' fps (bei Ref-BPM)')));
    fps.value = String(opts.fps);
    const fmt = el('select', null, el('option', { value: 'rgb565' }, 'RGB565 (halbe Größe)'), el('option', { value: 'rgb888' }, 'RGB888'));
    fmt.value = opts.format;
    const est = el('div', { class: 'muted', style: 'font-size:12px' });
    const estimate = () => {
      const geo = S.bankGeometry(A.project());
      const L = R.bankLayout(A.project(), Object.assign({ refBpm: A.project().refBpm }, opts, geo));
      est.textContent = A.project().patterns.length + ' Patterns · Leinwand ' + L.W + '×' + L.H + ' · ' + (L.total / 1048576).toFixed(2) + ' MB';
    };
    fps.addEventListener('change', () => { opts.fps = +fps.value; estimate(); });
    fmt.addEventListener('change', () => { opts.format = fmt.value; estimate(); });
    estimate();
    const upBtn = el('button', { class: 'accent', id: 'piUpload' }, 'Aktuelles Projekt auf den Pi laden');
    const upMsg = el('span', { class: 'muted', id: 'piUploadMsg' }, piUp[port] || '');
    upBtn.onclick = () => {
      let data;
      try {
        const geo = S.bankGeometry(A.project());
        data = R.buildBank(A.project(), Object.assign({ refBpm: A.project().refBpm }, opts, geo));
      } catch (err) { A.toast('Export fehlgeschlagen: ' + err.message); return; }
      const xhr = new XMLHttpRequest();
      xhr.open('POST', 'http://' + host + '/api/upload?size=' + data.length + '&crc=' + P.crc32(data));
      xhr.setRequestHeader('Content-Type', 'text/plain'); // einfache Anfrage, kein CORS-Preflight
      xhr.timeout = 300000;
      const msg = (t) => { piUp[port] = t; const m = document.getElementById('piUploadMsg'); if (m) m.textContent = t; };
      upBtn.disabled = true;
      xhr.upload.onprogress = (ev) => msg('Lade hoch … ' + Math.round((ev.loaded / data.length) * 100) + ' %');
      xhr.onload = () => {
        let reply = 'ERR ungültige Antwort';
        try { reply = JSON.parse(xhr.responseText).reply || reply; } catch (e) { /* bleibt */ }
        msg(reply === 'OK' ? 'Bank hochgeladen' : 'Fehler: ' + reply.replace(/^ERR\s*/, ''));
        A.toast(reply === 'OK' ? 'Bank auf dem Pi' : 'Upload fehlgeschlagen: ' + reply);
        upBtn.disabled = false;
        piSend(port, 'INFO');
      };
      xhr.onerror = xhr.ontimeout = () => { msg('Fehler: keine Verbindung zu ' + host); upBtn.disabled = false; };
      msg('Lade hoch …');
      xhr.send(data);
    };

    const now = el('input', { type: 'checkbox', id: 'piNow' });
    const grid = el('div', { class: 'pat-grid', id: 'piGrid' }, pats.map((p, i) => el('button', {
      'data-i': i, title: p.name + ' · ' + p.beats + ' Beats', onclick: () => checked(port, 'PATTERN ' + i + (now.checked ? ' now' : '')),
    }, el('b', null, String(i + 1)), ' ', p.name)));
    const bpm = el('input', { type: 'number', min: 20, max: 300, step: 0.1, id: 'piBpm', style: 'width:80px' });
    bpm.value = (info.bpm || 120).toFixed(1);
    bpm.addEventListener('change', () => checked(port, 'BPM ' + bpm.value));
    const auto = el('select', null, [[0, 'aus'], [4, 'alle 4 Takte'], [8, 'alle 8 Takte'], [16, 'alle 16 Takte'], [32, 'alle 32 Takte']].map(([v, t]) => el('option', { value: v }, t)));
    auto.value = String(info.auto || 0);
    auto.addEventListener('change', () => checked(port, 'AUTO ' + auto.value));
    return el('div', { class: 'card' }, el('h3', null, 'Patterns & Wiedergabe'),
      el('div', { class: 'muted', style: 'margin-bottom:8px' }, bank.ok
        ? 'Auf dem Pi: ' + bank.patterns + ' Patterns · ' + bank.w + '×' + bank.h + ' · Ref-BPM ' + bank.refBpm + ' · ' + (bank.size / 1048576).toFixed(2) + ' MB'
        : 'Noch keine Bank auf dem Pi. Bis dahin zeigt er nur die Live-Vorschau und Testbilder.'),
      row('Bildrate', fps), row('Format', fmt), est,
      el('div', { class: 'actions' }, upBtn, upMsg),
      pats.length ? el('div', null,
        el('div', { class: 'actions' },
          el('button', { id: 'piPlay', onclick: () => checked(port, st.info[port] && st.info[port].playing ? 'STOP' : 'PLAY') }, '▶ Play'),
          el('label', { class: 'inline' }, 'BPM', bpm),
          el('button', { onclick: () => checked(port, 'TAP') }, 'Tap'),
          el('button', { onclick: () => checked(port, 'SYNC'), title: 'Jetzt ist die 1' }, 'Sync'),
          el('label', { class: 'inline' }, 'Weiterschalten', auto),
          el('label', { class: 'inline' }, now, 'sofort wechseln')),
        el('div', { class: 'muted', id: 'piNowPlaying', style: 'margin:8px 0' }),
        grid,
        el('p', { class: 'muted', style: 'font-size:12px' }, 'Mit Ableton Link (Knopf „Link“ oben) bekommt der Pi Tempo und Beat vom Mac. Die Live-Vorschau hat Vorrang, solange sie läuft.'))
        : null);
  }

  function updatePiLive(port, j) {
    const stat = document.getElementById('piStats');
    if (stat) stat.textContent = piStatsText(j);
    const play = document.getElementById('piPlay');
    if (play) play.textContent = j.playing ? '❚❚ Stop' : '▶ Play';
    const bpm = document.getElementById('piBpm');
    if (bpm && document.activeElement !== bpm && j.bpm) bpm.value = j.bpm.toFixed(1);
    const np = document.getElementById('piNowPlaying');
    if (np) np.textContent = (j.live ? 'Live-Vorschau läuft · ' : '') + (j.patternName ? 'Spielt: ' + j.patternName : '') +
      (j.next >= 0 && st.patterns[port] && st.patterns[port][j.next] ? ' → ' + st.patterns[port][j.next].name : '') + (j.link ? ' · Ableton Link' : '');
    const grid = document.getElementById('piGrid');
    if (grid) for (const b of grid.children) { b.classList.toggle('on', +b.dataset.i === j.pattern); b.classList.toggle('next', +b.dataset.i === j.next); }
  }

  function piSetupCard(open) {
    const det = el('details', { class: 'card' }, el('summary', null, el('h3', { style: 'display:inline' }, 'Raspberry Pi einrichten')),
      el('ol', { style: 'font-size:13px;line-height:1.6' },
        el('li', null, 'Raspberry Pi OS (Lite reicht) auf die SD-Karte, SSH und Netzwerk einrichten. Der Pi 2 B hat kein WLAN: LAN-Kabel zum Router oder ein USB-WLAN-Stick, im selben Netz wie der Mac.'),
        el('li', null, 'Als Sender: Pin 8 (GPIO14) des Pi an GP1 der Zeros, GND an GND. DMX: USB-DMX-Adapter (Enttec Pro oder FTDI) an einen USB-Port.'),
        el('li', null, 'Auf dem Pi: ', el('code', null, 'git clone https://github.com/JohannesJulius/LEDWall.git && sudo LEDWall/pi/install.sh --hostname ledwall-pi')),
        el('li', null, 'Danach neu starten (sudo reboot). Hier links „+ Raspberry Pi per WLAN verbinden“ und ledwall-pi.local (oder die IP) eingeben. Webseite fürs Handy: http://ledwall-pi.local')),
      el('p', { class: 'muted', style: 'font-size:12px' }, 'Details, Anschluss und DMX: docs/raspberry-pi.md im Repository.'));
    if (open) det.open = true;
    return det;
  }

  function renderSender(box, d) {
    const port = d.port;
    const info = st.info[port];
    if (!info) { box.append(el('div', { class: 'card' }, 'Verbinde mit dem Sender …')); return; }
    const outdated = fwS().available && verCmp(fwS().version, info.ver) > 0;
    const E = senderEls;
    E.port = port;
    const btn = (label, cmd, cls) => el('button', { class: cls || '', onclick: () => { send(port, cmd); setTimeout(() => send(port, 'INFO'), 60); } }, label);

    // Kopf
    const direct = info.direct;
    const head = el('div', { class: 'card' },
      el('h1', null, direct ? 'Pico 2W' : 'Sender', el('span', { class: 'pill info' }, direct ? 'Direktbetrieb' : 'Pico 2W'),
        d.net ? el('span', { class: 'pill ' + (st.netOffline[d.host] ? 'warn' : 'info') }, st.netOffline[d.host] ? 'offline' : 'WLAN ' + d.host) : null),
      el('div', { class: 'muted' }, 'Seriennummer ' + info.uid + ' · Firmware ' + info.ver +
        (direct ? ' · Panels hängen direkt am Pico (' + direct.pinmapName + ')' : '')),
      el('div', { class: 'actions' },
        btn(direct ? 'Adresse anzeigen' : 'Wände zeigen (Adressen)', 'IDENT 5'),
        el('button', { onclick: () => send(port, 'REBOOT') }, 'Neu starten'),
        d.net ? el('button', { class: 'danger', onclick: () => removeNetHost(d.host) }, 'Aus der Liste entfernen') : null,
        outdated && !d.net ? el('button', { class: 'accent', onclick: () => {
          st.pendingFlash = Date.now() + 20000;
          st.pendingVariant = direct ? 'direct' : 'sender';
          send(port, 'BOOTSEL');
          A.toast('Update auf Firmware ' + fwS().version + ' …');
        } }, 'Firmware auf ' + fwS().version + ' aktualisieren') : null));

    // Live-Steuerung
    E.bpm = el('input', { type: 'number', min: 20, max: 300, step: 0.1, style: 'width:90px;font-size:18px;font-weight:700' });
    E.bpm.addEventListener('change', () => send(port, 'BPM ' + E.bpm.value));
    E.pattern = el('select');
    E.pattern.addEventListener('change', () => send(port, 'PATTERN ' + E.pattern.value + (E.now.checked ? ' now' : '')));
    E.now = el('input', { type: 'checkbox' });
    E.auto = el('select', null, [[0, 'aus'], [4, 'alle 4 Takte'], [8, 'alle 8 Takte'], [16, 'alle 16 Takte'], [32, 'alle 32 Takte'], [64, 'alle 64 Takte']]
      .map(([v, l]) => el('option', { value: v }, l)));
    E.auto.addEventListener('change', () => send(port, 'AUTO ' + E.auto.value));
    E.bright = el('input', { type: 'range', min: 0, max: 255, step: 1 });
    E.bright.addEventListener('change', () => send(port, 'BRIGHT ' + E.bright.value));
    E.play = el('button', { onclick: () => send(port, st.info[port].playing ? 'STOP' : 'PLAY') });
    E.black = el('button', { onclick: () => send(port, 'BLACKOUT ' + (st.info[port].blackout ? 0 : 1)) }, 'Blackout');
    E.status = el('span', { class: 'muted' });
    const live = el('div', { class: 'card' }, el('h3', null, 'Live-Steuerung'),
      row('Tempo', el('span', null, E.bpm, ' BPM'), E.status),
      el('div', { class: 'actions', style: 'margin-top:0' },
        btn('Tap', 'TAP', 'accent'), btn('Sync (1)', 'SYNC'), el('button', { onclick: () => send(port, 'BPM ' + (st.info[port].bpm - 1)) }, '−1'),
        el('button', { onclick: () => send(port, 'BPM ' + (st.info[port].bpm + 1)) }, '+1'),
        el('button', { onclick: () => send(port, 'BPM ' + st.info[port].bpm / 2) }, '½'),
        el('button', { onclick: () => send(port, 'BPM ' + st.info[port].bpm * 2) }, '×2'),
        E.play, E.black),
      row('Pattern', E.pattern, el('label', { class: 'inline' }, E.now, ' sofort')),
      el('div', { class: 'actions', style: 'margin-top:0' }, btn('◀ Vorheriges', 'PREV'), btn('Nächstes ▶', 'NEXT')),
      row('Automatisch', E.auto),
      row('Helligkeit (alle Wände)', E.bright),
      el('div', { class: 'actions' }, btn('Als Startwerte speichern', 'SAVE')));

    // Bank
    const geo = S.bankGeometry(A.project());
    const opts = st.bankOpts = st.bankOpts || { fps: 25, format: 'rgb565' };
    E.bankInfo = el('div', { class: 'muted', style: 'font-size:12px' });
    E.progress = el('progress', { max: 1, value: 0, hidden: true, style: 'width:100%' });
    E.estimate = el('div', { class: 'muted', style: 'font-size:12px' });
    const fps = el('select', null, [15, 20, 25, 30, 40].map((v) => el('option', { value: v }, v + ' fps (bei Ref-BPM)')));
    fps.value = String(opts.fps);
    const fmt = el('select', null, el('option', { value: 'rgb888' }, 'RGB888 (beste Farben)'), el('option', { value: 'rgb565' }, 'RGB565 (halbe Größe)'));
    fmt.value = opts.format;
    const estimate = () => {
      const L = R.bankLayout(A.project(), Object.assign({ refBpm: A.project().refBpm }, opts, geo));
      const mb = L.total / 1048576, max = (st.info[port].bank.max || 3 * 1048576) / 1048576;
      E.estimate.textContent = A.project().patterns.length + ' Patterns · Leinwand ' + geo.width + '×' + geo.height + ' · ' +
        (geo.walls.length ? geo.walls.length + (geo.walls.length === 1 ? ' Wand' : ' Wände') + ' (' + (geo.mode === 'span' ? 'verteilt' : geo.mode === 'group' ? 'zusammengefasst ' + geo.width + '×' + geo.height : 'gleiches Bild') + ')' : 'ohne Raum-Setup (an alle)') +
        ' · ' + mb.toFixed(2) + ' MB von ' + max.toFixed(2) + ' MB' + (mb > max ? ' – zu groß! FPS oder Format verringern.' : '');
      return mb <= max;
    };
    fps.addEventListener('change', () => { opts.fps = +fps.value; estimate(); });
    fmt.addEventListener('change', () => { opts.format = fmt.value; estimate(); });
    E.uploadBtn = el('button', { class: 'accent', onclick: () => {
      if (!estimate()) { A.toast('Die Bank ist zu groß für den Sender', 5000); return; }
      E.uploadBtn.disabled = true;
      A.toast('Rendere Frames …');
      setTimeout(() => {
        try {
          const data = R.buildBank(A.project(), Object.assign({ refBpm: A.project().refBpm }, opts, geo));
          st.upload[port] = { sent: 0, total: data.length, state: 'starting' };
          if (d.net) netUpload(port, data, P.crc32(data));
          else A.nativePost('device', { action: 'upload', port, base64: R.bytesToBase64(data), crc: P.crc32(data) });
          updateSender(port);
        } catch (err) {
          A.toast('Fehler: ' + err.message, 5000);
          E.uploadBtn.disabled = false;
        }
      }, 30);
    } }, 'Aktuelles Projekt auf den Sender laden');
    const bank = el('div', { class: 'card' }, el('h3', null, 'Pattern-Bank'),
      E.bankInfo,
      row('Bildrate', fps), row('Format', fmt), E.estimate,
      el('div', { class: 'actions' }, E.uploadBtn), E.progress,
      el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' },
        'Alle Patterns des Projekts werden auf die Referenz-BPM (' + A.project().refBpm + ') gerendert, zusammen mit dem Raum-Setup (Adressen, Ausgänge, Verteilung). Der Sender spielt sie danach ohne Mac ab.'));

    // WLAN
    const w = { mode: info.wifi.mode === 1 ? 'sta' : 'ap', apssid: info.wifi.apSsid, appass: '', ssid: info.wifi.staSsid, pass: '' };
    const txt = (key, type, ph) => { const i = el('input', { type: type || 'text', placeholder: ph || '' }); i.value = w[key] || ''; i.addEventListener('input', () => { w[key] = i.value; }); return i; };
    const mode = el('select', null, el('option', { value: 'ap' }, 'Eigenes Netz (Access Point)'), el('option', { value: 'sta' }, 'Vorhandenes WLAN'));
    mode.value = w.mode;
    mode.addEventListener('change', () => { w.mode = mode.value; });
    E.wifiInfo = el('div', { class: 'muted', style: 'font-size:12px' });
    const wifi = el('div', { class: 'card' }, el('h3', null, 'WLAN (Steuerung per Handy)'),
      E.wifiInfo,
      row('Modus', mode),
      row('Eigenes Netz: Name', txt('apssid')), row('Eigenes Netz: Passwort', txt('appass', 'password', 'unverändert lassen')),
      row('WLAN: Name', txt('ssid')), row('WLAN: Passwort', txt('pass', 'password', 'unverändert lassen')),
      el('div', { class: 'actions' }, el('button', { class: 'accent', onclick: async () => {
        let c = 'WIFI mode=' + w.mode + ' apssid=' + encodeURIComponent(w.apssid) + ' ssid=' + encodeURIComponent(w.ssid || '');
        if (w.appass) c += ' appass=' + encodeURIComponent(w.appass);
        if (w.pass) c += ' pass=' + encodeURIComponent(w.pass);
        const r = await command(port, c);
        if (!r.ok) { A.toast('Fehler: ' + r.error, 5000); return; }
        send(port, 'REBOOT');
        A.toast('Gespeichert – der Sender startet neu');
      } }, 'Speichern & neu starten')),
      el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' },
        'Klappt die Verbindung zum vorhandenen WLAN nicht, öffnet der Sender nach 20 s automatisch sein eigenes Netz.'));

    // Ausgänge
    const baud = el('select', null, [1000000, 2000000, 3000000, 4000000].map((b) => el('option', { value: b }, b / 1e6 + ' MBaud')));
    baud.value = String(info.baud);
    baud.addEventListener('change', () => { send(port, 'BAUD ' + baud.value); send(port, 'SAVE'); });
    const outs = el('div', { class: 'card' }, el('h3', null, 'Anschlüsse'),
      row('UART-Baudrate', baud, el('span', { class: 'muted' }, 'muss bei allen Empfängern gleich sein')),
      el('table', { class: 'wiring', style: 'margin-top:8px' },
        [['GP0', 'Ausgang 1 → GP1 der Empfänger'], ['GP4', 'Ausgang 2 → GP1 der Empfänger'], ['GND', 'gemeinsame Masse mit allen Empfängern'],
          ['GP15', 'Taster gegen GND: tippen = Tempo, halten = Sync'], ['GP14', 'Taster gegen GND: nächstes Pattern']]
          .map(([a, b]) => el('tr', null, el('td', null, a), el('td', null, b)))),
      el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' }, 'Welche Wand an welchem Ausgang hängt, stellst du im Tab „Raum“ ein.'));

    if (!direct) {
      box.append(head, live, bank, wifi, outs);
    } else {
      // Direktbetrieb: Adapter-Version und die Panel-Einstellungen wie beim Empfänger
      if (!st.edit[port]) { st.edit[port] = editFromInfo(direct); st.dirty[port] = false; }
      const pin = el('select', null, el('option', { value: 1 }, 'Seengreat-Adapter bis V3.8'), el('option', { value: 0 }, 'Seengreat ab V3.9 / Standard (wie RP2040 Zero)'));
      pin.value = String(direct.pinmap);
      pin.addEventListener('change', async () => {
        const r = await command(port, 'PINMAP ' + pin.value);
        if (!r.ok) { A.toast('Fehler: ' + r.error, 5000); return; }
        send(port, 'REBOOT');
        A.toast('Gespeichert – der Pico startet neu');
      });
      const pins = direct.pinmap === 1
        ? [['R1 G1 B1', 'GP2 GP3 GP4'], ['R2 G2 B2', 'GP5 GP8 GP9'], ['A B C D E', 'GP10 GP16 GP18 GP20 GP22'], ['CLK / LAT / OE', 'GP11 / GP12 / GP13'], ['Taster Tap / Nächstes', 'GP15 / GP14']]
        : [['R1 G1 B1 R2 G2 B2', 'GP2 … GP7'], ['A B C D E', 'GP8 … GP12'], ['CLK / LAT / OE', 'GP13 / GP14 / GP15'], ['Taster Tap / Nächstes', 'GP26 / GP27']];
      const adapter = el('div', { class: 'card' }, el('h3', null, 'Direktbetrieb (Panels am Pico 2W)'),
        row('Adapter-Board', pin, el('span', { class: 'muted' }, 'Neustart nötig')),
        el('table', { class: 'wiring', style: 'margin-top:6px' }, pins.map(([a, b]) => el('tr', null, el('td', null, a), el('td', null, b)))),
        el('div', { class: 'muted', style: 'font-size:12px;margin-top:6px' },
          'Vorübergehender Testmodus: der Pico 2W spielt die Patterns selbst auf den Panels ab. Die erste Wand im Raum-Setup legt den Bildausschnitt fest.'));
      const pc = panelCards(port, direct, {
        direct: true,
        noPreview: !d.net ? 'Die Live-Vorschau geht im Direktbetrieb nur per WLAN: links „+ Pico 2W per WLAN verbinden“.'
          : !A.NATIVE ? 'Die Live-Vorschau per WLAN braucht die Mac-App.' : null,
      });
      box.append(head, live, adapter, ...pc.cards, bank, wifi);
    }
    estimate();
    updateSender(port);
    updateStatusLine();
  }

  function updateSender(port) {
    const E = senderEls, info = st.info[port];
    if (E.port !== port || !info || !E.bpm || !document.body.contains(E.bpm)) return;
    if (document.activeElement !== E.bpm) E.bpm.value = info.bpm.toFixed(1);
    const pats = st.patterns[port] || [];
    if (E.pattern.options.length !== pats.length) {
      E.pattern.innerHTML = '';
      pats.forEach((p, i) => E.pattern.append(el('option', { value: i }, (i + 1) + '. ' + p.name)));
    }
    if (document.activeElement !== E.pattern) E.pattern.value = String(info.pattern);
    E.auto.value = String(info.auto);
    if (document.activeElement !== E.bright) E.bright.value = info.bright;
    E.play.textContent = info.playing ? '⏸ Pause' : '▶ Start';
    E.black.classList.toggle('active', info.blackout);
    E.status.textContent = 'Takt ' + (Math.floor(info.beat / 4) % 1000 + 1) + ' · ' + (info.fps || 0).toFixed(0) + ' fps' +
      (info.next >= 0 && pats[info.next] ? ' · gleich: ' + pats[info.next].name : '');
    E.bankInfo.textContent = info.bank.ok
      ? 'Auf dem Sender: ' + info.bank.patterns + ' Patterns · ' + info.bank.w + '×' + info.bank.h + ' · Ref-BPM ' + info.bank.refBpm +
        ' · ' + (info.bank.size / 1048576).toFixed(2) + ' MB' + (info.bank.walls ? ' · ' + info.bank.walls + (info.bank.walls === 1 ? ' Wand' : ' Wände') : '')
      : 'Auf dem Sender ist noch keine Bank (' + info.bank.error + ').';
    E.wifiInfo.innerHTML = '';
    E.wifiInfo.append(info.wifi.state === 'verbinde' ? 'Verbinde mit „' + info.wifi.ssid.replace(/"/g, '') + '“ …' :
      el('span', null, (info.wifi.state === 'ap' ? 'Eigenes Netz „' + info.wifi.apSsid + '“' : 'Verbunden mit „' + info.wifi.staSsid + '“') +
        ' · Handy-Steuerung: ', el('a', { href: 'http://' + info.wifi.ip, style: 'color:var(--accent2)' }, 'http://' + info.wifi.ip),
        ' oder http://ledwall.local'));
    const up = st.upload[port];
    const busy = up && (up.state === 'starting' || up.state === 'sending');
    E.progress.hidden = !busy;
    if (up && up.total) E.progress.value = up.sent / up.total;
    E.uploadBtn.disabled = !!busy;
    E.uploadBtn.textContent = busy ? 'Lade hoch … ' + Math.round((up.sent / up.total) * 100) + ' %' : 'Aktuelles Projekt auf den Sender laden';
  }

  // Zustand des Senders regelmäßig abfragen, solange er angezeigt wird
  setInterval(() => {
    const d = selected();
    if (!d || d.kind !== 'sender' || A.view() !== 'devices') return;
    const up = st.upload[d.port];
    if (up && (up.state === 'starting' || up.state === 'sending')) return;
    send(d.port, 'INFO');
  }, 1000);
  // Raspberry Pi: Zustand regelmäßig abfragen
  setInterval(() => {
    if (A.view() !== 'devices') return;
    for (const h of st.piHosts) piSend('pi:' + h, 'INFO');
  }, 2000);
  // WLAN-Geräte in der Liste aktuell halten
  setInterval(() => {
    if (A.view() !== 'devices' && A.view() !== 'lights') return;
    for (const h of st.netHosts) {
      const port = 'net:' + h, d = selected();
      if (d && d.port === port) continue;
      send(port, st.info[port] ? 'INFO' : 'PATTERNS');
    }
  }, 3000);

  // Für link.js: alle Pico 2W, die gerade erreichbar sind
  function senders() {
    return st.devices.filter((d) => (d.kind === 'sender' || d.pi) && st.info[d.port] && !((d.net || d.pi) && st.netOffline[d.host]));
  }

  // Taktmeldung ohne Antwort-Auswertung (zählt nicht als Befehl). Bei WLAN wird die Laufzeit gemessen.
  const netRtt = {};
  function sendQuiet(port, makeText) {
    if (!isNet(port) && !isPi(port)) { A.nativePost('device', { action: 'send', port, text: makeText(0.004) }); return; }
    const host = hostOf(port);
    const lat = (netRtt[host] || 40) / 2000;
    const t0 = performance.now();
    fetch('http://' + host + '/api/cmd?c=' + encodeURIComponent(makeText(lat)), { cache: 'no-store' })
      .then(() => { const rtt = performance.now() - t0; netRtt[host] = netRtt[host] ? netRtt[host] * 0.8 + rtt * 0.2 : rtt; })
      .catch(() => {});
  }

  // Für lights.js: alle Pico 2W (auch gerade nicht erreichbare WLAN-Sender)
  function allSenders() { return st.devices.filter((d) => d.kind === 'sender' || d.pi); }

  window.LEDDevices = {
    onDevices, onLine, onFlash, onUpload, senders, sendQuiet, state: st,
    allSenders, send, addNetHost, removeNetHost, isOffline: (d) => !!((d.net || d.pi) && st.netOffline[d.host]),
    info: (port) => st.info[port],
    patterns: (port) => st.patterns[port] || [],
    select: (id) => { st.sel = id; renderList(); renderDetail(); },
  };

  const dbgBtn = document.getElementById('btnDebug');
  const showDebug = () => { dbgBtn.classList.toggle('active', debug); dbgBtn.title = debug ? 'Debug-Funktionen ausblenden' : 'Debug-Funktionen einblenden (Pin-Test, Signale, Bildspeicher, Diagnose)'; };
  dbgBtn.onclick = () => {
    debug = !debug;
    try { localStorage.setItem('ledwall-debug', debug ? '1' : '0'); } catch (e) { /* egal */ }
    showDebug();
    renderDetail();
    A.toast(debug ? 'Debug-Funktionen eingeblendet' : 'Debug-Funktionen ausgeblendet');
  };
  showDebug();
  document.getElementById('btnDevRescan').onclick = () => A.nativePost && A.NATIVE && A.nativePost('device', { action: 'state' });
  st.devices = netDevices();
  for (const h of st.netHosts) send('net:' + h, 'PATTERNS');
  for (const h of st.piHosts) piSend('pi:' + h, 'INFO');
  renderList();
  renderDetail();
})();
