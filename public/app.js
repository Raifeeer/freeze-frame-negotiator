(() => {
  const els = {
    healthBadge: document.getElementById("healthBadge"),
    modeBadge: document.getElementById("modeBadge"),
    dbBadge: document.getElementById("dbBadge"),
    stateBanner: document.getElementById("stateBanner"),
    bannerTitle: document.getElementById("bannerTitle"),
    bannerSub: document.getElementById("bannerSub"),
    voiceTag: document.getElementById("voiceTag"),
    callSidTag: document.getElementById("callSidTag"),
    leverageVal: document.getElementById("leverageVal"),
    leverageBar: document.getElementById("leverageBar"),
    lastTactic: document.getElementById("lastTactic"),
    savingsVal: document.getElementById("savingsVal"),
    concessionsCount: document.getElementById("concessionsCount"),
    freezeCountVal: document.getElementById("freezeCountVal"),
    interruptCountVal: document.getElementById("interruptCountVal"),
    turnsCountVal: document.getElementById("turnsCountVal"),
    concessionsList: document.getElementById("concessionsList"),
    scenarioTag: document.getElementById("scenarioTag"),
    transcriptFeed: document.getElementById("transcriptFeed"),
    simStatus: document.getElementById("simStatus"),
    btnStartCall: document.getElementById("btnStartCall"),
    btnHangUp: document.getElementById("btnHangUp"),
    btnFreeze: document.getElementById("btnFreeze"),
    btnInterrupt: document.getElementById("btnInterrupt"),
    btnDebrief: document.getElementById("btnDebrief"),
    promptForm: document.getElementById("promptForm"),
    promptInput: document.getElementById("promptInput"),
    btnSendPrompt: document.getElementById("btnSendPrompt"),
    simStreamBox: document.getElementById("simStreamBox"),
    sessionsTbody: document.getElementById("sessionsTbody"),
    btnRefreshSessions: document.getElementById("btnRefreshSessions"),
  };

  const dtmfButtons = Array.from(document.querySelectorAll(".btn-dtmf"));
  const quickButtons = Array.from(document.querySelectorAll(".chip-btn"));

  let activeCallSid = null;
  let simWs = null;
  let dashWs = null;
  let simTokenBuffer = "";

  function wsUrlFor(pathname) {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return proto + "//" + window.location.host + pathname;
  }

  function formatUsd(amount) {
    return "$" + Number(amount || 0).toLocaleString("en-US");
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function updatePhaseBanner(phase, scenarioId, callSid) {
    const resolvedPhase = phase || "standby";
    document.body.dataset.phase = resolvedPhase;
    els.stateBanner.className = "state-banner state-" + resolvedPhase;
    if (callSid) {
      els.callSidTag.textContent = "CallSid: " + callSid;
    }

    const scenarioNames = {
      rent: "Scenario 1: Rent Reduction",
      salary: "Scenario 2: Salary Raise",
      cancel: "Scenario 3: Hostile Cancellation",
    };
    els.scenarioTag.textContent = scenarioId ? scenarioNames[scenarioId] || scenarioId : "No scenario selected";

    if (phase === "negotiating") {
      els.bannerTitle.textContent = "LIVE CALL — NEGOTIATION ACTIVE";
      els.bannerSub.textContent = "Opponent is live. Press 0 at any moment to freeze the room and summon your Tactical Coach.";
      els.voiceTag.textContent = "TTS Voice: Opponent (en-US)";
    } else if (phase === "frozen_coach") {
      els.bannerTitle.textContent = "FROZEN — TACTICAL COACH";
      els.bannerSub.textContent = "Opponent is frozen in place. Coach is whispering your counter-move. Press 0 to resume.";
      els.voiceTag.textContent = "TTS Voice: Tactical Coach (en-GB)";
    } else if (phase === "debrief") {
      els.bannerTitle.textContent = "DEBRIEF — SCORECARD SAVED";
      els.bannerSub.textContent = "Negotiation complete. Review concessions won and estimated annual savings.";
      els.voiceTag.textContent = "TTS Voice: Tactical Coach (en-GB)";
    } else if (phase === "onboarding") {
      els.bannerTitle.textContent = "CALL CONNECTED — SELECT SCENARIO";
      els.bannerSub.textContent = "Press 1 (Rent), 2 (Salary), or 3 (Cancel), or speak your choice.";
      els.voiceTag.textContent = "TTS Voice: System (en-US)";
    } else {
      els.bannerTitle.textContent = "STANDBY — READY FOR INCOMING CALL";
      els.bannerSub.textContent = "Dial +1 (269) 241-3421 or launch the Interactive ConversationRelay Simulator below.";
      els.voiceTag.textContent = "TTS Voice: Opponent (en-US)";
      els.callSidTag.textContent = "No active CallSid";
    }
  }

  function updateMetrics(metrics) {
    if (!metrics) return;
    const score = Math.max(0, Math.min(100, Number(metrics.leverageScore ?? 45)));
    els.leverageVal.textContent = String(score);
    els.leverageBar.style.width = score + "%";
    els.leverageBar.dataset.zone = score >= 70 ? "high" : score >= 40 ? "mid" : "low";
    els.lastTactic.textContent = metrics.lastTacticDetected || "In progress...";
    els.savingsVal.textContent = formatUsd(metrics.estimatedAnnualSavingsUsd || 0);

    const concessions = metrics.concessionsWon || [];
    els.concessionsCount.textContent =
      concessions.length + " concession" + (concessions.length === 1 ? "" : "s") + " captured";
    els.freezeCountVal.textContent = String(metrics.freezeCount ?? 0);
    els.interruptCountVal.textContent = String(metrics.interruptCount ?? 0);
    els.turnsCountVal.textContent = String(metrics.callerTurns ?? 0);

    if (concessions.length === 0) {
      els.concessionsList.innerHTML =
        '<li class="empty-item">No concessions won yet — press 0 for Coach leverage.</li>';
    } else {
      els.concessionsList.innerHTML = concessions
        .map(
          (c) =>
            "<li><span>" +
            escapeHtml(c.label) +
            "</span><strong>+" +
            formatUsd(c.annualUsdValue) +
            "/yr</strong></li>"
        )
        .join("");
    }
  }

  function clearTranscript() {
    els.transcriptFeed.innerHTML = "";
  }

  function appendTurn(turn) {
    const empty = els.transcriptFeed.querySelector(".empty-state");
    if (empty) empty.remove();

    const div = document.createElement("div");
    div.className = "turn-bubble turn-" + turn.speaker;
    const speakerLabel =
      turn.speaker === "coach"
        ? "TACTICAL COACH"
        : turn.speaker === "opponent"
          ? "OPPONENT"
          : turn.speaker === "caller"
            ? "CALLER"
            : "SYSTEM";
    const interruptedTag = turn.interrupted ? " · INTERRUPTED" : "";

    div.innerHTML =
      '<div class="turn-meta"><span>' +
      speakerLabel +
      interruptedTag +
      "</span><span>" +
      escapeHtml(turn.phase) +
      "</span></div><div>" +
      escapeHtml(turn.text) +
      "</div>";

    els.transcriptFeed.appendChild(div);
    els.transcriptFeed.scrollTop = els.transcriptFeed.scrollHeight;
  }

  async function refreshHealth() {
    try {
      const res = await fetch("/health");
      const data = await res.json();
      els.healthBadge.textContent = "Server: OK (" + data.activeCalls + " active)";
      els.healthBadge.className = "pill pill-ok";
      els.modeBadge.textContent = "LLM: " + String(data.mode || "mock").toUpperCase();
      els.dbBadge.textContent = "DB: " + String(data.dbBackend || "memory").toUpperCase();
    } catch {
      els.healthBadge.textContent = "Server: Offline";
      els.healthBadge.className = "pill pill-live";
    }
  }

  async function refreshSessions() {
    try {
      const res = await fetch("/api/sessions");
      const { sessions } = await res.json();
      if (!sessions || sessions.length === 0) {
        els.sessionsTbody.innerHTML =
          '<tr><td colspan="7" class="empty-cell">No sessions recorded yet.</td></tr>';
        return;
      }

      els.sessionsTbody.innerHTML = sessions
        .map((s) => {
          const m = s.metrics || {};
          const sc = s.scorecard;
          return (
            "<tr>" +
            "<td><code>" + escapeHtml(s.callSid) + "</code></td>" +
            "<td>" + escapeHtml(sc?.scenarioTitle || s.scenarioId || "Onboarding") + "</td>" +
            "<td>" + escapeHtml(s.phase) + "</td>" +
            "<td><strong>" + escapeHtml(m.leverageScore ?? 45) + "/100</strong></td>" +
            '<td class="savings-green"><strong>' + formatUsd(m.estimatedAnnualSavingsUsd || 0) + "/yr</strong></td>" +
            "<td>" + escapeHtml(m.freezeCount ?? 0) + " / " + escapeHtml(m.interruptCount ?? 0) + "</td>" +
            "<td>" + escapeHtml(sc?.topTakeaway || m.lastTacticDetected || "In progress") + "</td>" +
            "</tr>"
          );
        })
        .join("");
    } catch {
      // Ignore transient fetch errors
    }
  }

  function connectDashboardWs() {
    dashWs = new WebSocket(wsUrlFor("/dashboard-ws"));

    dashWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);

      if (msg.type === "snapshot") {
        const latest = msg.activeCalls?.[0];
        if (latest) {
          activeCallSid = latest.callSid;
          updatePhaseBanner(latest.phase, latest.scenarioId, latest.callSid);
          updateMetrics(latest.metrics);
          clearTranscript();
          appendTurn({
            speaker: "system",
            phase: latest.phase,
            text: "Active session mirrored (" + latest.fromNumber + " · " + (latest.turnCount || 0) + " turns).",
          });
        }
        return;
      }

      if (msg.type === "call_started") {
        activeCallSid = msg.session.callSid;
        clearTranscript();
        updatePhaseBanner(msg.session.phase, msg.session.scenarioId, msg.session.callSid);
        updateMetrics(msg.session.metrics);
        refreshHealth();
        refreshSessions();
        return;
      }

      if (msg.type === "phase_changed") {
        activeCallSid = msg.callSid;
        updatePhaseBanner(msg.phase, msg.scenarioId, msg.callSid);
        updateMetrics(msg.metrics);
        return;
      }

      if (msg.type === "activity") {
        activeCallSid = msg.callSid;
        appendTurn({
          speaker: msg.speaker,
          phase: msg.phase,
          interrupted: msg.interrupted,
          text: msg.summary,
        });
        updateMetrics(msg.metrics);
        return;
      }

      if (msg.type === "interrupt") {
        updateMetrics(msg.metrics);
        appendTurn({
          speaker: "system",
          phase: "negotiating",
          text: "⚡ Caller interrupted opponent mid-sentence (barge-in)",
        });
        return;
      }

      if (msg.type === "scorecard") {
        updateMetrics(msg.metrics);
        refreshSessions();
        return;
      }

      if (msg.type === "call_ended") {
        if (activeCallSid === msg.callSid) {
          activeCallSid = null;
        }
        refreshHealth();
        refreshSessions();
      }
    };

    dashWs.onclose = () => {
      setTimeout(connectDashboardWs, 2000);
    };
  }

  function setSimulatorConnected(connected) {
    els.btnStartCall.disabled = connected;
    els.btnHangUp.disabled = !connected;
    els.btnFreeze.disabled = !connected;
    els.btnInterrupt.disabled = !connected;
    els.btnDebrief.disabled = !connected;
    els.promptInput.disabled = !connected;
    els.btnSendPrompt.disabled = !connected;
    dtmfButtons.forEach((b) => (b.disabled = !connected));
    quickButtons.forEach((b) => (b.disabled = !connected));

    els.simStatus.textContent = connected ? "Connected (/sim-ws)" : "Disconnected";
    els.simStatus.className = connected ? "pill pill-ok" : "pill pill-muted";
  }

  function startSimulatedCall() {
    if (simWs && simWs.readyState === WebSocket.OPEN) return;

    simWs = new WebSocket(wsUrlFor("/sim-ws"));
    simTokenBuffer = "";
    els.simStreamBox.textContent = "Connecting to /sim-ws (Deterministic Demo Mode)...";

    simWs.onopen = () => {
      setSimulatorConnected(true);
      simWs.send(
        JSON.stringify({
          type: "setup",
          sessionId: "WEB-" + Date.now(),
          from: "Browser Simulator",
          to: "Freeze-Frame Negotiator",
        })
      );
      els.simStreamBox.textContent = "[setup] Simulator session ready (deterministic demo mode). Press 1, 2, or 3 to begin.";
    };

    simWs.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "language") {
        els.simStreamBox.textContent += "\n[voice switch -> " + msg.ttsLanguage + "]\n";
      } else if (msg.type === "text") {
        simTokenBuffer += msg.token || "";
        els.simStreamBox.textContent = simTokenBuffer;
        els.simStreamBox.scrollTop = els.simStreamBox.scrollHeight;
        if (msg.last) {
          simTokenBuffer += "\n";
        }
      }
    };

    simWs.onclose = () => {
      setSimulatorConnected(false);
      simWs = null;
    };
  }

  function sendSim(payload) {
    if (!simWs || simWs.readyState !== WebSocket.OPEN) return;
    simWs.send(JSON.stringify(payload));
  }

  els.btnStartCall.addEventListener("click", startSimulatedCall);
  els.btnHangUp.addEventListener("click", () => {
    if (simWs) simWs.close();
  });

  dtmfButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      sendSim({ type: "dtmf", digit: btn.dataset.digit });
    });
  });

  els.btnFreeze.addEventListener("click", () => {
    sendSim({ type: "dtmf", digit: "0" });
  });

  els.btnInterrupt.addEventListener("click", () => {
    sendSim({
      type: "interrupt",
      utteranceUntilInterrupt: simTokenBuffer.slice(-70).trim() || "Market rates went up...",
      durationUntilInterruptMs: 620,
    });
  });

  els.btnDebrief.addEventListener("click", () => {
    sendSim({ type: "dtmf", digit: "#" });
  });

  els.promptForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const text = els.promptInput.value.trim();
    if (!text) return;
    sendSim({ type: "prompt", voicePrompt: text, last: true });
    els.promptInput.value = "";
  });

  quickButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const line = btn.dataset.line;
      if (line) sendSim({ type: "prompt", voicePrompt: line, last: true });
    });
  });

  els.btnRefreshSessions.addEventListener("click", refreshSessions);

  const btnCopyPhone = document.getElementById("btnCopyPhone");
  if (btnCopyPhone) {
    btnCopyPhone.addEventListener("click", async () => {
      const num = btnCopyPhone.dataset.phone || "+1 (269) 241-3421";
      try {
        await navigator.clipboard.writeText(num);
        btnCopyPhone.textContent = "Copied";
        btnCopyPhone.classList.add("copied");
        setTimeout(() => {
          btnCopyPhone.textContent = "Copy";
          btnCopyPhone.classList.remove("copied");
        }, 1600);
      } catch {
        // Clipboard unavailable in insecure context
      }
    });
  }

  // Boot
  refreshHealth();
  refreshSessions();
  connectDashboardWs();
  setInterval(refreshHealth, 15000);
})();
