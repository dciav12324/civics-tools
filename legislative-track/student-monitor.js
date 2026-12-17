/* ==========================================================================
   Ch201-3 3D 立法院立法闖關軌道｜精簡版學生登入牆 ＋ 防漏單回傳模組 (v3)
   改為「班級＋座號＋真實姓名」簽到（不需學號）
   特色：
   - 完全不掛鉤教具內部 3D 邏輯、零個資外洩（前端不含名冊）
   - 支援班級快捷選單、全形數字座號自動轉半形並補零（1 → 01）
   - 支援教師網址 ?teacher=1 與卡片內展開通關碼（不用 window.prompt）
   - 30 秒輕量同步 ＋ sendBeacon 離開保底 ＋ visibilitychange/pagehide 去重
   ========================================================================== */
(function () {
  'use strict';

  const MONITOR_CONFIG = {
    // ★ Google Apps Script 部署後的網頁應用程式網址（結尾為 /exec）
    GAS_ENDPOINT: 'https://script.google.com/macros/s/AKfycbwERxCAUVUEFTVwE83FTZoLdtwtVUpXBQUuQCASDnBa1rPAgaKmswGw3_5cXhBF_35I/exec',
    TOOL_ID: 'ch201-3-legislative-track',
    TOOL_NAME: 'Ch201-3 3D立法院立法闖關軌道',
    // 若設為 true，學生輸入的班級＋座號＋姓名須與試算表「全班名冊」吻合才可進入
    STRICT_ROSTER_VERIFY: false,
    // 老師課堂投影免登入通關碼（或於網址尾端加 ?teacher=1）
    TEACHER_BYPASS_CODE: 'civics201',
    // 常見高中班級快捷建議（仍允許手動輸入其他班級）
    CLASS_SUGGESTIONS: ['10A', 'IG10', '11A', 'IB11', '12A', 'IB12'],
    HEARTBEAT_MIN_MS: 25000,
    HEARTBEAT_MAX_MS: 45000,
    CLICK_THROTTLE_MS: 800,
    LEAVE_DEDUP_MS: 2000,
    STORAGE_USER_KEY: 'civics_legis_student_v3',
    STORAGE_LOG_KEY: 'civics_legis_last_telemetry_v3'
  };

  /* ------------------------------------------------------------------------
     Session & Lightweight Metrics
     ------------------------------------------------------------------------ */
  const urlParams = new URLSearchParams(window.location.search);
  const isTeacherUrl =
    urlParams.get('teacher') === '1' || urlParams.get('mode') === 'teacher';

  const session = {
    sessionId: generateSessionId(),
    isLoggedIn: false,
    isTeacherMode: isTeacherUrl,
    className: '',
    seatNo: '',
    studentName: '',
    verifyFallback: false,
    loginAtIso: '',
    loginAtMs: 0,
    lastClickCountMs: 0,
    lastSyncedActions: -1,
    lastSyncedSeconds: -1,
    lastSentMs: 0,
    syncStatus: '尚未同步'
  };

  const metrics = {
    staySeconds: 0,
    interactionCount: 0
  };

  function generateSessionId() {
    return 'S' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  }

  /* ------------------------------------------------------------------------
     Helpers & Verdict
     ------------------------------------------------------------------------ */
  function toHalfWidth(str) {
    return String(str || '').replace(/[！-～]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    });
  }

  function normalizeClassInput(raw) {
    return toHalfWidth(raw).trim().replace(/\s+/g, '').toUpperCase();
  }

  function normalizeSeatInput(raw) {
    const cleaned = toHalfWidth(raw).trim().replace(/號$/g, '').replace(/\s+/g, '');
    if (!/^\d{1,2}$/.test(cleaned)) return '';
    const num = parseInt(cleaned, 10);
    if (num < 1 || num > 99) return '';
    return num < 10 ? '0' + num : String(num);
  }

  function detectDeviceType() {
    const ua = navigator.userAgent || '';
    if (/Line\//i.test(ua)) return '手機(LINE內建)';
    if (/iPad|Tablet/i.test(ua)) return '平板';
    if (/Mobile|Android|iPhone/i.test(ua)) return '手機';
    return '電腦';
  }

  function computeVerdict(sec, count) {
    if (sec >= 60 && count >= 8) return '🟢 實作完整';
    if (sec >= 20 && count >= 3) return '🟡 基本操作';
    return '🔴 疑似僅登入掛網';
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildPayload(eventType) {
    return {
      action: 'telemetry',
      eventType: eventType,
      toolId: MONITOR_CONFIG.TOOL_ID,
      toolName: MONITOR_CONFIG.TOOL_NAME,
      sessionId: session.sessionId,
      className: session.className,
      seatNo: session.seatNo,
      studentName: session.studentName,
      verifyFallback: session.verifyFallback,
      device: detectDeviceType(),
      loginAt: session.loginAtIso,
      sentAt: new Date().toISOString(),
      staySeconds: metrics.staySeconds,
      interactionCount: metrics.interactionCount,
      verdict: computeVerdict(metrics.staySeconds, metrics.interactionCount)
    };
  }

  function sendTelemetry(eventType, useBeacon) {
    if (!session.isLoggedIn || session.isTeacherMode) return;

    const now = Date.now();
    // 防止 visibilitychange 與 pagehide 在數毫秒內重複送出完全相同的紀錄
    if (
      useBeacon &&
      now - session.lastSentMs < MONITOR_CONFIG.LEAVE_DEDUP_MS &&
      metrics.staySeconds === session.lastSyncedSeconds &&
      metrics.interactionCount === session.lastSyncedActions
    ) {
      return;
    }

    const payload = buildPayload(eventType);

    try {
      localStorage.setItem(MONITOR_CONFIG.STORAGE_LOG_KEY, JSON.stringify(payload));
    } catch (e) {}

    if (!MONITOR_CONFIG.GAS_ENDPOINT) {
      session.syncStatus = '本機紀錄(未接雲端)';
      updateHeaderBadge();
      return;
    }

    const bodyStr = JSON.stringify(payload);
    session.lastSyncedActions = metrics.interactionCount;
    session.lastSyncedSeconds = metrics.staySeconds;
    session.lastSentMs = now;

    if (useBeacon && typeof navigator.sendBeacon === 'function') {
      try {
        const blob = new Blob([bodyStr], { type: 'text/plain;charset=utf-8' });
        const queued = navigator.sendBeacon(MONITOR_CONFIG.GAS_ENDPOINT, blob);
        if (queued) {
          session.syncStatus = '已送出紀錄';
          updateHeaderBadge();
          return;
        }
      } catch (e) {}
    }

    session.syncStatus = '同步中…';
    updateHeaderBadge();

    fetch(MONITOR_CONFIG.GAS_ENDPOINT, {
      method: 'POST',
      mode: 'no-cors',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: bodyStr,
      keepalive: true
    })
      .then(function () {
        session.syncStatus = '已同步雲端';
        updateHeaderBadge();
      })
      .catch(function () {
        session.syncStatus = '待重試同步';
        session.lastSyncedActions = -1;
        updateHeaderBadge();
      });
  }

  /* ------------------------------------------------------------------------
     Login Gate UI (Deep-Blue High-Contrast Handbook Style)
     ------------------------------------------------------------------------ */
  function injectStyles() {
    if (document.getElementById('civics-monitor-style')) return;
    const style = document.createElement('style');
    style.id = 'civics-monitor-style';
    style.textContent = [
      'body.monitor-locked { overflow: hidden !important; }',
      '#civics-login-overlay {',
      '  position: fixed; inset: 0; z-index: 99999;',
      '  background: rgba(11, 12, 12, 0.72);',
      '  backdrop-filter: blur(4px);',
      '  display: flex; align-items: center; justify-content: center;',
      '  padding: 16px;',
      '  overscroll-behavior: contain;',
      '}',
      '.civics-login-card {',
      '  width: 100%; max-width: 460px;',
      '  max-height: 92vh; max-height: 92dvh; overflow-y: auto;',
      '  background: #ffffff; color: #0b0c0c;',
      '  border: 2px solid #0b0c0c; border-top: 8px solid #162e51;',
      '  padding: 24px 24px 20px;',
      '  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);',
      '  font-family: "Noto Sans TC", sans-serif;',
      '}',
      '.civics-login-kicker {',
      '  font-size: 0.78rem; font-weight: 800; letter-spacing: 0.05em;',
      '  color: #1a569e; margin-bottom: 6px;',
      '}',
      '.civics-login-title {',
      '  margin: 0 0 8px 0; font-size: 1.38rem; font-weight: 900; line-height: 1.25;',
      '}',
      '.civics-login-desc {',
      '  margin: 0 0 18px 0; font-size: 0.9rem; color: #505a5f; line-height: 1.5;',
      '}',
      '.civics-field { margin-bottom: 14px; }',
      '.civics-field label {',
      '  display: block; font-size: 0.85rem; font-weight: 800; margin-bottom: 5px;',
      '}',
      '.civics-field input {',
      '  width: 100%; padding: 10px 12px; min-height: 44px;',
      '  border: 2px solid #0b0c0c; background: #ffffff; color: #0b0c0c;',
      '  font-size: 1rem; font-family: inherit;',
      '}',
      '.civics-field input:focus {',
      '  outline: 3px solid #ffdd00; outline-offset: 0;',
      '}',
      '.civics-field-row {',
      '  display: grid; grid-template-columns: 1.15fr 1fr; gap: 10px;',
      '}',
      '.civics-login-err {',
      '  display: none; margin: 0 0 12px 0; padding: 8px 10px;',
      '  background: #fcebe8; border-left: 4px solid #d4351c;',
      '  color: #d4351c; font-size: 0.85rem; font-weight: 700;',
      '}',
      '.civics-login-submit {',
      '  width: 100%; min-height: 48px; padding: 11px 16px;',
      '  background: #162e51; color: #ffffff; border: 0;',
      '  font-weight: 800; font-size: 1rem; cursor: pointer;',
      '  box-shadow: 0 2px 0 #091526;',
      '}',
      '.civics-login-submit:hover:not(:disabled) { background: #1a569e; }',
      '.civics-login-submit:disabled { opacity: 0.55; cursor: wait; }',
      '.civics-login-notice {',
      '  margin: 12px 0 0 0; padding: 8px 10px;',
      '  background: #f3f2f1; border-left: 4px solid #1a569e;',
      '  font-size: 0.78rem; color: #505a5f; line-height: 1.45;',
      '}',
      '.civics-login-footer {',
      '  margin-top: 12px; display: flex; flex-direction: column; align-items: flex-end; gap: 8px;',
      '}',
      '.civics-teacher-link {',
      '  background: none; border: 0; padding: 4px 0;',
      '  color: #505a5f; font-size: 0.78rem; text-decoration: underline; cursor: pointer;',
      '}',
      '.civics-teacher-panel {',
      '  display: none; width: 100%; gap: 8px; align-items: center;',
      '  padding-top: 8px; border-top: 1px dashed #b1b4b6;',
      '}',
      '.civics-teacher-panel.is-open { display: flex; }',
      '.civics-teacher-panel input {',
      '  flex: 1; min-height: 38px; padding: 6px 10px;',
      '  border: 1.5px solid #0b0c0c; font-size: 0.9rem;',
      '}',
      '.civics-teacher-panel button {',
      '  min-height: 38px; padding: 6px 12px; border: 0;',
      '  background: #505a5f; color: #ffffff; font-size: 0.85rem; font-weight: 700; cursor: pointer;',
      '}',
      '.civics-student-badge {',
      '  display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap;',
      '  padding: 5px 10px; min-height: 44px;',
      '  background: #e8f0fa; border: 1.5px solid #162e51;',
      '  color: #0c2d4a; font-size: 0.8rem; font-weight: 700;',
      '}',
      '.civics-student-badge.is-teacher {',
      '  background: #fdf1e6; border-color: #c75a0a; color: #7a3605;',
      '}',
      '.civics-badge-btn {',
      '  background: #ffffff; border: 1px solid #162e51; color: #162e51;',
      '  padding: 2px 8px; font-size: 0.74rem; font-weight: 700; cursor: pointer;',
      '}',
      '@media (max-width: 480px) { .civics-field-row { grid-template-columns: 1fr; } }'
    ].join('\n');
    document.head.appendChild(style);
  }

  function createLoginOverlay() {
    if (document.getElementById('civics-login-overlay')) return;

    let savedUser = null;
    try {
      const raw = localStorage.getItem(MONITOR_CONFIG.STORAGE_USER_KEY);
      if (raw) savedUser = JSON.parse(raw);
    } catch (e) {}

    const datalistOptions = MONITOR_CONFIG.CLASS_SUGGESTIONS.map(function (c) {
      return '<option value="' + escapeHtml(c) + '"></option>';
    }).join('');

    const overlay = document.createElement('div');
    overlay.id = 'civics-login-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'civics-login-title');

    overlay.innerHTML = [
      '<div class="civics-login-card">',
      '  <div class="civics-login-kicker">CH201-3 高中公民｜互動模擬操作簽到</div>',
      '  <h2 class="civics-login-title" id="civics-login-title">請輸入班級、座號與姓名進入 3D 軌道</h2>',
      '  <p class="civics-login-desc">請先完成簽到再開始操作《3D 立法院立法闖關軌道》，系統會自動記錄您的進站與使用紀錄。</p>',
      '  <form id="civics-login-form" novalidate>',
      '    <div class="civics-field-row">',
      '      <div class="civics-field">',
      '        <label for="mon-class-name">班級（必填）</label>',
      '        <input type="text" id="mon-class-name" list="mon-class-list" autocomplete="off" placeholder="例：10A、IG10" required />',
      '        <datalist id="mon-class-list">' + datalistOptions + '</datalist>',
      '      </div>',
      '      <div class="civics-field">',
      '        <label for="mon-seat-no">座號（必填）</label>',
      '        <input type="text" id="mon-seat-no" inputmode="numeric" autocomplete="off" placeholder="例：05" required />',
      '      </div>',
      '    </div>',
      '    <div class="civics-field">',
      '      <label for="mon-student-name">真實姓名（必填）</label>',
      '      <input type="text" id="mon-student-name" autocomplete="name" placeholder="請輸入中文全名" required />',
      '    </div>',
      '    <div class="civics-login-err" id="mon-login-err" role="alert"></div>',
      '    <button type="submit" class="civics-login-submit" id="mon-login-btn">開始實作闖關</button>',
      '  </form>',
      '  <p class="civics-login-notice">',
      '    簽到說明：系統僅記錄您的班級、座號、姓名與是否實際完整操作，作為陳柏沅老師確認課堂／回家作業使用紀錄之用。',
      '  </p>',
      '  <div class="civics-login-footer">',
      '    <button type="button" class="civics-teacher-link" id="mon-teacher-btn">教師課堂投影免登入</button>',
      '    <div class="civics-teacher-panel" id="mon-teacher-panel">',
      '      <input type="password" id="mon-teacher-code" autocomplete="off" placeholder="輸入教師通關碼" aria-label="教師通關碼" />',
      '      <button type="button" id="mon-teacher-confirm">進入演示</button>',
      '    </div>',
      '  </div>',
      '</div>'
    ].join('\n');

    document.body.appendChild(overlay);
    document.body.classList.add('monitor-locked');

    const classInput = document.getElementById('mon-class-name');
    const seatInput = document.getElementById('mon-seat-no');
    const nameInput = document.getElementById('mon-student-name');
    const errBox = document.getElementById('mon-login-err');
    const submitBtn = document.getElementById('mon-login-btn');
    const teacherPanel = document.getElementById('mon-teacher-panel');
    const teacherCodeInput = document.getElementById('mon-teacher-code');

    if (savedUser) {
      if (savedUser.className) classInput.value = savedUser.className;
      if (savedUser.seatNo) seatInput.value = savedUser.seatNo;
      if (savedUser.studentName) nameInput.value = savedUser.studentName;
    }

    function showErr(msg) {
      errBox.textContent = msg;
      errBox.style.display = 'block';
    }

    document.getElementById('civics-login-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      errBox.style.display = 'none';

      const sclass = normalizeClassInput(classInput.value);
      const sseat = normalizeSeatInput(seatInput.value);
      const sname = nameInput.value.trim().replace(/\s+/g, '');

      if (sclass.length < 2) {
        showErr('請輸入正確的班級（例如 10A、IG10、11A）。');
        classInput.focus();
        return;
      }
      if (!sseat) {
        showErr('請輸入正確的數字座號（1～99，例如 5 或 05）。');
        seatInput.focus();
        return;
      }
      if (sname.length < 2 || /^\d+$/.test(sname)) {
        showErr('請輸入正確的真實姓名（至少 2 個字，請勿填數字或代號）。');
        nameInput.focus();
        return;
      }

      let finalClass = sclass;
      let finalSeat = sseat;
      let verifyFallback = false;

      if (MONITOR_CONFIG.STRICT_ROSTER_VERIFY && MONITOR_CONFIG.GAS_ENDPOINT) {
        submitBtn.disabled = true;
        submitBtn.textContent = '正在核對班級、座號與姓名…';
        try {
          const resp = await fetch(MONITOR_CONFIG.GAS_ENDPOINT, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
              action: 'verify',
              className: sclass,
              seatNo: sseat,
              studentName: sname
            })
          });
          const resJson = await resp.json();
          if (!resJson.ok) {
            submitBtn.disabled = false;
            submitBtn.textContent = '開始實作闖關';
            showErr(resJson.message || '班級、座號與姓名核對不符，請重新確認。');
            return;
          }
          if (resJson.className) finalClass = resJson.className;
          if (resJson.seatNo) finalSeat = resJson.seatNo;
        } catch (err) {
          verifyFallback = true;
        }
        submitBtn.disabled = false;
        submitBtn.textContent = '開始實作闖關';
      }

      completeStudentLogin(finalClass, finalSeat, sname, verifyFallback);
    });

    document.getElementById('mon-teacher-btn').addEventListener('click', function () {
      const opened = teacherPanel.classList.toggle('is-open');
      if (opened) {
        teacherCodeInput.value = '';
        teacherCodeInput.focus();
      }
    });

    function verifyTeacherCode() {
      errBox.style.display = 'none';
      if (teacherCodeInput.value.trim() === MONITOR_CONFIG.TEACHER_BYPASS_CODE) {
        enterTeacherMode();
      } else {
        showErr('教師通關碼錯誤；學生請直接輸入班級、座號與姓名登入。');
        teacherCodeInput.focus();
      }
    }

    document.getElementById('mon-teacher-confirm').addEventListener('click', verifyTeacherCode);
    teacherCodeInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        verifyTeacherCode();
      }
    });
  }

  function closeLoginOverlay() {
    const overlay = document.getElementById('civics-login-overlay');
    if (overlay) overlay.remove();
    document.body.classList.remove('monitor-locked');
  }

  function completeStudentLogin(sclass, sseat, sname, verifyFallback) {
    session.isLoggedIn = true;
    session.isTeacherMode = false;
    session.className = sclass;
    session.seatNo = sseat;
    session.studentName = sname;
    session.verifyFallback = Boolean(verifyFallback);
    session.loginAtMs = Date.now();
    session.loginAtIso = new Date().toISOString();

    try {
      localStorage.setItem(
        MONITOR_CONFIG.STORAGE_USER_KEY,
        JSON.stringify({ className: sclass, seatNo: sseat, studentName: sname })
      );
    } catch (e) {}

    closeLoginOverlay();
    updateHeaderBadge();
    sendTelemetry('login', false);
  }

  function enterTeacherMode() {
    session.isTeacherMode = true;
    session.isLoggedIn = false;
    closeLoginOverlay();
    updateHeaderBadge();
  }

  function updateHeaderBadge() {
    const tools = document.querySelector('.header-tools');
    if (!tools) return;

    let badge = document.getElementById('civics-student-badge');
    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'civics-student-badge';
      badge.className = 'civics-student-badge';
      tools.insertBefore(badge, tools.firstChild);
    }

    if (session.isTeacherMode) {
      badge.className = 'civics-student-badge is-teacher';
      badge.innerHTML =
        '<span>教師演示模式（不記學生紀錄）</span>' +
        '<button type="button" class="civics-badge-btn" id="mon-view-local-log">檢視本機測試紀錄</button>';
      const logBtn = document.getElementById('mon-view-local-log');
      if (logBtn) {
        logBtn.onclick = function () {
          const raw = localStorage.getItem(MONITOR_CONFIG.STORAGE_LOG_KEY);
          window.alert(
            raw ? JSON.stringify(JSON.parse(raw), null, 2) : '目前此瀏覽器尚無測試紀錄。'
          );
        };
      }
      return;
    }

    if (session.isLoggedIn) {
      badge.className = 'civics-student-badge';
      badge.innerHTML =
        '<span>已簽到：' +
        escapeHtml(session.className + ' ' + session.seatNo + '號 ' + session.studentName) +
        '｜' +
        escapeHtml(session.syncStatus) +
        '</span>' +
        '<button type="button" class="civics-badge-btn" id="mon-switch-user">切換帳號</button>';

      const swBtn = document.getElementById('mon-switch-user');
      if (swBtn) {
        swBtn.onclick = function () {
          sendTelemetry('switch_user', false);
          session.isLoggedIn = false;
          session.sessionId = generateSessionId();
          session.lastSyncedActions = -1;
          session.lastSyncedSeconds = -1;
          session.lastSentMs = 0;
          metrics.staySeconds = 0;
          metrics.interactionCount = 0;
          createLoginOverlay();
        };
      }
    }
  }

  /* ------------------------------------------------------------------------
     Lightweight Presence & Anti-Loss Heartbeat / Beacon
     ------------------------------------------------------------------------ */
  function startLightweightSync() {
    function countBasicInteraction(e) {
      if (!session.isLoggedIn || session.isTeacherMode) return;
      if (e.target && e.target.closest && e.target.closest('#civics-student-badge')) return;
      const now = Date.now();
      if (now - session.lastClickCountMs >= MONITOR_CONFIG.CLICK_THROTTLE_MS) {
        session.lastClickCountMs = now;
        metrics.interactionCount += 1;
      }
    }

    document.addEventListener('pointerdown', countBasicInteraction, { passive: true });
    document.addEventListener('change', countBasicInteraction, { passive: true });

    setInterval(function () {
      if (!session.isLoggedIn || session.isTeacherMode) return;
      if (document.visibilityState === 'visible') {
        metrics.staySeconds += 1;
      }
    }, 1000);

    // 每 25～45 秒隨機錯峰（防 60 人同時撞車），若有新動作或新增停留秒數即背景回傳一次
    function scheduleNextHeartbeat() {
      const span = MONITOR_CONFIG.HEARTBEAT_MAX_MS - MONITOR_CONFIG.HEARTBEAT_MIN_MS;
      const delay = MONITOR_CONFIG.HEARTBEAT_MIN_MS + Math.floor(Math.random() * (span + 1));
      setTimeout(function () {
        if (session.isLoggedIn && !session.isTeacherMode) {
          const changed =
            metrics.interactionCount !== session.lastSyncedActions ||
            metrics.staySeconds - session.lastSyncedSeconds >= 15;
          if (changed) {
            sendTelemetry('heartbeat', false);
          }
        }
        scheduleNextHeartbeat();
      }, delay);
    }
    scheduleNextHeartbeat();

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        sendTelemetry('leave_hidden', true);
      }
    });
    window.addEventListener('pagehide', function () {
      sendTelemetry('pagehide', true);
    });
  }

  function initMonitor() {
    injectStyles();
    startLightweightSync();
    if (session.isTeacherMode) {
      updateHeaderBadge();
    } else {
      createLoginOverlay();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initMonitor);
  } else {
    initMonitor();
  }
})();
