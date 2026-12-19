(() => {
  const BG_DARK = '#0E1117';
  const AX_DARK = '#12161F';
  const GRID_DARK = '#222A3A';
  const BORDER_DARK = '#273043';

  const TYRE_HEX = {
    S: '#FF3333',
    M: '#FFE600',
    H: '#F0F0F0',
    I: '#39B54A',
    W: '#00AEEF',
    U: '#7A8291',
  };

  function prepareCanvas(canvas) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.floor(rect.width));
    const h = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  function computeCumulativeNorm(xs, ys) {
    const n = xs.length;
    if (n < 2) return new Float64Array(n);
    const cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      cum[i] = cum[i - 1] + Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]);
    }
    const total = cum[n - 1];
    if (total <= 1e-6) {
      for (let i = 0; i < n; i++) cum[i] = i / (n - 1);
      return cum;
    }
    for (let i = 0; i < n; i++) cum[i] /= total;
    return cum;
  }

  function interp1D(target, xs, ys) {
    const n = xs.length;
    if (!n) return 0;
    if (target <= xs[0]) return ys[0];
    if (target >= xs[n - 1]) return ys[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    const i0 = Math.max(0, lo - 1);
    const i1 = lo;
    const span = xs[i1] - xs[i0];
    const f = span > 1e-9 ? (target - xs[i0]) / span : 0;
    return ys[i0] + f * (ys[i1] - ys[i0]);
  }

  function computeOptimalRotation(tx, ty, targetAspect) {
    if (!tx || tx.length < 2) return 0;
    const aspect = Math.max(0.2, Math.min(targetAspect, 5.0));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < tx.length; i++) {
      if (tx[i] < minX) minX = tx[i];
      if (tx[i] > maxX) maxX = tx[i];
      if (ty[i] < minY) minY = ty[i];
      if (ty[i] > maxY) maxY = ty[i];
    }
    const cx = 0.5 * (minX + maxX);
    const cy = 0.5 * (minY + maxY);

    let bestDeg = 0;
    let bestScore = -1;
    for (let deg = 0; deg < 180; deg += 5) {
      const rad = (deg * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      let rMinX = Infinity, rMaxX = -Infinity, rMinY = Infinity, rMaxY = -Infinity;
      for (let i = 0; i < tx.length; i++) {
        const dx = tx[i] - cx;
        const dy = ty[i] - cy;
        const rx = dx * c - dy * s;
        const ry = dx * s + dy * c;
        if (rx < rMinX) rMinX = rx;
        if (rx > rMaxX) rMaxX = rx;
        if (ry < rMinY) rMinY = ry;
        if (ry > rMaxY) rMaxY = ry;
      }
      const bw = Math.max(rMaxX - rMinX, 1e-6);
      const bh = Math.max(rMaxY - rMinY, 1e-6);
      let scale = Math.min(aspect / bw, 1.0 / bh);
      if (deg === 0 || deg === 90) scale *= 1.01;
      if (scale > bestScore) {
        bestScore = scale;
        bestDeg = deg;
      }
    }
    return bestDeg;
  }

  function hexLuminance(hex) {
    const clean = String(hex || '').replace(/^#/, '');
    if (clean.length !== 6) return 0;
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
  }

  function linearRegression(xs, ys) {
    const n = xs.length;
    if (n < 2) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
      sx += xs[i];
      sy += ys[i];
      sxx += xs[i] * xs[i];
      sxy += xs[i] * ys[i];
    }
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-9) return null;
    const m = (n * sxy - sx * sy) / denom;
    const b = (sy - m * sx) / n;
    return { m, b };
  }

  class F1CanvasRenderer {
    constructor(rawTrackX, rawTrackY, corners) {
      this.rawTrackX = rawTrackX;
      this.rawTrackY = rawTrackY;
      this.corners = corners || [];
      this.autoFit = true;
      this.userAngleOffset = 0;
      this.trackAngleDeg = 0;

      if (rawTrackX && rawTrackX.length) {
        this.cx = 0.5 * (Math.min(...rawTrackX) + Math.max(...rawTrackX));
        this.cy = 0.5 * (Math.min(...rawTrackY) + Math.max(...rawTrackY));
      } else {
        this.cx = 0;
        this.cy = 0;
      }

      // Telemetry hover geometry metadata
      this.telemetryHitRect = null;
      this.telemetryHoverData = null;
    }

    rotateXY(x, y, deg) {
      const rad = (deg * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      const dx = x - this.cx;
      const dy = y - this.cy;
      return [dx * c - dy * s, dx * s + dy * c];
    }

    _buildTrackTransform(w, h, deg, padRatio = 0.11) {
      const rx = new Float64Array(this.rawTrackX.length);
      const ry = new Float64Array(this.rawTrackY.length);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < this.rawTrackX.length; i++) {
        const [x, y] = this.rotateXY(this.rawTrackX[i], this.rawTrackY[i], deg);
        rx[i] = x;
        ry[i] = y;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
      const span = Math.max(maxX - minX, maxY - minY, 1);
      const cornerOffset = Math.max(span * 0.036, 120);
      const cornerPts = [];
      for (const c of this.corners) {
        const [cx, cy] = this.rotateXY(c.X, c.Y, deg);
        const rad = ((c.Angle + deg) * Math.PI) / 180;
        const tx = cx + cornerOffset * Math.cos(rad);
        const ty = cy + cornerOffset * Math.sin(rad);
        cornerPts.push({ num: c.Number, cx, cy, tx, ty });
        if (tx < minX) minX = tx;
        if (tx > maxX) maxX = tx;
        if (ty < minY) minY = ty;
        if (ty > maxY) maxY = ty;
      }

      const bw = Math.max(maxX - minX, 1);
      const bh = Math.max(maxY - minY, 1);
      const availW = w * (1 - padRatio * 2);
      const availH = h * (1 - padRatio * 2);
      const scale = Math.min(availW / bw, availH / bh);
      const midX = 0.5 * (minX + maxX);
      const midY = 0.5 * (minY + maxY);
      const toScreen = (x, y) => [w * 0.5 + (x - midX) * scale, h * 0.5 - (y - midY) * scale];

      return { rx, ry, cornerPts, toScreen, norm: computeCumulativeNorm(rx, ry) };
    }

    drawTrackMap(canvas, engine, carPositions, hoverFrac = null) {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.fillStyle = BG_DARK;
      ctx.fillRect(0, 0, w, h);

      if (!this.rawTrackX || this.rawTrackX.length < 2) {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 13px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('Track layout unavailable', w / 2, h / 2);
        return;
      }

      const opt = this.autoFit ? computeOptimalRotation(this.rawTrackX, this.rawTrackY, w / Math.max(h, 1)) : 0;
      this.trackAngleDeg = (opt + this.userAngleOffset) % 360;
      const { rx, ry, cornerPts, toScreen, norm } = this._buildTrackTransform(w, h, this.trackAngleDeg, 0.1);

      // Track casing
      ctx.beginPath();
      for (let i = 0; i < rx.length; i++) {
        const [sx, sy] = toScreen(rx[i], ry[i]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.strokeStyle = '#232A38';
      ctx.lineWidth = 9;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.stroke();

      // Center dashed line
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = 'rgba(76, 88, 112, 0.7)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      ctx.restore();

      // Corner markers
      for (const cp of cornerPts) {
        const [sx, sy] = toScreen(cp.cx, cp.cy);
        const [tx, ty] = toScreen(cp.tx, cp.ty);
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(tx, ty);
        ctx.strokeStyle = 'rgba(100, 116, 139, 0.55)';
        ctx.lineWidth = 0.8;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
        ctx.fillStyle = '#CBD5E1';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(tx, ty, 8.5, 0, Math.PI * 2);
        ctx.fillStyle = '#1B2230';
        ctx.fill();
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 0.8;
        ctx.stroke();

        ctx.fillStyle = '#E2E8F0';
        ctx.font = '700 8.5px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(cp.num, tx, ty + 0.5);
      }

      // Start/Finish X marker
      const [fx, fy] = toScreen(rx[0], ry[0]);
      ctx.save();
      ctx.translate(fx, fy);
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 3.5;
      ctx.beginPath();
      ctx.moveTo(-5, -5); ctx.lineTo(5, 5);
      ctx.moveTo(5, -5); ctx.lineTo(-5, 5);
      ctx.stroke();
      ctx.strokeStyle = '#E10600';
      ctx.lineWidth = 2.0;
      ctx.stroke();
      ctx.restore();

      // Live cars
      const selSet = new Set(engine.selectedDrivers);
      const subsetMode = selSet.size > 0 && selSet.size < engine.dNums.length;
      const drawOrder = [...engine.dNums].sort((a, b) => (selSet.has(a) ? 1 : 0) - (selSet.has(b) ? 1 : 0));

      for (const dStr of drawOrder) {
        const pos = carPositions[dStr];
        if (!pos) continue;
        const meta = engine.driverMap[dStr];
        if (!meta) continue;
        const isHi = !subsetMode || selSet.has(dStr);
        const [crx, cry] = this.rotateXY(pos.x, pos.y, this.trackAngleDeg);
        const [sx, sy] = toScreen(crx, cry);

        ctx.save();
        ctx.globalAlpha = isHi ? 1.0 : 0.25;

        // Car dot
        ctx.beginPath();
        ctx.arc(sx, sy, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = meta.color;
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 1.2;
        ctx.stroke();

        // Name pill (pixel-offset!)
        ctx.font = '700 9px -apple-system, sans-serif';
        const tw = ctx.measureText(meta.name).width;
        const lx = sx + 8;
        const ly = sy - 11;
        drawRoundedRect(ctx, lx, ly, tw + 7, 13, 3);
        ctx.fillStyle = 'rgba(22, 27, 38, 0.9)';
        ctx.fill();
        ctx.strokeStyle = meta.color;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(meta.name, lx + 3.5, ly + 6.8);

        // Tyre badge
        const tCh = engine.tyreShortByDriver[dStr] || 'U';
        const tColor = TYRE_HEX[tCh] || '#888888';
        drawRoundedRect(ctx, lx, sy + 3, 12, 11, 2);
        ctx.fillStyle = 'rgba(22, 27, 38, 0.85)';
        ctx.fill();
        ctx.fillStyle = tColor;
        ctx.font = '700 8.5px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(tCh, lx + 6, sy + 8.8);

        ctx.restore();
      }

      // Synced telemetry hover highlight marker
      if (hoverFrac != null && Number.isFinite(hoverFrac)) {
        const hx = interp1D(hoverFrac, norm, rx);
        const hy = interp1D(hoverFrac, norm, ry);
        const [sx, sy] = toScreen(hx, hy);
        ctx.beginPath();
        ctx.arc(sx, sy, 7.5, 0, Math.PI * 2);
        ctx.fillStyle = '#FFE600';
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    _drawAxisBox(ctx, box, title, yLabel, xLabel) {
      ctx.fillStyle = AX_DARK;
      ctx.fillRect(box.x, box.y, box.w, box.h);
      ctx.strokeStyle = BORDER_DARK;
      ctx.lineWidth = 1;
      ctx.strokeRect(box.x, box.y, box.w, box.h);

      if (title) {
        ctx.fillStyle = '#FFFFFF';
        ctx.font = '700 11px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(title, box.x + box.w / 2, box.y - 5);
      }
      if (yLabel) {
        ctx.save();
        ctx.translate(box.x - 36, box.y + box.h / 2);
        ctx.rotate(-Math.PI / 2);
        ctx.fillStyle = '#CBD5E1';
        ctx.font = '700 9.5px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(yLabel, 0, 0);
        ctx.restore();
      }
      if (xLabel) {
        ctx.fillStyle = '#94A3B8';
        ctx.font = '600 9.5px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(xLabel, box.x + box.w / 2, box.y + box.h + 15);
      }
    }

    _drawGridAndTicks(ctx, box, xMin, xMax, yMin, yMax, { intX = true, yTicks = 4, yFmt = (v) => v.toFixed(1) } = {}) {
      ctx.save();
      ctx.strokeStyle = GRID_DARK;
      ctx.lineWidth = 0.8;
      ctx.setLineDash([2, 3]);
      ctx.font = '500 9px monospace';
      ctx.fillStyle = '#8F9BB0';

      const xSpan = Math.max(xMax - xMin, 1e-6);
      const ySpan = Math.max(yMax - yMin, 1e-6);

      // Horizontal grid & Y labels
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (let i = 0; i <= yTicks; i++) {
        const f = i / yTicks;
        const val = yMin + f * ySpan;
        const py = box.y + box.h - f * box.h;
        ctx.beginPath();
        ctx.moveTo(box.x, py);
        ctx.lineTo(box.x + box.w, py);
        ctx.stroke();
        ctx.fillText(yFmt(val), box.x - 5, py);
      }

      // Vertical grid & X labels
      const xCount = Math.min(8, Math.max(3, Math.floor(box.w / 70)));
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      for (let i = 0; i <= xCount; i++) {
        const rawVal = xMin + (i / xCount) * xSpan;
        const val = intX ? Math.round(rawVal) : rawVal;
        const px = box.x + ((val - xMin) / xSpan) * box.w;
        if (px < box.x - 1 || px > box.x + box.w + 1) continue;
        ctx.beginPath();
        ctx.moveTo(px, box.y);
        ctx.lineTo(px, box.y + box.h);
        ctx.stroke();
        ctx.fillText(intX ? String(val) : String(Math.round(val)), px, box.y + box.h + 4);
      }
      ctx.restore();
    }

    _drawRcSpans(ctx, box, xMin, xMax, spans, showLabel = true) {
      if (!spans || !spans.length) return;
      const xSpan = Math.max(xMax - xMin, 1e-6);
      const styles = {
        SC: { fill: 'rgba(255, 159, 28, 0.15)', color: '#FF9F1C' },
        VSC: { fill: 'rgba(255, 225, 77, 0.12)', color: '#FFE14D' },
        RED: { fill: 'rgba(255, 77, 88, 0.18)', color: '#FF4D58' },
      };
      ctx.save();
      ctx.beginPath();
      ctx.rect(box.x, box.y, box.w, box.h);
      ctx.clip();

      for (const sp of spans) {
        const sX = Math.max(sp.startLap - 0.4, xMin);
        const eX = Math.min(sp.endLap + 0.4, xMax);
        if (eX < xMin || sX > xMax) continue;
        const px1 = box.x + ((sX - xMin) / xSpan) * box.w;
        const px2 = box.x + ((eX - xMin) / xSpan) * box.w;
        const st = styles[sp.kind] || styles.SC;
        ctx.fillStyle = st.fill;
        ctx.fillRect(px1, box.y, Math.max(2, px2 - px1), box.h);

        if (showLabel) {
          const midX = 0.5 * (px1 + px2);
          ctx.font = '700 8px -apple-system, sans-serif';
          const tw = ctx.measureText(sp.kind).width;
          drawRoundedRect(ctx, midX - tw / 2 - 3, box.y + 4, tw + 6, 12, 2);
          ctx.fillStyle = 'rgba(18, 22, 31, 0.85)';
          ctx.fill();
          ctx.strokeStyle = st.color;
          ctx.lineWidth = 0.7;
          ctx.stroke();
          ctx.fillStyle = st.color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(sp.kind, midX, box.y + 10.5);
        }
      }
      ctx.restore();
    }

    drawRaceAnalytics(canvas, engine, simMs, tabIndex, showRecentLaps) {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      ctx.fillStyle = BG_DARK;
      ctx.fillRect(0, 0, w, h);

      const q = engine.selectedDrivers.filter((d) => engine.driverMap[d]);
      const completedAll = engine.laps.filter((l) => l.endMs <= simMs && l.lapNum != null);

      const drawEmptyMsg = (msg) => {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 13px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(msg, w / 2, h / 2);
      };

      if (!q.length || !completedAll.length) {
        drawEmptyMsg(!q.length ? 'Select drivers from Live Timing...' : 'Waiting for completed lap data...');
        return;
      }

      // Compute leader finish time per lap
      const leaderFinish = {};
      let maxLapOverall = 0;
      for (const l of completedAll) {
        if (l.lapNum > maxLapOverall) maxLapOverall = l.lapNum;
        if (leaderFinish[l.lapNum] == null || l.endMs < leaderFinish[l.lapNum]) {
          leaderFinish[l.lapNum] = l.endMs;
        }
      }

      const xStartVis = showRecentLaps ? Math.max(1, maxLapOverall - 5) : 1;
      const xMin = showRecentLaps ? xStartVis - 0.5 : 0.5;
      const xMax = showRecentLaps ? Math.max(5, maxLapOverall) + 0.5 : Math.max(maxLapOverall + 1.5, 5);
      const rcSpans = engine.getRaceControlSpansUntil(simMs, maxLapOverall);

      const qSorted = [...q].sort((a, b) => {
        const ma = engine.driverMap[a];
        const mb = engine.driverMap[b];
        return ma.team.localeCompare(mb.team) || ma.name.localeCompare(mb.name);
      });

      // Precompute series per driver
      const series = [];
      let minLapT = Infinity, maxLapT = -Infinity;
      let minGap = Infinity, maxGap = -Infinity;
      let minDeg = Infinity, maxDeg = -Infinity;

      for (const dStr of qSorted) {
        const meta = engine.driverMap[dStr];
        const teamDrvs = engine.dNums
          .filter((x) => engine.driverMap[x].team === meta.team)
          .sort((a, b) => engine.driverMap[a].name.localeCompare(engine.driverMap[b].name));
        const dashed = teamDrvs.indexOf(dStr) > 0;

        const lapMap = new Map();
        for (const l of engine.lapsByDriver[dStr] || []) {
          if (l.endMs <= simMs && l.lapNum != null) {
            lapMap.set(l.lapNum, l);
          }
        }
        const dLaps = [...lapMap.values()].sort((a, b) => a.lapNum - b.lapNum);
        const lapPts = [];
        const gapPts = [];
        let currLapNum = 0;

        for (const l of dLaps) {
          if (l.lapNum > currLapNum) currLapNum = l.lapNum;
          if (leaderFinish[l.lapNum] != null) {
            const g = Math.max(0, (l.endMs - leaderFinish[l.lapNum]) / 1000);
            gapPts.push([l.lapNum, g]);
            if (l.lapNum >= xMin && l.lapNum <= xMax) {
              if (g < minGap) minGap = g;
              if (g > maxGap) maxGap = g;
            }
          }
          if (l.dur != null) {
            lapPts.push([l.lapNum, l.dur]);
            if (l.lapNum >= xMin && l.lapNum <= xMax) {
              if (l.dur < minLapT) minLapT = l.dur;
              if (l.dur > maxLapT) maxLapT = l.dur;
            }
          }
        }

        // Stint degradation linear fit
        let degScatter = [];
        let degLine = [];
        const stints = (engine.stintsByDriver[dStr] || []).filter((s) => s.lapStart <= currLapNum);
        if (stints.length && currLapNum > 0) {
          const curStint = stints[stints.length - 1];
          const stintLaps = dLaps.filter((l) => l.lapNum >= curStint.lapStart && l.dur != null);
          if (stintLaps.length > 2) {
            const sortedDurs = stintLaps.map((l) => l.dur).sort((a, b) => a - b);
            const med = sortedDurs[Math.floor(sortedDurs.length / 2)];
            const validPace = stintLaps.filter((l) => l.dur <= med * 1.05);
            if (validPace.length > 2) {
              const xs = validPace.map((l) => l.lapNum);
              const ys = validPace.map((l) => l.dur);
              const fit = linearRegression(xs, ys);
              if (fit) {
                for (let i = 0; i < xs.length; i++) {
                  if (xs[i] >= xMin && xs[i] <= xMax) {
                    const ty = fit.m * xs[i] + fit.b;
                    degScatter.push([xs[i], ys[i]]);
                    degLine.push([xs[i], ty]);
                    minDeg = Math.min(minDeg, ys[i], ty);
                    maxDeg = Math.max(maxDeg, ys[i], ty);
                  }
                }
              }
            }
          }
        }

        series.push({ dStr, meta, dashed, lapPts, gapPts, degScatter, degLine, currLapNum, stints });
      }

      const padBounds = (lo, hi, minPad) => {
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 10];
        const m = Math.max((hi - lo) * 0.1, minPad);
        return [lo - m, hi + m];
      };
      const [yLapMin, yLapMax] = padBounds(minLapT, maxLapT, 0.5);
      const [yGapMin, yGapMax] = padBounds(minGap, maxGap, 1.0);
      const [yDegMin, yDegMax] = padBounds(minDeg, maxDeg, 0.25);

      const drawLineChart = (box, title, yLabel, yMin, yMax, key, showLegend) => {
        this._drawAxisBox(ctx, box, title, yLabel, 'Lap');
        this._drawGridAndTicks(ctx, box, xMin, xMax, yMin, yMax, { intX: true, yTicks: 4 });
        this._drawRcSpans(ctx, box, xMin, xMax, rcSpans, true);

        const xSpan = Math.max(xMax - xMin, 1e-6);
        const ySpan = Math.max(yMax - yMin, 1e-6);
        const toPx = (x, y) => [box.x + ((x - xMin) / xSpan) * box.w, box.y + box.h - ((y - yMin) / ySpan) * box.h];

        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();
        for (const s of series) {
          const pts = s[key];
          if (!pts.length) continue;
          ctx.beginPath();
          ctx.setLineDash(s.dashed ? [3, 3] : []);
          pts.forEach(([x, y], idx) => {
            const [px, py] = toPx(x, y);
            if (idx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.strokeStyle = s.meta.color;
          ctx.lineWidth = 1.6;
          ctx.stroke();

          ctx.setLineDash([]);
          ctx.fillStyle = s.meta.color;
          for (const [x, y] of pts) {
            const [px, py] = toPx(x, y);
            ctx.beginPath();
            ctx.arc(px, py, 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();

        if (showLegend && series.length <= 12) {
          ctx.save();
          const cols = series.length > 6 ? 2 : 1;
          const rows = Math.ceil(series.length / cols);
          const legW = cols * 58 + 10;
          const legH = rows * 13 + 8;
          const lx = box.x + box.w - legW - 6;
          const ly = box.y + 6;
          drawRoundedRect(ctx, lx, ly, legW, legH, 4);
          ctx.fillStyle = 'rgba(22, 27, 38, 0.85)';
          ctx.fill();
          ctx.strokeStyle = '#2D3748';
          ctx.lineWidth = 0.8;
          ctx.stroke();

          ctx.font = '700 8.5px monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          series.forEach((s, i) => {
            const c = Math.floor(i / rows);
            const r = i % rows;
            const ix = lx + 6 + c * 58;
            const iy = ly + 10 + r * 13;
            ctx.strokeStyle = s.meta.color;
            ctx.lineWidth = 2;
            ctx.setLineDash(s.dashed ? [2, 2] : []);
            ctx.beginPath();
            ctx.moveTo(ix, iy);
            ctx.lineTo(ix + 12, iy);
            ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = '#E2E8F0';
            ctx.fillText(s.meta.name, ix + 16, iy);
          });
          ctx.restore();
        }
      };

      const drawDegChart = (box) => {
        this._drawAxisBox(ctx, box, 'Stint Degradation Trend (Full Stint)', 'Pace (s)', 'Lap');
        this._drawGridAndTicks(ctx, box, xMin, xMax, yDegMin, yDegMax, { intX: true, yTicks: 4 });
        this._drawRcSpans(ctx, box, xMin, xMax, rcSpans, false);

        const xSpan = Math.max(xMax - xMin, 1e-6);
        const ySpan = Math.max(yDegMax - yDegMin, 1e-6);
        const toPx = (x, y) => [box.x + ((x - xMin) / xSpan) * box.w, box.y + box.h - ((y - yDegMin) / ySpan) * box.h];

        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();
        for (const s of series) {
          if (!s.degLine.length) continue;
          ctx.fillStyle = s.meta.color;
          ctx.globalAlpha = 0.45;
          for (const [x, y] of s.degScatter) {
            const [px, py] = toPx(x, y);
            ctx.beginPath();
            ctx.arc(px, py, 2.5, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.globalAlpha = 1.0;
          ctx.beginPath();
          ctx.setLineDash(s.dashed ? [4, 3] : []);
          s.degLine.forEach(([x, y], idx) => {
            const [px, py] = toPx(x, y);
            if (idx === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.strokeStyle = s.meta.color;
          ctx.lineWidth = 2.0;
          ctx.stroke();
        }
        ctx.restore();
      };

      const drawTyreChart = (box) => {
        this._drawAxisBox(ctx, box, 'Tyre Stints Strategy', '', 'Lap');
        const tXMin = 0.5;
        const tXMax = Math.max(maxLapOverall + 1.5, 5);
        const xSpan = Math.max(tXMax - tXMin, 1e-6);
        this._drawRcSpans(ctx, box, tXMin, tXMax, rcSpans, true);

        // Vertical grid & X ticks only
        ctx.save();
        ctx.strokeStyle = GRID_DARK;
        ctx.lineWidth = 0.8;
        ctx.setLineDash([2, 3]);
        ctx.font = '500 9px monospace';
        ctx.fillStyle = '#8F9BB0';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        const xCount = Math.min(8, Math.max(3, Math.floor(box.w / 70)));
        for (let i = 0; i <= xCount; i++) {
          const val = Math.round(tXMin + (i / xCount) * xSpan);
          const px = box.x + ((val - tXMin) / xSpan) * box.w;
          ctx.beginPath();
          ctx.moveTo(px, box.y);
          ctx.lineTo(px, box.y + box.h);
          ctx.stroke();
          ctx.fillText(String(val), px, box.y + box.h + 4);
        }
        ctx.restore();

        const n = series.length;
        const rowH = box.h / Math.max(n, 1);
        const barH = Math.min(10, Math.max(4, rowH * 0.55));
        ctx.font = '700 9px monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';

        series.forEach((s, idx) => {
          const cy = box.y + (idx + 0.5) * rowH;
          ctx.fillStyle = '#E2E8F0';
          ctx.fillText(s.meta.name, box.x - 6, cy);
          for (const st of s.stints) {
            const sLap = st.lapStart;
            const eLap = st.lapEnd != null && st.lapEnd <= s.currLapNum ? st.lapEnd : s.currLapNum;
            if (eLap < sLap) continue;
            const px1 = box.x + ((sLap - 0.4 - tXMin) / xSpan) * box.w;
            const px2 = box.x + ((eLap + 0.4 - tXMin) / xSpan) * box.w;
            ctx.fillStyle = TYRE_HEX[st.compShort] || '#888888';
            ctx.fillRect(px1, cy - barH / 2, Math.max(2, px2 - px1), barH);
            ctx.beginPath();
            ctx.arc(box.x + ((sLap - tXMin) / xSpan) * box.w, cy, 2, 0, Math.PI * 2);
            ctx.fillStyle = AX_DARK;
            ctx.fill();
          }
        });
      };

      const padL = 52;
      const padR = 14;
      const padT = 26;
      const padB = 30;

      if (tabIndex === 0) {
        const gapY = 38;
        const plotH = Math.max(40, (h - padT - padB - gapY) / 2);
        const box1 = { x: padL, y: padT, w: w - padL - padR, h: plotH };
        const box2 = { x: padL, y: padT + plotH + gapY, w: w - padL - padR, h: plotH };
        drawLineChart(box1, 'Race Lap Time Trend', 'Lap Time (s)', yLapMin, yLapMax, 'lapPts', true);
        drawDegChart(box2);
      } else if (tabIndex === 1) {
        const gapY = 38;
        const plotH = Math.max(40, (h - padT - padB - gapY) / 2);
        const box1 = { x: padL, y: padT, w: w - padL - padR, h: plotH * 1.08 };
        const box2 = { x: padL, y: padT + plotH * 1.08 + gapY, w: w - padL - padR, h: plotH * 0.92 };
        drawTyreChart(box1);
        drawLineChart(box2, 'Gap to Leader (s)', 'Gap (s)', yGapMin, yGapMax, 'gapPts', true);
      } else {
        const gapX = 52;
        const gapY = 38;
        const plotW = Math.max(60, (w - padL - padR - gapX) / 2);
        const plotH = Math.max(40, (h - padT - padB - gapY) / 2);
        drawLineChart({ x: padL, y: padT, w: plotW, h: plotH }, 'Lap Time Trend', 'Time (s)', yLapMin, yLapMax, 'lapPts', false);
        drawLineChart({ x: padL + plotW + gapX, y: padT, w: plotW, h: plotH }, 'Gap to Leader (s)', 'Gap (s)', yGapMin, yGapMax, 'gapPts', false);
        drawDegChart({ x: padL, y: padT + plotH + gapY, w: plotW, h: plotH });
        drawTyreChart({ x: padL + plotW + gapX, y: padT + plotH + gapY, w: plotW, h: plotH });
      }
    }

    drawQualiTelemetry(canvas, engine, hoverDist = null) {
      const prep = prepareCanvas(canvas);
      if (!prep) return null;
      const { ctx, w, h } = prep;
      ctx.fillStyle = BG_DARK;
      ctx.fillRect(0, 0, w, h);

      this.telemetryHitRect = null;
      this.telemetryHoverData = null;

      const q = engine.selectedDrivers.filter((d) => engine.driverMap[d]);
      const drawCentered = (msg) => {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 13px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(msg, w / 2, h / 2);
      };

      if (!q.length) {
        drawCentered('Select 1 or 2 drivers from Live Timing');
        return null;
      }

      const d1 = q[0];
      const tel1 = engine.telemetryCache[d1];
      const meta1 = engine.driverMap[d1];

      if (q.length === 1) {
        if (!tel1) {
          drawCentered(`Fetching ${meta1.name} PB Lap...`);
          return null;
        }
      } else {
        const d2 = q[1];
        const tel2 = engine.telemetryCache[d2];
        if (!tel1 || !tel2) {
          const miss = [];
          if (!tel1) miss.push(meta1.name);
          if (!tel2) miss.push(engine.driverMap[d2].name);
          drawCentered(`Fetching ${miss.join(', ')} PB Lap...`);
          return null;
        }
      }

      const padL = 52;
      const padR = 14;
      const padT = 14;
      const padB = 28;
      const gapY = 10;
      const ratios = [1.15, 2.5, 1.1, 0.75];
      const rSum = ratios.reduce((a, b) => a + b, 0);
      const availH = h - padT - padB - gapY * 3;
      const plotW = w - padL - padR;

      const boxes = [];
      let curY = padT;
      for (const r of ratios) {
        const bh = Math.max(24, (r / rSum) * availH);
        boxes.push({ x: padL, y: curY, w: plotW, h: bh });
        curY += bh + gapY;
      }
      const [boxDelta, boxSpeed, boxThr, boxBrk] = boxes;

      let commonDist = null;
      let deltaSec = null;
      let maxDist = tel1.distance[tel1.distance.length - 1];
      let d2 = q.length === 2 ? q[1] : null;
      let tel2 = d2 ? engine.telemetryCache[d2] : null;
      let meta2 = d2 ? engine.driverMap[d2] : null;
      const isTeammates = Boolean(meta2 && meta1.team === meta2.team);

      if (tel2) {
        const res = window.F1Api.computeTelemetryDelta(tel1, tel2, 600);
        commonDist = res.commonDist;
        deltaSec = res.deltaSec;
        if (commonDist.length) maxDist = commonDist[commonDist.length - 1];
      }

      this.telemetryHitRect = { left: padL, right: padL + plotW, top: padT, bottom: h - padB, maxDist };

      // Bounds for Speed & Delta
      let minSpd = Infinity, maxSpd = -Infinity;
      for (const t of tel2 ? [tel1, tel2] : [tel1]) {
        for (let i = 0; i < t.speed.length; i++) {
          if (t.speed[i] < minSpd) minSpd = t.speed[i];
          if (t.speed[i] > maxSpd) maxSpd = t.speed[i];
        }
      }
      minSpd = Math.max(0, Math.floor((minSpd - 15) / 20) * 20);
      maxSpd = Math.ceil((maxSpd + 20) / 20) * 20;

      let dLim = 0.3;
      if (deltaSec && deltaSec.length) {
        for (let i = 0; i < deltaSec.length; i++) {
          dLim = Math.max(dLim, Math.abs(deltaSec[i]) * 1.25);
        }
      }

      // Draw axis boxes & grids
      this._drawAxisBox(ctx, boxDelta, '', 'Delta (s)', '');
      this._drawGridAndTicks(ctx, boxDelta, 0, maxDist, -dLim, dLim, { intX: false, yTicks: 2, yFmt: (v) => v.toFixed(2) });
      this._drawAxisBox(ctx, boxSpeed, '', 'Speed', '');
      this._drawGridAndTicks(ctx, boxSpeed, 0, maxDist, minSpd, maxSpd, { intX: false, yTicks: 4, yFmt: (v) => String(Math.round(v)) });
      this._drawAxisBox(ctx, boxThr, '', 'Throttle', '');
      this._drawGridAndTicks(ctx, boxThr, 0, maxDist, -5, 105, { intX: false, yTicks: 2, yFmt: (v) => String(Math.round(Math.max(0, Math.min(100, v)))) });
      this._drawAxisBox(ctx, boxBrk, '', 'Brake', 'Track Distance (m)');
      this._drawGridAndTicks(ctx, boxBrk, 0, maxDist, -0.15, 1.15, { intX: false, yTicks: 1, yFmt: (v) => (v > 0.5 ? 'On' : 'Off') });

      const xToPx = (dist) => padL + (dist / Math.max(maxDist, 1)) * plotW;

      // Corner vertical lines & sector lines on Delta + Speed
      const markerBoxes = tel2 ? [boxDelta, boxSpeed] : [boxSpeed];
      for (const mb of markerBoxes) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(mb.x, mb.y, mb.w, mb.h);
        ctx.clip();
        for (const c of this.corners) {
          if (!Number.isFinite(c.Distance)) continue;
          const px = xToPx(c.Distance);
          ctx.beginPath();
          ctx.setLineDash([2, 3]);
          ctx.strokeStyle = 'rgba(71, 85, 105, 0.65)';
          ctx.lineWidth = 1;
          ctx.moveTo(px, mb.y);
          ctx.lineTo(px, mb.y + mb.h);
          ctx.stroke();

          ctx.setLineDash([]);
          ctx.font = '700 8px -apple-system, sans-serif';
          const tw = ctx.measureText(c.Number).width;
          ctx.fillStyle = 'rgba(22, 27, 38, 0.85)';
          ctx.fillRect(px - tw / 2 - 2, mb.y + mb.h - 13, tw + 4, 11);
          ctx.fillStyle = '#E2E8F0';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(c.Number, px, mb.y + mb.h - 7.5);
        }

        if (tel1.s1Dist && tel1.s2Dist) {
          for (const sd of [tel1.s1Dist, tel1.s2Dist]) {
            const px = xToPx(sd);
            ctx.beginPath();
            ctx.setLineDash([5, 4]);
            ctx.strokeStyle = 'rgba(255, 230, 0, 0.8)';
            ctx.lineWidth = 1.1;
            ctx.moveTo(px, mb.y);
            ctx.lineTo(px, mb.y + mb.h);
            ctx.stroke();
          }
          ctx.setLineDash([]);
          const centers = [
            [tel1.s1Dist / 2, 'S1'],
            [tel1.s1Dist + (tel1.s2Dist - tel1.s1Dist) / 2, 'S2'],
            [tel1.s2Dist + (maxDist - tel1.s2Dist) / 2, 'S3'],
          ];
          for (const [cx, lbl] of centers) {
            const px = xToPx(cx);
            const py = mb.y + mb.h * 0.78;
            ctx.fillStyle = 'rgba(255, 230, 0, 0.9)';
            ctx.fillRect(px - 9, py - 6, 18, 12);
            ctx.fillStyle = '#0B0D11';
            ctx.font = '800 8px -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(lbl, px, py);
          }
        }
        ctx.restore();
      }

      // Plot Delta
      if (deltaSec && commonDist && commonDist.length) {
        const yZero = boxDelta.y + boxDelta.h / 2;
        const dToY = (val) => boxDelta.y + boxDelta.h - ((val + dLim) / (2 * dLim)) * boxDelta.h;

        ctx.save();
        ctx.beginPath();
        ctx.rect(boxDelta.x, boxDelta.y, boxDelta.w, boxDelta.h);
        ctx.clip();

        ctx.beginPath();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = '#64748B';
        ctx.moveTo(boxDelta.x, yZero);
        ctx.lineTo(boxDelta.x + boxDelta.w, yZero);
        ctx.stroke();
        ctx.setLineDash([]);

        // Shaded delta fills
        for (let i = 1; i < commonDist.length; i++) {
          const x0 = xToPx(commonDist[i - 1]);
          const x1 = xToPx(commonDist[i]);
          const y0 = dToY(deltaSec[i - 1]);
          const y1 = dToY(deltaSec[i]);
          ctx.fillStyle = deltaSec[i] >= 0 ? meta1.color : meta2.color;
          ctx.globalAlpha = 0.28;
          ctx.beginPath();
          ctx.moveTo(x0, yZero);
          ctx.lineTo(x0, y0);
          ctx.lineTo(x1, y1);
          ctx.lineTo(x1, yZero);
          ctx.closePath();
          ctx.fill();
        }
        ctx.globalAlpha = 1.0;

        ctx.beginPath();
        for (let i = 0; i < commonDist.length; i++) {
          const px = xToPx(commonDist[i]);
          const py = dToY(deltaSec[i]);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = '#FFE600';
        ctx.lineWidth = 1.8;
        ctx.stroke();
        ctx.restore();
      }

      // Plot Speed, Throttle, Brake traces
      const plotTrace = (box, distArr, valArr, yMin, yMax, color, dashed, lw) => {
        ctx.save();
        ctx.beginPath();
        ctx.rect(box.x, box.y, box.w, box.h);
        ctx.clip();
        ctx.beginPath();
        ctx.setLineDash(dashed ? [4, 3] : []);
        const ySpan = Math.max(yMax - yMin, 1e-6);
        for (let i = 0; i < distArr.length; i++) {
          const px = xToPx(distArr[i]);
          const py = box.y + box.h - ((valArr[i] - yMin) / ySpan) * box.h;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.stroke();
        ctx.restore();
      };

      plotTrace(boxSpeed, tel1.distance, tel1.speed, minSpd, maxSpd, meta1.color, false, 1.9);
      plotTrace(boxThr, tel1.distance, tel1.throttle, -5, 105, meta1.color, false, 1.4);
      plotTrace(boxBrk, tel1.distance, tel1.brake, -0.15, 1.15, meta1.color, false, 1.4);

      if (tel2) {
        plotTrace(boxSpeed, tel2.distance, tel2.speed, minSpd, maxSpd, meta2.color, isTeammates, 1.9);
        plotTrace(boxThr, tel2.distance, tel2.throttle, -5, 105, meta2.color, isTeammates, 1.4);
        plotTrace(boxBrk, tel2.distance, tel2.brake, -0.15, 1.15, meta2.color, isTeammates, 1.4);
      }

      // Legend pill on Speed chart
      const legItems = [
        { name: `${meta1.name} (${window.F1FormatLapTime(tel1.lapDuration)}) ${engine.pbCompounds[d1] || ''}`, color: meta1.color, dashed: false },
      ];
      if (tel2) {
        legItems.push({
          name: `${meta2.name} (${window.F1FormatLapTime(tel2.lapDuration)}) ${engine.pbCompounds[d2] || ''}`,
          color: meta2.color,
          dashed: isTeammates,
        });
      }
      ctx.save();
      ctx.font = '700 9.5px monospace';
      const maxTw = Math.max(...legItems.map((it) => ctx.measureText(it.name).width));
      const lx = boxSpeed.x + boxSpeed.w - maxTw - 32;
      const ly = boxSpeed.y + 6;
      drawRoundedRect(ctx, lx, ly, maxTw + 26, legItems.length * 15 + 8, 4);
      ctx.fillStyle = 'rgba(22, 27, 38, 0.88)';
      ctx.fill();
      ctx.strokeStyle = '#2D3748';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      legItems.forEach((it, idx) => {
        const iy = ly + 11 + idx * 15;
        ctx.strokeStyle = it.color;
        ctx.lineWidth = 2;
        ctx.setLineDash(it.dashed ? [3, 2] : []);
        ctx.beginPath();
        ctx.moveTo(lx + 6, iy);
        ctx.lineTo(lx + 18, iy);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText(it.name, lx + 22, iy);
      });
      ctx.restore();

      // Crosshair overlay + Readout HTML (Delta FIRST, no Dist!)
      let readoutHtml = null;
      if (hoverDist != null && Number.isFinite(hoverDist)) {
        const d = Math.max(0, Math.min(hoverDist, maxDist));
        const px = xToPx(d);
        ctx.save();
        ctx.setLineDash([4, 3]);
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.85)';
        ctx.lineWidth = 1.1;
        for (const b of boxes) {
          ctx.beginPath();
          ctx.moveTo(px, b.y);
          ctx.lineTo(px, b.y + b.h);
          ctx.stroke();
        }
        ctx.setLineDash([]);

        const parts = [];
        if (deltaSec && commonDist && commonDist.length) {
          const dlt = interp1D(d, commonDist, deltaSec);
          const fColor = dlt >= 0 ? meta1.color : meta2.color;
          parts.push(`<span style="color:#94A3B8;">Δ</span> <b style="color:${fColor};">${dlt >= 0 ? '+' : ''}${dlt.toFixed(3)}s</b>`);
          const py = boxDelta.y + boxDelta.h - ((dlt + dLim) / (2 * dLim)) * boxDelta.h;
          ctx.beginPath();
          ctx.arc(px, py, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = '#FFE600';
          ctx.fill();
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }

        const drvList = tel2 ? [[meta1, tel1], [meta2, tel2]] : [[meta1, tel1]];
        for (const [m, t] of drvList) {
          const spd = interp1D(d, t.distance, t.speed);
          const thr = interp1D(d, t.distance, t.throttle);
          const brk = interp1D(d, t.distance, t.brake) >= 0.5;
          const brkHtml = brk ? '<span style="color:#FF5252;">ON</span>' : '<span style="color:#64748B;">OFF</span>';
          parts.push(`<b style="color:${m.color};">${m.name}</b> <b style="color:#F0F4F8;">${Math.round(spd)}</b> km/h <span style="color:#94A3B8;">(Thr ${Math.round(thr)}% · Brk ${brkHtml})</span>`);

          const py = boxSpeed.y + boxSpeed.h - ((spd - minSpd) / Math.max(maxSpd - minSpd, 1)) * boxSpeed.h;
          ctx.beginPath();
          ctx.arc(px, py, 4.2, 0, Math.PI * 2);
          ctx.fillStyle = m.color;
          ctx.fill();
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        }
        ctx.restore();
        readoutHtml = parts.join(' &nbsp;|&nbsp; ');
      }

      return { maxDist, readoutHtml };
    }

    drawMiniSectorMap(canvas, engine, hoverFrac = null) {
      const prep = prepareCanvas(canvas);
      if (!prep) return;
      const { ctx, w, h } = prep;
      ctx.fillStyle = AX_DARK;
      ctx.fillRect(0, 0, w, h);

      const q = engine.selectedDrivers.filter((d) => engine.driverMap[d]);
      const drawCentered = (msg) => {
        ctx.fillStyle = '#64748B';
        ctx.font = '600 11.5px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(msg, w / 2, h / 2);
      };

      if (q.length < 2) {
        drawCentered(q.length === 1 ? 'Select 1 more driver to compare' : 'Select 2 drivers to compare mini-sectors');
        return;
      }

      const [d1, d2] = q;
      const tel1 = engine.telemetryCache[d1];
      const tel2 = engine.telemetryCache[d2];
      const meta1 = engine.driverMap[d1];
      const meta2 = engine.driverMap[d2];
      if (!tel1 || !tel2 || !this.rawTrackX || this.rawTrackX.length < 2) {
        drawCentered('Waiting for both PB telemetry laps...');
        return;
      }

      const { commonDist, deltaSec } = window.F1Api.computeTelemetryDelta(tel1, tel2, 600);
      if (!commonDist.length) return;

      const msAngle = computeOptimalRotation(this.rawTrackX, this.rawTrackY, w / Math.max(h, 1));
      const { rx, ry, cornerPts, toScreen, norm } = this._buildTrackTransform(w, h, msAngle, 0.11);

      // 100 mini-sector winners
      const numMs = 100;
      const maxDist = commonDist[commonDist.length - 1];
      const winners = new Uint8Array(numMs);
      for (let i = 0; i < numMs; i++) {
        const dStart = (i / numMs) * maxDist;
        const dEnd = ((i + 1) / numMs) * maxDist;
        const vStart = interp1D(dStart, commonDist, deltaSec);
        const vEnd = interp1D(dEnd, commonDist, deltaSec);
        winners[i] = vEnd - vStart >= 0 ? 0 : 1;
      }

      // Uniform 400-segment Euclidean arc-length resampling (zero corner distortion!)
      const resN = 400;
      const isTeammates = meta1.team === meta2.team;
      const lum = hexLuminance(meta2.color);
      const contrastFill = lum > 0.6 ? '#111111' : '#FFFFFF';
      const contrastEdge = lum > 0.6 ? '#FFFFFF' : '#000000';

      // Base casing
      ctx.beginPath();
      for (let i = 0; i < rx.length; i++) {
        const [sx, sy] = toScreen(rx[i], ry[i]);
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.strokeStyle = '#232A38';
      ctx.lineWidth = 7;
      ctx.lineCap = 'round';
      ctx.stroke();

      // Colored mini-sector segments
      const contrastPts = [];
      for (let i = 0; i < resN; i++) {
        const u0 = i / resN;
        const u1 = (i + 1) / resN;
        const uMid = 0.5 * (u0 + u1);
        const secIdx = Math.min(numMs - 1, Math.floor(uMid * numMs));
        const winner = winners[secIdx];
        const [sx0, sy0] = toScreen(interp1D(u0, norm, rx), interp1D(u0, norm, ry));
        const [sx1, sy1] = toScreen(interp1D(u1, norm, rx), interp1D(u1, norm, ry));

        ctx.beginPath();
        ctx.moveTo(sx0, sy0);
        ctx.lineTo(sx1, sy1);
        ctx.strokeStyle = winner === 0 ? meta1.color : meta2.color;
        ctx.lineWidth = 4.6;
        ctx.lineCap = 'butt';
        ctx.stroke();

        if (isTeammates && winner === 1 && i % 3 === 0) {
          contrastPts.push([(sx0 + sx1) / 2, (sy0 + sy1) / 2]);
        }
      }

      if (contrastPts.length) {
        for (const [cx, cy] of contrastPts) {
          ctx.beginPath();
          ctx.arc(cx, cy, 2.3, 0, Math.PI * 2);
          ctx.fillStyle = contrastFill;
          ctx.fill();
          ctx.strokeStyle = contrastEdge;
          ctx.lineWidth = 0.9;
          ctx.stroke();
        }
      }

      // Corner numbers
      for (const cp of cornerPts) {
        const [tx, ty] = toScreen(cp.tx, cp.ty);
        ctx.beginPath();
        ctx.arc(tx, ty, 7.5, 0, Math.PI * 2);
        ctx.fillStyle = '#1B2230';
        ctx.fill();
        ctx.strokeStyle = '#475569';
        ctx.lineWidth = 0.7;
        ctx.stroke();
        ctx.fillStyle = '#E2E8F0';
        ctx.font = '700 7.5px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(cp.num, tx, ty + 0.5);
      }

      // S1 / S2 / S3 true-distance markers
      const drawSectorTag = (frac, label) => {
        const [sx, sy] = toScreen(interp1D(frac, norm, rx), interp1D(frac, norm, ry));
        ctx.beginPath();
        ctx.arc(sx, sy, 4, 0, Math.PI * 2);
        ctx.fillStyle = 'orange';
        ctx.fill();
        ctx.fillStyle = 'orange';
        ctx.font = '800 9px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(label, sx, sy - 6);
      };
      drawSectorTag(0, 'S1');
      if (tel1.s1Dist && tel1.s2Dist && maxDist > 0) {
        drawSectorTag(Math.max(0, Math.min(1, tel1.s1Dist / maxDist)), 'S2');
        drawSectorTag(Math.max(0, Math.min(1, tel1.s2Dist / maxDist)), 'S3');
      }

      // Sector winner summary box (top-left)
      const sec1 = engine.getDriverPbSectors(d1);
      const sec2 = engine.getDriverPbSectors(d2);
      const win = (a, b) => (!Number.isFinite(a) || !Number.isFinite(b) ? 'N/A' : a <= b ? meta1.name : meta2.name);
      const lines = [`S1: ${win(sec1.s1, sec2.s1)}`, `S2: ${win(sec1.s2, sec2.s2)}`, `S3: ${win(sec1.s3, sec2.s3)}`];
      drawRoundedRect(ctx, 8, 8, 72, 46, 4);
      ctx.fillStyle = 'rgba(22, 27, 38, 0.88)';
      ctx.fill();
      ctx.strokeStyle = '#2D3748';
      ctx.lineWidth = 0.8;
      ctx.stroke();
      ctx.fillStyle = '#FFFFFF';
      ctx.font = '700 9.5px monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      lines.forEach((ln, i) => ctx.fillText(ln, 14, 13 + i * 13));

      // Legend bottom-left & bottom-right
      ctx.font = '700 10px -apple-system, sans-serif';
      ctx.textBaseline = 'bottom';
      ctx.textAlign = 'left';
      ctx.fillStyle = meta1.color;
      ctx.fillText(`■ ${meta1.name}`, 10, h - 8);
      ctx.textAlign = 'right';
      ctx.fillStyle = meta2.color;
      ctx.fillText(`■ ${meta2.name}${isTeammates ? ' (Dots)' : ''}`, w - 10, h - 8);

      // Hover sync dot
      if (hoverFrac != null && Number.isFinite(hoverFrac)) {
        const [sx, sy] = toScreen(interp1D(hoverFrac, norm, rx), interp1D(hoverFrac, norm, ry));
        ctx.beginPath();
        ctx.arc(sx, sy, 7, 0, Math.PI * 2);
        ctx.fillStyle = '#FFE600';
        ctx.fill();
        ctx.strokeStyle = '#FFFFFF';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
  }

  window.F1CanvasRenderer = F1CanvasRenderer;
  window.F1TyreHex = TYRE_HEX;
})();
