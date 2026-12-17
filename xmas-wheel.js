// XMAS N Car Meet - Racing Wheel & Gamepad (Chrome extension content script, runs only on xmasncarmeet.com)
/*
 * How it works
 * ------------
 * The game exposes window.__drive.setInput({throttle, steer, brake}).
 * While it is non-null, those values replace the keyboard/touch values
 * every frame (throttle -1..1, steer -1..1, brake boolean).
 * This script reads a racing wheel or a gamepad (Xbox, PlayStation) via
 * navigator.getGamepads() each frame and feeds it in. When the device is
 * idle it calls setInput(null), so the keyboard keeps working.
 *
 * No network access, no permissions: the only thing stored is the settings
 * object in this site's localStorage.
 *
 * Panel: F2 (or click the badge in the lower left corner).
 */
(function () {
  'use strict';
  if (window.__xmasWheel) { window.__xmasWheel.toggle(); return; }

  const KEY = 'xmasWheel.cfg.v2';
  const OLD_KEY = 'xmasWheel.cfg.v1';

  // Input source: { src: 'axis' | 'button', idx, rest, full }. Button sources read buttons[idx].value (0..1).
  const PROFILE_DEFAULTS = {
    wheel: {
      steer: { axis: 0, invert: false, center: 0, hw: 900, lock: 360, sens: 1, dz: 0.01, gamma: 1.0 },
      gas: { src: 'axis', idx: -1, rest: 1, full: -1 },
      brake: { src: 'axis', idx: -1, rest: 1, full: -1 },
      pedalDz: 0.04,
      brakeThr: 0.12,
      buttons: { park: -1, hi: -1, respawn: -1, view: -1, gear: -1, handbrake: -1, wish: -1, emote: -1 },
    },
    // Standard mapping (Chrome: Xbox, DualSense/DualShock): left stick X steers, RT/R2 gas, LT/L2 brake.
    pad: {
      steer: { axis: 0, invert: false, center: 0, hw: 900, lock: 360, sens: 1, dz: 0.12, gamma: 1.5 },
      gas: { src: 'button', idx: 7, rest: 0, full: 1 },
      brake: { src: 'button', idx: 6, rest: 0, full: 1 },
      pedalDz: 0.05,
      brakeThr: 0.15,
      buttons: { park: 0, handbrake: 1, hi: 2, view: 3, emote: 4, wish: 5, respawn: 8, gear: -1 },
    },
  };
  const DEFAULTS = {
    enabled: true,
    padId: '',
    kind: 'auto', // 'auto' | 'wheel' | 'pad'
    reverse: 'auto', // 'auto': brake at standstill = reverse (like the ↓ key) / 'gear': toggle R with a button
    wheel: PROFILE_DEFAULTS.wheel,
    pad: PROFILE_DEFAULTS.pad,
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
  // Button names in the browser's standard gamepad layout (Xbox / PlayStation).
  const STD_NAMES = ['A / ×', 'B / ○', 'X / □', 'Y / △', 'LB / L1', 'RB / R1', 'LT / L2', 'RT / R2',
    'View / Create', 'Menu / Options', 'L스틱 누름', 'R스틱 누름', '십자 ↑', '십자 ↓', '십자 ←', '십자 →', 'Xbox / PS', '터치패드'];

  const clone = (o) => JSON.parse(JSON.stringify(o));
  function mergeProfile(def, s) {
    const c = Object.assign(clone(def), s || {});
    for (const k of ['steer', 'gas', 'brake', 'buttons']) c[k] = Object.assign(clone(def[k]), (s && s[k]) || {});
    return c;
  }
  function load() {
    try {
      let s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (!s) {
        // v1 kept wheel settings at the top level, with pedals as { axis, rest, full }.
        const o = JSON.parse(localStorage.getItem(OLD_KEY) || 'null');
        if (o) {
          const ped = (p) => p && { src: 'axis', idx: p.axis, rest: p.rest, full: p.full };
          s = { enabled: o.enabled, padId: o.padId, reverse: o.reverse,
            wheel: { steer: o.steer, gas: ped(o.gas), brake: ped(o.brake), pedalDz: o.pedalDz, brakeThr: o.brakeThr, buttons: o.buttons } };
          for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
          for (const k of Object.keys(s.wheel)) if (s.wheel[k] === undefined) delete s.wheel[k];
        }
      }
      if (!s) return clone(DEFAULTS);
      const c = Object.assign(clone(DEFAULTS), s);
      c.wheel = mergeProfile(PROFILE_DEFAULTS.wheel, s.wheel);
      c.pad = mergeProfile(PROFILE_DEFAULTS.pad, s.pad);
      return c;
    } catch { return clone(DEFAULTS); }
  }
  let cfg = load();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(cfg)); localStorage.removeItem(OLD_KEY); } catch {} };

  // ---------- state ----------
  const st = {
    pad: null, kind: 'wheel', prevBtn: [], reverseGear: false, active: false,
    out: { throttle: 0, steer: 0, brake: false },
    gas: 0, brakeV: 0, armed: {}, capture: null, bindAction: null, held: {},
  };

  // ---------- device pick ----------
  const WHEEL_RE = /wheel|g29|g920|g923|g27|g25|driving|racing|thrustmaster|fanatec|moza|simagic|t300|t150|tmx|t248|csl|dfgt|momo|steering/i;
  const PAD_RE = /xbox|xinput|dualsense|dualshock|wireless controller|playstation|054c|045e|gamepad|controller/i;
  function pads() { return Array.from(navigator.getGamepads ? navigator.getGamepads() : []).filter(Boolean); }
  function autoKind(p) {
    if (WHEEL_RE.test(p.id)) return 'wheel';
    if (p.mapping === 'standard' || PAD_RE.test(p.id)) return 'pad';
    return 'wheel';
  }
  function kindOf(p) { return cfg.kind === 'wheel' || cfg.kind === 'pad' ? cfg.kind : autoKind(p); }
  function pickPad() {
    const list = pads();
    if (cfg.padId) {
      const p = list.find((g) => g.id === cfg.padId);
      if (p) return p;
    }
    // Prefer a wheel when both a wheel and a gamepad are connected.
    return list.find((g) => autoKind(g) === 'wheel' && g.axes.length >= 3) || list.find((g) => autoKind(g) === 'pad') || list[0] || null;
  }
  const prof = () => cfg[st.kind];
  const isPad = () => st.kind === 'pad';
  const btnName = (i) => (st.pad && st.pad.mapping === 'standard' && STD_NAMES[i] ? STD_NAMES[i] : `버튼 ${i}`);
  const srcName = (s) => (s.idx < 0 ? '지정 안 됨' : s.src === 'button' ? btnName(s.idx) : `축 ${s.idx} (${fmt(s.rest)}→${fmt(s.full)})`);
  const fmt = (v) => (typeof v === 'number' ? v.toFixed(2) : '-');

  // ---------- mapping ----------
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function readSteer(p) {
    const s = prof().steer;
    if (s.axis < 0 || s.axis >= p.axes.length) return 0;
    let x = p.axes[s.axis] - s.center;
    if (s.invert) x = -x;
    x *= isPad() ? s.sens : s.hw / Math.max(10, s.lock);
    const a = Math.abs(x);
    if (a < s.dz) return 0;
    const n = clamp((a - s.dz) / (1 - s.dz), 0, 1);
    return Math.sign(x) * Math.pow(n, s.gamma);
  }
  function rawOf(p, s) {
    if (s.idx < 0) return null;
    if (s.src === 'button') { const b = p.buttons[s.idx]; return b ? b.value : null; }
    return s.idx < p.axes.length ? p.axes[s.idx] : null;
  }
  function readPedal(p, name) {
    const P = prof(), s = P[name];
    const raw = rawOf(p, s);
    if (raw == null) return 0;
    const span = s.full - s.rest;
    if (Math.abs(span) < 0.05) return 0;
    const v = clamp((raw - s.rest) / span, 0, 1);
    // Some wheels (e.g. Logitech in Chrome) report 0 until the pedal is first touched.
    // Ignore the pedal until it has been seen at rest once, so the car can't take off on its own.
    if (!st.armed[name]) { if (v < 0.1) st.armed[name] = true; else return 0; }
    return v < P.pedalDz ? 0 : (v - P.pedalDz) / (1 - P.pedalDz);
  }
  // Buttons used as analog gas/brake (gamepad triggers) are not bindable to actions.
  function pedalButtons() {
    const P = prof(), r = new Set();
    for (const k of ['gas', 'brake']) if (P[k].src === 'button' && P[k].idx >= 0) r.add(P[k].idx);
    return r;
  }

  // ---------- actions ----------
  // Each action is one key press or one on-screen button click, the same as a person doing it by hand.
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
  function releaseAll() { for (const a of Object.keys(st.held)) if (st.held[a]) actionUp(a); }

  function typing() {
    const e = document.activeElement;
    return !!e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA' || e.isContentEditable);
  }

  // ---------- main loop ----------
  function tick() {
    requestAnimationFrame(tick);
    const p = pickPad();
    // Chrome returns a new Gamepad snapshot object on every getGamepads() call,
    // so compare devices by slot and id, not by object identity.
    const devKey = p ? `${p.index}|${p.id}|${kindOf(p)}` : '';
    if (devKey !== st.devKey) {
      releaseAll();
      st.armed = {}; st.prevBtn = []; st.reverseGear = false;
      st.devKey = devKey;
      if (p) st.kind = kindOf(p);
      st.pad = p;
      ui.render();
    }
    st.pad = p;
    const drv = window.__drive;
    if (!p) { release(drv); ui.update(); return; }
    const P = prof();

    // buttons (edge-triggered)
    const skip = pedalButtons();
    const pressed = p.buttons.map((b, i) => !skip.has(i) && (b.pressed || b.value > 0.5));
    for (let i = 0; i < pressed.length; i++) {
      if (pressed[i] && !st.prevBtn[i]) onButton(i);
    }
    for (const [a, idx] of Object.entries(P.buttons)) {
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
    const gas = readPedal(p, 'gas');
    const brk = readPedal(p, 'brake');
    st.gas = gas; st.brakeV = brk;
    const hand = !!st.held.handbrake;

    let throttle = 0, brake = hand;
    if (cfg.reverse === 'gear' || st.reverseGear) {
      throttle = st.reverseGear ? -gas : gas;
      if (brk > P.brakeThr) brake = true;
    } else {
      // auto: like the keyboard. Brake = brake while moving forward, reverse once stopped
      if (gas > 0 && gas >= brk) throttle = gas;
      else if (brk > P.brakeThr) throttle = -brk;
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
      const B = prof().buttons;
      for (const k of Object.keys(B)) if (B[k] === i) B[k] = -1;
      B[st.bindAction] = i;
      st.bindAction = null; st.justBound = i;
      save(); ui.render();
    }
  }

  // ---------- auto-detect (calibration) ----------
  // kind: 'steer' | 'gas' | 'brake'. Records axes and analog button values at rest,
  // then picks the input that moves most within 3 s.
  function snapshot(p) { return [...p.axes, ...p.buttons.map((b) => b.value)]; }
  function startCapture(kind) {
    const p = st.pad;
    if (!p) { ui.msg('장치를 찾지 못했어요. 휠이나 게임패드의 버튼을 아무거나 한 번 누른 뒤 다시 해 주세요.'); return; }
    const s = snapshot(p);
    st.capture = { kind, t0: performance.now(), base: s, ext: s.slice() };
    ui.render();
  }
  function runCapture(p) {
    const c = st.capture, P = prof();
    const cur = snapshot(p), na = p.axes.length;
    for (let i = 0; i < cur.length; i++) {
      if (Math.abs(cur[i] - c.base[i]) > Math.abs(c.ext[i] - c.base[i])) c.ext[i] = cur[i];
    }
    const left = 3 - (performance.now() - c.t0) / 1000;
    ui.msg(captureText(c.kind) + ` (${Math.max(0, left).toFixed(1)}s)`);
    if (left > 0) return;
    const srcAt = (i) => (i < na ? { src: 'axis', idx: i } : { src: 'button', idx: i - na });
    const same = (a, b) => a.src === b.src && a.idx === b.idx;
    let best = -1, bd = 0.25;
    for (let i = 0; i < cur.length; i++) {
      if (c.kind === 'steer' && i >= na) continue; // steering must be an axis
      const s = srcAt(i);
      if (c.kind !== 'steer' && s.src === 'axis' && s.idx === P.steer.axis) continue;
      // Combined-pedal wheels put gas and brake on one axis in opposite directions.
      if (c.kind === 'brake' && same(s, P.gas) && Math.sign(c.ext[i] - c.base[i]) === Math.sign(P.gas.full - P.gas.rest)) continue;
      if (c.kind === 'gas' && same(s, P.brake) && Math.sign(c.ext[i] - c.base[i]) === Math.sign(P.brake.full - P.brake.rest)) continue;
      const d = Math.abs(c.ext[i] - c.base[i]);
      if (d > bd) { bd = d; best = i; }
    }
    st.capture = null;
    if (best < 0) { ui.msg('움직임이 감지되지 않았어요. 다시 해 주세요.'); ui.render(); return; }
    if (c.kind === 'steer') {
      P.steer.axis = best;
      P.steer.center = Math.abs(c.base[best]) < 0.2 ? c.base[best] : 0;
      P.steer.invert = c.ext[best] - c.base[best] < 0; // turning right should be +
    } else {
      const s = srcAt(best);
      P[c.kind] = s.src === 'button' ? { ...s, rest: 0, full: 1 } : { ...s, rest: c.base[best], full: c.ext[best] };
      st.armed[c.kind] = false;
    }
    save();
    const what = c.kind === 'steer' ? '핸들' : c.kind === 'gas' ? '가속' : '브레이크';
    ui.msg(`완료: ${what} → ${c.kind === 'steer' ? `축 ${best}` : srcName(P[c.kind])}`);
    ui.render();
  }
  const captureText = (k) => (isPad()
    ? (k === 'steer' ? '왼쪽 스틱을 오른쪽 끝까지 밀고 유지하세요' : k === 'gas' ? 'RT / R2 트리거를 끝까지 당기고 유지하세요' : 'LT / L2 트리거를 끝까지 당기고 유지하세요')
    : (k === 'steer' ? '핸들을 오른쪽으로 90° 이상 돌리고 잠시 유지하세요' : k === 'gas' ? '가속 페달을 끝까지 밟고 유지하세요' : '브레이크 페달을 끝까지 밟고 유지하세요'));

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
    let badge, panel, msgEl, meters = {}, rawEl;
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
      badge = el('div', { id: 'xw-badge', title: '휠·게임패드 설정 (F2)', onclick: toggle });
      panel = el('div', { id: 'xw-panel', hidden: '' });
      for (const t of ['keydown', 'keyup']) panel.addEventListener(t, (e) => { if (e.code !== 'F2') e.stopPropagation(); });
      document.body.append(badge, panel);
      addEventListener('keydown', (e) => { if (e.code === 'F2') { e.preventDefault(); toggle(); } }, true);
      render();
    }
    // Number input bound to obj[key].
    function num(obj, key, step, min, max) {
      return el('input', { type: 'number', step, min, max, value: obj[key], onchange: (e) => {
        const n = parseFloat(e.target.value); if (!isFinite(n)) return;
        obj[key] = n; save();
      } });
    }
    function check(obj, key, label) {
      return el('label', { style: 'flex:0 0 auto' },
        el('input', { type: 'checkbox', ...(obj[key] ? { checked: '' } : {}), onchange: (e) => { obj[key] = e.target.checked; save(); } }), label);
    }
    function select(value, options, onchange) {
      return el('select', { onchange: (e) => onchange(e.target.value) },
        ...options.map(([v, t]) => el('option', { value: v, ...(v === value ? { selected: '' } : {}) }, t)));
    }
    function meter(name) { const i = el('i'); meters[name] = i; return el('div', { class: 'meter' }, i); }
    function render() {
      if (!panel) return;
      meters = {};
      panel.replaceChildren();
      const p = st.pad, P = prof(), S = P.steer, pad = isPad();
      const devSel = select(cfg.padId, [['', '자동 선택'], ...pads().map((g) => [g.id, `#${g.index} ${g.id}`])],
        (v) => { cfg.padId = v; save(); });
      const kindSel = select(cfg.kind, [['auto', `자동 (${p ? (autoKind(p) === 'pad' ? '게임패드' : '휠') : '-'})`], ['wheel', '레이싱 휠'], ['pad', '게임패드 (Xbox · PlayStation)']],
        (v) => { cfg.kind = v; save(); });
      const capBtn = (k) => el('button', { class: st.capture && st.capture.kind === k ? 'on' : '', onclick: () => startCapture(k) }, '자동 감지');
      const steerRange = pad
        ? [el('div', { class: 'row' }, el('label', {}, '감도'), num(S, 'sens', 0.05, 0.3, 3), el('span', { class: 'small' }, '1보다 크면 조금만 밀어도 많이 꺾여요'))]
        : [el('div', { class: 'row' }, el('label', {}, '휠 회전 범위 (°)'), num(S, 'hw', 10, 180, 2520), el('span', { class: 'small' }, 'G29/G923 = 900')),
          el('div', { class: 'row' }, el('label', {}, '사용할 범위 (°)'), num(S, 'lock', 10, 60, 2520), el('span', { class: 'small' }, '이만큼 돌리면 끝까지 꺾임'))];
      panel.append(
        el('button', { class: 'x', onclick: toggle }, '✕'),
        el('h3', {}, pad ? '🎮 게임패드' : '🛞 레이싱 휠'),
        el('div', { class: 'row' }, el('label', {}, '사용'), check(cfg, 'enabled', ''),
          el('span', { class: 'small' }, p ? '' : '장치가 안 보여요: 휠이나 게임패드의 버튼을 아무거나 눌러 주세요')),
        el('div', { class: 'row' }, el('label', {}, '장치'), devSel),
        el('div', { class: 'row' }, el('label', {}, '장치 종류'), kindSel),
        msgEl = el('div', { class: 'msg' }),

        el('h4', {}, pad ? '핸들 (왼쪽 스틱)' : '핸들'),
        el('div', { class: 'row' }, el('label', {}, '출력'), meter('steer')),
        el('div', { class: 'row' }, el('label', {}, '축 번호'), num(S, 'axis', 1, 0, 15), capBtn('steer'), check(S, 'invert', ' 반대로')),
        ...steerRange,
        el('div', { class: 'row' }, el('label', {}, '가운데 무감 구간'), num(S, 'dz', 0.005, 0, 0.5), el('label', { style: 'flex:0 0 auto' }, '곡선'), num(S, 'gamma', 0.1, 0.3, 3)),
        el('div', { class: 'row' }, el('label', {}, '가운데 값'), num(S, 'center', 0.01, -1, 1),
          el('button', { onclick: () => { if (st.pad && S.axis >= 0) { S.center = st.pad.axes[S.axis] || 0; save(); render(); } } }, '지금 위치를 가운데로')),

        el('h4', {}, pad ? '트리거' : '페달'),
        el('div', { class: 'row' }, el('label', {}, '가속'), meter('gas'), capBtn('gas')),
        el('div', { class: 'row' }, el('label', {}, '브레이크'), meter('brake'), capBtn('brake')),
        el('div', { class: 'small' }, `가속: ${srcName(P.gas)} · 브레이크: ${srcName(P.brake)}`),
        el('div', { class: 'row' }, el('label', {}, pad ? '트리거 무감 구간' : '페달 무감 구간'), num(P, 'pedalDz', 0.01, 0, 0.5),
          el('label', { style: 'flex:0 0 auto' }, '브레이크 기준'), num(P, 'brakeThr', 0.01, 0, 0.9)),
        el('div', { class: 'row' }, el('label', {}, '후진'),
          select(cfg.reverse, [['auto', '자동: 멈춘 뒤 브레이크 = 후진'], ['gear', '기어: 버튼으로 D/R 전환']],
            (v) => { cfg.reverse = v; st.reverseGear = false; save(); })),

        el('h4', {}, '버튼'),
        ...Object.entries(ACTIONS).map(([a, label]) => el('div', { class: 'row' }, el('label', {}, label),
          el('button', { class: st.bindAction === a ? 'on' : '', onclick: () => { st.bindAction = st.bindAction === a ? null : a; render(); } },
            st.bindAction === a ? '버튼을 누르세요…' : P.buttons[a] >= 0 ? btnName(P.buttons[a]) : '지정 안 됨'),
          P.buttons[a] >= 0 ? el('button', { onclick: () => { P.buttons[a] = -1; save(); render(); } }, '해제') : null)),

        el('h4', {}, '입력 원본'),
        rawEl = el('div', { class: 'raw' }),
        el('div', { class: 'row', style: 'margin-top:10px' },
          el('button', { onclick: () => {
            if (confirm(`${pad ? '게임패드' : '휠'} 설정을 처음 상태로 되돌릴까요?`)) { cfg[st.kind] = clone(PROFILE_DEFAULTS[st.kind]); st.armed = {}; save(); render(); }
          } }, '이 장치 설정 초기화'),
          el('span', { class: 'small' }, 'F2: 이 창 열기/닫기')),
      );
      if (st.capture) msgEl.textContent = captureText(st.capture.kind);
    }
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
      if (!badge.firstChild) badge.innerHTML = '<span class="ic"></span><span class="t"></span><span class="bar"><i></i></span><span class="g"></span>';
      badge.querySelector('.ic').textContent = p && isPad() ? '🎮' : '🛞';
      badge.querySelector('.t').textContent = !p ? '장치 없음' : !cfg.enabled ? '꺼짐' : st.active ? '운전 중' : '대기';
      setBar(badge.querySelector('.bar i'), p ? o.steer : 0, true);
      const g = badge.querySelector('.g'); g.textContent = st.reverseGear ? 'R' : 'D'; g.classList.toggle('r', st.reverseGear);
      if (panel.hidden) return;
      setBar(meters.steer, o.steer, true); setBar(meters.gas, st.gas); setBar(meters.brake, st.brakeV);
      if (meters.brake) meters.brake.style.background = st.brakeV > prof().brakeThr ? '#ef5350' : '#4fc3f7';
      if (rawEl && p && (frame++ % 6 === 0)) {
        rawEl.textContent = `${p.id}\nmapping: ${p.mapping || '(none)'}\n` +
          p.axes.map((v, i) => `a${i}:${v.toFixed(2)}`).join('  ') + '\n' +
          p.buttons.map((b, i) => (b.pressed || b.value > 0.05 ? `[b${i}${b.value > 0 && b.value < 1 ? ':' + b.value.toFixed(2) : ''}]` : null)).filter(Boolean).join(' ') +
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
  addEventListener('gamepaddisconnected', () => { releaseAll(); release(window.__drive); ui.render(); });

  window.__xmasWheel = { toggle, cfg: () => cfg, state: () => ({ ...st.out, active: st.active, kind: st.kind, pad: st.pad && st.pad.id }) };
  const start = () => { ui.mount(); requestAnimationFrame(tick); };
  if (document.body) start(); else addEventListener('DOMContentLoaded', start);
})();
