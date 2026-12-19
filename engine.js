(() => {
  const TYRE_NAMES = { S: 'Soft', M: 'Medium', H: 'Hard', I: 'Inter', W: 'Wet', U: 'Unknown' };

  function upperBound(arr, target) {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function formatLapTime(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '-';
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    if (mins > 0) {
      return `${mins}:${rem < 10 ? '0' : ''}${rem.toFixed(3)}`;
    }
    return rem.toFixed(3);
  }

  function formatLiveGap(val) {
    if (val == null) return null;
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) return null;
      return val <= 0 ? '+0.000' : `+${val.toFixed(3)}`;
    }
    const s = String(val).trim().toUpperCase();
    if (!s || s === 'NONE' || s === 'NAN') return null;
    if (s.includes('LAP')) {
      const m = s.match(/\d+/);
      if (m) return `+${Number(m[0])}L`;
    }
    return s;
  }

  class F1TelemetryEngine {
    constructor(sessionKey, dNums, driverMap, isRace) {
      this.sessionKey = sessionKey;
      this.dNums = [...dNums];
      this.driverMap = driverMap;
      this.isRace = Boolean(isRace);

      this.selectedDrivers = this.isRace ? [...this.dNums] : [];
      this.laps = [];
      this.lapsByDriver = {};
      this.totalLaps = null;

      this.stintsByDriver = {};
      this.positionIndex = {};
      this.intervalsIndex = {};
      this.raceControlTs = [];
      this.raceControlEvents = [];
      this.raceControlSpans = [];
      this.weatherTs = [];
      this.weatherRecords = [];

      // Qualifying / FP PB telemetry caches
      this.telemetryCache = {};
      this.lapTelemetryStore = {};
      this.cachedPbKeys = {};
      this.cachedPbDurations = {};
      this.pbCompounds = {};
      this._pbInFlight = new Set();
      this.tyreShortByDriver = {};
    }

    loadLaps(rawLaps) {
      const byDrv = {};
      let maxLap = 0;
      for (const l of rawLaps || []) {
        if (!l.date_start || l.driver_number == null) continue;
        const startMs = Date.parse(l.date_start);
        if (!Number.isFinite(startMs)) continue;
        const dStr = String(l.driver_number);
        const lapNum = l.lap_number != null ? Number(l.lap_number) : NaN;
        const dur = l.lap_duration != null ? Number(l.lap_duration) : NaN;
        if (Number.isFinite(lapNum) && lapNum > maxLap) maxLap = lapNum;

        const row = {
          driver: dStr,
          lapNum: Number.isFinite(lapNum) ? lapNum : null,
          startMs,
          dateStart: l.date_start,
          dur: Number.isFinite(dur) ? dur : null,
          endMs: Number.isFinite(dur) ? startMs + dur * 1000 : null,
          isPitOut: Boolean(l.is_pit_out_lap),
          s1: l.duration_sector_1 != null ? Number(l.duration_sector_1) : NaN,
          s2: l.duration_sector_2 != null ? Number(l.duration_sector_2) : NaN,
          s3: l.duration_sector_3 != null ? Number(l.duration_sector_3) : NaN,
        };
        if (!byDrv[dStr]) byDrv[dStr] = [];
        byDrv[dStr].push(row);
      }

      const all = [];
      for (const dStr of Object.keys(byDrv)) {
        const arr = byDrv[dStr];
        arr.sort((a, b) => (a.lapNum ?? 0) - (b.lapNum ?? 0) || a.startMs - b.startMs);
        for (let i = 0; i < arr.length; i++) {
          const cur = arr[i];
          if (cur.endMs == null) {
            const nxt = arr[i + 1];
            if (nxt && nxt.lapNum === (cur.lapNum ?? -99) + 1) {
              const deltaS = (nxt.startMs - cur.startMs) / 1000;
              cur.endMs = deltaS > 0 && deltaS <= 600 ? nxt.startMs : cur.startMs + 90000;
            } else {
              cur.endMs = cur.startMs + 90000;
            }
          }
          all.push(cur);
        }
      }
      this.laps = all;
      this.lapsByDriver = byDrv;
      this.totalLaps = maxLap > 0 ? maxLap : null;
    }

    loadStints(rawStints) {
      const byDrv = {};
      for (const s of rawStints || []) {
        if (s.driver_number == null) continue;
        const dStr = String(s.driver_number);
        const lapStart = Number(s.lap_start);
        if (!Number.isFinite(lapStart)) continue;
        const lapEnd = s.lap_end != null ? Number(s.lap_end) : null;
        const compStr = String(s.compound || '').toUpperCase();
        const ch = compStr && !['NONE', 'NAN', 'UNKNOWN'].includes(compStr) ? compStr[0] : 'U';
        const compShort = TYRE_NAMES[ch] ? ch : 'U';
        const startAge = Number.isFinite(Number(s.tyre_age_at_start)) ? Number(s.tyre_age_at_start) : 0;
        if (!byDrv[dStr]) byDrv[dStr] = [];
        byDrv[dStr].push({
          lapStart,
          lapEnd: Number.isFinite(lapEnd) ? lapEnd : null,
          compShort,
          compName: TYRE_NAMES[compShort] || 'Unknown',
          startAge,
        });
      }
      for (const dStr of Object.keys(byDrv)) {
        byDrv[dStr].sort((a, b) => a.lapStart - b.lapStart);
      }
      this.stintsByDriver = byDrv;
    }

    loadPositions(rawPositions) {
      const grouped = {};
      for (const p of rawPositions || []) {
        if (p.driver_number == null || !p.date || p.position == null) continue;
        const ts = Date.parse(p.date);
        const pos = Number(p.position);
        if (!Number.isFinite(ts) || !Number.isFinite(pos)) continue;
        const dStr = String(p.driver_number);
        if (!grouped[dStr]) grouped[dStr] = [];
        grouped[dStr].push({ ts, pos });
      }
      const idx = {};
      for (const dStr of Object.keys(grouped)) {
        const arr = grouped[dStr].sort((a, b) => a.ts - b.ts);
        idx[dStr] = {
          ts: arr.map((x) => x.ts),
          pos: arr.map((x) => x.pos),
        };
      }
      this.positionIndex = idx;
    }

    loadIntervals(rawIntervals) {
      const grouped = {};
      for (const r of rawIntervals || []) {
        if (r.driver_number == null || !r.date) continue;
        const ts = Date.parse(r.date);
        if (!Number.isFinite(ts)) continue;
        const dStr = String(r.driver_number);
        if (!grouped[dStr]) grouped[dStr] = [];
        grouped[dStr].push({
          ts,
          gap: r.gap_to_leader ?? null,
          intv: r.interval ?? null,
        });
      }
      const idx = {};
      for (const dStr of Object.keys(grouped)) {
        const arr = grouped[dStr].sort((a, b) => a.ts - b.ts);
        idx[dStr] = {
          ts: arr.map((x) => x.ts),
          gap: arr.map((x) => x.gap),
          intv: arr.map((x) => x.intv),
        };
      }
      this.intervalsIndex = idx;
    }

    loadRaceControl(rawRc) {
      const rows = [];
      for (const r of rawRc || []) {
        if (!r.date) continue;
        const ts = Date.parse(r.date);
        if (!Number.isFinite(ts)) continue;
        rows.push({
          ts,
          lap: r.lap_number != null && Number.isFinite(Number(r.lap_number)) ? Number(r.lap_number) : null,
          flag: String(r.flag || '').trim().toUpperCase(),
          scope: String(r.scope || '').trim(),
          sector: r.sector != null && Number.isFinite(Number(r.sector)) ? Number(r.sector) : null,
          message: String(r.message || '').trim(),
        });
      }
      rows.sort((a, b) => a.ts - b.ts);

      const spans = [];
      let active = null;
      for (const ev of rows) {
        const msgUp = ev.message.toUpperCase();
        if (msgUp.includes('VSC DEPLOYED') || msgUp.includes('VIRTUAL SAFETY CAR DEPLOYED')) {
          if (active) {
            active.endMs = ev.ts;
            active.endLap = ev.lap ?? active.startLap;
            spans.push(active);
          }
          if (ev.lap != null) active = { kind: 'VSC', startMs: ev.ts, endMs: null, startLap: ev.lap, endLap: null };
        } else if (msgUp.includes('SAFETY CAR DEPLOYED')) {
          if (active) {
            active.endMs = ev.ts;
            active.endLap = ev.lap ?? active.startLap;
            spans.push(active);
          }
          if (ev.lap != null) active = { kind: 'SC', startMs: ev.ts, endMs: null, startLap: ev.lap, endLap: null };
        } else if (ev.flag === 'RED' || msgUp.includes('RED FLAG')) {
          if (active) {
            active.endMs = ev.ts;
            active.endLap = ev.lap ?? active.startLap;
            spans.push(active);
          }
          if (ev.lap != null) active = { kind: 'RED', startMs: ev.ts, endMs: null, startLap: ev.lap, endLap: null };
        } else if (active) {
          const isEnd =
            msgUp.includes('VSC ENDING') ||
            msgUp.includes('SAFETY CAR IN THIS LAP') ||
            msgUp.includes('TRACK CLEAR') ||
            ((ev.flag === 'GREEN' || ev.flag === 'CLEAR') && ev.scope.toLowerCase() === 'track') ||
            ev.flag === 'CHEQUERED';
          if (isEnd) {
            active.endMs = ev.ts;
            active.endLap = ev.lap ?? active.startLap;
            spans.push(active);
            active = null;
          }
        }
      }
      if (active) spans.push(active);

      this.raceControlEvents = rows;
      this.raceControlTs = rows.map((r) => r.ts);
      this.raceControlSpans = spans;
    }

    loadWeather(rawWx) {
      const rows = [];
      for (const r of rawWx || []) {
        if (!r.date) continue;
        const ts = Date.parse(r.date);
        if (!Number.isFinite(ts)) continue;
        rows.push({
          ts,
          airTemp: Number.isFinite(Number(r.air_temperature)) ? Number(r.air_temperature) : null,
          trackTemp: Number.isFinite(Number(r.track_temperature)) ? Number(r.track_temperature) : null,
          humidity: Number.isFinite(Number(r.humidity)) ? Number(r.humidity) : null,
          rainfall: Number(r.rainfall) > 0,
        });
      }
      rows.sort((a, b) => a.ts - b.ts);
      this.weatherTs = rows.map((r) => r.ts);
      this.weatherRecords = rows;
    }

    resolveTyre(dStr, lapNum) {
      const stints = this.stintsByDriver[dStr];
      if (!stints || !stints.length) {
        return { tyreShort: 'U', tyreName: 'Unknown', tyreAge: '-', pits: 0 };
      }
      const refLap = lapNum > 0 ? lapNum : 1;
      let validCount = 0;
      let latest = null;
      for (const st of stints) {
        if (st.lapStart <= refLap) {
          validCount++;
          latest = st;
        }
      }
      if (!latest) return { tyreShort: 'U', tyreName: 'Unknown', tyreAge: '-', pits: 0 };
      const age = lapNum > 0 ? Math.max(1, latest.startAge + (lapNum - latest.lapStart + 1)) : latest.startAge;
      return {
        tyreShort: latest.compShort,
        tyreName: latest.compName,
        tyreAge: age,
        pits: Math.max(0, validCount - 1),
      };
    }

    getSessionProgress(simMs) {
      let currentLap = 0;
      let completedLap = 0;
      for (const l of this.laps) {
        if (l.lapNum == null) continue;
        if (l.startMs <= simMs && l.lapNum > currentLap) currentLap = l.lapNum;
        if (l.endMs <= simMs && l.lapNum > completedLap) completedLap = l.lapNum;
      }
      if (this.totalLaps && currentLap > this.totalLaps) currentLap = this.totalLaps;
      return { currentLap, totalLaps: this.totalLaps, completedLap };
    }

    getWeatherAt(simMs) {
      if (!this.weatherTs.length) return null;
      let idx = upperBound(this.weatherTs, simMs) - 1;
      if (idx < 0) idx = 0;
      return this.weatherRecords[idx];
    }

    getTrackStatusAt(simMs) {
      const def = { code: 'GREEN', label: 'TRACK CLEAR', message: '' };
      if (!this.raceControlTs.length) return def;
      const endIdx = upperBound(this.raceControlTs, simMs);
      if (endIdx <= 0) return def;

      let mode = 'GREEN';
      const yellowSectors = new Set();
      let latestMsg = '';

      for (let i = 0; i < endIdx; i++) {
        const ev = this.raceControlEvents[i];
        const msgUp = ev.message.toUpperCase();
        const scope = ev.scope.toLowerCase();

        if (msgUp.includes('VSC DEPLOYED') || msgUp.includes('VIRTUAL SAFETY CAR DEPLOYED')) {
          mode = 'VSC';
          latestMsg = ev.message;
        } else if (msgUp.includes('SAFETY CAR DEPLOYED')) {
          mode = 'SC';
          latestMsg = ev.message;
        } else if (msgUp.includes('VSC ENDING') || msgUp.includes('SAFETY CAR IN THIS LAP')) {
          if (mode === 'SC' || mode === 'VSC') mode = 'GREEN';
          latestMsg = ev.message;
        } else if (ev.flag === 'CHEQUERED') {
          mode = 'CHEQUERED';
          yellowSectors.clear();
          latestMsg = ev.message;
        } else if (ev.flag === 'RED' || msgUp.includes('RED FLAG')) {
          mode = 'RED';
          yellowSectors.clear();
          latestMsg = ev.message;
        } else if (ev.flag === 'GREEN' || ev.flag === 'CLEAR') {
          if (scope === 'sector' && ev.sector != null) {
            yellowSectors.delete(ev.sector);
          } else {
            if (mode !== 'CHEQUERED') mode = 'GREEN';
            yellowSectors.clear();
            if (msgUp.includes('TRACK CLEAR') || msgUp.includes('GREEN LIGHT')) latestMsg = ev.message;
          }
        } else if (ev.flag === 'YELLOW' || ev.flag === 'DOUBLE YELLOW') {
          if (scope === 'sector' && ev.sector != null) {
            yellowSectors.add(ev.sector);
            latestMsg = ev.message;
          } else {
            if (!['SC', 'VSC', 'RED', 'CHEQUERED'].includes(mode)) {
              mode = ev.flag === 'DOUBLE YELLOW' ? 'DOUBLE_YELLOW' : 'YELLOW';
            }
            latestMsg = ev.message;
          }
        } else if (msgUp.includes('TRACK CLEAR')) {
          if (mode !== 'CHEQUERED') mode = 'GREEN';
          yellowSectors.clear();
          latestMsg = ev.message;
        }
      }

      if (mode === 'CHEQUERED') return { code: 'CHEQUERED', label: 'CHEQUERED', message: latestMsg };
      if (mode === 'RED') return { code: 'RED', label: 'RED FLAG', message: latestMsg };
      if (mode === 'SC') return { code: 'SC', label: 'SAFETY CAR', message: latestMsg };
      if (mode === 'VSC') return { code: 'VSC', label: 'VSC DEPLOYED', message: latestMsg };
      if (mode === 'YELLOW' || mode === 'DOUBLE_YELLOW') {
        return { code: 'YELLOW', label: mode === 'DOUBLE_YELLOW' ? 'DOUBLE YELLOW' : 'YELLOW FLAG', message: latestMsg };
      }
      if (yellowSectors.size > 0) {
        const sorted = [...yellowSectors].sort((a, b) => a - b);
        const sStr = sorted.slice(0, 3).map((s) => `S${s}`).join(',') + (sorted.length > 3 ? '+' : '');
        return { code: 'YELLOW', label: `YELLOW (${sStr})`, message: latestMsg };
      }
      return { code: 'GREEN', label: 'TRACK CLEAR', message: latestMsg };
    }

    getRaceControlSpansUntil(simMs, maxLapOverall) {
      const out = [];
      for (const sp of this.raceControlSpans) {
        if (sp.startMs > simMs) continue;
        const sLap = sp.startLap;
        const eLap = sp.endMs != null && sp.endMs <= simMs && sp.endLap != null
          ? Math.max(sLap, sp.endLap)
          : Math.max(sLap, maxLapOverall || sLap);
        out.push({ kind: sp.kind, startLap: sLap, endLap: eLap });
      }
      return out;
    }

    computeLeaderboard(simMs) {
      const entries = [];
      for (const dStr of this.dNums) {
        const meta = this.driverMap[dStr];
        const dLaps = this.lapsByDriver[dStr] || [];
        let currLapNum = 0;
        let completedLaps = 0;
        let lastFinishMs = Infinity;
        let lastLapDur = null;
        let pbTime = null;

        for (const l of dLaps) {
          if (l.lapNum == null) continue;
          if (l.startMs <= simMs && l.lapNum > currLapNum) currLapNum = l.lapNum;
          if (l.endMs <= simMs) {
            if (l.lapNum > completedLaps || (l.lapNum === completedLaps && l.endMs >= lastFinishMs)) {
              completedLaps = l.lapNum;
              lastFinishMs = l.endMs;
            }
            if (l.dur != null) {
              lastLapDur = l.dur;
              if (!this.isRace && !l.isPitOut && (pbTime == null || l.dur < pbTime)) {
                pbTime = l.dur;
              }
            }
          }
        }

        let livePos = null;
        let livePosTs = -1;
        const pIdx = this.positionIndex[dStr];
        if (pIdx && pIdx.ts.length) {
          const i = upperBound(pIdx.ts, simMs) - 1;
          if (i >= 0) {
            livePos = pIdx.pos[i];
            livePosTs = pIdx.ts[i];
          }
        }

        let liveGapRaw = null;
        let liveIntvRaw = null;
        if (this.isRace) {
          const iIdx = this.intervalsIndex[dStr];
          if (iIdx && iIdx.ts.length) {
            const i = upperBound(iIdx.ts, simMs) - 1;
            if (i >= 0) {
              liveGapRaw = iIdx.gap[i];
              liveIntvRaw = iIdx.intv[i];
            }
          }
        }

        const tyre = this.resolveTyre(dStr, currLapNum);
        this.tyreShortByDriver[dStr] = tyre.tyreShort;

        entries.push({
          driverNumber: dStr,
          name: meta.name,
          team: meta.team,
          color: meta.color,
          lapNum: currLapNum,
          completedLaps,
          lastFinishMs,
          lastLapStr: formatLapTime(lastLapDur),
          pbTime,
          livePos,
          livePosTs,
          liveGapRaw,
          liveIntvRaw,
          tyreShort: tyre.tyreShort,
          tyreName: tyre.tyreName,
          tyreAge: tyre.tyreAge,
          pits: tyre.pits,
        });
      }

      if (this.isRace) {
        const hasLivePos = entries.some((e) => e.livePos != null);
        entries.sort((a, b) => {
          if (hasLivePos) {
            const pa = a.livePos != null ? a.livePos : 999;
            const pb = b.livePos != null ? b.livePos : 999;
            if (pa !== pb) return pa - pb;
            if (a.livePosTs !== b.livePosTs) return b.livePosTs - a.livePosTs;
          }
          if (a.completedLaps !== b.completedLaps) return b.completedLaps - a.completedLaps;
          if (a.lastFinishMs !== b.lastFinishMs) return a.lastFinishMs - b.lastFinishMs;
          return Number(a.driverNumber) - Number(b.driverNumber);
        });

        const leader = entries[0];
        entries.forEach((item, idx) => {
          item.position = idx + 1;
          if (idx === 0) {
            const active = item.completedLaps > 0 || item.livePos === 1;
            item.gapStr = active ? 'LEADER' : '---';
            item.intervalStr = active ? 'LEADER' : '---';
          } else {
            const fmtGap = formatLiveGap(item.liveGapRaw);
            const fmtIntv = formatLiveGap(item.liveIntvRaw);
            let fbGap = '---';
            let fbIntv = '---';
            if (leader && leader.completedLaps > 0 && item.completedLaps > 0) {
              const diffLdr = leader.completedLaps - item.completedLaps;
              if (diffLdr === 0 && Number.isFinite(item.lastFinishMs) && Number.isFinite(leader.lastFinishMs)) {
                fbGap = `+${Math.max(0, (item.lastFinishMs - leader.lastFinishMs) / 1000).toFixed(3)}`;
              } else if (diffLdr > 0) {
                fbGap = `+${diffLdr}L`;
              }
              const prev = entries[idx - 1];
              const diffPrev = prev.completedLaps - item.completedLaps;
              if (diffPrev === 0 && Number.isFinite(item.lastFinishMs) && Number.isFinite(prev.lastFinishMs)) {
                fbIntv = `+${Math.max(0, (item.lastFinishMs - prev.lastFinishMs) / 1000).toFixed(3)}`;
              } else if (diffPrev > 0) {
                fbIntv = `+${diffPrev}L`;
              }
            }
            item.gapStr = fmtGap ?? fbGap;
            item.intervalStr = fmtIntv ?? fbIntv;
          }
        });
      } else {
        entries.sort((a, b) => {
          const ha = a.pbTime != null ? 0 : 1;
          const hb = b.pbTime != null ? 0 : 1;
          if (ha !== hb) return ha - hb;
          if (a.pbTime != null && b.pbTime != null && a.pbTime !== b.pbTime) return a.pbTime - b.pbTime;
          const pa = a.livePos != null ? a.livePos : 999;
          const pb = b.livePos != null ? b.livePos : 999;
          if (pa !== pb) return pa - pb;
          return a.name.localeCompare(b.name);
        });
        const bestPb = entries.length && entries[0].pbTime != null ? entries[0].pbTime : null;
        entries.forEach((item, idx) => {
          item.position = item.pbTime != null ? idx + 1 : null;
          if (item.pbTime == null) {
            item.gapStr = 'NO TIME';
            item.intervalStr = 'NO TIME';
          } else if (idx === 0 || bestPb == null) {
            const f = formatLapTime(item.pbTime);
            item.gapStr = f;
            item.intervalStr = f;
          } else {
            item.gapStr = `+${(item.pbTime - bestPb).toFixed(3)}`;
            const prevPb = entries[idx - 1].pbTime;
            item.intervalStr = prevPb != null ? `+${(item.pbTime - prevPb).toFixed(3)}` : item.gapStr;
          }
        });
      }
      return entries;
    }

    /** Sync PB lap telemetry for selected drivers in Quali/FP (supports rewind!) */
    syncQualiPbTelemetry(simMs, onUpdated) {
      if (this.isRace) return;
      for (const dStr of this.selectedDrivers) {
        const dLaps = this.lapsByDriver[dStr] || [];
        let bestRow = null;
        for (const l of dLaps) {
          if (l.endMs <= simMs && l.dur != null && !l.isPitOut) {
            if (!bestRow || l.dur < bestRow.dur) bestRow = l;
          }
        }

        if (!bestRow) {
          if (this.cachedPbKeys[dStr] || this.telemetryCache[dStr]) {
            delete this.cachedPbKeys[dStr];
            delete this.telemetryCache[dStr];
            delete this.cachedPbDurations[dStr];
            delete this.pbCompounds[dStr];
            if (onUpdated) onUpdated();
          }
          continue;
        }

        const pbKey = `${dStr}_${bestRow.lapNum}_${bestRow.dur.toFixed(4)}`;
        if (this.cachedPbKeys[dStr] === pbKey) continue;

        const stored = this.lapTelemetryStore[pbKey];
        const tyre = this.resolveTyre(dStr, bestRow.lapNum || 1);
        if (stored) {
          this.telemetryCache[dStr] = stored;
          this.cachedPbKeys[dStr] = pbKey;
          this.cachedPbDurations[dStr] = bestRow.dur;
          this.pbCompounds[dStr] = tyre.tyreName;
          if (onUpdated) onUpdated();
          continue;
        }

        if (this._pbInFlight.has(pbKey)) continue;
        this._pbInFlight.add(pbKey);
        window.F1Api.fetchDriverLapTelemetry(
          this.sessionKey,
          dStr,
          bestRow.dateStart,
          bestRow.dur,
          bestRow.s1,
          bestRow.s2
        ).then((tel) => {
          this._pbInFlight.delete(pbKey);
          if (!tel) return;
          this.lapTelemetryStore[pbKey] = tel;
          // Apply if still current best for this driver
          this.telemetryCache[dStr] = tel;
          this.cachedPbKeys[dStr] = pbKey;
          this.cachedPbDurations[dStr] = bestRow.dur;
          this.pbCompounds[dStr] = tyre.tyreName;
          if (onUpdated) onUpdated();
        });
      }
    }

    getDriverPbSectors(dStr) {
      const pb = this.cachedPbDurations[dStr];
      const dLaps = this.lapsByDriver[dStr] || [];
      if (!pb || !dLaps.length) return { s1: NaN, s2: NaN, s3: NaN };
      let best = null;
      let bestDiff = Infinity;
      for (const l of dLaps) {
        if (l.dur == null) continue;
        const diff = Math.abs(l.dur - pb);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = l;
        }
      }
      if (!best) return { s1: NaN, s2: NaN, s3: NaN };
      let s3 = best.s3;
      if (!Number.isFinite(s3) && Number.isFinite(best.s1) && Number.isFinite(best.s2)) {
        s3 = pb - best.s1 - best.s2;
      }
      return { s1: best.s1, s2: best.s2, s3 };
    }
  }

  window.F1TelemetryEngine = F1TelemetryEngine;
  window.F1FormatLapTime = formatLapTime;
})();
