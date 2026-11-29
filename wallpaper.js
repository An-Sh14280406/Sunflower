(() => {
  'use strict';

  const DATA = window.PORTRAIT_DATA;
  if (!DATA || !DATA.cells) {
    console.error('Portrait data missing.');
    return;
  }

  // Region identifiers matching portrait-data.js
  const R_HAIR    = 1;
  const R_FACE    = 2;
  const R_EYE_L   = 3;
  const R_EYE_R   = 4;
  const R_HAND    = 5;
  const R_BODY    = 6;
  const R_STICKER = 7;

  const COLS = DATA.cols;
  const ROWS = DATA.rows;
  const SRC_W = DATA.srcW;
  const SRC_H = DATA.srcH;
  const CELL_W = SRC_W / COLS;
  const CELL_H = SRC_H / ROWS;
  const RAMP = DATA.ramp;
  const RAMP_LEN = RAMP.length;
  const FALL_GLYPHS = ['.', ':', ',', ';', '-', '~', '+', '*', '!', '?'];
  const LID_SKIN_RAMP = [4, 6, 7, 8, 9, 12, 13, 14, 15]; // smooth skin texture chars: ;-~=+*#%@0

  const FACE_CX = DATA.faceCenter[0] * SRC_W;
  const FACE_CY = DATA.faceCenter[1] * SRC_H;
  const EYE_MID_X = ((DATA.eyes.left.cx + DATA.eyes.right.cx) * 0.5) * SRC_W;
  const EYE_MID_Y = ((DATA.eyes.left.cy + DATA.eyes.right.cy) * 0.5) * SRC_H;

  // Timeline constants (seconds)
  const PHASE1_END = 5.0;     // 0–5s: top-to-bottom portrait materialization
  const REVEAL_END = 7.0;     // 5–7s: 2-second full portrait reveal hold
  const ZOOM_END   = 10.4;    // 7–10.4s: smooth cinematic zoom toward face

  // Canvas setup
  const canvas = document.getElementById('wallpaper');
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

  // Offscreen lightweight bloom canvas (1/4 resolution) for subtle silver-white highlight glow
  const glowCanvas = document.createElement('canvas');
  const glowCtx = glowCanvas.getContext('2d', { alpha: true });

  // Monochrome / cool-silver palette buckets (16 levels, pure black background)
  const BUCKETS = 16;
  const PALETTE = new Array(BUCKETS);
  for (let i = 0; i < BUCKETS; i++) {
    const t = i / (BUCKETS - 1);
    const v = Math.round(32 + t * 223);
    const r = Math.min(255, Math.round(v * (0.97 + 0.03 * t)));
    const g = Math.min(255, Math.round(v * (0.985 + 0.015 * t)));
    const b = Math.min(255, Math.round(v + (t > 0.65 ? (t - 0.65) * 10 : 0)));
    PALETTE[i] = `rgb(${r},${g},${b})`;
  }

  // Deterministic pseudo-random helper
  function hash01(n) {
    const s = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function smoothstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function smootherstep(edge0, edge1, x) {
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * t * (t * (t * 6 - 15) + 10);
  }

  // =========================================================================
  // CELL STORAGE (Typed arrays for zero-GC 60 FPS performance)
  // =========================================================================
  const rawCells = DATA.cells;
  const N = rawCells.length;

  const baseX       = new Float32Array(N);
  const baseY       = new Float32Array(N);
  const baseIdx     = new Uint8Array(N);
  const baseLum     = new Uint8Array(N);
  const regionArr   = new Uint8Array(N);
  const hairWeight  = new Float32Array(N);
  const hairStrand  = new Uint8Array(N);
  const hairZone    = new Uint8Array(N);
  const eyeU        = new Float32Array(N);
  const eyeV        = new Float32Array(N);

  const seedA       = new Float32Array(N);
  const seedB       = new Float32Array(N);
  const seedC       = new Float32Array(N);

  const spawnTime   = new Float32Array(N);
  const lockTime    = new Float32Array(N);
  const fallStartY  = new Float32Array(N);
  const fallDriftX  = new Float32Array(N);
  const floatHold   = new Float32Array(N);

  const curOffX     = new Float32Array(N);
  const curOffY     = new Float32Array(N);
  const curVelX     = new Float32Array(N);
  const curVelY     = new Float32Array(N);

  for (let i = 0; i < N; i++) {
    const cell = rawCells[i];
    const col = cell[0];
    const row = cell[1];
    const idx = cell[2];
    const lum = cell[3];
    const reg = cell[4];
    const hw  = cell[5] / 100;
    const hs  = cell[6];
    const hz  = cell[7];
    const uOrEdge = cell[8];
    const vInt    = cell[9];

    baseX[i]      = (col + 0.5) * CELL_W;
    baseY[i]      = (row + 0.5) * CELL_H;
    baseIdx[i]    = idx;
    baseLum[i]    = lum;
    regionArr[i]  = reg;
    hairWeight[i] = hw;
    hairStrand[i] = hs;
    hairZone[i]   = hz;

    if (reg === R_EYE_L || reg === R_EYE_R) {
      eyeU[i] = uOrEdge / 100;
      eyeV[i] = vInt / 100;
    }

    const r1 = hash01(i * 1.13 + row * 7.3 + col * 3.1);
    const r2 = hash01(i * 2.71 + col * 11.9 + row * 1.7);
    const r3 = hash01(i * 4.37 + row * 5.9 + col * 13.3);
    seedA[i] = r1;
    seedB[i] = r2;
    seedC[i] = r3;

    // Top-to-bottom progressive materialization
    const rowFrac = row / (ROWS - 1);
    const colWave = Math.sin(col * 0.08 + row * 0.04) * 0.15 + (r1 - 0.5) * 0.22;
    const targetT = 0.55 + rowFrac * 4.1 + colWave;
    const fallDur = 0.55 + r2 * 0.65;

    lockTime[i]   = clamp(targetT, 0.32, PHASE1_END - 0.06);
    spawnTime[i]  = Math.max(0.02, lockTime[i] - fallDur);
    fallStartY[i] = -(110 + r3 * 220 + (1 - rowFrac) * 50);
    fallDriftX[i] = (r1 - 0.5) * 52;
    floatHold[i]  = r3 > 0.77 ? (0.12 + (r3 - 0.77) * 0.68) : 0;
  }

  // Pre-allocated bucket draw buffers
  const bucketChar = Array.from({ length: BUCKETS }, () => new Uint8Array(N));
  const bucketX    = Array.from({ length: BUCKETS }, () => new Float32Array(N));
  const bucketY    = Array.from({ length: BUCKETS }, () => new Float32Array(N));
  const bucketCnt  = new Int32Array(BUCKETS);

  const glowChar = new Uint8Array(N);
  const glowX    = new Float32Array(N);
  const glowY    = new Float32Array(N);
  const glowAlpha = new Float32Array(N);
  let glowCnt = 0;

  // =========================================================================
  // VIEWPORT & CAMERA SYSTEM (Face & Peace Sign Framing + Responsive Fit)
  // =========================================================================
  let vw = window.innerWidth;
  let vh = window.innerHeight;
  let dpr = Math.min(window.devicePixelRatio || 1, 2);

  const camera = {
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    baseScale: 1,
    baseOffsetX: 0,
    baseOffsetY: 0,
    zoomProgress: 0,

    resize() {
      vw = window.innerWidth;
      vh = window.innerHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);

      canvas.width = Math.round(vw * dpr);
      canvas.height = Math.round(vh * dpr);
      canvas.style.width = vw + 'px';
      canvas.style.height = vh + 'px';

      glowCanvas.width = Math.max(1, Math.round(vw * 0.28));
      glowCanvas.height = Math.max(1, Math.round(vh * 0.28));

      // Cleanly center the vertical portrait
      const sH = vh / (SRC_H * 0.98);
      const sW = vw / (SRC_W * 1.05);
      this.baseScale = Math.min(sH, sW);
      this.baseOffsetX = (vw - SRC_W * this.baseScale) * 0.5;
      this.baseOffsetY = (vh - SRC_H * this.baseScale) * 0.5;
    },

    update(elapsed) {
      // Phase 2: Smooth cinematic face & peace-sign zoom
      const zp = smootherstep(REVEAL_END, ZOOM_END, elapsed);
      this.zoomProgress = zp;

      // Close-up framing focused on face, smile, eyes and peace-sign hand
      const desiredCloseHeight = 440;
      const desiredCloseWidth  = 380;
      const closeScale = Math.min(vh / desiredCloseHeight, vw / desiredCloseWidth);
      const targetScale = Math.max(this.baseScale * 1.55, Math.min(this.baseScale * 2.2, closeScale));

      const postZoom = smoothstep(ZOOM_END, ZOOM_END + 2.5, elapsed);
      const breathZoom = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.34) * 0.022);
      const breathPanX = postZoom * (Math.sin((elapsed - ZOOM_END) * 0.23) * 4.5);
      const breathPanY = postZoom * (Math.cos((elapsed - ZOOM_END) * 0.29) * 3.0);

      const focusX = FACE_CX - 22 + breathPanX;
      const focusY = FACE_CY - 12 + breathPanY;

      const curScale = this.baseScale + (targetScale - this.baseScale) * zp;
      const finalScale = curScale * (1 + breathZoom);

      const closeOffsetX = vw * 0.5 - focusX * finalScale;
      const closeOffsetY = vh * 0.48 - focusY * finalScale;

      const startOX = this.baseOffsetX;
      const startOY = this.baseOffsetY;

      this.scale = finalScale;
      this.offsetX = startOX + (closeOffsetX - startOX) * zp;
      this.offsetY = startOY + (closeOffsetY - startOY) * zp;
    },

    screenToPortraitX(sx) {
      return (sx - this.offsetX) / this.scale;
    },

    screenToPortraitY(sy) {
      return (sy - this.offsetY) / this.scale;
    }
  };

  // Ambient falling particles
  const INTRO_PARTICLES = 120;
  const introP = Array.from({ length: INTRO_PARTICLES }, (_, k) => ({
    x: 20 + hash01(k * 9.1) * (SRC_W - 40),
    y: -hash01(k * 5.7) * 380,
    speed: 100 + hash01(k * 3.3) * 160,
    swayAmp: 3 + hash01(k * 7.9) * 8,
    swayFreq: 1.2 + hash01(k * 2.1) * 1.8,
    phase: hash01(k * 13.7) * Math.PI * 2,
    glyphIdx: 1 + Math.floor(hash01(k * 17.3) * 5),
    lum: 75 + Math.floor(hash01(k * 19.1) * 115),
  }));

  function computeWindState(t) {
    const gust = 0.72
      + 0.28 * Math.sin(t * 0.41)
      + 0.18 * Math.sin(t * 0.73 + 1.4)
      + 0.12 * Math.cos(t * 0.19 - 0.8);
    const crossDraft = Math.sin(t * 0.33 + 0.6) * 0.55 + Math.cos(t * 0.58) * 0.3;
    return { gust, crossDraft };
  }

  // Eye system with natural blinking & cursor tracking
  const eyeSystem = {
    blink: 0,
    blinkState: 'idle',
    blinkTimer: 0,
    nextBlinkIn: 6.25,
    doubleBlinkPending: false,

    gazeX: 0,
    gazeY: 0,
    targetGazeX: 0,
    targetGazeY: 0,
    idleSaccadeTimer: 2.2,
    idleTargetX: 0,
    idleTargetY: 0,
    shimmerPulse: 0,

    update(dt, elapsed, cursor) {
      if (elapsed > 4.6) {
        if (this.blinkState === 'idle') {
          this.nextBlinkIn -= dt;
          if (this.nextBlinkIn <= 0) {
            this.blinkState = 'closing';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'closing') {
          const closeDur = 0.082;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / closeDur, 0, 1);
          this.blink = p * p * (2.2 - 1.2 * p);
          if (p >= 1) {
            this.blink = 1;
            this.blinkState = 'hold';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'hold') {
          const holdDur = 0.038;
          this.blinkTimer += dt;
          this.blink = 1;
          if (this.blinkTimer >= holdDur) {
            this.blinkState = 'opening';
            this.blinkTimer = 0;
          }
        } else if (this.blinkState === 'opening') {
          const openDur = 0.15;
          this.blinkTimer += dt;
          const p = clamp(this.blinkTimer / openDur, 0, 1);
          const inv = 1 - p;
          this.blink = inv * inv * inv;
          if (p >= 1) {
            this.blink = 0;
            this.blinkState = 'idle';
            if (this.doubleBlinkPending) {
              this.doubleBlinkPending = false;
              this.nextBlinkIn = 0.19 + Math.random() * 0.12;
            } else {
              this.nextBlinkIn = 2.8 + Math.random() * 3.6;
              this.doubleBlinkPending = Math.random() < 0.18;
            }
          }
        }
      }

      this.idleSaccadeTimer -= dt;
      if (this.idleSaccadeTimer <= 0) {
        this.idleSaccadeTimer = 2.2 + Math.random() * 3.5;
        this.idleTargetX = (Math.random() - 0.5) * 0.14;
        this.idleTargetY = (Math.random() - 0.5) * 0.08;
      }

      const cursorActiveWeight = cursor.active ? clamp(1 - cursor.idleTime / 4.5, 0, 1) : 0;
      if (cursorActiveWeight > 0.02 && elapsed > 4.2) {
        const dx = cursor.px - EYE_MID_X;
        const dy = cursor.py - EYE_MID_Y;
        const cx = Math.atan(dx / 150) * (2 / Math.PI) * 0.26;
        const cy = Math.atan(dy / 130) * (2 / Math.PI) * 0.16;
        this.targetGazeX = cx * cursorActiveWeight + this.idleTargetX * (1 - cursorActiveWeight);
        this.targetGazeY = cy * cursorActiveWeight + this.idleTargetY * (1 - cursorActiveWeight);
      } else {
        this.targetGazeX = this.idleTargetX;
        this.targetGazeY = this.idleTargetY;
      }

      const lerpRate = 1 - Math.exp(-dt * 5.8);
      this.gazeX += (this.targetGazeX - this.gazeX) * lerpRate;
      this.gazeY += (this.targetGazeY - this.gazeY) * lerpRate;
      this.shimmerPulse = 0.5 + 0.5 * Math.sin(elapsed * 2.15) * Math.cos(elapsed * 0.87 + 0.5);
    },

    evaluateEyeCell(i, origLum) {
      const u = eyeU[i];
      const v = eyeV[i];
      const b = this.blink;

      const lidTop = -1.06 + b * 1.76;
      const lidBot =  1.06 - b * 0.18;

      const dome = Math.cos(u * 1.25) * 32 + Math.sin((v + 0.55) * 1.25) * 22;
      const creaseShadow = smoothstep(-0.35, -1.0, v) * 34;
      const microTex = (seedA[i] - 0.5) * 12;
      const lidSkinLum = clamp(156 + dome - creaseShadow + microTex, 70, 215);

      if (v < lidTop - 0.19) {
        return { lum: lidSkinLum, shimmer: 0, isLidSkin: true };
      }

      if (b > 0.05 && v <= lidTop + 0.18) {
        const edgeDist = Math.abs(v - lidTop) / 0.185;
        const lashLum = 8 + edgeDist * edgeDist * 42;
        return { lum: lashLum, shimmer: 0, isLidSkin: false };
      }

      if (b > 0.18 && v > lidBot) {
        return { lum: clamp(lidSkinLum * 0.90, 60, 185), shimmer: 0, isLidSkin: true };
      }

      let lum = origLum;
      const gx = this.gazeX;
      const gy = this.gazeY;

      const restU = -0.04;
      const restV = -0.04;
      const irisRU = 0.42;
      const irisRV = 0.66;

      const dRest = Math.hypot((u - restU) / irisRU, (v - restV) / irisRV);
      const dNew  = Math.hypot((u - (restU + gx)) / irisRU, (v - (restV + gy)) / irisRV);

      const mRest = 1 - smoothstep(0.55, 1.15, dRest);
      const mNew  = 1 - smoothstep(0.55, 1.15, dNew);

      const deltaIris = mNew - mRest;
      lum -= deltaIris * 128;

      if (deltaIris < -0.08) {
        lum = Math.max(lum, 138 + (-deltaIris) * 58);
      }

      const catchU = restU + gx + 0.18;
      const catchV = restV + gy - 0.22;
      const dCatch = Math.hypot((u - catchU) / 0.25, (v - catchV) / 0.36);
      const catchAmt = (1 - smoothstep(0.0, 1.0, dCatch)) * (1 - b);

      const shimmerStrength = catchAmt * (0.72 + 0.28 * this.shimmerPulse);
      lum += catchAmt * (64 + 28 * this.shimmerPulse);

      if (b > 0.05) {
        const shadowNearLid = 1 - smoothstep(0.18, 0.56, v - lidTop);
        lum *= (1 - shadowNearLid * 0.35 * b);
      }

      return { lum: clamp(lum, 0, 255), shimmer: shimmerStrength, isLidSkin: false };
    }
  };

  // Cursor ripples
  const MAX_RIPPLES = 8;
  const ripples = [];

  const cursor = {
    sx: -9999,
    sy: -9999,
    px: -9999,
    py: -9999,
    prevPx: -9999,
    prevPy: -9999,
    vx: 0,
    vy: 0,
    speed: 0,
    active: false,
    idleTime: 10,
    rippleCooldown: 0,

    onMove(clientX, clientY) {
      this.sx = clientX;
      this.sy = clientY;
      this.active = true;
      this.idleTime = 0;
    },

    onLeave() {
      this.active = false;
      this.vx = 0;
      this.vy = 0;
      this.speed = 0;
    },

    update(dt) {
      this.idleTime += dt;
      this.rippleCooldown = Math.max(0, this.rippleCooldown - dt);

      if (this.active) {
        const newPx = camera.screenToPortraitX(this.sx);
        const newPy = camera.screenToPortraitY(this.sy);
        if (this.prevPx < -5000) {
          this.prevPx = newPx;
          this.prevPy = newPy;
        }
        const rawVx = (newPx - this.prevPx) / Math.max(dt, 0.008);
        const rawVy = (newPy - this.prevPy) / Math.max(dt, 0.008);
        const damp = 1 - Math.exp(-dt * 12);
        this.vx += (clamp(rawVx, -900, 900) - this.vx) * damp;
        this.vy += (clamp(rawVy, -900, 900) - this.vy) * damp;
        this.speed = Math.hypot(this.vx, this.vy);
        this.px = newPx;
        this.py = newPy;
        this.prevPx = newPx;
        this.prevPy = newPy;

        if (this.speed > 55 && this.rippleCooldown <= 0) {
          if (ripples.length >= MAX_RIPPLES) ripples.shift();
          ripples.push({
            x: newPx,
            y: newPy,
            radius: 10,
            maxRadius: 95 + Math.min(85, this.speed * 0.14),
            strength: Math.min(1.0, 0.35 + this.speed / 480),
            age: 0,
            life: 0.95,
          });
          this.rippleCooldown = 0.11;
        }
      } else {
        const decay = Math.exp(-dt * 7);
        this.vx *= decay;
        this.vy *= decay;
        this.speed *= decay;
        this.prevPx = -9999;
        this.prevPy = -9999;
      }

      for (let r = ripples.length - 1; r >= 0; r--) {
        const rp = ripples[r];
        rp.age += dt;
        const p = rp.age / rp.life;
        if (p >= 1) {
          ripples.splice(r, 1);
        } else {
          rp.radius = 10 + (rp.maxRadius - 10) * (1 - (1 - p) * (1 - p));
        }
      }
    }
  };

  window.addEventListener('pointermove', (e) => cursor.onMove(e.clientX, e.clientY), { passive: true });
  window.addEventListener('pointerdown', (e) => {
    cursor.onMove(e.clientX, e.clientY);
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: camera.screenToPortraitX(e.clientX),
      y: camera.screenToPortraitY(e.clientY),
      radius: 8,
      maxRadius: 150,
      strength: 1.0,
      age: 0,
      life: 1.1,
    });
  }, { passive: true });
  window.addEventListener('pointerleave', () => cursor.onLeave(), { passive: true });
  window.addEventListener('blur', () => cursor.onLeave(), { passive: true });

  // Main Render Loop
  camera.resize();
  window.addEventListener('resize', () => camera.resize());

  let startTime = performance.now();
  let lastTime = startTime;

  function renderFrame(now) {
    const rawDt = (now - lastTime) * 0.001;
    const dt = clamp(rawDt, 0.001, 0.05);
    lastTime = now;

    const elapsed = (now - startTime) * 0.001;

    camera.update(elapsed);
    cursor.update(dt);
    eyeSystem.update(dt, elapsed, cursor);

    const wind = computeWindState(elapsed);
    const hairFlowStrength = smoothstep(0.6, 5.4, elapsed);
    const liveRamp = smoothstep(3.8, 6.2, elapsed);
    const breathPhase = elapsed * 1.15;
    const bodyBreathY = Math.sin(breathPhase) * 0.72 * liveRamp;
    const faceBreathY = Math.sin(breathPhase - 0.55) * 0.3 * liveRamp;
    const faceBreathX = Math.sin(elapsed * 0.42) * 0.16 * liveRamp;

    bucketCnt.fill(0);
    glowCnt = 0;

    const scale = camera.scale;
    const offX = camera.offsetX;
    const offY = camera.offsetY;
    const interactRamp = smoothstep(2.5, 5.2, elapsed);
    const curRadius = 92;
    const curRadiusSq = curRadius * curRadius;

    const springK = 28.0;
    const damping = Math.exp(-dt * 7.8);

    for (let i = 0; i < N; i++) {
      const tSpawn = spawnTime[i];
      if (elapsed < tSpawn) continue;

      const reg = regionArr[i];
      const bx = baseX[i];
      const by = baseY[i];
      const tLock = lockTime[i];

      let px = bx;
      let py = by;
      let lum = baseLum[i];
      let charIdx = baseIdx[i];
      let extraGlow = 0;

      // Phase 1 Materialization
      let matAlpha = 1.0;
      if (elapsed < tLock) {
        const dur = tLock - tSpawn;
        const p = clamp((elapsed - tSpawn) / dur, 0, 1);
        const hold = floatHold[i];

        if (hold > 0 && p > 1 - hold) {
          const hp = (p - (1 - hold)) / hold;
          const hoverEase = 1 - smootherstep(0, 1, hp);
          px += Math.sin(elapsed * 9.5 + seedA[i] * 20) * 3.8 * hoverEase;
          py += Math.cos(elapsed * 7.5 + seedB[i] * 20) * 3.2 * hoverEase - 5.5 * hoverEase;
          matAlpha = 0.72 + 0.28 * hp;
        } else {
          const fp = hold > 0 ? p / (1 - hold) : p;
          const inv = 1 - fp;
          const fallEase = inv * inv * inv;
          py += fallStartY[i] * fallEase;
          px += fallDriftX[i] * fallEase + Math.sin(fp * Math.PI * 2 + seedA[i] * 6.28) * 5.0 * inv;
          matAlpha = smoothstep(0.0, 0.22, fp) * (0.45 + 0.55 * fp);
        }

        if (p < 0.82) {
          const gStep = Math.floor(elapsed * 14 + seedB[i] * 10) % FALL_GLYPHS.length;
          charIdx = Math.min(RAMP_LEN - 1, Math.max(1, Math.round(1 + (gStep / FALL_GLYPHS.length) * Math.max(2, charIdx))));
        }
        lum = Math.max(lum, 145) * matAlpha;
      } else {
        const sinceLock = elapsed - tLock;
        if (sinceLock < 0.42) {
          const gleam = (1 - sinceLock / 0.42);
          const g2 = gleam * gleam;
          lum = Math.min(255, lum + g2 * 65);
          extraGlow += g2 * 0.45;
        }
      }

      // Hair Dynamics
      if (reg === R_HAIR) {
        const hw = hairWeight[i] * hairFlowStrength;
        const hs = hairStrand[i];
        const hz = hairZone[i];
        const strandPhase = hs * 0.78 + seedA[i] * 0.35;

        let waveX = 0;
        let waveY = 0;
        let waveCrest = 0;

        if (hz === 0) {
          // Crown hair
          const w1 = Math.sin(by * 0.022 - elapsed * 1.45 + strandPhase);
          waveX = w1 * 3.2 * hw * wind.gust;
          waveY = Math.cos(by * 0.022 - elapsed * 1.45 + strandPhase) * 1.1 * hw;
          waveCrest = w1;
        } else if (hz === 1) {
          // Right sweeping cascade
          const w1 = Math.sin(by * 0.016 - elapsed * 1.75 + strandPhase);
          const w2 = Math.sin(by * 0.032 - elapsed * 2.85 + strandPhase * 1.5);
          waveX = (w1 * 8.5 + w2 * 3.2 + wind.crossDraft * 2.6) * hw * wind.gust;
          waveY = (Math.cos(by * 0.016 - elapsed * 1.75 + strandPhase) * 2.2) * hw;
          waveCrest = 0.65 * w1 + 0.35 * w2;
        } else {
          // Left framing hair
          const w1 = Math.sin(by * 0.024 - elapsed * 1.95 + strandPhase);
          waveX = (w1 * 4.5 + wind.crossDraft * 1.8) * hw * wind.gust;
          waveY = Math.cos(by * 0.024 - elapsed * 1.95 + strandPhase) * 1.5 * hw;
          waveCrest = w1;
        }

        px += waveX;
        py += waveY;

        if (elapsed >= tLock && charIdx > 0) {
          const lumRipple = waveCrest * 24 * hw;
          lum = clamp(lum + lumRipple, 26, 255);
          const idxShift = Math.round(waveCrest * 1.6 * hw);
          charIdx = clamp(charIdx + idxShift, 1, RAMP_LEN - 1);
          if (waveCrest > 0.62 && lum > 155) {
            extraGlow += (waveCrest - 0.62) * 0.45 * hw;
          }
        }

      // Living ASCII Eyes
      } else if (reg === R_EYE_L || reg === R_EYE_R) {
        px += faceBreathX;
        py += faceBreathY;
        if (elapsed >= tLock) {
          const res = eyeSystem.evaluateEyeCell(i, lum);
          lum = res.lum;
          if (lum < 14) {
            charIdx = 0;
          } else if (res.isLidSkin) {
            const lidStep = clamp(Math.floor(((lum - 48) / 172) * (LID_SKIN_RAMP.length - 1)), 0, LID_SKIN_RAMP.length - 1);
            charIdx = LID_SKIN_RAMP[lidStep];
          } else {
            charIdx = clamp(Math.floor(Math.pow(lum / 255, 0.92) * (RAMP_LEN - 1)), 1, RAMP_LEN - 1);
          }
          extraGlow += res.shimmer * 0.78;
        }

      // Living Face, Hand & Stickers
      } else if (reg === R_FACE) {
        px += faceBreathX;
        py += faceBreathY;
      } else if (reg === R_HAND) {
        // Peace-sign hand breathing motion & interactive elasticity
        const handBreath = Math.sin(breathPhase - 0.35) * 0.5 * liveRamp;
        py += handBreath;
        px += Math.sin(elapsed * 0.65 + seedA[i] * 3.1) * 0.25 * liveRamp;
      } else if (reg === R_STICKER) {
        // Playful subtle float for Shin-chan & Himawari
        const floatSway = Math.sin(elapsed * 2.1 + seedB[i] * 1.8) * 0.75 * liveRamp;
        py += floatSway;
      } else if (reg === R_BODY) {
        py += bodyBreathY;
      }

      // Subtle ASCII Shimmer
      if (elapsed >= tLock && charIdx > 0 && reg !== R_EYE_L && reg !== R_EYE_R) {
        const flicker = Math.sin(elapsed * (1.8 + seedA[i] * 2.9) + seedB[i] * 62.8);
        const hiWeight = lum > 155 ? 1.0 : 0.4;
        lum = clamp(lum + flicker * 10 * hiWeight, 22, 255);
        if (seedC[i] > 0.88 && lum > 135 && flicker > 0.82) {
          charIdx = clamp(charIdx + (seedA[i] > 0.5 ? 1 : -1), 1, RAMP_LEN - 1);
        }
      }

      // Interactive Cursor Displacement & Ripples
      let forceX = 0;
      let forceY = 0;
      let rippleGlint = 0;

      if (interactRamp > 0.01 && elapsed >= tLock) {
        const resp = reg === R_HAIR ? 1.65
          : (reg === R_EYE_L || reg === R_EYE_R) ? 0.22
          : reg === R_FACE ? 0.4
          : reg === R_HAND ? 1.2
          : 0.9;

        if (cursor.active) {
          const dx = px - cursor.px;
          const dy = py - cursor.py;
          const d2 = dx * dx + dy * dy;
          if (d2 < curRadiusSq && d2 > 0.001) {
            const dist = Math.sqrt(d2);
            const falloff = 1 - dist / curRadius;
            const smoothF = falloff * falloff * (3 - 2 * falloff);
            const nx = dx / dist;
            const ny = dy / dist;

            const push = 300 * smoothF * resp * interactRamp;
            forceX += nx * push - ny * push * 0.15;
            forceY += ny * push + nx * push * 0.15;

            if (reg === R_HAIR && cursor.speed > 12) {
              const drag = smoothF * 0.5 * hairWeight[i] * interactRamp;
              forceX += cursor.vx * drag;
              forceY += cursor.vy * drag;
            }

            rippleGlint += smoothF * 26 * resp;
          }
        }

        for (let r = 0; r < ripples.length; r++) {
          const rp = ripples[r];
          const dx = px - rp.x;
          const dy = py - rp.y;
          const dist = Math.hypot(dx, dy);
          const band = Math.abs(dist - rp.radius);
          if (band < 26 && dist > 1) {
            const wave = Math.cos((band / 26) * Math.PI * 0.5);
            const env = (1 - rp.age / rp.life) * rp.strength * wave * wave;
            const nx = dx / dist;
            const ny = dy / dist;
            const rPush = 230 * env * resp * interactRamp;
            forceX += nx * rPush;
            forceY += ny * rPush;
            rippleGlint += env * 32;
          }
        }
      }

      // Spring Damper Integration
      let vx = (curVelX[i] + (forceX - curOffX[i] * springK) * dt) * damping;
      let vy = (curVelY[i] + (forceY - curOffY[i] * springK) * dt) * damping;
      let ox = curOffX[i] + vx * dt;
      let oy = curOffY[i] + vy * dt;

      const maxDisp = reg === R_HAIR ? 32 : (reg === R_FACE || reg === R_EYE_L || reg === R_EYE_R) ? 7.0 : 22;
      const dMag = Math.hypot(ox, oy);
      if (dMag > maxDisp) {
        const s = maxDisp / dMag;
        ox *= s;
        oy *= s;
      }

      curVelX[i] = vx;
      curVelY[i] = vy;
      curOffX[i] = ox;
      curOffY[i] = oy;

      px += ox;
      py += oy;

      if (rippleGlint > 0.5 && charIdx > 0) {
        lum = clamp(lum + rippleGlint, 0, 255);
        extraGlow += Math.min(0.45, rippleGlint / 90);
      }

      if (charIdx <= 0 || lum < 16) continue;

      const sx = offX + px * scale;
      const sy = offY + py * scale;

      if (sx < -24 || sx > vw + 24 || sy < -24 || sy > vh + 24) continue;

      const bIdx = clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
      const pos = bucketCnt[bIdx]++;
      bucketChar[bIdx][pos] = charIdx;
      bucketX[bIdx][pos] = sx;
      bucketY[bIdx][pos] = sy;

      if (lum > 186 || extraGlow > 0.14) {
        const gStrength = clamp(((lum - 180) / 75) * 0.55 + extraGlow, 0.1, 1.0);
        glowChar[glowCnt] = charIdx;
        glowX[glowCnt] = sx;
        glowY[glowCnt] = sy;
        glowAlpha[glowCnt] = gStrength;
        glowCnt++;
      }
    }

    // Ambient Dust in Phase 1
    if (elapsed < PHASE1_END + 0.35) {
      const dustFade = smoothstep(0.0, 0.45, elapsed) * (1 - smoothstep(PHASE1_END - 0.9, PHASE1_END + 0.2, elapsed));
      const frontierY = clamp((elapsed / (PHASE1_END - 0.25)) * SRC_H, 0, SRC_H);
      for (let k = 0; k < INTRO_PARTICLES; k++) {
        const p = introP[k];
        const py = ((p.y + elapsed * p.speed) % (SRC_H + 140)) - 70;
        const distAhead = py - frontierY;
        if (distAhead > 110 || py < -30) continue;
        const localFade = dustFade * (1 - smoothstep(15, 110, distAhead));
        const lum = p.lum * localFade;
        if (lum < 22) continue;

        const px = p.x + Math.sin(elapsed * p.swayFreq + p.phase) * p.swayAmp;
        const sx = offX + px * scale;
        const sy = offY + py * scale;
        if (sx < -20 || sx > vw + 20 || sy < -20 || sy > vh + 20) continue;

        const bIdx = clamp(Math.floor(((lum - 16) / 239) * (BUCKETS - 1)), 0, BUCKETS - 1);
        const pos = bucketCnt[bIdx]++;
        bucketChar[bIdx][pos] = p.glyphIdx;
        bucketX[bIdx][pos] = sx;
        bucketY[bIdx][pos] = sy;
      }
    }

    // Render Pass 1: Crisp Canvas Characters
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, vw, vh);

    const fontSize = Math.max(5.5, CELL_H * scale * 1.12);
    ctx.font = `500 ${fontSize.toFixed(2)}px "SF Mono", "Menlo", "Consolas", "Liberation Mono", "Courier New", monospace`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let b = 0; b < BUCKETS; b++) {
      const cnt = bucketCnt[b];
      if (cnt === 0) continue;
      ctx.fillStyle = PALETTE[b];
      const chars = bucketChar[b];
      const xs = bucketX[b];
      const ys = bucketY[b];
      for (let j = 0; j < cnt; j++) {
        ctx.fillText(RAMP[chars[j]], xs[j], ys[j]);
      }
    }

    // Render Pass 2: Bloom Glow
    if (glowCnt > 0) {
      const gw = glowCanvas.width;
      const gh = glowCanvas.height;
      const gsx = gw / vw;
      const gsy = gh / vh;

      glowCtx.clearRect(0, 0, gw, gh);
      glowCtx.font = `${Math.max(3.5, fontSize * gsx).toFixed(2)}px monospace`;
      glowCtx.textAlign = 'center';
      glowCtx.textBaseline = 'middle';

      for (let j = 0; j < glowCnt; j++) {
        const ga = glowAlpha[j];
        glowCtx.fillStyle = `rgba(220, 235, 255, ${(ga * 0.38).toFixed(3)})`;
        glowCtx.fillText(RAMP[glowChar[j]], glowX[j] * gsx, glowY[j] * gsy);
      }

      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.filter = 'blur(6px)';
      ctx.drawImage(glowCanvas, 0, 0, vw, vh);
      ctx.filter = 'none';
      ctx.restore();
    }

    requestAnimationFrame(renderFrame);
  }

  requestAnimationFrame(renderFrame);
})();
