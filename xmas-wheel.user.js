// ==UserScript==
// @name         XMAS N Car Meet - Racing Wheel
// @namespace    xmas-wheel
// @version      1.0.0
// @description  Drive xmasncarmeet.com with a USB racing wheel and pedals (Gamepad API, analog steering and throttle)
// @match        https://xmasncarmeet.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

/*
 * How it works
 * ------------
 * The game exposes window.__drive.setInput({throttle, steer, brake}).
 * While it is non-null, those values replace the keyboard/touch values
 * every frame (throttle -1..1, steer -1..1, brake boolean).
 * This script reads the wheel via navigator.getGamepads() each frame and
 * feeds it in. When the wheel is idle it calls setInput(null), so the
 * keyboard keeps working.
 *
 * Panel: F2 (or click the wheel badge in the lower left corner).
 */
(function () {
  'use strict';
  if (window.__xmasWheel) { window.__xmasWheel.toggle(); return; }

  const KEY = 'xmasWheel.cfg.v1';
  const DEFAULTS = {
    enabled: true,
    padId: '',
    steer: { axis: 0, invert: false, center: 0, hw: 900, lock: 360, dz: 0.01, gamma: 1.0 },
    gas: { axis: -1, rest: 1, full: -1 },
    brake: { axis: -1, rest: 1, full: -1 },
    pedalDz: 0.04,
    brakeThr: 0.12,
    reverse: 'auto', // 'auto': brake pedal at standstill = reverse (like the ↓ key) / 'gear': toggle R with a button
    buttons: { park: -1, hi: -1, respawn: -1, view: -1, gear: -1, handbrake: -1, wish: -1, emote: -1 },
  };
  const ACTIONS = {
    park: '주차 / 출발 (Enter)',
    hi: '인사 👋 (Space)',
    respawn: '제자리로 (R)',
    view: '시점 전환 (V)',
    gear: 'D/R 기어 전환',
    handbrake: '사이드 브레이크',
    wish: '소원 빌기 🙏',
    emote: '이모트',
  };

  const clone = (o) => JSON.parse(JSON.stringify(o));
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (!s) return clone(DEFAULTS);
      const c = Object.assign(clone(DEFAULTS), s);
      for (const k of ['steer', 'gas', 'brake', 'buttons']) c[k] = Object.assign(clone(DEFAULTS[k]), s[k] || {});
      return c;
    } catch { return clone(DEFAULTS); }
  }
  let cfg = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch {} };

  // ---------- state ----------
  const st = {
    pad: null, prevBtn: [], reverseGear: false, active: false,
    out: { throttle: 0, steer: 0, brake: false },
    gas: 0, brakeV: 0, armed: {}, capture: null, bindAction: null, held: {},
  };

  // ---------- gamepad pick ----------
  const WHEEL_RE = /wheel|g29|g920|g923|g27|g25|driving|racing|thrustmaster|fanatec|logitech|moza|simagic|t300|t150|tmx|t248|csl|dfgt|momo|steering/i;
  function pads() { return Array.from(navigator.getGamepads ? navigator.getGamepads() : []).filter(Boolean); }
  function pickPad() {
    const list = pads();
    if (cfg.padId) {
      const p = list.find((g) => g.id === cfg.padId);
      if (p) return p;
    }
    return list.find((g) => WHEEL_RE.test(g.id)) || list.find((g) => g.axes.length >= 3) || list[0] || null;
  }

  // ---------- mapping ----------
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function readSteer(p) {
    const s = cfg.steer;
    if (s.axis < 0 || s.axis >= p.axes.length) return 0;
    let x = p.axes[s.axis] - s.center;
    if (s.invert) x = -x;
    x *= s.hw / Math.max(10, s.lock);
    const a = Math.abs(x);
    if (a < s.dz) return 0;
    const n = clamp((a - s.dz) / (1 - s.dz), 0, 1);
    return Math.sign(x) * Math.pow(n, s.gamma);
  }
  function readPedal(p, ped, name) {
    if (ped.axis < 0 || ped.axis >= p.axes.length) return 0;
    const span = ped.full - ped.rest;
    if (Math.abs(span) < 0.05) return 0;
    const raw = p.axes[ped.axis];
    const v = clamp((raw - ped.rest) / span, 0, 1);
    // Some wheels (e.g. Logitech in Chrome) report 0 until the pedal is first touched.
    // Ignore the pedal until it has been seen at rest once, so the car can't take off on its own.
    if (!st.armed[name]) { if (v < 0.1) st.armed[name] = true; else return 0; }
    return v < cfg.pedalDz ? 0 : (v - cfg.pedalDz) / (1 - cfg.pedalDz);
  }

  // ---------- actions ----------
  const KEYMAP = { park: ['Enter', 'Enter'], hi: ['Space', ' '], respawn: ['KeyR', 'r'], view: ['KeyV', 'v'] };
  function key(type, code, k) {
    window.dispatchEvent(new KeyboardEvent(type, { code, key: k, bubbles: true, cancelable: true }));
  }
  function clickPad(id) {
    const b = document.querySelector(`.xp-btn[data-id="${id}"]`);
    if (b && !b.disabled) b.click();
  }
  function actionDown(a) {
    st.held[a] = true;
    if (KEYMAP[a]) key('keydown', ...KEYMAP[a]);
    else if (a === 'gear') st.reverseGear = !st.reverseGear;
    else if (a === 'wish' || a === 'emote') clickPad(a);
  }
  function actionUp(a) {
    st.held[a] = false;
    if (KEYMAP[a]) key('keyup', ...KEYMAP[a]);
  }

  function typing() {
    const e = document.activeElement;
    return !!e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.isContentEditable);
  }

  // ---------- main loop ----------
  function tick() {
    requestAnimationFrame(tick);
    const p = pickPad();
    st.pad = p;
    const drv = window.__drive;
    if (!p) { release(drv); ui.update(); return; }

    // buttons (edge-triggered)
    const pressed = p.buttons.map((b) => b.pressed || b.value > 0.5);
    for (let i = 0; i < pressed.length; i++) {
      if (pressed[i] && !st.prevBtn[i]) onButton(i);
    }
    for (const [a, idx] of Object.entries(cfg.buttons)) {
      if (idx < 0 || idx === st.justBound) continue;
      const now = !!pressed[idx], was = !!st.prevBtn[idx];
      if (st.bindAction || typing() || !cfg.enabled) { if (st.held[a]) actionUp(a); continue; }
      if (now && !was) actionDown(a);
      else if (!now && was && st.held[a]) actionUp(a);
    }
    st.prevBtn = pressed;
    if (st.justBound != null && !pressed[st.justBound]) st.justBound = null;

    if (st.capture) runCapture(p);

    const steer = readSteer(p);
    const gas = readPedal(p, cfg.gas, 'gas');
    const brk = readPedal(p, cfg.brake, 'brake');
    st.gas = gas; st.brakeV = brk;
    const hand = !!st.held.handbrake;

    let throttle = 0, brake = hand;
    if (cfg.reverse === 'gear' || st.reverseGear) {
      throttle = st.reverseGear ? -gas : gas;
      if (brk > cfg.brakeThr) brake = true;
    } else {
      // auto: like the keyboard. Brake pedal = brake while moving forward, reverse once stopped
      if (gas > 0 && gas >= brk) throttle = gas;
      else if (brk > cfg.brakeThr) throttle = -brk;
    }
    if (hand) throttle = 0;
    st.out = { throttle, steer, brake };

    const idle = Math.abs(steer) < 1e-3 && throttle === 0 && !brake;
    if (!cfg.enabled || !drv || typeof drv.setInput !== 'function' || typing() || st.capture || idle) {
      release(drv);
    } else {
      drv.setInput({ throttle, steer, brake });
      st.active = true;
    }
    ui.update();
  }
  function release(drv) {
    if (st.active && drv && typeof drv.setInput === 'function') drv.setInput(null);
    st.active = false;
  }

  function onButton(i) {
    if (st.bindAction) {
      for (const k of Object.keys(cfg.buttons)) if (cfg.buttons[k] === i) cfg.buttons[k] = -1;
      cfg.buttons[st.bindAction] = i;
      st.bindAction = null; st.justBound = i;
      save(); ui.render();
    }
  }

  // ---------- auto-detect (calibration) ----------
  // kind: 'steer' | 'gas' | 'brake'. Records the axes at rest, then picks the axis that moves most within 3 s.
  function startCapture(kind) {
    const p = st.pad;
    if (!p) { ui.msg('휠을 찾지 못했어요. 휠 버튼을 아무거나 한 번 누른 뒤 다시 해 주세요.'); return; }
    st.capture = { kind, t0: performance.now(), base: p.axes.slice(), ext: p.axes.slice() };
    ui.render();
  }
  function runCapture(p) {
    const c = st.capture;
    const ex = cfg.steer.axis;
    for (let i = 0; i < p.axes.length; i++) {
      if (Math.abs(p.axes[i] - c.base[i]) > Math.abs(c.ext[i] - c.base[i])) c.ext[i] = p.axes[i];
    }
    const left = 3 - (performance.now() - c.t0) / 1000;
    ui.msg(captureText(c.kind) + ` (${Math.max(0, left).toFixed(1)}s)`);
    if (left > 0) return;
    let best = -1, bd = 0.25;
    for (let i = 0; i < p.axes.length; i++) {
      if (c.kind !== 'steer' && i === ex) continue;
      if (c.kind === 'brake' && i === cfg.gas.axis && Math.sign(c.ext[i] - c.base[i]) === Math.sign(cfg.gas.full - cfg.gas.rest)) continue;
      const d = Math.abs(c.ext[i] - c.base[i]);
      if (d > bd) { bd = d; best = i; }
    }
    st.capture = null;
    if (best < 0) { ui.msg('움직임이 감지되지 않았어요. 다시 해 주세요.'); ui.render(); return; }
    if (c.kind === 'steer') {
      cfg.steer.axis = best;
      cfg.steer.center = Math.abs(c.base[best]) < 0.2 ? c.base[best] : 0;
      cfg.steer.invert = c.ext[best] - c.base[best] < 0; // turning right should be +
    } else {
      cfg[c.kind] = { axis: best, rest: c.base[best], full: c.ext[best] };
      st.armed[c.kind] = false;
    }
    save();
    ui.msg(`완료: ${c.kind === 'steer' ? '핸들' : c.kind === 'gas' ? '가속 페달' : '브레이크 페달'} → 축 ${best}`);
    ui.render();
  }
  const captureText = (k) => k === 'steer'
    ? '핸들을 오른쪽으로 90° 이상 돌리고 잠시 유지하세요'
    : k === 'gas' ? '가속 페달을 끝까지 밟고 유지하세요' : '브레이크 페달을 끝까지 밟고 유지하세요';

  // ---------- UI ----------
  const ui = (() => {
    const css = `
#xw-badge{position:fixed;left:12px;bottom:12px;z-index:2147483646;font:600 12px/1.2 system-ui,sans-serif;color:#fff;
 background:rgba(20,24,32,.72);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.18);border-radius:999px;
 padding:6px 10px;display:flex;gap:8px;align-items:center;cursor:pointer;user-select:none}
#xw-badge .bar{width:70px;height:6px;border-radius:3px;background:rgba(255,255,255,.18);position:relative;overflow:hidden}
#xw-badge .bar i{position:absolute;top:0;bottom:0;background:#8fd3ff}
#xw-badge .g{padding:1px 6px;border-radius:4px;background:#2e7d32}
#xw-badge .g.r{background:#c62828}
#xw-badge.off{opacity:.55}
#xw-panel{position:fixed;left:12px;bottom:52px;z-index:2147483647;width:min(440px,calc(100vw - 24px));max-height:calc(100vh - 80px);overflow:auto;
 font:13px/1.45 system-ui,sans-serif;color:#eef;background:rgba(16,19,26,.95);border:1px solid rgba(255,255,255,.15);
 border-radius:12px;padding:14px;box-shadow:0 10px 40px rgba(0,0,0,.5)}
#xw-panel[hidden]{display:none}
#xw-panel h3{margin:0 0 8px;font-size:15px}
#xw-panel h4{margin:14px 0 6px;font-size:12px;color:#9ab;text-transform:uppercase;letter-spacing:.04em}
#xw-panel .row{display:flex;align-items:center;gap:8px;margin:4px 0}
#xw-panel .row>label{flex:0 0 120px;color:#bcd}
#xw-panel input[type=number]{width:70px}
#xw-panel input,#xw-panel select,#xw-panel button{font:inherit;color:#fff;background:#232a36;border:1px solid #3a4456;border-radius:6px;padding:3px 6px}
#xw-panel button{cursor:pointer}
#xw-panel select{min-width:0;max-width:100%;flex:1 1 auto;text-overflow:ellipsis}
#xw-panel button:hover{background:#2f3848}
#xw-panel button.on{background:#1565c0;border-color:#1e88e5}
#xw-panel .msg{min-height:1.4em;color:#ffd54f;margin:6px 0}
#xw-panel .meter{flex:1;height:8px;background:#232a36;border-radius:4px;position:relative;overflow:hidden}
#xw-panel .meter i{position:absolute;top:0;bottom:0;background:#4fc3f7}
#xw-panel .raw{font:11px/1.4 ui-monospace,monospace;color:#9ab;white-space:pre-wrap;word-break:break-all}
#xw-panel .small{font-size:11px;color:#89a}
#xw-panel .x{float:right}
`;
    let badge, panel, msgEl, meters = {}, rawEl, padSel;
    function el(tag, attrs, ...kids) {
      const e = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs || {})) {
        if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
        else if (k === 'class') e.className = v;
        else e.setAttribute(k, v);
      }
      for (const k of kids) if (k != null) e.append(k);
      return e;
    }
    function mount() {
      document.head.append(el('style', {}, css));
      badge = el('div', { id: 'xw-badge', title: '레이싱 휠 설정 (F2)', onclick: toggle });
      panel = el('div', { id: 'xw-panel', hidden: '' });
      for (const t of ['keydown', 'keyup']) panel.addEventListener(t, (e) => { if (e.code !== 'F2') e.stopPropagation(); });
      document.body.append(badge, panel);
      addEventListener('keydown', (e) => { if (e.code === 'F2') { e.preventDefault(); toggle(); } }, true);
      render();
    }
    function num(path, step, min, max) {
      const [a, b] = path.split('.');
      const v = b ? cfg[a][b] : cfg[a];
      return el('input', { type: 'number', step, min, max, value: v, onchange: (e) => {
        const n = parseFloat(e.target.value); if (!isFinite(n)) return;
        if (b) cfg[a][b] = n; else cfg[a] = n; save();
      } });
    }
    function meter(name) { const i = el('i'); meters[name] = i; return el('div', { class: 'meter' }, i); }
    function render() {
      if (!panel) return;
      meters = {};
      panel.replaceChildren();
      const p = st.pad;
      padSel = el('select', { onchange: (e) => { cfg.padId = e.target.value; save(); } },
        el('option', { value: '' }, '자동 선택'),
        ...pads().map((g) => { const o = el('option', { value: g.id }, `#${g.index} ${g.id}`); if (g.id === cfg.padId) o.selected = true; return o; }));
      const capBtn = (k, label) => el('button', { class: st.capture && st.capture.kind === k ? 'on' : '', onclick: () => startCapture(k) }, label);
      panel.append(
        el('button', { class: 'x', onclick: toggle }, '✕'),
        el('h3', {}, '🛞 레이싱 휠'),
        el('div', { class: 'row' }, el('label', {}, '사용'),
          el('input', { type: 'checkbox', ...(cfg.enabled ? { checked: '' } : {}), onchange: (e) => { cfg.enabled = e.target.checked; save(); } }),
          el('span', { class: 'small' }, p ? '' : '휠이 안 보여요: 휠 버튼을 아무거나 눌러 주세요')),
        el('div', { class: 'row' }, el('label', {}, '장치'), padSel),
        msgEl = el('div', { class: 'msg' }),

        el('h4', {}, '핸들'),
        el('div', { class: 'row' }, el('label', {}, '출력'), meter('steer')),
        el('div', { class: 'row' }, el('label', {}, '축 번호'), num('steer.axis', 1, 0, 15), capBtn('steer', '자동 감지'),
          el('label', { style: 'flex:0 0 auto' }, el('input', { type: 'checkbox', ...(cfg.steer.invert ? { checked: '' } : {}), onchange: (e) => { cfg.steer.invert = e.target.checked; save(); } }), ' 반대로')),
        el('div', { class: 'row' }, el('label', {}, '휠 회전 범위 (°)'), num('steer.hw', 10, 180, 2520), el('span', { class: 'small' }, 'G29/G923 = 900')),
        el('div', { class: 'row' }, el('label', {}, '사용할 범위 (°)'), num('steer.lock', 10, 60, 2520), el('span', { class: 'small' }, '이만큼 돌리면 끝까지 꺾임')),
        el('div', { class: 'row' }, el('label', {}, '가운데 무감 구간'), num('steer.dz', 0.005, 0, 0.3), el('label', { style: 'flex:0 0 auto' }, '곡선'), num('steer.gamma', 0.1, 0.3, 3)),
        el('div', { class: 'row' }, el('label', {}, '가운데 값'), num('steer.center', 0.01, -1, 1),
          el('button', { onclick: () => { if (st.pad && cfg.steer.axis >= 0) { cfg.steer.center = st.pad.axes[cfg.steer.axis] || 0; save(); render(); } } }, '지금 위치를 가운데로')),

        el('h4', {}, '페달'),
        el('div', { class: 'row' }, el('label', {}, '가속'), meter('gas'), capBtn('gas', '자동 감지')),
        el('div', { class: 'row' }, el('label', {}, '브레이크'), meter('brake'), capBtn('brake', '자동 감지')),
        el('div', { class: 'small' }, `가속: 축 ${cfg.gas.axis} (${fmt(cfg.gas.rest)}→${fmt(cfg.gas.full)}) · 브레이크: 축 ${cfg.brake.axis} (${fmt(cfg.brake.rest)}→${fmt(cfg.brake.full)})`),
        el('div', { class: 'row' }, el('label', {}, '페달 무감 구간'), num('pedalDz', 0.01, 0, 0.5), el('label', { style: 'flex:0 0 auto' }, '브레이크 기준'), num('brakeThr', 0.01, 0, 0.9)),
        el('div', { class: 'row' }, el('label', {}, '후진'),
          el('select', { onchange: (e) => { cfg.reverse = e.target.value; st.reverseGear = false; save(); } },
            el('option', { value: 'auto', ...(cfg.reverse === 'auto' ? { selected: '' } : {}) }, '자동: 멈춘 뒤 브레이크 = 후진'),
            el('option', { value: 'gear', ...(cfg.reverse === 'gear' ? { selected: '' } : {}) }, '기어: 버튼으로 D/R 전환'))),

        el('h4', {}, '버튼'),
        ...Object.entries(ACTIONS).map(([a, label]) => el('div', { class: 'row' }, el('label', {}, label),
          el('button', { class: st.bindAction === a ? 'on' : '', onclick: () => { st.bindAction = st.bindAction === a ? null : a; render(); } },
            st.bindAction === a ? '휠 버튼을 누르세요…' : cfg.buttons[a] >= 0 ? `버튼 ${cfg.buttons[a]}` : '지정 안 됨'),
          cfg.buttons[a] >= 0 ? el('button', { onclick: () => { cfg.buttons[a] = -1; save(); render(); } }, '해제') : null)),

        el('h4', {}, '입력 원본'),
        rawEl = el('div', { class: 'raw' }),
        el('div', { class: 'row', style: 'margin-top:10px' },
          el('button', { onclick: () => { if (confirm('설정을 모두 초기화할까요?')) { cfg = clone(DEFAULTS); st.armed = {}; save(); render(); } } }, '초기화'),
          el('span', { class: 'small' }, 'F2: 이 창 열기/닫기')),
      );
      if (st.capture) msgEl.textContent = captureText(st.capture.kind);
    }
    const fmt = (v) => (typeof v === 'number' ? v.toFixed(2) : '-');
    function setBar(i, v, bipolar) {
      if (!i) return;
      if (bipolar) { const w = Math.abs(v) * 50; i.style.left = (v < 0 ? 50 - w : 50) + '%'; i.style.width = w + '%'; }
      else { i.style.left = '0'; i.style.width = clamp(v, 0, 1) * 100 + '%'; }
    }
    let lastPadCount = -1, frame = 0;
    function update() {
      if (!badge) return;
      const p = st.pad, o = st.out;
      const n = pads().length;
      if (n !== lastPadCount) { lastPadCount = n; if (!panel.hidden) render(); }
      badge.classList.toggle('off', !p || !cfg.enabled);
      const gear = st.reverseGear ? 'R' : 'D';
      if (!badge.firstChild) badge.innerHTML = '<span>🛞</span><span class="t"></span><span class="bar"><i></i></span><span class="g"></span>';
      badge.querySelector('.t').textContent = !p ? '휠 없음' : !cfg.enabled ? '꺼짐' : st.active ? '운전 중' : '대기';
      setBar(badge.querySelector('.bar i'), p ? o.steer : 0, true);
      const g = badge.querySelector('.g'); g.textContent = gear; g.classList.toggle('r', st.reverseGear);
      if (panel.hidden) return;
      setBar(meters.steer, o.steer, true); setBar(meters.gas, st.gas); setBar(meters.brake, st.brakeV);
      if (meters.brake) meters.brake.style.background = st.brakeV > cfg.brakeThr ? '#ef5350' : '#4fc3f7';
      if (rawEl && p && (frame++ % 6 === 0)) {
        rawEl.textContent = `${p.id}\n` +
          p.axes.map((v, i) => `a${i}:${v.toFixed(2)}`).join('  ') + '\n' +
          p.buttons.map((b, i) => (b.pressed ? `[b${i}]` : null)).filter(Boolean).join(' ') +
          `\n출력 → throttle ${o.throttle.toFixed(2)}  steer ${o.steer.toFixed(2)}  brake ${o.brake}` +
          (window.__drive ? '' : '\n(게임이 아직 로드되지 않았어요)');
      }
    }
    function toggle() { if (!panel) return; panel.hidden = !panel.hidden; if (!panel.hidden) render(); }
    function msg(t) { if (msgEl) msgEl.textContent = t; }
    return { mount, render, update, toggle, msg };
  })();
  function toggle() { ui.toggle(); }

  addEventListener('gamepadconnected', () => { st.armed = {}; ui.render(); });
  addEventListener('gamepaddisconnected', () => { release(window.__drive); ui.render(); });

  window.__xmasWheel = { toggle, cfg: () => cfg, state: () => ({ ...st.out, active: st.active, pad: st.pad && st.pad.id }) };
  const start = () => { ui.mount(); requestAnimationFrame(tick); };
  if (document.body) start(); else addEventListener('DOMContentLoaded', start);
})();
