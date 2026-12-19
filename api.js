(() => {
  const OPENF1_BASE = 'https://api.openf1.org/v1';
  const MV_BASE = 'https://api.multiviewer.app/api/v1/circuits';

  async function fetchJson(url, { retries = 2, timeoutMs = 15000 } = {}) {
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        if (res.status === 429 && attempt < retries) {
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
          continue;
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return await res.json();
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        if (attempt < retries) {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
      }
    }
    throw lastErr || new Error('Network request failed');
  }

  function normalizeColor(rawColor, fallback = '#FFFFFF') {
    if (!rawColor) return fallback;
    const cleaned = String(rawColor).trim().replace(/^#/, '');
    if (cleaned.length === 6 && /^[0-9a-fA-F]{6}$/.test(cleaned)) {
      return `#${cleaned}`;
    }
    return fallback;
  }

  function toIsoNoMs(ms) {
    return new Date(ms).toISOString().slice(0, 19);
  }

  function toIsoMs(ms) {
    return new Date(ms).toISOString().slice(0, 23);
  }

  const F1Api = {
    async fetchMeetings(year) {
      const data = await fetchJson(`${OPENF1_BASE}/meetings?year=${encodeURIComponent(year)}`, { timeoutMs: 12000 });
      return (data || [])
        .filter((m) => m.meeting_key != null)
        .map((m) => ({
          meeting_key: Number(m.meeting_key),
          meeting_name: String(m.meeting_name || m.country_name || `Meeting ${m.meeting_key}`),
          country_name: String(m.country_name || ''),
          circuit_short_name: String(m.circuit_short_name || ''),
          circuit_key: m.circuit_key != null ? Number(m.circuit_key) : null,
          date_start: String(m.date_start || ''),
        }))
        .sort((a, b) => a.date_start.localeCompare(b.date_start));
    },

    async fetchSessions(meetingKey) {
      const data = await fetchJson(`${OPENF1_BASE}/sessions?meeting_key=${encodeURIComponent(meetingKey)}`, { timeoutMs: 12000 });
      return (data || [])
        .filter((s) => s.session_key != null)
        .map((s) => ({
          session_key: Number(s.session_key),
          session_name: String(s.session_name || 'Unknown'),
          session_type: String(s.session_type || ''),
          date_start: String(s.date_start || ''),
          date_end: String(s.date_end || ''),
        }))
        .sort((a, b) => a.date_start.localeCompare(b.date_start));
    },

    async fetchDrivers(sessionKey) {
      const data = await fetchJson(`${OPENF1_BASE}/drivers?session_key=${encodeURIComponent(sessionKey)}`, { timeoutMs: 10000 });
      const map = {};
      for (const d of data || []) {
        if (d.driver_number == null) continue;
        const dStr = String(d.driver_number);
        map[dStr] = {
          name: d.name_acronym || `DRV ${dStr}`,
          team: d.team_name || 'Unknown',
          color: normalizeColor(d.team_colour, '#FFFFFF'),
        };
      }
      return map;
    },

    async fetchRaceStartMs(sessionKey, fallbackDateStart, isRace) {
      const fallbackMs = Date.parse(fallbackDateStart);
      if (isRace) {
        try {
          const laps = await fetchJson(`${OPENF1_BASE}/laps?session_key=${sessionKey}&lap_number=1`, { retries: 1, timeoutMs: 8000 });
          let minMs = Infinity;
          for (const l of laps || []) {
            if (l.date_start) {
              const t = Date.parse(l.date_start);
              if (Number.isFinite(t) && t < minMs) minMs = t;
            }
          }
          if (Number.isFinite(minMs)) {
            return { startMs: minMs - 20000, zeroMs: minMs };
          }
        } catch (_) {
          // fallback below
        }
      }
      return { startMs: fallbackMs, zeroMs: fallbackMs };
    },

    async fetchTrackLayout(meetingKey, currentSessionName, sessionsList) {
      const sessions = sessionsList && sessionsList.length ? sessionsList : await this.fetchSessions(meetingKey);
      const targetLow = String(currentSessionName || '').toLowerCase();
      const searchKeys = sessions
        .filter((s) => s.session_name.toLowerCase() === targetLow)
        .map((s) => s.session_key);

      for (let i = sessions.length - 1; i >= 0; i--) {
        if (sessions[i].session_name.toLowerCase() === targetLow) break;
        searchKeys.push(sessions[i].session_key);
      }

      for (const sKey of searchKeys) {
        try {
          const laps = await fetchJson(`${OPENF1_BASE}/laps?session_key=${sKey}`, { retries: 1, timeoutMs: 12000 });
          let fastest = null;
          for (const l of laps || []) {
            const dur = Number(l.lap_duration);
            if (!l.date_start || !Number.isFinite(dur) || dur <= 0) continue;
            if (!fastest || dur < fastest.dur) {
              fastest = { driver_number: l.driver_number, startMs: Date.parse(l.date_start), dur };
            }
          }
          if (!fastest) continue;

          const startIso = toIsoNoMs(fastest.startMs);
          const endIso = toIsoNoMs(fastest.startMs + fastest.dur * 1000);
          const locs = await fetchJson(
            `${OPENF1_BASE}/location?session_key=${sKey}&driver_number=${fastest.driver_number}&date>=${startIso}&date<=${endIso}`,
            { retries: 1, timeoutMs: 12000 }
          );
          const xs = [];
          const ys = [];
          for (const p of locs || []) {
            if (p.x != null && p.y != null) {
              xs.push(Number(p.x));
              ys.push(Number(p.y));
            }
          }
          if (xs.length >= 50) {
            return { trackX: xs, trackY: ys };
          }
        } catch (_) {
          // try previous session
        }
      }
      return { trackX: null, trackY: null };
    },

    async fetchCorners(circuitKey, year, trackX, trackY) {
      if (circuitKey == null) return [];
      let cumDistM = null;
      if (trackX && trackY && trackX.length >= 2) {
        cumDistM = new Float64Array(trackX.length);
        for (let i = 1; i < trackX.length; i++) {
          cumDistM[i] = cumDistM[i - 1] + Math.hypot(trackX[i] - trackX[i - 1], trackY[i] - trackY[i - 1]) / 10.0;
        }
      }

      for (const yr of [Number(year), Number(year) - 1, Number(year) - 2]) {
        if (yr < 2022) continue;
        try {
          const data = await fetchJson(`${MV_BASE}/${circuitKey}/${yr}`, { retries: 0, timeoutMs: 6000 });
          const rawCorners = data && data.corners ? data.corners : [];
          if (!rawCorners.length) continue;

          return rawCorners.map((entry) => {
            const pos = entry.trackPosition || {};
            const cx = Number(pos.x || 0);
            const cy = Number(pos.y || 0);
            const label = `${entry.number ?? ''}${String(entry.letter || '').trim()}`;
            const angle = Number(entry.angle || 0);
            let dist = NaN;
            if (entry.length != null && Number(entry.length) > 0) {
              dist = Number(entry.length) / 10.0;
            } else if (cumDistM) {
              let bestIdx = 0;
              let bestD2 = Infinity;
              for (let i = 0; i < trackX.length; i++) {
                const dx = trackX[i] - cx;
                const dy = trackY[i] - cy;
                const d2 = dx * dx + dy * dy;
                if (d2 < bestD2) {
                  bestD2 = d2;
                  bestIdx = i;
                }
              }
              dist = cumDistM[bestIdx];
            }
            return { X: cx, Y: cy, Number: label, Angle: angle, Distance: dist };
          });
        } catch (_) {
          // try fallback year
        }
      }
      return [];
    },

    fetchLaps(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/laps?session_key=${sessionKey}`, { retries: 2, timeoutMs: 20000 });
    },
    fetchStints(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/stints?session_key=${sessionKey}`, { retries: 2, timeoutMs: 15000 });
    },
    fetchPositions(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/position?session_key=${sessionKey}`, { retries: 2, timeoutMs: 15000 });
    },
    fetchIntervals(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/intervals?session_key=${sessionKey}`, { retries: 2, timeoutMs: 25000 });
    },
    fetchRaceControl(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/race_control?session_key=${sessionKey}`, { retries: 2, timeoutMs: 15000 });
    },
    fetchWeather(sessionKey) {
      return fetchJson(`${OPENF1_BASE}/weather?session_key=${sessionKey}`, { retries: 2, timeoutMs: 15000 });
    },

    async fetchLocationChunk(sessionKey, startMs, endMs) {
      const sIso = toIsoNoMs(startMs);
      const eIso = toIsoNoMs(endMs);
      const raw = await fetchJson(
        `${OPENF1_BASE}/location?session_key=${sessionKey}&date>=${sIso}&date<${eIso}`,
        { retries: 1, timeoutMs: 9000 }
      );
      const out = [];
      for (const p of raw || []) {
        if (!p.date || p.driver_number == null || p.x == null || p.y == null) continue;
        const ts = Date.parse(p.date);
        if (!Number.isFinite(ts)) continue;
        out.push({
          driver: String(p.driver_number),
          ts,
          x: Number(p.x),
          y: Number(p.y),
        });
      }
      out.sort((a, b) => a.ts - b.ts);
      return out;
    },

    async fetchDriverLapTelemetry(sessionKey, driverNumber, lapStartStr, lapDuration, s1Time, s2Time) {
      try {
        const tStart = Date.parse(lapStartStr);
        const tEnd = tStart + lapDuration * 1000;
        const raw = await fetchJson(
          `${OPENF1_BASE}/car_data?session_key=${sessionKey}&driver_number=${driverNumber}&date>=${toIsoMs(tStart)}&date<=${toIsoMs(tEnd)}`,
          { retries: 2, timeoutMs: 18000 }
        );
        if (!raw || raw.length < 20) return null;

        const pts = [];
        for (const r of raw) {
          if (!r.date) continue;
          const ts = Date.parse(r.date);
          if (!Number.isFinite(ts)) continue;
          pts.push({
            timeSec: (ts - tStart) / 1000.0,
            speed: Number(r.speed) || 0,
            throttle: Number(r.throttle) || 0,
            brake: (Number(r.brake) || 0) > 0 ? 1 : 0,
          });
        }
        pts.sort((a, b) => a.timeSec - b.timeSec);
        if (pts.length < 20) return null;

        if (pts[0].timeSec > 0) {
          pts.unshift({ ...pts[0], timeSec: 0.0 });
        }
        if (pts[pts.length - 1].timeSec < lapDuration) {
          pts.push({ ...pts[pts.length - 1], timeSec: lapDuration });
        }

        const n = pts.length;
        const timeSec = new Float64Array(n);
        const distance = new Float64Array(n);
        const speed = new Float64Array(n);
        const throttle = new Float64Array(n);
        const brake = new Float64Array(n);

        for (let i = 0; i < n; i++) {
          timeSec[i] = pts[i].timeSec;
          speed[i] = pts[i].speed;
          throttle[i] = pts[i].throttle;
          brake[i] = pts[i].brake;
          if (i === 0) {
            distance[0] = 0;
          } else {
            const dt = Math.max(0, timeSec[i] - timeSec[i - 1]);
            const vMid = ((speed[i] + speed[i - 1]) / 2.0) / 3.6;
            distance[i] = distance[i - 1] + vMid * dt;
          }
        }

        const interpDistAtTime = (t) => {
          if (!Number.isFinite(t)) return null;
          for (let i = 1; i < n; i++) {
            if (timeSec[i] >= t) {
              const span = timeSec[i] - timeSec[i - 1];
              const f = span > 1e-6 ? (t - timeSec[i - 1]) / span : 0;
              return distance[i - 1] + f * (distance[i] - distance[i - 1]);
            }
          }
          return distance[n - 1];
        };

        return {
          timeSec,
          distance,
          speed,
          throttle,
          brake,
          lapDuration,
          s1Dist: Number.isFinite(s1Time) ? interpDistAtTime(s1Time) : null,
          s2Dist: Number.isFinite(s1Time) && Number.isFinite(s2Time) ? interpDistAtTime(s1Time + s2Time) : null,
        };
      } catch (_) {
        return null;
      }
    },

    computeTelemetryDelta(tel1, tel2, numPoints = 600) {
      if (!tel1 || !tel2 || !tel1.distance.length || !tel2.distance.length) {
        return { commonDist: new Float64Array(0), deltaSec: new Float64Array(0) };
      }
      const d1 = tel1.distance;
      const d2 = tel2.distance;
      const d1Start = d1[0];
      const d1Span = d1[d1.length - 1] - d1Start;
      const d2Start = d2[0];
      const d2Span = d2[d2.length - 1] - d2Start;
      const commonDist = new Float64Array(numPoints);
      const deltaSec = new Float64Array(numPoints);

      if (d1Span <= 0 || d2Span <= 0) {
        for (let i = 0; i < numPoints; i++) {
          commonDist[i] = d1Start + (i / (numPoints - 1)) * Math.max(d1Span, 0);
        }
        return { commonDist, deltaSec };
      }

      const interpAtNorm = (distArr, timeArr, start, span, normTarget) => {
        const targetD = start + normTarget * span;
        let lo = 0;
        let hi = distArr.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (distArr[mid] < targetD) lo = mid + 1;
          else hi = mid;
        }
        if (lo === 0) return timeArr[0];
        const i0 = lo - 1;
        const i1 = lo;
        const ds = distArr[i1] - distArr[i0];
        const f = ds > 1e-6 ? (targetD - distArr[i0]) / ds : 0;
        return timeArr[i0] + f * (timeArr[i1] - timeArr[i0]);
      };

      for (let i = 0; i < numPoints; i++) {
        const norm = i / (numPoints - 1);
        commonDist[i] = d1Start + norm * d1Span;
        const t1 = interpAtNorm(d1, tel1.timeSec, d1Start, d1Span, norm);
        const t2 = interpAtNorm(d2, tel2.timeSec, d2Start, d2Span, norm);
        deltaSec[i] = t2 - t1;
      }
      return { commonDist, deltaSec };
    },
  };

  window.F1Api = F1Api;
})();
