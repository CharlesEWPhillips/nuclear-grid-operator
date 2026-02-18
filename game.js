(function () {
  'use strict';

  // --- Constants ---
  const GAME_DURATION_MS = 10 * 60 * 1000;
  const TARGET_MATCH = 0.95;
  const MELTDOWN_TEMP = 1100;
  const MAX_TEMP = 1200;
  const MAX_PRESSURE = 200;
  const RELIEF_PRESSURE = 180;
  const MAX_POWER = 1200;
  const LINE_CAPACITY_MW = 300;
  const PASSIVE_COOL = 0.005;
  const HIGH_SCORES_KEY = 'nuclearGridHighScores';
  const MAX_HIGH_SCORES = 5;
  const STARTING_CREDITS = 2000;
  // Credits earned per MW delivered per second.
  // Early game boost, late game tighter economy.
  const CREDIT_PER_MW_SECOND_EARLY = 0.014;
  const CREDIT_PER_MW_SECOND_LATE = 0.009;
  const STARTUP_RAMP_MS = 90000; // easier first 90s, harder peaks later
  const LINE_BUILD_COST = 250;
  const LINE_UPGRADE_COST = 180;
  const SUBSTATION_COST = 1200;
  const TUTORIAL_SEEN_KEY = 'nuclearGridTutorialSeen';

  // --- State ---
  let gameState = 'menu'; // menu | running | gameover
  let gameStartTime = 0;
  let rods = 70;
  let coolant = 80;
  let temp = 350;
  let pressure = 155;
  let power = 0;
  let fissionRate = 0;
  let xenonOffset = 0;
  let scramActive = false;
  let meltdown = false;
  let turbineAngle = 0;
  let lastPhysicsTime = 0;
  let totalDemand = 0;
  let totalSupply = 0;
  let gridMatchPercent = 0;
  let uptimeAccum = 0;
  let lastUptimeUpdate = 0;
  let scorePoints = 0;
  let simNow = 0;
  let gridW = 1;
  let gridH = 1;

  // Scheduled random events (every 30s)
  let nextEventAt = 0;
  let demandSpikeUntil = 0;
  let demandSpikeCityId = -1;
  let coolantLeakUntil = 0; // -50% effective cooling
  let gridFaultUntil = 0;
  let gridFaultLineId = -1;

  // Grid: reactor at center, 4 cities
  const cities = [
    { id: 0, name: 'North', demand: 200, demandBase: 200, x: 0.5, y: 0.15, supply: 0 },
    { id: 1, name: 'East', demand: 220, demandBase: 220, x: 0.88, y: 0.5, supply: 0 },
    { id: 2, name: 'South', demand: 180, demandBase: 180, x: 0.5, y: 0.85, supply: 0 },
    { id: 3, name: 'West', demand: 200, demandBase: 200, x: 0.12, y: 0.5, supply: 0 }
  ];
  // Total demand base 800; with ±15% fluctuation ~500-900 MW
  let substations = []; // { key: 'S0', x: 0..1, y: 0..1 }
  let nextSubstationId = 0;
  let placingSubstation = false;
  // Edges (undirected): { a:'R'|'C0'|'S0', b:'R'|'C0'|'S0', capacityMW, flowMW, faultedUntil? }
  let lines = [];
  let dragFrom = null; // { x, y, key }
  let dragTo = null;   // { x, y }

  // Particles
  let neutronParticles = [];
  let steamParticles = [];
  let sparkParticles = [];

  // Audio
  let audioCtx = null;
  let alarmOsc = null;
  let humGain = null;

  // DOM
  const timerDisplay = document.getElementById('timer-display');
  const scoreDisplay = document.getElementById('score-display');
  const matchDisplay = document.getElementById('match-display');
  const statusBadge = document.getElementById('status-badge');
  const tempValue = document.getElementById('temp-value');
  const pressureValue = document.getElementById('pressure-value');
  const powerValue = document.getElementById('power-value');
  const rodsSlider = document.getElementById('rods-slider');
  const coolantSlider = document.getElementById('coolant-slider');
  const rodsValueSpan = document.getElementById('rods-value');
  const coolantValueSpan = document.getElementById('coolant-value');
  const scramBtn = document.getElementById('scram-btn');
  const fullscreenBtn = document.getElementById('fullscreen-btn');
  const overlay = document.getElementById('overlay');
  const gameoverOverlay = document.getElementById('gameover-overlay');
  const startBtn = document.getElementById('start-btn');
  const restartBtn = document.getElementById('restart-btn');
  const highScoresList = document.getElementById('high-scores-list');
  const citiesStatsEl = document.getElementById('cities-stats');
  const gridHint = document.getElementById('grid-hint');
  const creditsDisplay = document.getElementById('credits-display');
  const substationBtn = document.getElementById('substation-btn');
  const tutorialOverlay = document.getElementById('tutorial-overlay');
  const tutorialBtn = document.getElementById('tutorial-btn');
  const tutorialText = document.getElementById('tutorial-text');
  const tutorialNext = document.getElementById('tutorial-next');
  const tutorialSkip = document.getElementById('tutorial-skip');
  const tutorialDontShow = document.getElementById('tutorial-dontshow');

  const gaugeTemp = document.getElementById('gauge-temp');
  const gaugePressure = document.getElementById('gauge-pressure');
  const gaugePower = document.getElementById('gauge-power');
  const neutronCanvas = document.getElementById('neutron-canvas');
  const gridCanvas = document.getElementById('grid-canvas');
  const eventFeed = document.getElementById('event-feed');

  // --- High scores ---
  function loadHighScores() {
    try {
      const raw = localStorage.getItem(HIGH_SCORES_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch (_) {
      return [];
    }
  }

  function saveHighScore(score) {
    const list = loadHighScores();
    list.push({ score, date: Date.now() });
    list.sort((a, b) => b.score - a.score);
    const trimmed = list.slice(0, MAX_HIGH_SCORES);
    localStorage.setItem(HIGH_SCORES_KEY, JSON.stringify(trimmed));
  }

  function renderHighScores() {
    const list = loadHighScores();
    highScoresList.innerHTML = list.length
      ? list.map((e, i) => `<li>${i + 1}. ${Math.round(e.score)}</li>`).join('')
      : '<li>No scores yet</li>';
  }

  // --- Audio ---
  function initAudio() {
    if (audioCtx) return;
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    const hum = audioCtx.createOscillator();
    hum.type = 'sine';
    hum.frequency.value = 55;
    humGain = audioCtx.createGain();
    humGain.gain.value = 0;
    hum.connect(humGain);
    humGain.connect(audioCtx.destination);
    hum.start(0);
  }

  function startHum() {
    if (!audioCtx) initAudio();
    if (humGain) humGain.gain.linearRampToValueAtTime(0.03, audioCtx.currentTime + 0.5);
  }

  function stopHum() {
    if (humGain) humGain.gain.linearRampToValueAtTime(0, audioCtx.currentTime + 0.3);
  }

  function triggerHaptics(pattern) {
    if (!('vibrate' in navigator)) return;
    try {
      navigator.vibrate(pattern);
    } catch (_) {
      // ignore
    }
  }

  function playAlarm() {
    if (!audioCtx) initAudio();
    if (alarmOsc) try { alarmOsc.stop(); } catch (_) {}
    alarmOsc = audioCtx.createOscillator();
    alarmOsc.type = 'square';
    alarmOsc.frequency.value = 440;
    const g = audioCtx.createGain();
    g.gain.value = 0.15;
    alarmOsc.connect(g);
    g.connect(audioCtx.destination);
    alarmOsc.start(0);
    alarmOsc.frequency.exponentialRampToValueAtTime(660, audioCtx.currentTime + 0.2);
    alarmOsc.stop(audioCtx.currentTime + 0.4);
    triggerHaptics([80, 40, 80, 40, 120]);
  }

  function playEventTone(type) {
    if (!audioCtx) initAudio();
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    gain.gain.setValueAtTime(0.0001, now);

    if (type === 'spike') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(740, now);
      osc.frequency.exponentialRampToValueAtTime(520, now + 0.12);
      gain.gain.exponentialRampToValueAtTime(0.12, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.18);
      triggerHaptics([30, 40, 30]);
      return;
    }

    if (type === 'leak') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(140, now);
      osc.frequency.exponentialRampToValueAtTime(90, now + 0.22);
      gain.gain.exponentialRampToValueAtTime(0.10, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.32);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.35);
      triggerHaptics([25, 25, 25]);
      return;
    }

    // fault
    osc.type = 'square';
    osc.frequency.setValueAtTime(1200, now);
    osc.frequency.exponentialRampToValueAtTime(260, now + 0.06);
    gain.gain.exponentialRampToValueAtTime(0.14, now + 0.005);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.10);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.12);
    triggerHaptics([50, 30, 50]);
  }

  function showEventToast(type, title, detail) {
    if (!eventFeed) return;
    const toast = document.createElement('div');
    toast.className = `event-toast ${type}`;
    toast.innerHTML = `<span class="tag">${title}</span>${detail}`;
    eventFeed.appendChild(toast);
    window.setTimeout(() => {
      try { toast.remove(); } catch (_) {}
    }, 3600);
  }

  function playUiError() {
    if (!audioCtx) initAudio();
    const now = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = 'square';
    osc.frequency.setValueAtTime(260, now);
    osc.frequency.exponentialRampToValueAtTime(120, now + 0.12);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.10, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.15);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start(now);
    osc.stop(now + 0.16);
    triggerHaptics([20, 30, 20]);
  }

  function clamp(v, a, b) {
    return Math.max(a, Math.min(b, v));
  }

  function canSpend(cost) {
    return scorePoints >= cost;
  }

  function spend(cost) {
    scorePoints = Math.max(0, scorePoints - cost);
    if (creditsDisplay) creditsDisplay.textContent = String(Math.round(scorePoints));
    scoreDisplay.textContent = String(Math.round(scorePoints));
  }

  // --- Grid nodes/edges helpers ---
  function cityKey(id) { return `C${id}`; }
  function nodeLabel(key) {
    if (key === 'R') return 'Core';
    if (key.startsWith('C')) {
      const id = parseInt(key.slice(1), 10);
      return cities[id]?.name || key;
    }
    return key;
  }

  function getAllNodeKeys() {
    const keys = ['R'];
    cities.forEach(c => keys.push(cityKey(c.id)));
    substations.forEach(s => keys.push(s.key));
    return keys;
  }

  function getNodePosByKey(key, w, h) {
    if (key === 'R') return { x: w * 0.5, y: h * 0.5 };
    if (key.startsWith('C')) {
      const id = parseInt(key.slice(1), 10);
      const c = cities[id];
      return { x: c.x * w, y: c.y * h };
    }
    const s = substations.find(ss => ss.key === key);
    if (s) return { x: s.x * w, y: s.y * h };
    return { x: w * 0.5, y: h * 0.5 };
  }

  function getEdgeIndex(a, b) {
    return lines.findIndex(l => (l.a === a && l.b === b) || (l.a === b && l.b === a));
  }

  function edgeOther(l, fromKey) {
    return l.a === fromKey ? l.b : l.a;
  }

  // --- Gauges (canvas) ---
  function drawGauge(canvas, value, max, color, labelColor) {
    const ctx = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    const r = Math.min(w, h) / 2 - 6;
    const cx = w / 2;
    const cy = h / 2;
    ctx.clearRect(0, 0, w, h);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0.75 * Math.PI, 2.25 * Math.PI);
    ctx.strokeStyle = '#2a3544';
    ctx.lineWidth = 8;
    ctx.stroke();
    const frac = Math.min(1, Math.max(0, value / max));
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0.75 * Math.PI, 0.75 * Math.PI + frac * 1.5 * Math.PI);
    ctx.strokeStyle = color;
    ctx.lineWidth = 6;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  function drawAllGauges() {
    const tempColor = temp >= MELTDOWN_TEMP ? '#e63946' : temp >= 900 ? '#f4a261' : '#00d4aa';
    drawGauge(gaugeTemp, temp, MAX_TEMP, tempColor, '#94a3b8');
    drawGauge(gaugePressure, pressure, MAX_PRESSURE, pressure >= RELIEF_PRESSURE ? '#f4a261' : '#00d4aa', '#94a3b8');
    drawGauge(gaugePower, power, MAX_POWER, '#00d4aa', '#94a3b8');
    tempValue.textContent = Math.round(temp);
    pressureValue.textContent = Math.round(pressure);
    powerValue.textContent = Math.round(power);
  }

  // --- Neutron particles ---
  function spawnNeutron() {
    const c = neutronCanvas;
    if (!c || !c.width) return;
    neutronParticles.push({
      x: Math.random() * c.width,
      y: c.height * 0.9,
      vx: (Math.random() - 0.5) * 2,
      vy: -2 - Math.random() * 4,
      life: 0.5 + Math.random() * 0.5,
      maxLife: 1
    });
  }

  function updateNeutrons(dt) {
    const rate = Math.max(0, Math.min(1, fissionRate / 100)) * 15;
    for (let i = 0; i < rate; i++) if (Math.random() < 0.5) spawnNeutron();
    // Turbine spin rate scales with power
    const powerFrac = Math.max(0, Math.min(1, power / MAX_POWER));
    const spinSpeed = 2 + powerFrac * 10; // rad/s
    turbineAngle += spinSpeed * dt;
    if (turbineAngle > Math.PI * 2) turbineAngle -= Math.PI * 2;
    neutronParticles = neutronParticles.filter(p => {
      p.x += p.vx;
      p.y += p.vy;
      p.life -= dt;
      return p.life > 0;
    });
  }

  function drawNeutrons() {
    const ctx = neutronCanvas.getContext('2d');
    const w = neutronCanvas.width;
    const h = neutronCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // 3D-ish reactor cutaway background
    const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
    bgGrad.addColorStop(0, '#05070b');
    bgGrad.addColorStop(0.5, '#090d13');
    bgGrad.addColorStop(1, '#050609');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const coreWidth = w * 0.42;
    const coreLeft = w * 0.06;
    const coreRight = coreLeft + coreWidth;
    const coreTop = h * 0.12;
    const coreBottom = h * 0.88;

    // Reactor vessel wall
    const vesselGrad = ctx.createLinearGradient(coreLeft - 10, 0, coreRight + 10, 0);
    vesselGrad.addColorStop(0, '#020308');
    vesselGrad.addColorStop(0.2, '#131823');
    vesselGrad.addColorStop(0.8, '#05070d');
    vesselGrad.addColorStop(1, '#000');
    ctx.fillStyle = vesselGrad;
    ctx.beginPath();
    const r = 16;
    ctx.moveTo(coreLeft - r, coreTop);
    ctx.lineTo(coreRight + r, coreTop);
    ctx.quadraticCurveTo(coreRight + r + 10, coreTop + 12, coreRight + r + 6, coreTop + 40);
    ctx.lineTo(coreRight + r + 6, coreBottom - 40);
    ctx.quadraticCurveTo(coreRight + r, coreBottom - 12, coreRight + r, coreBottom);
    ctx.lineTo(coreLeft - r, coreBottom);
    ctx.quadraticCurveTo(coreLeft - r - 8, coreBottom - 12, coreLeft - r - 6, coreBottom - 40);
    ctx.lineTo(coreLeft - r - 6, coreTop + 40);
    ctx.quadraticCurveTo(coreLeft - r, coreTop + 12, coreLeft - r, coreTop);
    ctx.closePath();
    ctx.fill();

    // Coolant pool inside
    const coolantLevel = coreBottom - h * 0.05;
    const coolantGrad = ctx.createLinearGradient(0, coreTop, 0, coolantLevel);
    const heatFrac = Math.max(0, Math.min(1, temp / MAX_TEMP));
    coolantGrad.addColorStop(0, `rgba(0, 212, 255, 0.25)`);
    coolantGrad.addColorStop(0.4, `rgba(0, 180, 220, 0.35)`);
    coolantGrad.addColorStop(1, `rgba(${80 + 140 * heatFrac}, ${220 - 40 * heatFrac}, 255, 0.55)`);
    ctx.fillStyle = coolantGrad;
    ctx.fillRect(coreLeft, coreTop + 6, coreWidth, coolantLevel - coreTop - 6);

    // Core fuel assemblies (grid of glowing rods)
    const cols = 6;
    const rows = 6;
    const rodGapX = coreWidth / (cols + 1);
    const rodGapY = (coolantLevel - coreTop - 18) / (rows + 1);
    const flux = Math.max(0, Math.min(1, fissionRate / 150));
    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const rx = coreLeft + rodGapX * (i + 1);
        const ry = coreTop + rodGapY * (j + 1);
        const rh = rodGapY * 0.9;
        const rodGrad = ctx.createLinearGradient(rx - 3, ry, rx + 3, ry + rh);
        rodGrad.addColorStop(0, `rgba(0, 240, 200, ${0.12 + flux * 0.3})`);
        rodGrad.addColorStop(0.5, `rgba(0, 180, 140, ${0.2 + flux * 0.45})`);
        rodGrad.addColorStop(1, `rgba(0, 120, 90, ${0.25 + flux * 0.55})`);
        ctx.fillStyle = rodGrad;
        ctx.fillRect(rx - 2, ry, 4, rh);
      }
    }

    // Core glow
    const glowRadius = Math.min(coreWidth * 0.7, (coolantLevel - coreTop) * 0.7);
    const glowCx = coreLeft + coreWidth * 0.52;
    const glowCy = (coreTop + coolantLevel) * 0.5;
    const glowGrad = ctx.createRadialGradient(glowCx, glowCy, 4, glowCx, glowCy, glowRadius);
    glowGrad.addColorStop(0, `rgba(0, 255, 220, ${0.25 + flux * 0.45})`);
    glowGrad.addColorStop(0.6, `rgba(0, 210, 140, ${0.08 + flux * 0.2})`);
    glowGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = glowGrad;
    ctx.globalCompositeOperation = 'screen';
    ctx.fillRect(coreLeft - 30, coreTop - 30, coreWidth + 60, coolantLevel - coreTop + 60);
    ctx.globalCompositeOperation = 'source-over';

    // Turbine housing (right side)
    const turbCx = w * 0.78;
    const turbCy = h * 0.55;
    const turbOuterR = Math.min(w, h) * 0.22;
    const turbInnerR = turbOuterR * 0.65;
    const turbGrad = ctx.createRadialGradient(turbCx - turbOuterR * 0.3, turbCy - turbOuterR * 0.3, turbInnerR * 0.1, turbCx, turbCy, turbOuterR);
    turbGrad.addColorStop(0, '#1f2933');
    turbGrad.addColorStop(0.7, '#050608');
    turbGrad.addColorStop(1, '#000000');
    ctx.fillStyle = turbGrad;
    ctx.beginPath();
    ctx.arc(turbCx, turbCy, turbOuterR, 0, Math.PI * 2);
    ctx.fill();

    // Turbine rotor + blades
    ctx.save();
    ctx.translate(turbCx, turbCy);
    ctx.rotate(turbineAngle);
    const bladeCount = 6;
    const bladeLen = turbInnerR * 0.9;
    for (let i = 0; i < bladeCount; i++) {
      const a = (Math.PI * 2 * i) / bladeCount;
      ctx.save();
      ctx.rotate(a);
      const bladeGrad = ctx.createLinearGradient(0, 0, bladeLen, 0);
      bladeGrad.addColorStop(0, 'rgba(180, 210, 220, 0.15)');
      bladeGrad.addColorStop(0.4, 'rgba(210, 230, 240, 0.9)');
      bladeGrad.addColorStop(1, 'rgba(80, 100, 120, 0.2)');
      ctx.strokeStyle = bladeGrad;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(4, 0);
      ctx.lineTo(bladeLen, 0);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // Turbine hub
    const hubGrad = ctx.createRadialGradient(turbCx - 3, turbCy - 3, 2, turbCx, turbCy, turbInnerR * 0.65);
    hubGrad.addColorStop(0, '#e5e7eb');
    hubGrad.addColorStop(0.5, '#9ca3af');
    hubGrad.addColorStop(1, '#111827');
    ctx.fillStyle = hubGrad;
    ctx.beginPath();
    ctx.arc(turbCx, turbCy, turbInnerR * 0.6, 0, Math.PI * 2);
    ctx.fill();

    // Steam duct from core to turbine
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.7)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(coreRight + 6, (coreTop + coolantLevel) * 0.5);
    ctx.bezierCurveTo(w * 0.55, h * 0.2, w * 0.65, h * 0.35, turbCx - turbOuterR * 0.9, turbCy - turbOuterR * 0.2);
    ctx.stroke();

    // Subtle top highlight
    const topHighlight = ctx.createLinearGradient(0, coreTop - 4, 0, coreTop + 12);
    topHighlight.addColorStop(0, 'rgba(255, 255, 255, 0.14)');
    topHighlight.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = topHighlight;
    ctx.fillRect(coreLeft - 22, coreTop - 4, coreWidth + 64, 16);
    neutronParticles.forEach(p => {
      const a = p.life / p.maxLife;
      ctx.fillStyle = `rgba(0, 212, 170, ${a})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // --- Steam particles (from coolant / relief) ---
  function spawnSteam(x, y) {
    steamParticles.push({
      x, y,
      vx: (Math.random() - 0.5),
      vy: -1 - Math.random() * 2,
      life: 1,
      maxLife: 1
    });
  }

  function updateSteam(dt) {
    if (pressure >= RELIEF_PRESSURE - 5 && Math.random() < 0.3) {
      const c = neutronCanvas;
      if (c && c.width) spawnSteam(c.width / 2 + (Math.random() - 0.5) * 40, c.height * 0.5);
    }
    steamParticles = steamParticles.filter(p => {
      p.x += p.vx;
      p.y += p.vy;
      p.life -= dt * 0.8;
      return p.life > 0;
    });
  }

  function drawSteam() {
    const ctx = neutronCanvas.getContext('2d');
    steamParticles.forEach(p => {
      const a = p.life / p.maxLife * 0.4;
      ctx.fillStyle = `rgba(200, 220, 240, ${a})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  // --- Reactor physics ---
  function xenonNoise() {
    xenonOffset += (Math.random() - 0.5) * 0.5;
    xenonOffset = Math.max(-5, Math.min(5, xenonOffset));
    return xenonOffset;
  }

  function stepReactorPhysics(dt) {
    if (meltdown) return;
    const rodVal = rods;
    fissionRate = 120 - (rodVal * 0.9) + xenonNoise();
    fissionRate = Math.max(0, fissionRate);

    const tempFrac = temp / 1200;
    const leakFactor = simNow < coolantLeakUntil ? 0.5 : 1;
    const effectiveCoolant = coolant * leakFactor;
    const coolantFrac = (effectiveCoolant / 100) * 0.8;
    power = fissionRate * (1 - tempFrac) * coolantFrac;
    power = Math.max(0, Math.min(MAX_POWER, power));

    // Calibrated so ~50% rods + 50% coolant gives equilibrium near 350°C
    const dTemp = (power * 0.008 - (effectiveCoolant / 100) * 0.33 - PASSIVE_COOL) * (dt / 0.016);
    if (scramActive) {
      temp -= 0.08 * (dt / 0.016);
      temp = Math.max(280, temp);
    } else {
      temp += dTemp;
    }
    temp = Math.max(0, Math.min(MAX_TEMP, temp));

    const tempDelta = Math.max(0, dTemp);
    pressure += tempDelta * 2 - 0.1 * (effectiveCoolant / 100) * (dt / 0.016);
    if (pressure >= RELIEF_PRESSURE) pressure = RELIEF_PRESSURE;
    pressure = Math.max(0, Math.min(MAX_PRESSURE, pressure));

    if (temp >= MELTDOWN_TEMP) {
      meltdown = true;
      playAlarm();
    }
  }

  // --- Grid: demand fluctuation ±15% per 20s ---
  function updateDemand(now) {
    const ramp = clamp((now - gameStartTime) / STARTUP_RAMP_MS, 0, 1);
    const t = now / 20000;
    cities.forEach((c, i) => {
      // Easier startup: lower baseline + gentler oscillation.
      // Harder peaks later: increased volatility.
      const baseScale = 0.78 + 0.22 * ramp; // starts at 78% of base, ramps to 100%
      const amp = 0.10 + 0.10 * ramp; // 10% -> 20%
      const noise = 0.03 + 0.04 * ramp; // 3% -> 7%
      const wave = Math.sin(t + i * 1.5) * amp + (Math.random() - 0.5) * noise;
      c.demand = Math.round(c.demandBase * baseScale * (1 + wave));
      c.demand = Math.max(100, Math.min(400, c.demand));
    });
    if (now < demandSpikeUntil && demandSpikeCityId >= 0) {
      // Harder late-game spikes
      const spike = 200 + Math.round(100 * clamp((now - gameStartTime) / (GAME_DURATION_MS * 0.7), 0, 1));
      cities[demandSpikeCityId].demand += spike;
    }
    totalDemand = cities.reduce((s, c) => s + c.demand, 0);
  }

  // --- Grid: routing (Dijkstra with congestion) ---
  function edgeWeight(edgeIdx, fromKey) {
    const l = lines[edgeIdx];
    const toKey = edgeOther(l, fromKey);
    const aPos = getNodePosByKey(fromKey, gridW, gridH);
    const bPos = getNodePosByKey(toKey, gridW, gridH);
    const dx = aPos.x - bPos.x;
    const dy = aPos.y - bPos.y;
    const diag = Math.max(1, Math.hypot(gridW, gridH));
    const dist = Math.hypot(dx, dy) / diag; // 0..~1
    const util = l.capacityMW > 0 ? clamp(l.flowMW / l.capacityMW, 0, 1) : 0;
    // Prefer shorter lines; avoid congested ones
    return 0.6 + dist * 1.8 + util * util * 4.0;
  }

  function dijkstraPath(sourceKey, targetKey) {
    const nodes = getAllNodeKeys();
    /** @type {Record<string, number>} */
    const dist = {};
    /** @type {Record<string, string|null>} */
    const prev = {};
    /** @type {Record<string, number|null>} */
    const prevEdge = {};
    const unvisited = new Set(nodes);

    nodes.forEach(k => {
      dist[k] = Infinity;
      prev[k] = null;
      prevEdge[k] = null;
    });
    dist[sourceKey] = 0;

    function popMin() {
      let best = null;
      let bestD = Infinity;
      for (const k of unvisited) {
        const d = dist[k];
        if (d < bestD) { bestD = d; best = k; }
      }
      if (best === null) return null;
      unvisited.delete(best);
      return best;
    }

    while (unvisited.size) {
      const u = popMin();
      if (!u) break;
      if (u === targetKey) break;
      if (!Number.isFinite(dist[u])) break;

      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (simNow < (l.faultedUntil || 0)) continue;
        if (!(l.a === u || l.b === u)) continue;
        const residual = l.capacityMW - l.flowMW;
        if (residual < 1) continue;
        const v = edgeOther(l, u);
        if (!unvisited.has(v)) continue;
        const alt = dist[u] + edgeWeight(i, u);
        if (alt < dist[v]) {
          dist[v] = alt;
          prev[v] = u;
          prevEdge[v] = i;
        }
      }
    }

    if (!Number.isFinite(dist[targetKey])) return null;
    /** @type {number[]} */
    const pathEdges = [];
    let cur = targetKey;
    while (cur !== sourceKey) {
      const eIdx = prevEdge[cur];
      const p = prev[cur];
      if (eIdx === null || p === null) return null;
      pathEdges.push(eIdx);
      cur = p;
    }
    pathEdges.reverse();
    return pathEdges;
  }

  function routePower() {
    cities.forEach(c => { c.supply = 0; });
    lines.forEach(l => { l.flowMW = 0; });

    let available = power;
    const order = [...cities].sort((a, b) => b.demand - a.demand);

    for (const c of order) {
      let need = c.demand;
      let guard = 0;
      while (need > 0.5 && available > 0.5 && guard < 12) {
        guard++;
        const path = dijkstraPath('R', cityKey(c.id));
        if (!path || path.length === 0) break;
        let bottleneck = Infinity;
        for (const eIdx of path) {
          const l = lines[eIdx];
          bottleneck = Math.min(bottleneck, l.capacityMW - l.flowMW);
        }
        if (!Number.isFinite(bottleneck) || bottleneck < 1) break;
        const send = Math.min(need, available, bottleneck);
        if (send <= 0) break;
        for (const eIdx of path) lines[eIdx].flowMW += send;
        c.supply += send;
        need -= send;
        available -= send;
      }
    }

    totalSupply = cities.reduce((s, c) => s + c.supply, 0);
    gridMatchPercent = totalDemand > 0 ? totalSupply / totalDemand : 1;
  }

  // --- Sparks on overload ---
  function updateSparks(dt) {
    lines.forEach(l => {
      const util = l.capacityMW > 0 ? (l.flowMW / l.capacityMW) : 0;
      if (util > 0.98 && Math.random() < 0.1) {
        sparkParticles.push({
          lineIndex: lines.indexOf(l),
          t: 0,
          maxT: 0.3
        });
      }
    });
    sparkParticles = sparkParticles.filter(p => {
      p.t += dt;
      return p.t < p.maxT;
    });
  }

  // --- Events (every 30 seconds) ---
  function triggerScheduledEvent(now) {
    if (now < nextEventAt) return;
    nextEventAt = now + 30000;

    /** @type {Array<'spike'|'leak'|'fault'>} */
    const pool = ['spike', 'leak', 'fault'];
    // If no lines exist, avoid selecting a fault event.
    if (lines.length === 0) pool.splice(pool.indexOf('fault'), 1);

    const pick = pool[Math.floor(Math.random() * pool.length)];
    if (pick === 'spike') {
      demandSpikeCityId = Math.floor(Math.random() * cities.length);
      demandSpikeUntil = now + 10000;
      showEventToast('spike', 'DEMAND SPIKE', `+200 MW at ${cities[demandSpikeCityId].name} (10s)`); 
      playEventTone('spike');
      return;
    }

    if (pick === 'leak') {
      coolantLeakUntil = now + 15000;
      showEventToast('leak', 'COOLANT LEAK', '-50% cooling efficiency (15s)');
      playEventTone('leak');
      return;
    }

    // fault
    if (lines.length > 0) {
      const idx = Math.floor(Math.random() * lines.length);
      const line = lines[idx];
      line.faultedUntil = now + 15000;
      gridFaultUntil = line.faultedUntil;
      gridFaultLineId = idx;
      showEventToast('fault', 'GRID FAULT', `Link ${nodeLabel(line.a)} ↔ ${nodeLabel(line.b)} offline (15s)`);
      playEventTone('fault');
    }
  }

  // --- Grid canvas: nodes + edges ---
  function hitTestNodeKey(x, y, width, height) {
    const R_REACTOR = 28;
    const R_CITY = 28;
    const R_SUB = 22;
    const rx = width * 0.5;
    const ry = height * 0.5;
    if ((x - rx) ** 2 + (y - ry) ** 2 <= R_REACTOR * R_REACTOR) return 'R';
    for (let i = 0; i < cities.length; i++) {
      const cx = cities[i].x * width;
      const cy = cities[i].y * height;
      if ((x - cx) ** 2 + (y - cy) ** 2 <= R_CITY * R_CITY) return cityKey(i);
    }
    for (const s of substations) {
      const sx = s.x * width;
      const sy = s.y * height;
      if ((x - sx) ** 2 + (y - sy) ** 2 <= R_SUB * R_SUB) return s.key;
    }
    return null;
  }

  function drawGrid() {
    const ctx = gridCanvas.getContext('2d');
    const w = gridCanvas.width;
    const h = gridCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Grid lines (connections)
    lines.forEach((l, idx) => {
      const aPos = getNodePosByKey(l.a, w, h);
      const bPos = getNodePosByKey(l.b, w, h);
      const faulted = simNow < (l.faultedUntil || 0);
      const util = l.capacityMW > 0 ? (l.flowMW / l.capacityMW) : 0;
      const overload = util > 0.95;
      const baseColor = faulted ? '#e63946' : overload ? '#ef4444' : util > 0.7 ? '#f4a261' : '#2a3544';
      const flowColor = overload ? '#ef4444' : util > 0.7 ? '#f4a261' : '#00d4aa';
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 3 + Math.sqrt(clamp(util, 0, 1)) * 5;
      if (faulted) ctx.setLineDash([8, 6]);
      ctx.beginPath();
      ctx.moveTo(aPos.x, aPos.y);
      ctx.lineTo(bPos.x, bPos.y);
      ctx.stroke();
      ctx.setLineDash([]);

      if (!faulted) {
        ctx.strokeStyle = flowColor;
        const frac = clamp(util, 0, 1);
        ctx.lineWidth = 2;
        ctx.setLineDash([10, 10]);
        ctx.lineDashOffset = -simNow / 30;
        ctx.beginPath();
        ctx.moveTo(aPos.x, aPos.y);
        ctx.lineTo(aPos.x + (bPos.x - aPos.x) * frac, aPos.y + (bPos.y - aPos.y) * frac);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      const spark = sparkParticles.find(s => s.lineIndex === idx);
      if (spark) {
        const t = spark.t / spark.maxT;
        const sx = aPos.x + (bPos.x - aPos.x) * (0.3 + 0.4 * Math.random());
        const sy = aPos.y + (bPos.y - aPos.y) * (0.3 + 0.4 * Math.random());
        ctx.fillStyle = `rgba(255, 200, 100, ${1 - t})`;
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    // Drag preview
    if (dragFrom && dragTo) {
      ctx.strokeStyle = 'rgba(0, 212, 170, 0.6)';
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(dragFrom.x, dragFrom.y);
      ctx.lineTo(dragTo.x, dragTo.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Reactor node
    const reactorPos = getNodePosByKey('R', w, h);
    ctx.fillStyle = meltdown ? '#e63946' : '#1a1f28';
    ctx.strokeStyle = '#00d4aa';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(reactorPos.x, reactorPos.y, 26, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#00d4aa';
    ctx.font = '10px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('CORE', reactorPos.x, reactorPos.y + 4);

    // City skylines + nodes
    cities.forEach((c, i) => {
      const pos = getNodePosByKey(cityKey(i), w, h);
      const powered = c.supply >= c.demand * 0.98;

      // Pulsing skyline behind city
      const supplyFrac = Math.max(0, Math.min(1, c.supply / Math.max(1, c.demand)));
      const pulse = 0.5 + 0.4 * Math.sin(simNow / 500 + i * 1.3);
      const alpha = 0.15 + 0.25 * supplyFrac + 0.15 * pulse;
      const baseH = 10 + 14 * supplyFrac;
      const baseY = pos.y + 22;
      ctx.fillStyle = `rgba(15, 30, 40, ${alpha})`;
      ctx.strokeStyle = `rgba(56, 189, 248, ${0.3 + 0.3 * supplyFrac})`;
      ctx.lineWidth = 1;
      for (let b = -3; b <= 3; b++) {
        const bw = 5 + ((b + 3) % 3);
        const bh = baseH + (Math.abs(b) % 3) * 6 * supplyFrac;
        const bx = pos.x + b * (bw + 1);
        ctx.beginPath();
        ctx.rect(bx - bw / 2, baseY - bh, bw, bh);
        ctx.fill();
        ctx.stroke();
      }

      // City node
      ctx.fillStyle = powered ? '#1a2e1a' : '#2e1a1a';
      ctx.strokeStyle = powered ? '#22c55e' : '#ef4444';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(pos.x, pos.y, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#e2e8f0';
      ctx.font = '9px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(c.name, pos.x, pos.y + 3);
    });

    // Substations
    substations.forEach((s) => {
      const p = getNodePosByKey(s.key, w, h);
      const glow = 0.5 + 0.5 * Math.sin(simNow / 400);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = `rgba(0, 212, 170, ${0.10 + 0.12 * glow})`;
      ctx.strokeStyle = `rgba(0, 212, 170, ${0.5 + 0.3 * glow})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(-14, -14, 28, 28);
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      ctx.fillStyle = 'rgba(226, 232, 240, 0.9)';
      ctx.font = '8px monospace';
      ctx.textAlign = 'center';
      ctx.fillText('SUB', p.x, p.y + 30);
    });
  }

  // --- Grid mouse ---
  function getGridMouse(e) {
    const rect = gridCanvas.getBoundingClientRect();
    const scaleX = gridCanvas.width / rect.width;
    const scaleY = gridCanvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  gridCanvas.addEventListener('mousedown', (e) => {
    if (gameState !== 'running') return;
    const p = getGridMouse(e);
    if (placingSubstation) return;
    const key = hitTestNodeKey(p.x, p.y, gridCanvas.width, gridCanvas.height);
    if (key) {
      dragFrom = { x: p.x, y: p.y, key };
      dragTo = { x: p.x, y: p.y };
    }
  });

  gridCanvas.addEventListener('mousemove', (e) => {
    if (gameState !== 'running') return;
    const p = getGridMouse(e);
    if (dragFrom) {
      dragTo = { x: p.x, y: p.y };
    }
  });

  gridCanvas.addEventListener('mouseup', (e) => {
    if (gameState !== 'running') return;
    const p = getGridMouse(e);
    if (placingSubstation) {
      if (!canSpend(SUBSTATION_COST)) {
        showEventToast('fault', 'INSUFFICIENT', `Need ${SUBSTATION_COST} credits for substation`);
        playUiError();
        return;
      }
      const key = `S${nextSubstationId++}`;
      substations.push({
        key,
        x: clamp(p.x / gridCanvas.width, 0.06, 0.94),
        y: clamp(p.y / gridCanvas.height, 0.10, 0.90)
      });
      spend(SUBSTATION_COST);
      placingSubstation = false;
      if (substationBtn) substationBtn.classList.remove('active');
      if (gridHint) gridHint.textContent = 'Drag between nodes to build/upgrade lines (300 MW each). Costs credits.';
      showEventToast('leak', 'SUBSTATION', `Placed ${key}`);
      return;
    }

    if (!dragFrom) return;
    const toKey = hitTestNodeKey(p.x, p.y, gridCanvas.width, gridCanvas.height);
    if (toKey && toKey !== dragFrom.key) {
      const idx = getEdgeIndex(dragFrom.key, toKey);
      if (idx >= 0) {
        if (!canSpend(LINE_UPGRADE_COST)) {
          showEventToast('fault', 'INSUFFICIENT', `Need ${LINE_UPGRADE_COST} credits to upgrade line`);
          playUiError();
        } else {
          lines[idx].capacityMW += LINE_CAPACITY_MW;
          spend(LINE_UPGRADE_COST);
          showEventToast('spike', 'UPGRADE', `+${LINE_CAPACITY_MW} MW capacity`);
        }
      } else {
        if (!canSpend(LINE_BUILD_COST)) {
          showEventToast('fault', 'INSUFFICIENT', `Need ${LINE_BUILD_COST} credits to build line`);
          playUiError();
        } else {
          lines.push({ a: dragFrom.key, b: toKey, capacityMW: LINE_CAPACITY_MW, flowMW: 0 });
          spend(LINE_BUILD_COST);
          showEventToast('spike', 'NEW LINE', `${LINE_CAPACITY_MW} MW link built`);
        }
      }
    }
    dragFrom = null;
    dragTo = null;
  });

  gridCanvas.addEventListener('mouseleave', () => {
    dragFrom = null;
    dragTo = null;
  });

  // --- UI bindings ---
  rodsSlider.addEventListener('input', () => {
    rods = parseInt(rodsSlider.value, 10);
    rodsValueSpan.textContent = rods;
  });
  coolantSlider.addEventListener('input', () => {
    coolant = parseInt(coolantSlider.value, 10);
    coolantValueSpan.textContent = coolant;
  });

  scramBtn.addEventListener('click', () => {
    if (gameState !== 'running') return;
    scramActive = true;
    rods = 100;
    coolant = 100;
    rodsSlider.value = 100;
    coolantSlider.value = 100;
    rodsValueSpan.textContent = '100';
    coolantValueSpan.textContent = '100';
    triggerHaptics([40, 40, 40]);
    setTimeout(() => { scramActive = false; }, 8000);
  });

  fullscreenBtn.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(() => {});
      document.getElementById('app').classList.add('fullscreen');
    } else {
      document.exitFullscreen();
      document.getElementById('app').classList.remove('fullscreen');
    }
  });

  if (substationBtn) {
    substationBtn.addEventListener('click', () => {
      if (gameState !== 'running') return;
      placingSubstation = !placingSubstation;
      substationBtn.classList.toggle('active', placingSubstation);
      if (gridHint) {
        gridHint.textContent = placingSubstation
          ? `Click to place a substation (-${SUBSTATION_COST} credits). Esc to cancel.`
          : 'Drag between nodes to build/upgrade lines (300 MW each). Costs credits.';
      }
    });
  }

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && placingSubstation) {
      placingSubstation = false;
      if (substationBtn) substationBtn.classList.remove('active');
      if (gridHint) gridHint.textContent = 'Drag between nodes to build/upgrade lines (300 MW each). Costs credits.';
    }
  });

  function showMenu() {
    overlay.classList.remove('hidden');
    gameoverOverlay.classList.add('hidden');
    renderHighScores();
    try {
      if (!localStorage.getItem(TUTORIAL_SEEN_KEY)) openTutorial();
    } catch (_) {
      // ignore
    }
  }

  const tutorialSteps = [
    'Welcome, Operator. Your job is to keep the grid supplied without overheating the core.',
    'Reactor (left): Control Rods reduce fission. Coolant Pumps remove heat. Keep TEMP under 1100°C.',
    'Grid (right): Power must reach cities through lines. Drag between nodes to build/upgrade links (costs credits).',
    'Substations: Click “ADD SUBSTATION”, then click the map to place one (costs credits). Use it to route around congestion/faults.',
    'Events: Every 30s a random event hits (demand spike, coolant leak, grid fault). Respond fast.',
    'Goal: Survive 10 minutes. Keep grid match above 95% as much as possible.'
  ];
  let tutorialIndex = 0;

  function openTutorial() {
    tutorialIndex = 0;
    if (tutorialDontShow) tutorialDontShow.checked = false;
    if (tutorialText) tutorialText.textContent = tutorialSteps[tutorialIndex];
    if (tutorialOverlay) tutorialOverlay.classList.remove('hidden');
  }

  function closeTutorial(markSeen) {
    if (tutorialOverlay) tutorialOverlay.classList.add('hidden');
    if (markSeen) {
      try { localStorage.setItem(TUTORIAL_SEEN_KEY, '1'); } catch (_) {}
    }
  }

  function advanceTutorial() {
    tutorialIndex++;
    if (tutorialIndex >= tutorialSteps.length) {
      closeTutorial(tutorialDontShow?.checked);
      return;
    }
    if (tutorialText) tutorialText.textContent = tutorialSteps[tutorialIndex];
    if (tutorialNext) tutorialNext.textContent = tutorialIndex === tutorialSteps.length - 1 ? 'DONE' : 'NEXT';
  }

  if (tutorialBtn) tutorialBtn.addEventListener('click', () => openTutorial());
  if (tutorialSkip) tutorialSkip.addEventListener('click', () => closeTutorial(tutorialDontShow?.checked));
  if (tutorialNext) tutorialNext.addEventListener('click', () => advanceTutorial());

  function startGame() {
    overlay.classList.add('hidden');
    gameState = 'running';
    gameStartTime = performance.now();
    lastPhysicsTime = gameStartTime;
    lastUptimeUpdate = gameStartTime;
    // Easier startup defaults
    rods = 50;
    coolant = 50;
    temp = 320;
    pressure = 155;
    xenonOffset = 0;
    scramActive = false;
    meltdown = false;
    demandSpikeUntil = 0;
    demandSpikeCityId = -1;
    coolantLeakUntil = 0;
    gridFaultUntil = 0;
    gridFaultLineId = -1;
    nextEventAt = gameStartTime + 30000;
    uptimeAccum = 0;
    scorePoints = STARTING_CREDITS;
    // Start with basic infrastructure: one line to each city
    lines = cities.map(c => ({ a: 'R', b: cityKey(c.id), capacityMW: LINE_CAPACITY_MW, flowMW: 0 }));
    substations = [];
    nextSubstationId = 0;
    placingSubstation = false;
    if (substationBtn) substationBtn.classList.remove('active');
    if (gridHint) gridHint.textContent = 'Drag between nodes to build/upgrade lines (300 MW each). Costs credits.';
    neutronParticles = [];
    steamParticles = [];
    sparkParticles = [];
    rodsSlider.value = 50;
    coolantSlider.value = 50;
    rodsValueSpan.textContent = '50';
    coolantValueSpan.textContent = '50';
    cities.forEach(c => {
      c.demand = c.demandBase;
      c.supply = 0;
    });
    scoreDisplay.textContent = String(STARTING_CREDITS);
    if (creditsDisplay) creditsDisplay.textContent = String(STARTING_CREDITS);
    startHum();
  }

  function endGame(reason, title) {
    gameState = 'gameover';
    stopHum();
    const score = Math.round(scorePoints);
    saveHighScore(score);
    document.getElementById('gameover-title').textContent = title || 'GAME OVER';
    document.getElementById('gameover-message').textContent = reason || '';
    document.getElementById('final-score').textContent = score;
    gameoverOverlay.classList.remove('hidden');
  }

  startBtn.addEventListener('click', () => {
    initAudio();
    startGame();
  });

  restartBtn.addEventListener('click', () => {
    startGame();
  });

  // --- Resize ---
  function resizeCanvases() {
    const nw = neutronCanvas.parentElement.clientWidth;
    const nh = neutronCanvas.parentElement.clientHeight;
    if (neutronCanvas.width !== nw || neutronCanvas.height !== nh) {
      neutronCanvas.width = nw;
      neutronCanvas.height = nh;
    }
    const gw = gridCanvas.parentElement.clientWidth;
    const gh = gridCanvas.parentElement.clientHeight;
    if (gridCanvas.width !== gw || gridCanvas.height !== gh) {
      gridCanvas.width = gw;
      gridCanvas.height = gh;
    }
    gridW = Math.max(1, gridCanvas.width);
    gridH = Math.max(1, gridCanvas.height);
  }

  window.addEventListener('resize', resizeCanvases);

  // --- Main loop (60fps) ---
  function tick(now) {
    resizeCanvases();

    if (gameState === 'running') {
      simNow = now;
      const dt = Math.min(0.05, (now - lastPhysicsTime) / 1000);
      lastPhysicsTime = now;

      stepReactorPhysics(dt);
      updateDemand(now);
      routePower();
      updateSparks(dt);
      updateNeutrons(dt);
      updateSteam(dt);
      triggerScheduledEvent(now);

      const elapsed = now - gameStartTime;
      const remaining = (GAME_DURATION_MS - elapsed) / 1000;
      const efficiency = totalDemand > 0 ? Math.min(1, totalSupply / totalDemand) : 0;
      if (remaining <= 0) {
        endGame('You survived 10 minutes.', 'VICTORY');
        gameState = 'gameover';
      }
      if (meltdown) {
        endGame('Core meltdown. Containment lost.', 'MELTDOWN');
        gameState = 'gameover';
      }

      const matchOk = gridMatchPercent >= TARGET_MATCH;
      if (matchOk) uptimeAccum += now - lastUptimeUpdate;
      lastUptimeUpdate = now;

      // Earn credits by actually delivering power to towns.
      const ramp = clamp((now - gameStartTime) / STARTUP_RAMP_MS, 0, 1);
      const earnRate = CREDIT_PER_MW_SECOND_EARLY + (CREDIT_PER_MW_SECOND_LATE - CREDIT_PER_MW_SECOND_EARLY) * ramp;
      scorePoints += totalSupply * dt * earnRate;
      scorePoints = Math.max(0, scorePoints);

      timerDisplay.textContent = `${Math.floor(remaining / 60)}:${String(Math.floor(remaining % 60)).padStart(2, '0')}`;
      scoreDisplay.textContent = `${Math.round(scorePoints)}`;
      if (creditsDisplay) creditsDisplay.textContent = `${Math.round(scorePoints)}`;
      matchDisplay.textContent = `${Math.round(gridMatchPercent * 100)}%`;

      const leakActive = now < coolantLeakUntil;
      const spikeActive = now < demandSpikeUntil;
      const faultActive = lines.some(l => now < (l.faultedUntil || 0));
      statusBadge.textContent = meltdown ? 'MELTDOWN'
        : scramActive ? 'SCRAM'
        : faultActive ? 'GRID FAULT'
        : leakActive ? 'COOLANT LEAK'
        : spikeActive ? 'DEMAND SPIKE'
        : !matchOk ? 'UNDER'
        : 'ONLINE';
      statusBadge.className = 'status-badge' + (meltdown ? ' meltdown' : !matchOk ? ' blackout' : '');
    }

    drawAllGauges();
    drawNeutrons();
    drawSteam();
    drawGrid();

    citiesStatsEl.innerHTML = cities.map(c => {
      const ok = c.supply >= c.demand * 0.98;
      return `<span class="city-stat ${ok ? 'powered' : 'blackout'}">${c.name}: ${c.supply}/${c.demand} MW</span>`;
    }).join('');

    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
  resizeCanvases();
  showMenu();

  // PWA: service worker
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
})();
