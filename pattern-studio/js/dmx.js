/*
 * Tab „DMX“: ein DMX-Universum am Raspberry Pi (USB-DMX-Adapter).
 *  - Kanäle benennen (einzeln oder als Gerät: Dimmer, RGB, RGBW …)
 *  - Szenen bauen (Werte je Kanal, Überblendzeit)
 *  - bis zu 20 Regler festlegen (Kanäle, Modus: Max/HTP, Setzen, Master)
 *  - auf den Pi laden und live steuern (Szenen, Regler, Blackout)
 * Gespeichert im Projekt (project.dmx), auf dem Pi unter /var/lib/ledwall-pi/dmx.json.
 */
(function () {
  'use strict';

  const A = window.LEDApp;
  const el = A.el;
  const box = document.getElementById('dmxDetail');
  const MAX_FADERS = 20;
  const DEVICES = [
    ['Dimmer', ['Dimmer']], ['RGB', ['Rot', 'Grün', 'Blau']], ['RGBW', ['Rot', 'Grün', 'Blau', 'Weiß']],
    ['Dimmer + RGB', ['Dimmer', 'Rot', 'Grün', 'Blau']], ['Dimmer + RGBW + Strobe', ['Dimmer', 'Rot', 'Grün', 'Blau', 'Weiß', 'Strobe']],
  ];
  let sel = 0;              // gewählte Szene
  let target = '';          // Pi-Port (pi:<host>)
  let dirty = false;        // Setup seit dem letzten Laden auf den Pi geändert
  let liveEdit = false;
  let uploadTimer = null;

  function dmx() {
    const p = A.project();
    if (!p.dmx) p.dmx = { channels: [], scenes: [], faders: [] };
    const d = p.dmx;
    d.channels = d.channels || []; d.scenes = d.scenes || []; d.faders = d.faders || [];
    return d;
  }
  const changed = () => { dirty = true; A.changed(); if (liveEdit) scheduleUpload(true); updateBar(); };
  const chName = (ch) => { const c = dmx().channels.find((x) => x.ch === ch); return c && c.name ? c.name : 'Kanal ' + ch; };

  function parseChannels(text) {
    const out = [];
    for (const part of String(text).split(/[,\s]+/)) {
      const m = part.match(/^(\d+)(?:-(\d+))?$/);
      if (!m) continue;
      const a = +m[1], b = m[2] ? +m[2] : a;
      for (let c = Math.min(a, b); c <= Math.max(a, b) && out.length < 64; c++) if (c >= 1 && c <= 512 && !out.includes(c)) out.push(c);
    }
    return out;
  }
  const formatChannels = (list) => list.join(', ');

  // ---------------------------------------------------------------- Pi

  const pis = () => (window.LEDDevices ? window.LEDDevices.allSenders().filter((d) => d.pi) : []);
  const piInfo = () => (window.LEDDevices && target ? window.LEDDevices.info(target) : null);
  const send = (text) => { if (target && window.LEDDevices) window.LEDDevices.send(target, text); };

  function upload(quiet) {
    if (!target) { if (!quiet) A.toast('Erst einen Raspberry Pi wählen (Tab Geräte → „+ Raspberry Pi per WLAN“)'); return; }
    const host = target.replace(/^pi:/, '');
    return fetch('http://' + host + '/api/dmx', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify(dmx()), cache: 'no-store' })
      .then((r) => r.json()).then((j) => {
        if (j.reply === 'OK') { dirty = false; if (!quiet) A.toast('DMX-Setup auf dem Pi'); }
        else A.toast('Fehler: ' + j.reply);
        updateBar();
      }).catch(() => A.toast('Keine Verbindung zu ' + host));
  }
  function scheduleUpload(withScene) {
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => { const p = upload(true); if (withScene && p) p.then(() => send('SCENE ' + sel)); }, 300);
  }

  // ---------------------------------------------------------------- Aufbau

  let E = {};
  function render() {
    const d = dmx();
    if (sel >= d.scenes.length) sel = Math.max(0, d.scenes.length - 1);
    const list = pis();
    if (!list.some((p) => p.port === target)) target = list[0] ? list[0].port : '';
    box.innerHTML = '';
    E = {};
    box.append(el('h1', null, 'DMX'),
      el('p', { class: 'muted' }, 'Ein DMX-Universum am Raspberry Pi (USB-DMX-Adapter). Szenen und Regler werden im Projekt gespeichert und auf den Pi geladen. Live steuerst du sie hier oder auf der Webseite des Pi.'),
      cardTarget(list), cardLive(), cardChannels(), cardScenes(), cardFaders());
    updateBar();
  }

  function cardTarget(list) {
    const pick = el('select', null, list.length ? list.map((p) => el('option', { value: p.port }, 'Raspberry Pi · ' + p.host)) : el('option', { value: '' }, '– kein Raspberry Pi –'));
    pick.value = target;
    pick.addEventListener('change', () => { target = pick.value; render(); });
    E.port = el('span', { class: 'pill' });
    E.state = el('span', { class: 'muted' });
    const live = el('input', { type: 'checkbox' });
    live.checked = liveEdit;
    live.addEventListener('change', () => { liveEdit = live.checked; if (liveEdit) scheduleUpload(true); });
    return el('div', { class: 'card' }, el('h3', null, 'Raspberry Pi'),
      el('div', { class: 'row' }, el('span', { class: 'lbl' }, 'Pi'), pick, E.port),
      el('div', { class: 'actions' },
        el('button', { class: 'accent', onclick: () => upload(false) }, 'Auf den Pi laden'), E.state,
        el('label', { class: 'inline' }, live, 'beim Bearbeiten sofort live auf dem Pi')),
      el('p', { class: 'muted', style: 'font-size:12px;margin-bottom:0' }, 'Webseite zum Steuern per Handy: ', el('code', null, target ? 'http://' + target.replace(/^pi:/, '') : 'http://ledwall-pi.local')));
  }

  function updateBar() {
    if (!E.port) return;
    const info = piInfo();
    const dm = info && info.dmx;
    E.port.className = 'pill ' + (dm && dm.ok ? 'ok' : 'warn');
    E.port.textContent = !target ? 'kein Pi' : !dm ? 'verbinde …' : dm.ok ? dm.port : (dm.port || 'kein Adapter');
    E.state.textContent = dirty ? 'geändert, noch nicht auf dem Pi' : (target ? 'aktuell' : '');
    if (E.liveScenes && dm) {
      for (const b of E.liveScenes.children) b.classList.toggle('on', +b.dataset.i === dm.scene);
      E.blackout.classList.toggle('active', !!dm.blackout);
      E.liveFaders.querySelectorAll('input').forEach((r) => {
        if (document.activeElement !== r && dm.faders && dm.faders[+r.dataset.i] != null) { r.value = dm.faders[+r.dataset.i]; r.nextSibling.textContent = r.value; }
      });
    }
  }

  function cardLive() {
    const d = dmx();
    E.liveScenes = el('div', { class: 'pat-grid' }, d.scenes.map((s, i) => el('button', { 'data-i': i, onclick: () => send('SCENE ' + i) },
      el('b', null, String(i + 1)), ' ', s.name || 'Szene ' + (i + 1))));
    E.blackout = el('button', { onclick: () => { const dm = piInfo() && piInfo().dmx; send('DMXBLACKOUT ' + (dm && dm.blackout ? 0 : 1)); } }, 'DMX-Blackout');
    const timers = {};
    E.liveFaders = el('div', { class: 'dmx-faders' }, d.faders.map((f, i) => {
      const r = el('input', { type: 'range', min: 0, max: 255, value: 0, 'data-i': i });
      const v = el('span', { class: 'v' }, '0');
      r.addEventListener('input', () => { v.textContent = r.value; clearTimeout(timers[i]); timers[i] = setTimeout(() => send('FADER ' + i + ' ' + r.value), 25); });
      return el('div', { class: 'dmx-fader' }, r, v, el('span', null, f.name || 'Regler ' + (i + 1)));
    }));
    return el('div', { class: 'card' }, el('h3', null, 'Live'),
      d.scenes.length ? E.liveScenes : el('p', { class: 'muted' }, 'Noch keine Szenen.'),
      el('div', { class: 'actions' }, el('button', { onclick: () => send('SCENE OFF') }, 'Szene aus'), E.blackout),
      d.faders.length ? E.liveFaders : null);
  }

  function cardChannels() {
    const d = dmx();
    d.channels.sort((a, b) => a.ch - b.ch);
    const table = el('table', { class: 'panel-table' }, el('tr', null, el('th', null, 'Kanal'), el('th', null, 'Name'), el('th', null, '')),
      d.channels.map((c, i) => {
        const ch = el('input', { type: 'number', min: 1, max: 512, value: c.ch });
        ch.addEventListener('change', () => { c.ch = Math.max(1, Math.min(512, +ch.value || 1)); changed(); });
        const name = el('input', { type: 'text', value: c.name || '', style: 'width:200px' });
        name.addEventListener('change', () => { c.name = name.value; changed(); render(); });
        return el('tr', null, el('td', null, ch), el('td', null, name),
          el('td', null, el('button', { class: 'danger', onclick: () => { d.channels.splice(i, 1); changed(); render(); } }, '✕')));
      }));
    const next = () => d.channels.reduce((m, c) => Math.max(m, c.ch), 0) + 1;
    const dev = el('select', null, el('option', { value: '' }, '+ Gerät …'), DEVICES.map(([n], i) => el('option', { value: i }, n)));
    dev.addEventListener('change', () => {
      if (dev.value === '') return;
      const [kind, parts] = DEVICES[+dev.value];
      const label = prompt('Name des Geräts (z. B. Par 1):', kind + ' ' + (d.channels.length + 1));
      dev.value = '';
      if (label == null) return;
      let ch = next();
      for (const p of parts) if (ch <= 512) d.channels.push({ ch: ch++, name: (label ? label + ' ' : '') + p });
      changed(); render();
    });
    return el('div', { class: 'card' }, el('h3', null, 'Kanäle'),
      d.channels.length ? table : el('p', { class: 'muted' }, 'Lege die Kanäle deiner Geräte an. Nur benannte Kanäle erscheinen in den Szenen.'),
      el('div', { class: 'actions' }, el('button', { onclick: () => { d.channels.push({ ch: Math.min(512, next()), name: '' }); changed(); render(); } }, '+ Kanal'), dev));
  }

  function cardScenes() {
    const d = dmx();
    const list = el('div', { class: 'pat-grid' }, d.scenes.map((s, i) => el('button', { class: i === sel ? 'on' : '', onclick: () => { sel = i; render(); if (liveEdit) send('SCENE ' + i); } },
      el('b', null, String(i + 1)), ' ', s.name || 'Szene ' + (i + 1))));
    const add = () => { d.scenes.push({ name: 'Szene ' + (d.scenes.length + 1), fade: 1, values: {} }); sel = d.scenes.length - 1; changed(); render(); };
    const s = d.scenes[sel];
    let editor = null;
    if (s) {
      const name = el('input', { type: 'text', value: s.name || '' });
      name.addEventListener('change', () => { s.name = name.value; changed(); render(); });
      const fade = el('input', { type: 'number', min: 0, max: 60, step: 0.1, value: s.fade || 0 });
      fade.addEventListener('change', () => { s.fade = Math.max(0, Math.min(60, +fade.value || 0)); changed(); });
      const rows = d.channels.map((c) => {
        const v = s.values[c.ch] || 0;
        const r = el('input', { type: 'range', min: 0, max: 255, value: v });
        const n = el('input', { type: 'number', min: 0, max: 255, value: v, style: 'width:64px' });
        const setv = (x) => { x = Math.max(0, Math.min(255, +x || 0)); if (x) s.values[c.ch] = x; else delete s.values[c.ch]; r.value = n.value = x; changed(); };
        r.addEventListener('input', () => setv(r.value));
        n.addEventListener('change', () => setv(n.value));
        return el('div', { class: 'row' }, el('span', { class: 'lbl' }, c.ch + ' · ' + (c.name || 'Kanal ' + c.ch)), r, n);
      });
      editor = el('div', { class: 'dmx-scene' },
        el('div', { class: 'row' }, el('span', { class: 'lbl' }, 'Name'), name),
        el('div', { class: 'row' }, el('span', { class: 'lbl' }, 'Überblendzeit (s)'), fade),
        rows.length ? rows : el('p', { class: 'muted' }, 'Erst Kanäle anlegen.'),
        el('div', { class: 'actions' },
          el('button', { onclick: () => send('SCENE ' + sel) }, 'Auf dem Pi zeigen'),
          el('button', { onclick: () => { d.scenes.splice(sel + 1, 0, JSON.parse(JSON.stringify(Object.assign({}, s, { name: s.name + ' Kopie' })))); sel++; changed(); render(); } }, 'Duplizieren'),
          el('button', { onclick: () => { for (const k of Object.keys(s.values)) delete s.values[k]; changed(); render(); } }, 'Alles auf 0'),
          el('button', { class: 'danger', onclick: () => { d.scenes.splice(sel, 1); changed(); render(); } }, 'Löschen')));
    }
    return el('div', { class: 'card' }, el('h3', null, 'Szenen'), list,
      el('div', { class: 'actions' }, el('button', { onclick: add }, '+ Szene')), editor);
  }

  function cardFaders() {
    const d = dmx();
    const table = el('table', { class: 'panel-table' }, el('tr', null, el('th', null, '#'), el('th', null, 'Name'), el('th', null, 'Kanäle'), el('th', null, 'Modus'), el('th', null, '')),
      d.faders.map((f, i) => {
        const name = el('input', { type: 'text', value: f.name || '', style: 'width:160px' });
        name.addEventListener('change', () => { f.name = name.value; changed(); render(); });
        const chs = el('input', { type: 'text', value: formatChannels(f.channels || []), placeholder: 'z. B. 1, 5, 9-12', style: 'width:160px' });
        chs.addEventListener('change', () => { f.channels = parseChannels(chs.value); chs.value = formatChannels(f.channels); changed(); });
        const mode = el('select', null, [['max', 'Max (HTP)'], ['set', 'Setzen'], ['master', 'Master (dimmt)']].map(([v, t]) => el('option', { value: v }, t)));
        mode.value = f.mode || 'max';
        mode.addEventListener('change', () => { f.mode = mode.value; changed(); });
        return el('tr', null, el('td', null, String(i + 1)), el('td', null, name), el('td', null, chs), el('td', null, mode),
          el('td', null, el('button', { class: 'danger', onclick: () => { d.faders.splice(i, 1); changed(); render(); } }, '✕')));
      }));
    return el('div', { class: 'card' }, el('h3', null, 'Regler (max. ' + MAX_FADERS + ')'),
      el('p', { class: 'muted', style: 'font-size:12px;margin-top:0' }, '„Max“ hebt die Kanäle mindestens auf den Reglerwert (gut für Dimmer), „Setzen“ überschreibt sie, „Master“ dimmt die Kanäle anteilig.'),
      d.faders.length ? table : null,
      el('div', { class: 'actions' }, el('button', { disabled: d.faders.length >= MAX_FADERS,
        onclick: () => { d.faders.push({ name: 'Regler ' + (d.faders.length + 1), channels: [], mode: 'max' }); changed(); render(); } }, '+ Regler')));
  }

  A.onView((v) => { if (v === 'dmx') render(); });
  setInterval(() => { if (A.view() === 'dmx') { if (target && window.LEDDevices) window.LEDDevices.send(target, 'INFO'); updateBar(); } }, 1000);

  window.LEDDmx = { render, parseChannels };
})();
