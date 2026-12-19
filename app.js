(() => {
  // Register Service Worker for iPad PWA Home Screen support
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  const $ = (id) => document.getElementById(id);

  const SPEED_MULT = 1.0;
  const HOVER_IDLE_HTML = '<span class="muted-hint">텔레메트리 차트를 터치하거나 마우스를 올리면 델타·속도와 트랙 위치가 동시에 표시됩니다.</span>';

  const state = {
    meetings: [],
    sessions: [],
    sessionGen: 0,
    isLoadingSession: false,

    engine: null,
    renderer: null,
    activeSessionName: '',
    activeMeetingName: '',
    isRace: true,

    simMs: null,
    zeroMs: null,
    minSimMs: null,
    isPaused: false,
    lastRealMs: performance.now(),
    lastHudRefreshMs: 0,
    lastPbSyncMs: 0,

    // Timing UI state
    sortMode: 'live',
    gapMode: 'gap',
    searchText: '',
    showRecentLaps: false,
    lastLeaderboardEntries: [],

    // Analytics tab state
    activeTabIdx: 0,
    lastRaceSig: '',
    hoverDist: null,
    hoverFrac: null,

    // Location prefetch buffer
    locGen: 0,
    locBuffer: [],
    locStartMs: null,
    locEndMs: null,
    locInFlight: false,
    locActiveReplace: null,
    lastEmptyFetchMs: 0,
    carPositions: {},
  };

  // --- DOM References ---
  const selYear = $('sel-year');
  const selGp = $('sel-gp');
  const selSession = $('sel-session');
  const btnLoad = $('btn-load');
  const badgeLap = $('badge-lap');
  const lblElapsed = $('lbl-elapsed');
  const lblUtc = $('lbl-utc');
  const badgeStatus = $('badge-status');

  const welcomeView = $('welcome-view');
  const welcomeStatus = $('welcome-status');
  const dashboardView = $('dashboard-view');
  const mobileNav = $('mobile-nav');

  const lblSelCount = $('lbl-sel-count');
  const btnSortLive = $('btn-sort-live');
  const btnSortTeam = $('btn-sort-team');
  const btnGapMode = $('btn-gap-mode');
  const inpSearch = $('inp-search');
  const raceQuickActions = $('race-quick-actions');
  const qualiQuickActions = $('quali-quick-actions');
  const selTeamToggle = $('sel-team-toggle');
  const thGap = $('th-gap');
  const timingTbody = $('timing-tbody');
  const timingFooter = $('timing-footer');
  const chkRecentLaps = $('chk-recent-laps');

  const lblTrackTitle = $('lbl-track-title');
  const btnTrackAutoFit = $('btn-track-autofit');
  const btnTrackRotate = $('btn-track-rotate');
  const badgeFlag = $('badge-flag');
  const lblWeather = $('lbl-weather');
  const canvasTrack = $('canvas-track');
  const minisectorCard = $('minisector-card');
  const canvasMinisector = $('canvas-minisector');
  const btnPlayPause = $('btn-playpause');

  const analyticsTabbar = $('analytics-tabbar');
  const hoverReadout = $('hover-readout');
  const analyticsCanvasWrap = $('analytics-canvas-wrap');
  const canvasAnalytics = $('canvas-analytics');
  const sectorStatsWrap = $('sector-stats-wrap');
  const sectorBanner = $('sector-banner');
  const sectorTbody = $('sector-tbody');

  // --- Helper Formatters ---
  function setWelcomeMsg(text, isErr = false) {
    welcomeStatus.textContent = text;
    welcomeStatus.classList.toggle('error', isErr);
  }

  function setLoadingUi(loading, label = 'LOADING...') {
    state.isLoadingSession = loading;
    btnLoad.disabled = loading;
    selYear.disabled = loading;
    selGp.disabled = loading;
    selSession.disabled = loading;
    btnLoad.textContent = loading ? 'Loading...' : 'Load';
    if (loading) {
      badgeStatus.className = 'hud-pill status-loading';
      badgeStatus.textContent = `◌ ${label}`;
    } else if (!state.engine) {
      badgeStatus.className = 'hud-pill status-idle';
      badgeStatus.textContent = '● READY';
    }
  }

  function formatElapsed(sec) {
    const sign = sec < 0 ? '-' : '';
    const a = Math.floor(Math.abs(sec));
    const h = String(Math.floor(a / 3600)).padStart(2, '0');
    const m = String(Math.floor((a % 3600) / 60)).padStart(2, '0');
    const s = String(a % 60).padStart(2, '0');
    return `ELAPSED ${sign}${h}:${m}:${s}`;
  }

  // --- Session Selector ---
  function initYearSelector() {
    const curYr = new Date().getFullYear();
    const years = Array.from(new Set([curYr, 2026, 2025, 2024, 2023])).sort((a, b) => b - a);
    selYear.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join('');
    selYear.value = String(curYr);
  }

  async function loadMeetingsForYear(year) {
    selGp.innerHTML = '<option value="">Loading Grand Prix...</option>';
    selSession.innerHTML = '<option value="">...</option>';
    if (!state.engine) setWelcomeMsg(`${year}년 그랑프리 목록을 불러오는 중...`);
    try {
      const meetings = await window.F1Api.fetchMeetings(year);
      state.meetings = meetings;
      if (!meetings.length) {
        selGp.innerHTML = '<option value="">No Grand Prix Found</option>';
        if (!state.engine) setWelcomeMsg(`${year}년 그랑프리 목록이 비어 있습니다.`, true);
        return;
      }
      selGp.innerHTML = meetings
        .map((m) => `<option value="${m.meeting_key}">${m.meeting_name}</option>`)
        .join('');
      selGp.selectedIndex = meetings.length - 1;
      if (!state.engine) setWelcomeMsg('준비 완료 — 그랑프리와 세션을 선택한 뒤 Load를 눌러주세요.');
      await loadSessionsForMeeting(Number(selGp.value));
    } catch (err) {
      selGp.innerHTML = '<option value="">Load Failed</option>';
      if (!state.engine) setWelcomeMsg(`그랑프리 목록 로드 실패: ${err.message}`, true);
    }
  }

  async function loadSessionsForMeeting(meetingKey) {
    if (!meetingKey) return;
    selSession.innerHTML = '<option value="">Loading...</option>';
    try {
      const sessions = await window.F1Api.fetchSessions(meetingKey);
      state.sessions = sessions;
      if (!sessions.length) {
        selSession.innerHTML = '<option value="">No Sessions</option>';
        return;
      }
      selSession.innerHTML = sessions
        .map((s) => `<option value="${s.session_key}">${s.session_name}</option>`)
        .join('');
      const raceIdx = sessions.findIndex((s) => s.session_name.toLowerCase() === 'race');
      selSession.selectedIndex = raceIdx >= 0 ? raceIdx : sessions.length - 1;
    } catch (_) {
      selSession.innerHTML = '<option value="">Error</option>';
    }
  }

  async function onLoadSessionClicked() {
    if (state.isLoadingSession) return;
    const year = Number(selYear.value);
    const meetingKey = Number(selGp.value);
    const sessionKey = Number(selSession.value);
    const meeting = state.meetings.find((m) => m.meeting_key === meetingKey);
    const session = state.sessions.find((s) => s.session_key === sessionKey);
    if (!meeting || !session) return;

    const myGen = ++state.sessionGen;
    setLoadingUi(true, 'LOADING SESSION...');
    if (!state.engine) {
      setWelcomeMsg(`${year} ${meeting.meeting_name} (${session.session_name}) 데이터를 불러오는 중...`);
    }

    try {
      const isRace = ['race', 'sprint'].includes(session.session_name.toLowerCase());
      const [driverMap, trackRes, startInfo] = await Promise.all([
        window.F1Api.fetchDrivers(session.session_key),
        window.F1Api.fetchTrackLayout(meeting.meeting_key, session.session_name, state.sessions),
        window.F1Api.fetchRaceStartMs(session.session_key, session.date_start, isRace),
      ]);
      if (myGen !== state.sessionGen) return;

      const corners = await window.F1Api.fetchCorners(
        meeting.circuit_key,
        year,
        trackRes.trackX,
        trackRes.trackY
      );
      if (myGen !== state.sessionGen) return;

      const dNums = Object.keys(driverMap);
      const engine = new window.F1TelemetryEngine(session.session_key, dNums, driverMap, isRace);
      const renderer = new window.F1CanvasRenderer(trackRes.trackX, trackRes.trackY, corners);

      // Reset simulation & location state
      state.engine = engine;
      state.renderer = renderer;
      state.activeSessionName = session.session_name;
      state.activeMeetingName = meeting.meeting_name;
      state.isRace = isRace;
      state.simMs = startInfo.startMs;
      state.zeroMs = startInfo.zeroMs;
      state.minSimMs = startInfo.startMs - 30000;
      state.isPaused = false;
      state.lastRealMs = performance.now();
      state.lastHudRefreshMs = 0;
      state.lastPbSyncMs = 0;
      state.activeTabIdx = 0;
      state.lastRaceSig = '';
      state.hoverDist = null;
      state.hoverFrac = null;

      state.locGen++;
      state.locBuffer = [];
      state.locStartMs = null;
      state.locEndMs = null;
      state.locInFlight = false;
      state.locActiveReplace = null;
      state.lastEmptyFetchMs = 0;
      state.carPositions = {};

      setupDashboardForSession();
      setLoadingUi(false);

      // Show dashboard
      welcomeView.classList.add('hidden');
      dashboardView.classList.remove('hidden');
      mobileNav.classList.add('show-mobile');

      requestAnimationFrame(() => {
        redrawAll(true);
      });

      // Background sequential loading of full session datasets (polite to OpenF1 rate limit)
      loadSessionDatasetsAsync(engine, myGen);
    } catch (err) {
      if (myGen !== state.sessionGen) return;
      setLoadingUi(false);
      if (!state.engine) setWelcomeMsg(`세션 로드 실패: ${err.message}`, true);
      alert(`세션을 불러오지 못했습니다.\n\n${err.message}`);
    }
  }

  async function loadSessionDatasetsAsync(engine, gen) {
    const sKey = engine.sessionKey;
    const stillActive = () => gen === state.sessionGen && state.engine === engine;

    const tasks = [
      async () => {
        const laps = await window.F1Api.fetchLaps(sKey);
        if (!stillActive()) return;
        engine.loadLaps(laps);
        forceRefreshAfterData();
      },
      async () => {
        const stints = await window.F1Api.fetchStints(sKey);
        if (!stillActive()) return;
        engine.loadStints(stints);
        forceRefreshAfterData();
      },
      async () => {
        const pos = await window.F1Api.fetchPositions(sKey);
        if (!stillActive()) return;
        engine.loadPositions(pos);
        refreshHudAndTiming();
      },
      async () => {
        if (!engine.isRace) return;
        const intv = await window.F1Api.fetchIntervals(sKey);
        if (!stillActive()) return;
        engine.loadIntervals(intv);
        refreshHudAndTiming();
      },
      async () => {
        const rc = await window.F1Api.fetchRaceControl(sKey);
        if (!stillActive()) return;
        engine.loadRaceControl(rc);
        forceRefreshAfterData();
      },
      async () => {
        const wx = await window.F1Api.fetchWeather(sKey);
        if (!stillActive()) return;
        engine.loadWeather(wx);
        refreshHudAndTiming();
      },
    ];

    for (const run of tasks) {
      if (!stillActive()) return;
      try {
        await run();
      } catch (_) {
        // Non-fatal; continue remaining feeds
      }
    }
  }

  function forceRefreshAfterData() {
    state.lastRaceSig = '';
    refreshHudAndTiming();
    if (state.engine && !state.isRace) {
      state.engine.syncQualiPbTelemetry(state.simMs, () => {
        redrawAnalytics(true);
        redrawMiniSector();
        updateSectorStatsTable();
      });
    }
    redrawAnalytics(true);
  }

  function setupDashboardForSession() {
    const engine = state.engine;
    lblTrackTitle.textContent = `LIVE TRACK MAP · ${state.activeMeetingName.toUpperCase()} (${state.activeSessionName})`;
    btnTrackAutoFit.classList.add('active');
    btnPlayPause.textContent = '❚❚ Pause';

    // Timing panel mode adjustments
    btnGapMode.classList.toggle('hidden', !state.isRace);
    raceQuickActions.classList.toggle('hidden', !state.isRace);
    qualiQuickActions.classList.toggle('hidden', state.isRace);
    timingFooter.classList.toggle('hidden', !state.isRace);
    minisectorCard.classList.toggle('hidden', state.isRace);

    state.gapMode = 'gap';
    btnGapMode.textContent = 'Gap';
    btnGapMode.classList.remove('active');
    thGap.textContent = state.isRace ? 'GAP' : 'BEST / GAP';
    chkRecentLaps.checked = false;
    state.showRecentLaps = false;
    inpSearch.value = '';
    state.searchText = '';

    // Populate team toggle dropdown
    const teams = Array.from(new Set(Object.values(engine.driverMap).map((m) => m.team))).sort();
    selTeamToggle.innerHTML =
      '<option value="">Teams ▾</option>' +
      teams.map((t) => `<option value="${t}">${t}</option>`).join('');

    // Build Analytics tabs
    const tabs = state.isRace
      ? ['Pace & Degradation', 'Strategy & Gaps', 'Overview (2x2)']
      : ['Telemetry (4-Ch)', 'Sector & Speed Stats'];

    analyticsTabbar.innerHTML = tabs
      .map((name, idx) => `<button class="tab-btn ${idx === 0 ? 'active' : ''}" data-tab="${idx}" type="button">${name}</button>`)
      .join('');

    analyticsTabbar.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeTabIdx = Number(btn.dataset.tab);
        analyticsTabbar.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
        updateAnalyticsTabVisibility();
        redrawAnalytics(true);
      });
    });

    updateAnalyticsTabVisibility();
    hoverReadout.innerHTML = HOVER_IDLE_HTML;
    refreshHudAndTiming();
  }

  function updateAnalyticsTabVisibility() {
    const showSectorTable = !state.isRace && state.activeTabIdx === 1;
    analyticsCanvasWrap.classList.toggle('hidden', showSectorTable);
    sectorStatsWrap.classList.toggle('hidden', !showSectorTable);
    hoverReadout.classList.toggle('hidden', state.isRace || showSectorTable);
    if (showSectorTable) updateSectorStatsTable();
  }

  // --- Location Async Prefetch ---
  function requestLocationBufferIfNeeded() {
    if (!state.engine || state.simMs == null) return;
    const now = performance.now();
    const outOfRange =
      !state.locBuffer.length ||
      state.locStartMs == null ||
      state.locEndMs == null ||
      state.simMs < state.locStartMs ||
      state.simMs > state.locEndMs;

    const chunkMs = 60000;
    const marginMs = 20000;

    if (outOfRange) {
      if (state.locActiveReplace && state.simMs >= state.locActiveReplace[0] && state.simMs <= state.locActiveReplace[1]) {
        return;
      }
      if (!state.locBuffer.length && state.locInFlight) return;
      if (!state.locBuffer.length && now - state.lastEmptyFetchMs < 1500) return;

      const winStart = state.simMs - 5000;
      const winEnd = state.simMs + chunkMs;
      const gen = ++state.locGen;
      state.locActiveReplace = [winStart, winEnd];
      fetchLocationChunkAsync('replace', winStart, winEnd, gen, state.engine.sessionKey);
      return;
    }

    if (state.simMs >= state.locEndMs - marginMs) {
      if (state.locInFlight || now - state.lastEmptyFetchMs < 1500) return;
      const nextStart = state.locEndMs;
      const nextEnd = nextStart + chunkMs;
      fetchLocationChunkAsync('append', nextStart, nextEnd, state.locGen, state.engine.sessionKey);
    }
  }

  async function fetchLocationChunkAsync(mode, winStart, winEnd, reqGen, sessionKey) {
    state.locInFlight = true;
    try {
      const pts = await window.F1Api.fetchLocationChunk(sessionKey, winStart, winEnd);
      if (reqGen !== state.locGen) return;
      if (mode === 'replace') state.locActiveReplace = null;

      if (pts.length) {
        if (mode === 'replace' || !state.locBuffer.length) {
          state.locBuffer = pts;
          state.locStartMs = winStart;
          state.locEndMs = winEnd;
        } else {
          state.locBuffer = state.locBuffer.concat(pts);
          state.locEndMs = winEnd;
          if (state.locBuffer.length > 20000) {
            const cutoff = state.simMs - 120000;
            state.locBuffer = state.locBuffer.filter((p) => p.ts >= cutoff);
            state.locStartMs = state.locBuffer.length ? state.locBuffer[0].ts : null;
          }
        }
        updateCarPositions();
        redrawTrack();
      } else {
        state.lastEmptyFetchMs = performance.now();
        if (mode === 'replace') {
          state.locBuffer = [];
          state.locStartMs = null;
          state.locEndMs = null;
        }
      }
    } catch (_) {
      state.lastEmptyFetchMs = performance.now();
      if (reqGen === state.locGen && mode === 'replace') state.locActiveReplace = null;
    } finally {
      state.locInFlight = false;
    }
  }

  function updateCarPositions() {
    if (!state.locBuffer.length || state.simMs == null) return;
    const tMin = state.simMs - 1800;
    const tMax = state.simMs;
    const latest = {};
    for (let i = 0; i < state.locBuffer.length; i++) {
      const p = state.locBuffer[i];
      if (p.ts < tMin) continue;
      if (p.ts > tMax) break;
      latest[p.driver] = p;
    }
    if (Object.keys(latest).length) {
      state.carPositions = { ...state.carPositions, ...latest };
    }
  }

  // --- UI Refreshers ---
  function refreshHudAndTiming() {
    if (!state.engine || state.simMs == null) return;
    const engine = state.engine;

    // Top Header HUD
    const prog = engine.getSessionProgress(state.simMs);
    if (state.isRace) {
      if (prog.totalLaps) {
        badgeLap.textContent = prog.currentLap > 0 ? `LAP ${prog.currentLap} / ${prog.totalLaps}` : `PRE-START · ${prog.totalLaps}L`;
      } else {
        badgeLap.textContent = prog.currentLap > 0 ? `LAP ${prog.currentLap}` : state.activeSessionName.toUpperCase();
      }
    } else {
      badgeLap.textContent = state.activeSessionName.toUpperCase();
    }

    lblElapsed.textContent = formatElapsed((state.simMs - state.zeroMs) / 1000);
    lblUtc.textContent = `${new Date(state.simMs).toISOString().slice(11, 19)} UTC`;

    if (!state.isLoadingSession) {
      badgeStatus.className = state.isPaused ? 'hud-pill status-paused' : 'hud-pill status-playing';
      badgeStatus.textContent = state.isPaused ? '❚❚ PAUSED' : `● PLAYING ${SPEED_MULT}x`;
    }

    // Track Status & Weather Strip
    const ts = engine.getTrackStatusAt(state.simMs);
    const flagMap = {
      GREEN: ['flag-green', '●'],
      YELLOW: ['flag-yellow', '▲'],
      VSC: ['flag-vsc', '⚠'],
      SC: ['flag-sc', '⚠'],
      RED: ['flag-red', '■'],
      CHEQUERED: ['flag-chequered', '⚑'],
    };
    const [cls, ico] = flagMap[ts.code] || flagMap.GREEN;
    badgeFlag.className = `flag-badge ${cls}`;
    badgeFlag.textContent = `${ico} ${ts.label}`;
    badgeFlag.title = ts.message || ts.label;

    const wx = engine.getWeatherAt(state.simMs);
    if (wx) {
      const parts = [];
      if (wx.airTemp != null) parts.push(`<span style="color:#7E8A9E;">Air</span> <b style="color:#E6EAF0;">${wx.airTemp.toFixed(1)}°</b>`);
      if (wx.trackTemp != null) parts.push(`<span style="color:#7E8A9E;">Trk</span> <b style="color:#E6EAF0;">${wx.trackTemp.toFixed(1)}°</b>`);
      if (wx.humidity != null) parts.push(`<span style="color:#7E8A9E;">Hum</span> <b style="color:#CBD5E1;">${Math.round(wx.humidity)}%</b>`);
      parts.push(wx.rainfall ? '<b style="color:#38BDF8;">RAIN</b>' : '<span style="color:#64748B;">DRY</span>');
      lblWeather.innerHTML = parts.join(' · ');
    } else {
      lblWeather.textContent = 'Weather: --';
    }

    // Live Timing Table
    const entries = engine.computeLeaderboard(state.simMs);
    state.lastLeaderboardEntries = entries;
    renderTimingTable(entries);
  }

  function renderTimingTable(entries) {
    const engine = state.engine;
    if (!engine) return;

    lblSelCount.textContent = state.isRace
      ? `(${engine.selectedDrivers.length}/${engine.dNums.length})`
      : `(${engine.selectedDrivers.length}/2)`;

    let rows = [...entries];
    if (state.sortMode === 'team') {
      rows.sort((a, b) => a.team.localeCompare(b.team) || a.name.localeCompare(b.name));
    }
    if (state.searchText) {
      const q = state.searchText;
      rows = rows.filter(
        (r) =>
          r.name.toLowerCase().includes(q) ||
          r.team.toLowerCase().includes(q) ||
          r.driverNumber.includes(q)
      );
    }

    const selSet = new Set(engine.selectedDrivers);
    const html = rows
      .map((item) => {
        const isSel = selSet.has(item.driverNumber);
        let chkTxt = isSel ? '☑' : '☐';
        if (!state.isRace && isSel) {
          chkTxt = `●${engine.selectedDrivers.indexOf(item.driverNumber) + 1}`;
        }
        const pos = item.position;
        const posColor = pos === 1 ? '#FFD700' : pos === 2 ? '#D0D7E2' : pos === 3 ? '#D98E54' : '#9AA5B8';
        const posTxt = pos != null ? `P${pos}` : '--';

        const gapTxt = state.isRace && state.gapMode === 'interval' ? item.intervalStr : item.gapStr;
        let gapColor = isSel ? '#D8DEE9' : '#7B8597';
        if (gapTxt === 'LEADER' || (!state.isRace && pos === 1)) gapColor = '#4CE08A';
        else if (gapTxt === '---' || gapTxt === 'NO TIME') gapColor = '#5C6678';

        const tColor = window.F1TyreHex[item.tyreShort] || '#7A8291';
        const tyreTxt = item.tyreAge !== '-' ? `${item.tyreShort} ${item.tyreAge}L` : `${item.tyreShort} -`;
        const pitTxt = item.pits > 0 ? String(item.pits) : '-';
        const pitColor = item.pits > 0 ? '#FFBE42' : '#4F5A6E';

        return `<tr data-drv="${item.driverNumber}">
          <td class="col-chk" style="color:${isSel ? item.color : '#4F5A6E'};font-weight:700;">${chkTxt}</td>
          <td class="col-pos" style="color:${posColor};">${posTxt}</td>
          <td class="col-drv" style="color:${isSel ? '#FFFFFF' : '#8A94A6'};">
            <div class="drv-cell-inner">
              <span class="team-bar" style="background:${item.color};"></span>
              <span>${item.name}</span>
              <span class="drv-num">#${item.driverNumber}</span>
            </div>
          </td>
          <td class="col-gap" style="color:${gapColor};">${gapTxt}</td>
          <td class="col-tyre" style="color:${tColor};">${tyreTxt}</td>
          <td class="col-pit" style="color:${pitColor};">${pitTxt}</td>
        </tr>`;
      })
      .join('');

    timingTbody.innerHTML = html;
  }

  function updateSectorStatsTable() {
    if (!state.engine || state.isRace) return;
    const engine = state.engine;
    const q = engine.selectedDrivers.filter((d) => engine.driverMap[d]);
    const fmt = (v, isLap = false) => (!Number.isFinite(v) ? '-' : isLap ? window.F1FormatLapTime(v) : `${v.toFixed(3)}s`);

    if (!q.length) {
      sectorBanner.textContent = 'Select 1 or 2 drivers from Live Timing to inspect sector splits & speed metrics.';
      sectorTbody.innerHTML = '';
      return;
    }

    const extractStats = (tel) => {
      if (!tel || !tel.speed.length) return null;
      let maxS = -Infinity, minS = Infinity, sumS = 0, fullThr = 0, brk = 0;
      const n = tel.speed.length;
      for (let i = 0; i < n; i++) {
        const s = tel.speed[i];
        if (s > maxS) maxS = s;
        if (s < minS) minS = s;
        sumS += s;
        if (tel.throttle[i] >= 98) fullThr++;
        if (tel.brake[i] > 0) brk++;
      }
      return { maxS, minS, avgS: sumS / n, fullThr: (fullThr / n) * 100, brk: (brk / n) * 100 };
    };

    const d1 = q[0];
    const m1 = engine.driverMap[d1];
    const pb1 = engine.cachedPbDurations[d1];
    const sec1 = engine.getDriverPbSectors(d1);
    const st1 = extractStats(engine.telemetryCache[d1]);

    $('th-s-d1').textContent = m1.name;

    let rows = [];
    if (q.length === 1) {
      $('th-s-d2').textContent = '-';
      $('th-s-dlt').textContent = 'DELTA';
      sectorBanner.textContent = `${m1.name} · PB ${fmt(pb1, true)} (${engine.pbCompounds[d1] || 'U'}) — Select a 2nd driver for delta`;
      rows = [
        ['Total Lap', fmt(pb1, true), '-', '-', 0],
        ['Sector 1', fmt(sec1.s1), '-', '-', 0],
        ['Sector 2', fmt(sec1.s2), '-', '-', 0],
        ['Sector 3', fmt(sec1.s3), '-', '-', 0],
        ['Top Speed', st1 ? `${st1.maxS.toFixed(1)} km/h` : '-', '-', '-', 0],
        ['Min Speed', st1 ? `${st1.minS.toFixed(1)} km/h` : '-', '-', '-', 0],
        ['Avg Speed', st1 ? `${st1.avgS.toFixed(1)} km/h` : '-', '-', '-', 0],
        ['Full Throttle', st1 ? `${st1.fullThr.toFixed(1)}%` : '-', '-', '-', 0],
        ['Braking Zone', st1 ? `${st1.brk.toFixed(1)}%` : '-', '-', '-', 0],
      ];
    } else {
      const d2 = q[1];
      const m2 = engine.driverMap[d2];
      const pb2 = engine.cachedPbDurations[d2];
      const sec2 = engine.getDriverPbSectors(d2);
      const st2 = extractStats(engine.telemetryCache[d2]);
      $('th-s-d2').textContent = m2.name;
      $('th-s-dlt').textContent = `Δ (${m2.name} - ${m1.name})`;

      if (pb1 && pb2) {
        const diff = pb2 - pb1;
        sectorBanner.textContent = `${m1.name} (${fmt(pb1, true)}) vs ${m2.name} (${fmt(pb2, true)}) | ${diff >= 0 ? m1.name : m2.name} faster by ${Math.abs(diff).toFixed(3)}s`;
      } else {
        sectorBanner.textContent = `${m1.name} vs ${m2.name} (Waiting for PB telemetry...)`;
      }

      const tRow = (lbl, v1, v2, isLap = false) => {
        if (Number.isFinite(v1) && Number.isFinite(v2)) {
          const d = v2 - v1;
          return [lbl, fmt(v1, isLap), fmt(v2, isLap), `${d >= 0 ? '+' : ''}${d.toFixed(3)}s`, d > 0 ? 1 : d < 0 ? 2 : 0];
        }
        return [lbl, fmt(v1, isLap), fmt(v2, isLap), '-', 0];
      };
      const nRow = (lbl, k, unit, highBetter = true) => {
        if (st1 && st2) {
          const v1 = st1[k];
          const v2 = st2[k];
          const d = v2 - v1;
          const w = highBetter ? (d > 0.05 ? 2 : d < -0.05 ? 1 : 0) : (d > 0.05 ? 1 : d < -0.05 ? 2 : 0);
          return [lbl, `${v1.toFixed(1)}${unit}`, `${v2.toFixed(1)}${unit}`, `${d >= 0 ? '+' : ''}${d.toFixed(1)}${unit}`, w];
        }
        return [lbl, '-', '-', '-', 0];
      };

      rows = [
        tRow('Total Lap', pb1, pb2, true),
        tRow('Sector 1', sec1.s1, sec2.s1),
        tRow('Sector 2', sec1.s2, sec2.s2),
        tRow('Sector 3', sec1.s3, sec2.s3),
        nRow('Top Speed', 'maxS', ' km/h', true),
        nRow('Min Speed', 'minS', ' km/h', true),
        nRow('Avg Speed', 'avgS', ' km/h', true),
        nRow('Full Throttle', 'fullThr', '%', true),
        nRow('Braking Zone', 'brk', '%', false),
      ];
    }

    const c1 = m1.color;
    const c2 = q[1] ? engine.driverMap[q[1]].color : '#8892A4';
    sectorTbody.innerHTML = rows
      .map(([lbl, v1, v2, dlt, w]) => {
        const s1 = w === 1 ? 'color:#4CE08A;font-weight:700;' : 'color:#E6EAF0;';
        const s2 = w === 2 ? 'color:#4CE08A;font-weight:700;' : 'color:#E6EAF0;';
        const sd = w === 1 ? `color:${c1};font-weight:700;` : w === 2 ? `color:${c2};font-weight:700;` : 'color:#8892A4;';
        return `<tr><td>${lbl}</td><td style="${s1}">${v1}</td><td style="${s2}">${v2}</td><td style="${sd}">${dlt}</td></tr>`;
      })
      .join('');
  }

  // --- Canvas Redraw Helpers ---
  function redrawTrack() {
    if (!state.renderer || !state.engine) return;
    state.renderer.drawTrackMap(canvasTrack, state.engine, state.carPositions, state.hoverFrac);
  }

  function redrawMiniSector() {
    if (!state.renderer || !state.engine || state.isRace) return;
    state.renderer.drawMiniSectorMap(canvasMinisector, state.engine, state.hoverFrac);
  }

  function getRaceSignature() {
    const engine = state.engine;
    const prog = engine.getSessionProgress(state.simMs);
    const spans = engine.getRaceControlSpansUntil(state.simMs, prog.completedLap);
    const completedCount = engine.laps.reduce((acc, l) => acc + (l.endMs <= state.simMs ? 1 : 0), 0);
    return `${state.activeTabIdx}|${state.showRecentLaps}|${engine.selectedDrivers.join(',')}|${completedCount}|${prog.completedLap}|${Object.keys(engine.stintsByDriver).length}|${spans.map((s) => `${s.kind}:${s.startLap}-${s.endLap}`).join(',')}`;
  }

  function redrawAnalytics(force = false) {
    if (!state.renderer || !state.engine) return;
    if (state.isRace) {
      const sig = getRaceSignature();
      if (!force && sig === state.lastRaceSig) return;
      state.lastRaceSig = sig;
      state.renderer.drawRaceAnalytics(canvasAnalytics, state.engine, state.simMs, state.activeTabIdx, state.showRecentLaps);
    } else if (state.activeTabIdx === 0) {
      const res = state.renderer.drawQualiTelemetry(canvasAnalytics, state.engine, state.hoverDist);
      if (res && res.readoutHtml) {
        hoverReadout.innerHTML = res.readoutHtml;
      } else if (state.hoverDist == null) {
        hoverReadout.innerHTML = HOVER_IDLE_HTML;
      }
    } else {
      updateSectorStatsTable();
    }
  }

  function redrawAll(force = true) {
    redrawTrack();
    redrawAnalytics(force);
    redrawMiniSector();
  }

  // --- Playback Controls ---
  function togglePause() {
    if (!state.engine) return;
    state.isPaused = !state.isPaused;
    state.lastRealMs = performance.now();
    btnPlayPause.textContent = state.isPaused ? '▶ Play' : '❚❚ Pause';
    refreshHudAndTiming();
  }

  function seekBySeconds(sec) {
    if (!state.engine || state.simMs == null) return;
    state.simMs = Math.max(state.minSimMs, state.simMs + sec * 1000);
    requestLocationBufferIfNeeded();
    updateCarPositions();
    if (!state.isRace) {
      state.engine.syncQualiPbTelemetry(state.simMs, () => {
        redrawAnalytics(true);
        redrawMiniSector();
        updateSectorStatsTable();
      });
    }
    refreshHudAndTiming();
    redrawTrack();
    redrawAnalytics(false);
  }

  // --- Event Listeners ---
  selYear.addEventListener('change', () => loadMeetingsForYear(Number(selYear.value)));
  selGp.addEventListener('change', () => loadSessionsForMeeting(Number(selGp.value)));
  btnLoad.addEventListener('click', onLoadSessionClicked);

  btnSortLive.addEventListener('click', () => {
    state.sortMode = 'live';
    btnSortLive.classList.add('active');
    btnSortTeam.classList.remove('active');
    renderTimingTable(state.lastLeaderboardEntries);
  });
  btnSortTeam.addEventListener('click', () => {
    state.sortMode = 'team';
    btnSortTeam.classList.add('active');
    btnSortLive.classList.remove('active');
    renderTimingTable(state.lastLeaderboardEntries);
  });
  btnGapMode.addEventListener('click', () => {
    state.gapMode = state.gapMode === 'gap' ? 'interval' : 'gap';
    btnGapMode.textContent = state.gapMode === 'gap' ? 'Gap' : 'Int';
    btnGapMode.classList.toggle('active', state.gapMode === 'interval');
    thGap.textContent = state.gapMode === 'gap' ? 'GAP' : 'INT';
    renderTimingTable(state.lastLeaderboardEntries);
  });

  inpSearch.addEventListener('input', () => {
    state.searchText = inpSearch.value.trim().toLowerCase();
    renderTimingTable(state.lastLeaderboardEntries);
  });

  function onSelectionUpdated() {
    state.hoverDist = null;
    state.hoverFrac = null;
    hoverReadout.innerHTML = HOVER_IDLE_HTML;
    renderTimingTable(state.lastLeaderboardEntries);
    if (!state.isRace && state.engine) {
      state.engine.syncQualiPbTelemetry(state.simMs, () => {
        redrawAnalytics(true);
        redrawMiniSector();
        updateSectorStatsTable();
      });
    }
    redrawAll(true);
  }

  timingTbody.addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-drv]');
    if (!tr || !state.engine) return;
    const dStr = tr.dataset.drv;
    const q = state.engine.selectedDrivers;
    if (state.isRace) {
      const idx = q.indexOf(dStr);
      if (idx >= 0) q.splice(idx, 1);
      else q.push(dStr);
    } else {
      const idx = q.indexOf(dStr);
      if (idx >= 0) q.splice(idx, 1);
      else {
        q.push(dStr);
        if (q.length > 2) q.shift();
      }
    }
    onSelectionUpdated();
  });

  $('btn-sel-all').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.selectedDrivers = [...state.engine.dNums];
    onSelectionUpdated();
  });
  $('btn-sel-none').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.selectedDrivers = [];
    onSelectionUpdated();
  });
  $('btn-sel-clear').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.selectedDrivers = [];
    onSelectionUpdated();
  });
  $('btn-sel-top5').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.selectedDrivers = state.lastLeaderboardEntries.slice(0, 5).map((e) => e.driverNumber);
    onSelectionUpdated();
  });
  $('btn-sel-top10').addEventListener('click', () => {
    if (!state.engine) return;
    state.engine.selectedDrivers = state.lastLeaderboardEntries.slice(0, 10).map((e) => e.driverNumber);
    onSelectionUpdated();
  });
  selTeamToggle.addEventListener('change', () => {
    const team = selTeamToggle.value;
    selTeamToggle.value = '';
    if (!team || !state.engine) return;
    const teamDrvs = state.engine.dNums.filter((d) => state.engine.driverMap[d].team === team);
    const allSel = teamDrvs.every((d) => state.engine.selectedDrivers.includes(d));
    if (allSel) {
      state.engine.selectedDrivers = state.engine.selectedDrivers.filter((d) => !teamDrvs.includes(d));
    } else {
      for (const d of teamDrvs) {
        if (!state.engine.selectedDrivers.includes(d)) state.engine.selectedDrivers.push(d);
      }
    }
    onSelectionUpdated();
  });

  chkRecentLaps.addEventListener('change', () => {
    state.showRecentLaps = chkRecentLaps.checked;
    redrawAnalytics(true);
  });

  btnTrackAutoFit.addEventListener('click', () => {
    if (!state.renderer) return;
    state.renderer.autoFit = !state.renderer.autoFit;
    state.renderer.userAngleOffset = 0;
    btnTrackAutoFit.classList.toggle('active', state.renderer.autoFit);
    redrawTrack();
  });
  btnTrackRotate.addEventListener('click', () => {
    if (!state.renderer) return;
    state.renderer.userAngleOffset = (state.renderer.userAngleOffset + 90) % 360;
    redrawTrack();
  });

  $('btn-rw5').addEventListener('click', () => seekBySeconds(-5));
  $('btn-rw1').addEventListener('click', () => seekBySeconds(-1));
  btnPlayPause.addEventListener('click', togglePause);
  $('btn-fw1').addEventListener('click', () => seekBySeconds(1));
  $('btn-fw5').addEventListener('click', () => seekBySeconds(5));

  // Telemetry Touch-Scrub & Mouse-Hover Crosshair
  function handleTelemetryPointer(e) {
    if (state.isRace || !state.renderer || !state.renderer.telemetryHitRect || state.activeTabIdx !== 0) return;
    const rect = canvasAnalytics.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hr = state.renderer.telemetryHitRect;
    if (x < hr.left || x > hr.right || y < hr.top || y > hr.bottom) {
      clearTelemetryHover();
      return;
    }
    const frac = Math.max(0, Math.min(1, (x - hr.left) / Math.max(hr.right - hr.left, 1)));
    state.hoverFrac = frac;
    state.hoverDist = frac * hr.maxDist;
    redrawAnalytics(true);
    redrawMiniSector();
    redrawTrack();
  }

  function clearTelemetryHover() {
    if (state.hoverDist == null) return;
    state.hoverDist = null;
    state.hoverFrac = null;
    hoverReadout.innerHTML = HOVER_IDLE_HTML;
    redrawAnalytics(true);
    redrawMiniSector();
    redrawTrack();
  }

  let pointerDown = false;
  canvasAnalytics.addEventListener('pointerdown', (e) => {
    pointerDown = true;
    handleTelemetryPointer(e);
  });
  canvasAnalytics.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || pointerDown) {
      handleTelemetryPointer(e);
    }
  });
  canvasAnalytics.addEventListener('pointerup', () => {
    pointerDown = false;
  });
  canvasAnalytics.addEventListener('pointerleave', (e) => {
    pointerDown = false;
    if (e.pointerType === 'mouse') clearTelemetryHover();
  });

  // Portrait Mobile / Narrow iPad Bottom Nav
  mobileNav.querySelectorAll('.mobile-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const paneId = btn.dataset.pane;
      mobileNav.querySelectorAll('.mobile-nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
      dashboardView.querySelectorAll('.col-panel').forEach((p) => p.classList.toggle('active-mobile-pane', p.id === paneId));
      requestAnimationFrame(() => redrawAll(true));
    });
  });

  // Keyboard shortcuts (Bluetooth keyboard on iPad or Desktop browser)
  window.addEventListener('keydown', (e) => {
    if (document.activeElement === inpSearch) {
      if (e.key === 'Escape') inpSearch.blur();
      return;
    }
    if (['SELECT', 'INPUT'].includes(document.activeElement?.tagName)) return;
    if (!state.engine) return;

    if (e.code === 'Space') {
      e.preventDefault();
      togglePause();
    } else if (e.code === 'ArrowRight') {
      e.preventDefault();
      seekBySeconds(e.shiftKey ? 5 : 1);
    } else if (e.code === 'ArrowLeft') {
      e.preventDefault();
      seekBySeconds(e.shiftKey ? -5 : -1);
    }
  });

  // Responsive Resize Redraw
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => redrawAll(true), 100);
  });

  // --- Main 50ms Simulation Loop ---
  setInterval(() => {
    const now = performance.now();
    const dtSec = Math.min(Math.max((now - state.lastRealMs) / 1000, 0), 1.0);
    state.lastRealMs = now;

    if (!state.engine || state.isLoadingSession || state.simMs == null) return;
    if (state.isPaused) return;

    state.simMs += dtSec * SPEED_MULT * 1000;

    requestLocationBufferIfNeeded();
    updateCarPositions();
    redrawTrack();

    if (now - state.lastHudRefreshMs >= 250) {
      state.lastHudRefreshMs = now;
      refreshHudAndTiming();
      if (state.isRace) redrawAnalytics(false);
    }

    if (!state.isRace && now - state.lastPbSyncMs >= 1000) {
      state.lastPbSyncMs = now;
      state.engine.syncQualiPbTelemetry(state.simMs, () => {
        redrawAnalytics(true);
        redrawMiniSector();
        updateSectorStatsTable();
      });
    }
  }, 50);

  // Boot
  initYearSelector();
  loadMeetingsForYear(Number(selYear.value));
})();
